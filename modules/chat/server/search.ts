import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { searchMessageTypes, type ChatMessage, type SearchMessageType } from "@open-workspace/chat-contracts";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import { storedMatchesType, viewMatchesType } from "./classification.ts";
import { canReadMessage, readableFloor } from "./lifecycle.ts";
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

export interface SearchInput {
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
  type Match = Candidate & { view: ChatMessage };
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

  /** Provider I/O and lookahead can outlive a grant, edit or expiry. Recheck the small result set together. */
  async function stillReadable(context: ExecutionContext, original: ReadableByConv, matches: Match[]) {
    if (!matches.length) return [];
    // A view rendered before a workspace role change can contain fields the reader may no longer see.
    const reader = await chat.currentReader(context);
    if (!reader || reader.role !== context.role) return [];
    const ids = [...new Set(matches.map(({ message }) => message.conversation))];
    const messageIds = new Set(matches.map(({ message }) => message.id));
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
      if (!row || row.notice || row.conversation !== message.conversation || !canReadMessage(current.member, row, at)) continue;
      if (row.eventId !== message.eventId || row.editEvent !== message.editEvent) continue;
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
    const term = (input.query ?? "").trim();
    if (!term && !input.type) throw new WorkspaceError("invalid_input", "Say what to search for, or choose a type to filter by.");
    if (input.type && !(searchMessageTypes as readonly string[]).includes(input.type)) {
      throw new WorkspaceError("invalid_input", `Unsupported search type: ${input.type}.`);
    }
    const limit = Math.min(Math.max(input.limit ?? 20, 1), 50);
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

    let matches: Match[] = [];
    let pages = PAGES;
    const seen = new Set<string>();
    for (let page = 0; state && page < pages; page++) {
      const { candidates, next } = await load(state);
      const at = chat.now();
      const eligible = candidates.filter(({ message }) => {
        const entry = readable.get(message.conversation);
        if (!entry || message.notice || !canReadMessage(entry.member, message, at) || seen.has(message.id)) return false;
        if (input.sender && input.sender !== message.sender) return false;
        if (input.after !== undefined && message.sentAt < input.after) return false;
        if (input.before !== undefined && message.sentAt >= input.before) return false;
        if (input.type && !storedMatchesType(message, input.type)) return false;
        seen.add(message.id);
        return true;
      });
      for (let offset = 0; offset < eligible.length;) {
        const batch = eligible.slice(offset, offset + limit + 1 - matches.length);
        offset += batch.length;
        const views = await hydrateBatch(context, readable, batch);
        for (const candidate of batch) {
          const view = views.get(candidate.message.id);
          if (!view || view.removed || view.unavailable || input.type && !viewMatchesType(view, input.type)) continue;
          matches.push({ ...candidate, view });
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
    return { results: matches.map(match => match.view), ...(state && matches.length < limit ? { cursor: seal(scope, state) } : {}) };
  };
}
