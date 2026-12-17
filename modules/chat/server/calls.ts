import { CONVERSATION, type CallEnd, type CallNotice } from "@open-workspace/chat-contracts";
import type { CallOrigin, CallView } from "@open-workspace/core/call";
import type { Availability } from "@open-workspace/core/capability";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import type { Calls } from "@open-workspace/server-core/calls";
import type { Events } from "@open-workspace/server-core/events";
import { systemContext } from "./projection.ts";
import type { ChatRepository, StoredConversation } from "./repository.ts";
import { admitsGuests } from "./rules.ts";
import type { Chat } from "./service.ts";

/*
 * Calls from a conversation (R2; docs/requirements-rtc-meet.md, RTC-007, RTC-008, RTC-014, RTC-022, RTC-025). The RTC
 * module runs the call; Chat says who may join it, by the conversation's members as they are at that moment, starts
 * it for a member, and shows it in the timeline as a card. The card is a projection of the call's state kept with
 * its message: an event read twice changes nothing.
 */

/**
 * How many people a call from a conversation rings at most. Past it the call starts without ringing and the card
 * offers to join, as a meeting posted in a space does. 15 is what Meet's own calls ring at most (meet.call.start).
 */
export const RING_LIMIT = 15;

const origin = (conversation: string): CallOrigin => ({ type: CONVERSATION, id: conversation });
/** The message that carries a call's card: one per call, so that a second start or event finds the first. */
export const callCard = (call: string) => `call-${call}`;

export interface ChatCalls {
  start(context: ExecutionContext, conversation: string, huddle?: boolean): Promise<{ call: CallView; message: string }>;
  /** Whether calls can be started for the context's organization now: `not_enabled` where it turned them off (R8). */
  available(context: ExecutionContext): Promise<Availability>;
}

