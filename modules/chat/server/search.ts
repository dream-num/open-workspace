import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { searchMessageTypes, type ChatMessage, type SearchMessageType, type ThreadFilters } from "@open-workspace/chat-contracts";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import { storedMatchesType, viewMatchesType } from "./classification.ts";
import { canReadMessage, isMessageExpired, readableFloor } from "./lifecycle.ts";
import type { ChatProvider } from "./provider.ts";
import { isBuiltinRoom } from "./providers/builtin.ts";
import type { ChatRepository, StoredConversation, StoredMember, StoredMessage } from "./repository.ts";
import type { Chat } from "./service.ts";

/*
 * Search under the workspace's control (decision 0039, CHAT-070, CHAT-153).
 *
 * - Type-only queries (`type` without keyword) read indexed classification flags via `repository.searchByType`
 *   (skipping provider full-text search), hydrate bodies for the page, enforce `canReadMessage`, and resolve
 *   per-reader Drive file access (`FileCard.state === "ok"`) before exposing any attachment match.
 * - Keyword and combined keyword+type queries reuse `provider.search`, filter classified rows with a live fallback
 *   for older unclassified rows, enforce per-reader file access, deduplicate by message ID, and bind `type` into the
 *   signed continuation cursor.
 * - Ephemeral conversations are always excluded (CHAT-161).
 */

export interface SearchInput extends ThreadFilters {
  groupBy?: "thread";
  query?: string;
  type?: SearchMessageType;
  conversation?: string;
  sender?: string;
  after?: number;
  before?: number;
  cursor?: string;
  limit?: number;
}

/** Maximum pages for finding results and, once the page fills, for finding a continuation. */
const PAGES = 8;

type QueryCursorState = { mode: "query"; next?: string; skip: number };
type TypeCursorState = { mode: "type"; beforePosition?: number };
type CursorState = QueryCursorState | TypeCursorState;

