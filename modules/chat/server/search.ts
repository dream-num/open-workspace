import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type { ChatMessage } from "@open-workspace/chat-contracts";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import { canReadMessage } from "./lifecycle.ts";
import type { ChatProvider } from "./provider.ts";
import type { ChatRepository, StoredConversation, StoredMember, StoredMessage } from "./repository.ts";
import type { Chat } from "./service.ts";

/*
 * Search under the workspace's control (decision 0039, CHAT-070). The provider finds candidates in the rooms the caller
 * reads; the workspace keeps what the caller may see: a conversation they are in now, from the first message they were
 * given, not removed, the text in effect. The provider's count and cursor stay here: the answer is results and, when
 * there are more, a continuation bound to the caller, the query and its scope, checked again when it is used.
 */

export interface SearchInput { query: string; conversation?: string; sender?: string; after?: number; before?: number; cursor?: string; limit?: number }

/** How many of the provider's pages one call reads at most, so that a sparse result stays a bounded scan. */
const PAGES = 8;

export function chatSearch(chat: Chat, repository: ChatRepository, provider: ChatProvider) {
  // Continuations are signed with a key of this process: one does not outlive a restart, which only means searching again.
  const key = randomBytes(32);
  const scopeOf = (context: ExecutionContext, input: SearchInput) => createHash("sha256")
    .update(JSON.stringify([context.workspace, context.actor.id, input.query.trim().toLowerCase(), input.conversation ?? "", input.sender ?? "", input.after ?? "", input.before ?? ""]))
    .digest("base64url");
  const sign = (body: string) => createHmac("sha256", key).update(body).digest("base64url");
  function seal(scope: string, state: { next?: string; skip: number }) {
    const body = Buffer.from(JSON.stringify({ scope, ...state })).toString("base64url");
    return `${body}.${sign(body)}`;
  }
  function open(scope: string, cursor: string) {
    const [body, signature] = cursor.split(".");
    const expected = sign(body ?? "");
    if (!body || !signature || signature.length !== expected.length || !timingSafeEqual(Buffer.from(signature), Buffer.from(expected))) {
      throw new WorkspaceError("invalid_input", "That continuation is not valid. Search again.");
    }
    const state = JSON.parse(Buffer.from(body, "base64url").toString()) as { scope: string; next?: string; skip: number };
    if (state.scope !== scope) throw new WorkspaceError("invalid_input", "That continuation belongs to another search. Search again.");
    return state;
  }

  type State = { next?: string; skip: number };
  type Readable = Map<string, { conversation: StoredConversation; member: StoredMember }>;

  /** Reads the provider's candidates from `state` on, keeping what the caller may see, up to `limit`. */
  async function scan(context: ExecutionContext, input: SearchInput, rooms: Readable, from: State, limit: number) {
    let state = from;
    const at = chat.now();
    const kept: StoredMessage[] = [];
    for (let page = 0; page < PAGES; page++) {
      const found = await provider.search(context.workspace, [...rooms.keys()], input.query.trim(), state.next);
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
        if (kept.some((entry) => entry.id === message.id)) continue;
        kept.push(message);
        if (kept.length === limit) break;
      }
      if (kept.length === limit) {
        const rest: State | undefined = used < found.hits.length ? { ...(state.next ? { next: state.next } : {}), skip: used }
          : found.next ? { next: found.next, skip: 0 } : undefined;
        return { kept, rest };
      }
      if (!found.next) return { kept, rest: undefined };
      state = { next: found.next, skip: 0 };
    }
    // The scan is bounded: what is left is read on the next call.
    return { kept, rest: state };
  }

  return async function search(context: ExecutionContext, input: SearchInput): Promise<{ results: ChatMessage[]; cursor?: string }> {
    if (!input.query.trim()) throw new WorkspaceError("invalid_input", "Say what to search for.");
    const limit = Math.min(Math.max(input.limit ?? 20, 1), 50);
    // The conversations the caller reads now, each with the first message they were given.
    const readable = new Map<string, { conversation: StoredConversation; member: StoredMember }>();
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
    const rooms: Readable = new Map([...readable.values()].filter(({ conversation }) => conversation.room).map((entry) => [entry.conversation.room!, entry]));
    if (!rooms.size) return { results: [] };
    const scope = scopeOf(context, input);
    const { kept, rest } = await scan(context, input, rooms, input.cursor ? open(scope, input.cursor) : { skip: 0 }, limit);
    let more = Boolean(rest);
    // A full page promises more only once another result the caller may see is found (decision 0039, item 3).
    if (rest && kept.length === limit) more = (await scan(context, input, rooms, rest, 1)).kept.length > 0;
    const results: ChatMessage[] = [];
    for (const message of kept) {
      const { conversation, member } = readable.get(message.conversation)!;
      results.push(...await chat.messageViews(context, conversation, member, [message]));
    }
    return { results, ...(more && rest ? { cursor: seal(scope, rest) } : {}) };
  };
}