export function chatCalls(deps: {
  chat: Pick<Chat, "within">; repository: ChatRepository; calls: Calls; guestsAllowed(workspace: string): Promise<boolean | undefined>; events?: Events; now?: () => number;
}): ChatCalls {
  const { chat, repository, calls, events } = deps;
  const now = deps.now ?? Date.now;

  calls.origin({
    type: CONVERSATION,
    async admit(context, which, call) {
      const refuse = { outcome: "deny" as const, role: "participant" as const, reason: "Only the conversation's members join its calls.", source: "conversation.member" };
      // RTC asks inside its own transaction, where Chat's store answers `conversation` and `memberships` only.
      const conversation = await repository.conversation(context.workspace, which.id);
      if (!conversation || conversation.deletedAt || conversation.kind === "ephemeral") return refuse;
      const member = (await repository.memberships(context.workspace, context.actor.id)).find((entry) => entry.conversation === which.id && entry.state === "active");
      if (!member) return refuse;
      const guest = context.role === "guest";
      if (guest && (!admitsGuests(conversation) || !(await deps.guestsAllowed(context.workspace)))) return refuse;
      // Being in the conversation makes nobody a host: whoever started the call hosts it (RTC-022).
      return { outcome: "admit", role: context.actor.id === call.createdBy ? "host" : guest ? "guest" : "participant", reason: "A member of the conversation", source: "conversation.member" };
    },
    async title(workspace, which) { return (await repository.conversation(workspace, which.id))?.name || undefined; },
  });

  /** Brings a card in line with what is known of its call. Answers whether it changed. */
  async function project(workspace: string, call: string, known: { startedAt?: number; endedAt?: number; reason?: CallEnd }, cause?: string) {
    await repository.atomically(workspace, async (store) => {
      const message = await store.message(workspace, callCard(call));
      const notice = message?.notice;
      // A call that did not start from a conversation has no card.
      if (!message || notice?.kind !== "call") return;
      const next: CallNotice = { ...notice };
      if (known.startedAt !== undefined && next.startedAt === undefined && next.endedAt === undefined) next.startedAt = known.startedAt;
      if (known.endedAt !== undefined && next.endedAt === undefined) {
        next.endedAt = known.endedAt;
        if (known.reason) next.reason = known.reason;
      }
      if (next.startedAt === notice.startedAt && next.endedAt === notice.endedAt) return;
      await store.putMessage({ ...message, notice: next });
      // A delayed end event from an earlier room must not erase a new huddle.
      if (next.mode === "huddle" && next.endedAt !== undefined && (await store.conversation(workspace, message.conversation))?.huddle === call) {
        await store.setHuddle(workspace, message.conversation, null);
      }
      await events?.publish(systemContext(workspace, cause), "chat.call.changed",
        { conversation: message.conversation, message: message.id, call, state: next.endedAt !== undefined ? "ended" : "active" }, { subject: message.conversation });
    });
  }

  async function post(context: ExecutionContext, conversation: StoredConversation, call: CallView) {
    const id = callCard(call.id);
    await repository.atomically(context.workspace, async (store) => {
      if (await store.message(context.workspace, id)) return;
      const position = await store.nextPosition(context.workspace);
      const mode = call.mode === "meeting" ? "huddle" : call.mode === "direct" ? "direct" : "group";
      if (mode === "huddle") await store.setHuddle(context.workspace, conversation.id, call.id);
      await store.putMessage({
        workspace: context.workspace, conversation: conversation.id, id, eventId: `notice:${id}`, position, thread: "", sender: context.actor.id, sentAt: call.createdAt,
        mentions: [], everyone: false, files: [], notice: { kind: "call", by: call.createdBy, call: call.id, mode },
      });
      await events?.publish(context, "chat.message.created", { conversation: conversation.id, message: id, thread: null, sender: context.actor.id }, { subject: conversation.id });
    });
    // Someone may have answered or declined before the card was written: the events for that found no card then.
    const [latest] = await calls.history(context.workspace, origin(conversation.id), 1);
    if (latest?.id === call.id) await project(context.workspace, call.id, { ...(latest.startedAt !== undefined ? { startedAt: latest.startedAt } : {}), ...(latest.endedAt !== undefined ? { endedAt: latest.endedAt } : {}) });
  }

  events?.subscribe({
    name: "chat.calls", types: ["rtc.call.active", "rtc.call.ended"],
    async handle(event) {
      const data = event.data as { call: string; startedAt?: number; endedAt?: number; reason?: CallEnd };
      await project(event.workspace, data.call, event.type === "rtc.call.active"
        ? { startedAt: data.startedAt ?? now() } : { endedAt: data.endedAt ?? now(), ...(data.reason ? { reason: data.reason } : {}) }, event.id);
    },
  });
  // Someone who is no longer in the conversation is no longer in its call, down to the media (RTC-025).
  events?.subscribe({
    name: "chat.calls.members", types: ["chat.member.removed", "chat.conversation.deleted"],
    async handle(event) {
      const { conversation } = event.data as { conversation: string };
      await calls.revisit(systemContext(event.workspace, event.id), origin(conversation));
    },
  });

  return {
    async start(context, id, huddle = false) {
      const { conversation } = await chat.within(context, id);
      if (conversation.kind === "ephemeral") {
        throw new WorkspaceError("forbidden", "Calls aren't available in ephemeral conversations.");
      }
      if (conversation.kind === "direct" && (await repository.members(context.workspace, id)).some(member => member.blockedPeer)) {
        throw new WorkspaceError("forbidden", "Direct messaging is unavailable.");
      }
      // One call at a time in a conversation: starting again answers the one that runs.
      const running = await calls.running(context.workspace, origin(conversation.id));
      if (running) return { call: running, message: callCard(running.id) };
      // A huddle opens without invitations. The ordinary empty-room grace covers an abandoned start.
      const direct = conversation.kind === "direct";
      let invitees: string[] = [];
      if (!huddle) {
        const others = (await repository.activeMemberIds(context.workspace, conversation.id)).filter(user => user !== context.actor.id);
        if (!others.length) throw new WorkspaceError("precondition_failed", "There is nobody else in this conversation to call.");
        if (direct || others.length <= RING_LIMIT) invitees = others;
      }
      const call = await calls.start(context, {
        origin: origin(conversation.id), mode: huddle ? "meeting" : direct ? "direct" : "group", invitees, openImmediately: huddle,
        ...(conversation.name ? { title: conversation.name } : {}),
      });
      await post(context, conversation, call);
      return { call, message: callCard(call.id) };
    },
    available: async (context) => await calls.available?.(context) ?? { state: "ready" },
  };
}
