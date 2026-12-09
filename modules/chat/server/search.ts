import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { searchMessageTypes, type ChatMessage, type SearchMessageType } from "@open-workspace/chat-contracts";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import { storedMatchesType, viewMatchesType } from "./classification.ts";
import { canReadMessage, readableFloor } from "./lifecycle.ts";
import type { ChatProvider } from "./provider.ts";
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

/** How many batches/provider pages one call reads at most, so a sparse result stays a bounded scan. */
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
  type ReadableByRoom = Map<string, ReadableEntry>;

  async function hydrateOne(context: ExecutionContext, entry: ReadableEntry, message: StoredMessage): Promise<ChatMessage | undefined> {
    const [view] = await chat.messageViews(context, entry.conversation, entry.member, [message]);
    return view;
  }

  /** Batch-hydrates messages grouped by conversation, preserving the caller's exact input order. */
  async function hydrateBatch(context: ExecutionContext, readable: ReadableByConv, messages: StoredMessage[]): Promise<Map<string, ChatMessage>> {
    const byConversation = new Map<string, StoredMessage[]>();
    for (const message of messages) {
      const list = byConversation.get(message.conversation) ?? [];
      list.push(message);
      byConversation.set(message.conversation, list);
    }
    const views = new Map<string, ChatMessage>();
    for (const [conversationId, batch] of byConversation) {
      const entry = readable.get(conversationId);
      if (!entry) continue;
      for (const view of await chat.messageViews(context, entry.conversation, entry.member, batch)) {
        views.set(view.id, view);
      }
    }
    return views;
  }

  /** Type-only scan reading indexed rows via `repository.searchByType` without touching provider full-text search. */
  async function scanByType(
    context: ExecutionContext,
    input: SearchInput & { type: SearchMessageType },
    readable: ReadableByConv,
    from: TypeCursorState,
    limit: number,
    at: number,
  ): Promise<{ kept: ChatMessage[]; rest?: TypeCursorState }> {
    const conversations = [...readable.keys()];
    const floors: Record<string, number> = {};
    for (const [id, { member }] of readable) floors[id] = readableFloor(member);
    let beforePosition = from.beforePosition;
    const kept: ChatMessage[] = [];
    const seen = new Set<string>();
    const batchSize = Math.min(Math.max(limit * 2, 20), 100);

    for (let page = 0; page < PAGES; page++) {
      const candidates = await repository.searchByType(context.workspace, {
        conversations,
        floors,
        type: input.type,
        ...(input.sender ? { sender: input.sender } : {}),
        ...(input.after !== undefined ? { after: input.after } : {}),
        ...(input.before !== undefined ? { before: input.before } : {}),
        ...(beforePosition !== undefined ? { beforePosition } : {}),
        now: at,
        limit: batchSize,
      });
      if (!candidates.length) return { kept, rest: undefined };
      const eligible = candidates.filter((message) => {
        const entry = readable.get(message.conversation);
        return Boolean(entry && !message.notice && canReadMessage(entry.member, message, at));
      });
      const hydrated = await hydrateBatch(context, readable, eligible);
      let lastExaminedPosition = beforePosition;
      for (const message of candidates) {
        lastExaminedPosition = message.position;
        if (seen.has(message.id)) continue;
        const view = hydrated.get(message.id);
        if (!view || !viewMatchesType(view, input.type)) continue;
        seen.add(message.id);
        kept.push(view);
        if (kept.length === limit) {
          return { kept, rest: { mode: "type", beforePosition: message.position } };
        }
      }
      if (candidates.length < batchSize) return { kept, rest: undefined };
      beforePosition = lastExaminedPosition;
    }
    return { kept, rest: beforePosition !== undefined ? { mode: "type", beforePosition } : undefined };
  }

  /** Keyword (or combined keyword + type) scan over `provider.search` candidates. */
  async function scanByQuery(
    context: ExecutionContext,
    input: SearchInput,
    term: string,
    rooms: ReadableByRoom,
    from: QueryCursorState,
    limit: number,
    at: number,
  ): Promise<{ kept: ChatMessage[]; rest?: QueryCursorState }> {
    let state = from;
    const kept: ChatMessage[] = [];
    const seen = new Set<string>();

    for (let page = 0; page < PAGES; page++) {
      const found = await provider.search(context.workspace, [...rooms.keys()], term, state.next);
      const hits = found.hits.slice(state.skip);
      const messages = await repository.messagesByEvents(context.workspace, hits.map((hit) => hit.eventId));
      let used = state.skip;
      for (const hit of hits) {
        used++;
        const message = messages.find((entry) => entry.eventId === hit.eventId || entry.editEvent === hit.eventId);
        const where = rooms.get(hit.room);
        // Only the text in effect, in a conversation the caller reads, within readable floor, not removed and not expired.
        if (!message || !where || message.conversation !== where.conversation.id || message.notice) continue;
        if ((message.editEvent ?? message.eventId) !== hit.eventId || !canReadMessage(where.member, message, at)) continue;
        if (input.sender && message.sender !== input.sender) continue;
        if (input.after !== undefined && message.sentAt < input.after) continue;
        if (input.before !== undefined && message.sentAt >= input.before) continue;
        if (seen.has(message.id)) continue;
        if (input.type && !storedMatchesType(message, input.type)) continue;
        const view = await hydrateOne(context, where, message);
        if (!view || view.removed || view.unavailable) continue;
        if (input.type && !viewMatchesType(view, input.type)) continue;
        seen.add(message.id);
        kept.push(view);
        if (kept.length === limit) break;
      }
      if (kept.length === limit) {
        const rest: QueryCursorState | undefined = used < found.hits.length
          ? { mode: "query", ...(state.next ? { next: state.next } : {}), skip: used }
          : found.next ? { mode: "query", next: found.next, skip: 0 } : undefined;
        return { kept, rest };
      }
      if (!found.next) return { kept, rest: undefined };
      state = { mode: "query", next: found.next, skip: 0 };
    }
    // The scan is bounded: what is left is read on the next call.
    return { kept, rest: state };
  }

  return async function search(context: ExecutionContext, input: SearchInput): Promise<{ results: ChatMessage[]; cursor?: string }> {
    const term = (input.query ?? "").trim();
    if (!term && !input.type) throw new WorkspaceError("invalid_input", "Say what to search for, or choose a type to filter by.");
    if (input.type && !(searchMessageTypes as readonly string[]).includes(input.type)) {
      throw new WorkspaceError("invalid_input", `Unsupported search type: ${input.type}.`);
    }
    const limit = Math.min(Math.max(input.limit ?? 20, 1), 50);
    const at = chat.now();
    // The conversations the caller reads now, excluding ephemeral conversations (CHAT-161).
    const readable: ReadableByConv = new Map();
    if (input.conversation) {
      const { conversation, member } = await chat.within(context, input.conversation);
      if (conversation.kind !== "ephemeral") readable.set(conversation.id, { conversation, member });
    } else {
      for (const view of await chat.conversations(context)) {
        if (view.kind === "ephemeral") continue;
        const { conversation, member } = await chat.within(context, view.id);
        if (conversation.kind !== "ephemeral") readable.set(conversation.id, { conversation, member });
      }
    }
    const rooms: ReadableByRoom = new Map(
      [...readable.values()]
        .filter(({ conversation }) => Boolean(conversation.room))
        .map((entry) => [entry.conversation.room!, entry]),
    );
    if (!rooms.size) return { results: [] };
    const scope = scopeOf(context, input, term);

    if (!term && input.type) {
      const start: TypeCursorState = input.cursor
        ? (() => {
          const opened = open(scope, input.cursor);
          if (opened.mode !== "type") throw new WorkspaceError("invalid_input", "That continuation belongs to another search. Search again.");
          return opened;
        })()
        : { mode: "type" };
      const { kept, rest } = await scanByType(context, { ...input, type: input.type }, readable, start, limit, at);
      let more = Boolean(rest);
      if (rest && kept.length === limit) {
        more = (await scanByType(context, { ...input, type: input.type }, readable, rest, 1, at)).kept.length > 0;
      }
      return { results: kept, ...(more && rest ? { cursor: seal(scope, rest) } : {}) };
    }

    const start: QueryCursorState = input.cursor
      ? (() => {
        const opened = open(scope, input.cursor);
        if (opened.mode !== "query") throw new WorkspaceError("invalid_input", "That continuation belongs to another search. Search again.");
        return opened;
      })()
      : { mode: "query", skip: 0 };
    const { kept, rest } = await scanByQuery(context, input, term, rooms, start, limit, at);
    let more = Boolean(rest);
    // A full page promises more only once another result the caller may see is found (decision 0039, item 3).
    if (rest && kept.length === limit) more = (await scanByQuery(context, input, term, rooms, rest, 1, at)).kept.length > 0;
    return { results: kept, ...(more && rest ? { cursor: seal(scope, rest) } : {}) };
  };
}