export function chatSearch(chat: Chat, repository: ChatRepository, provider: ChatProvider) {
  // Continuations are signed with a key of this process: one does not outlive a restart, which only means searching again.
  const key = randomBytes(32);
  const scopeOf = (context: ExecutionContext, input: SearchInput, term: string) => createHash("sha256")
    .update(JSON.stringify([
      context.workspace,
      context.actor.id,
      term.toLowerCase(),
      input.type ?? "",
      input.conversation ?? "",
      input.sender ?? "",
      input.after ?? "",
      input.before ?? "",
      input.groupBy ?? "", input.resolution ?? "", Boolean(input.followedOnly), Boolean(input.unreadOnly),
    ]))
    .digest("base64url");
  const sign = (body: string) => createHmac("sha256", key).update(body).digest("base64url");
  function seal(scope: string, state: CursorState) {
    const body = Buffer.from(JSON.stringify({ scope, ...state })).toString("base64url");
    return `${body}.${sign(body)}`;
  }
  function open(scope: string, cursor: string): CursorState {
    const [body, signature] = cursor.split(".");
    const expected = sign(body ?? "");
    if (!body || !signature || signature.length !== expected.length || !timingSafeEqual(Buffer.from(signature), Buffer.from(expected))) {
      throw new WorkspaceError("invalid_input", "That continuation is not valid. Search again.");
    }
    const parsed = JSON.parse(Buffer.from(body, "base64url").toString()) as { scope: string } & CursorState;
    if (parsed.scope !== scope) throw new WorkspaceError("invalid_input", "That continuation belongs to another search. Search again.");
    if (parsed.mode === "type") return { mode: "type", ...(parsed.beforePosition !== undefined ? { beforePosition: parsed.beforePosition } : {}) };
    return { mode: "query", ...(parsed.next ? { next: parsed.next } : {}), skip: parsed.skip ?? 0 };
  }

  type ReadableEntry = { conversation: StoredConversation; member: StoredMember };
  type ReadableByConv = Map<string, ReadableEntry>;
  type Candidate = { message: StoredMessage; after?: CursorState };
  type Match = Candidate & { view: ChatMessage; reply?: StoredMessage };
  type Page = { candidates: Candidate[]; next?: CursorState };

  /** Resolve only the rows needed for this page and one potential continuation, once per conversation. */
  async function hydrateBatch(context: ExecutionContext, readable: ReadableByConv, candidates: Candidate[]) {
    const byConversation = new Map<string, StoredMessage[]>();
    for (const { message } of candidates) {
      const group = byConversation.get(message.conversation);
      if (group) group.push(message);
      else byConversation.set(message.conversation, [message]);
    }
    const groups = Array.from(byConversation, ([id, messages]) => ({ ...readable.get(id)!, messages }));
    const views = await chat.messageViewsAcross(context, groups);
    return new Map(views.map(view => [view.id, view]));
  }

  // A removed root remains an empty placeholder for surviving replies (CHAT-012).
  function visibleRoot(member: StoredMember, root: StoredMessage, at: number) {
    return !root.thread && !root.notice && root.removedBy !== "expiry" && member.state === "active"
      && root.position >= readableFloor(member) && !isMessageExpired(root, at);
  }

  /** Provider I/O and lookahead can outlive a grant, edit or expiry. Recheck the small result set together. */
  async function stillReadable(context: ExecutionContext, original: ReadableByConv, matches: Match[]) {
    if (!matches.length) return [];
    // A view rendered before a workspace role change can contain fields the reader may no longer see.
    const reader = await chat.currentReader(context);
    if (!reader || reader.role !== context.role) return [];
    const ids = [...new Set(matches.map(({ message }) => message.conversation))];
    const messageIds = new Set(matches.map(({ message }) => message.id));
    for (const { reply } of matches) if (reply) messageIds.add(reply.id);
    for (const { view } of matches) if (view.quote?.state === "available") messageIds.add(view.quote.message);
    const [memberships, messages] = await Promise.all([
      chat.searchConversations(reader, ids),
      repository.messagesById(context.workspace, [...messageIds]),
    ]);
    const readable = new Map(memberships.map(entry => [entry.conversation.id, entry]));
    const rows = new Map(messages.map(row => [row.id, row]));
    const at = chat.now();
    const kept: Match[] = [];
    for (const match of matches) {
      const { message, view } = match;
      const row = rows.get(message.id);
      const current = readable.get(message.conversation);
      const before = original.get(message.conversation)!;
      if (!current || current.conversation.room !== before.conversation.room) continue;
      // A quote or thread summary rendered with an earlier history grant can include an older message.
      if (readableFloor(current.member) > readableFloor(before.member)) continue;
      if (!row || row.notice || row.conversation !== message.conversation || row.removedAt !== message.removedAt) continue;
      if (match.reply ? !visibleRoot(current.member, row, at) : !canReadMessage(current.member, row, at)) continue;
      if (row.eventId !== message.eventId || row.editEvent !== message.editEvent) continue;
      if (match.reply) {
        const reply = rows.get(match.reply.id);
        if (!reply || reply.thread !== row.id || reply.conversation !== row.conversation || reply.editEvent !== match.reply.editEvent
          || reply.eventId !== match.reply.eventId || !canReadMessage(current.member, reply, at)) continue;
      }
      if (view.quote?.state === "available") {
        const source = rows.get(view.quote.message);
        if (!source || source.conversation !== row.conversation || source.notice || !canReadMessage(current.member, source, at)) {
          kept.push({ ...match, view: { ...view, quote: { state: "unavailable" } } });
          continue;
        }
      }
      kept.push(match);
    }
    return kept;
  }

  return async function search(context: ExecutionContext, input: SearchInput): Promise<{ results: ChatMessage[]; cursor?: string }> {
    if (!input.groupBy && (input.resolution || input.followedOnly || input.unreadOnly)) {
      throw new WorkspaceError("invalid_input", "Group results by thread to filter threads.");
    }
    const term = (input.query ?? "").trim();
    if (!term && !input.type) throw new WorkspaceError("invalid_input", "Say what to search for, or choose a type to filter by.");
    if (input.type && !(searchMessageTypes as readonly string[]).includes(input.type)) {
      throw new WorkspaceError("invalid_input", `Unsupported search type: ${input.type}.`);
    }
    const limit = Math.min(Math.max(input.limit ?? 20, 1), 50);
    const attachmentQuery = input.type === "image" || input.type === "video" || input.type === "file";
    const entries = input.conversation ? [await chat.within(context, input.conversation)] : await chat.searchConversations(context);
    const readable: ReadableByConv = new Map();
    const rooms = new Map<string, string>();
    for (const { conversation, member } of entries) {
      if (conversation.kind === "ephemeral" || !conversation.room) continue;
      readable.set(conversation.id, { conversation, member });
      rooms.set(conversation.room, conversation.id);
    }
    if (!rooms.size) return { results: [] };
    const scope = scopeOf(context, input, term);
    const initial: CursorState = term ? { mode: "query", skip: 0 } : { mode: "type" };
    let state: CursorState | undefined = input.cursor ? open(scope, input.cursor) : initial;
    if (state.mode !== initial.mode) throw new WorkspaceError("invalid_input", "That continuation belongs to another search. Search again.");

    const roomIds = [...rooms.keys()];
    const conversationIds = [...readable.keys()];
    const floors = Object.fromEntries([...readable].map(([id, entry]) => [id, readableFloor(entry.member)]));
    async function load(from: CursorState): Promise<Page> {
      if (from.mode === "type") {
        const size = Math.min(Math.max((limit + 1) * 2, 20), 100);
        const rows = await repository.searchByType(context.workspace, { conversations: conversationIds, floors, type: input.type!,
          sender: input.sender, after: input.after, before: input.before, beforePosition: from.beforePosition, now: chat.now(), limit: size });
        const candidates = rows.map(message => ({ message, after: { mode: "type", beforePosition: message.position } as TypeCursorState }));
        return { candidates, next: rows.length === size ? candidates.at(-1)!.after : undefined };
      }

      const found = await provider.search(context.workspace, roomIds, term, from.next);
      const hits = found.hits.slice(from.skip);
      const eventIds = hits.map(hit => hit.eventId);
      const source = hits.every(hit => isBuiltinRoom(hit.room)) ? "builtin" : undefined;
      const rows = await repository.messagesByEvents(context.workspace, eventIds, source);
      const byEvent = new Map(rows.map(message => [message.editEvent ?? message.eventId, message]));
      const next: QueryCursorState | undefined = found.next ? { mode: "query", next: found.next, skip: 0 } : undefined;
      const candidates: Candidate[] = [];
      const pageEvents = new Set<string>();
      for (const [offset, hit] of found.hits.entries()) {
        const message = byEvent.get(hit.eventId);
        if (!message || message.conversation !== rooms.get(hit.room) || pageEvents.has(hit.eventId)) continue;
        pageEvents.add(hit.eventId);
        if (offset < from.skip) continue;
        const skip = offset + 1;
        candidates.push({ message, after: skip < found.hits.length ? { ...from, skip } : next });
      }
      return { candidates, next };
    }

    // Hydrate each visible root once per batch. A reply match links to the exact passage in that thread.
    async function grouped(batch: Candidate[], views: Map<string, ChatMessage>) {
      const ids = [...new Set(batch.map(({ message }) => message.thread).filter(Boolean))].filter(id => !views.has(id));
      const missing = ids.length ? await repository.messagesById(context.workspace, ids) : [];
      const roots = new Map([...batch.map(c => c.message), ...missing].map(m => [m.id, m]));
      const visible = missing.filter(root => {
        const room = readable.get(root.conversation);
        return room && visibleRoot(room.member, root, chat.now());
      });
      const rootViews = visible.length ? await hydrateBatch(context, readable, visible.map(message => ({ message }))) : new Map<string, ChatMessage>();
      return (candidate: Candidate, hit: ChatMessage): Match | undefined => {
        const id = hit.thread ?? hit.id;
        const root = roots.get(id);
        const view = rootViews.get(id) ?? views.get(id);
        if (!root || root.conversation !== hit.conversation || root.thread || !view?.replies?.replies || view.unavailable) return;
        if (input.resolution && Boolean(view.replies.resolved) !== (input.resolution === "resolved")) return;
        if (input.followedOnly && !view.replies.following || input.unreadOnly && !view.replies.unread) return;
        if (!hit.thread) return { ...candidate, view };
        return { message: root, after: candidate.after, reply: candidate.message, view: { ...view, threadMatch: { id: hit.id, text: hit.text, sender: hit.sender.id } } };
      };
    }

    let matches: Match[] = [];
    let pages = PAGES;
    const seen = new Set<string>();
    const matchedRoots = new Set<string>();
    for (let page = 0; state && page < pages; page++) {
      const { candidates, next } = await load(state);
      const at = chat.now();
      const eligible = candidates.filter(({ message }) => {
        const entry = readable.get(message.conversation);
        if (!entry || message.notice || !canReadMessage(entry.member, message, at) || seen.has(message.id)) return false;
        if (input.sender && input.sender !== message.sender) return false;
        if (input.after !== undefined && message.sentAt < input.after) return false;
        if (input.before !== undefined && message.sentAt >= input.before) return false;
        // Even before backfill, a live attachment match needs a file and text excludes files and voice.
        if (input.type === "text" && (message.voice || message.files.length)) return false;
        if (attachmentQuery && !message.files.length) return false;
        if (input.type && !storedMatchesType(message, input.type)) return false;
        seen.add(message.id);
        return true;
      });
      for (let offset = 0; offset < eligible.length;) {
        // Once the page fills, duplicate replies must not turn lookahead into one read per hit.
        const size = input.groupBy ? 50 : limit + 1 - matches.length;
        const window = eligible.slice(offset, offset + size);
        offset += window.length;
        const batch = input.groupBy ? window.filter(({ message }) => !matchedRoots.has(message.thread || message.id)) : window;
        if (!batch.length) continue;
        const views = await hydrateBatch(context, readable, batch);
        const group = input.groupBy === "thread" ? await grouped(batch, views) : undefined;
        for (const candidate of batch) {
          const view = views.get(candidate.message.id);
          if (!view || view.removed || view.unavailable || input.type && !viewMatchesType(view, input.type)) continue;
          const match = group ? group(candidate, view) : { ...candidate, view };
          if (!match || matchedRoots.has(match.message.id)) continue;
          if (group) matchedRoots.add(match.message.id);
          matches.push(match);
          // A full page gets the same bounded lookahead, continuing from this batch rather than fetching it again.
          if (matches.length === limit && pages === PAGES) pages = page + PAGES + 1;
        }
        if (matches.length > limit) {
          matches = await stillReadable(context, readable, matches);
          if (matches.length > limit) {
            const rest = matches[limit - 1].after!;
            return { results: matches.slice(0, limit).map(match => match.view), cursor: seal(scope, rest) };
          }
        }
      }
      state = next;
    }
    matches = await stillReadable(context, readable, matches);
    return { results: matches.map(match => match.view), ...(state && (input.groupBy || matches.length < limit) ? { cursor: seal(scope, state) } : {}) };
  };
}
