import { ownMentionCapabilities, ownMentionReceived } from "@open-workspace/core/chat-platform-installations";
import type { FlowDocument, FlowFinding } from "@open-workspace/automation-contracts";
import { chatStarter, isReactionEvent, ownMentionSource, validChatFilter } from "@open-workspace/automation-contracts/chat";
import type { ExecutionContext } from "@open-workspace/core/context";
import { isWorkspaceError, WorkspaceError } from "@open-workspace/core/errors";
import type { EventEnvelope } from "@open-workspace/core/event";
import type { CapabilityRegistry } from "@open-workspace/server-core/capabilities";
import type { Memberships } from "@open-workspace/server-core/memberships";

interface Message {
  text: string;
  sentAt: number;
  sender: { id: string; kind: string; platform?: string };
  mentions: { ref: { kind: string; id: string } }[];
  removed?: unknown;
  notice?: unknown;
  unavailable?: boolean;
}

const unavailable = (problem: unknown) => isWorkspaceError(problem) && ["not_found", "forbidden", "not_enabled", "unauthenticated"].includes(problem.code);

/** A reaction carries metadata only; Chat decides whether the run identity can still read its message. */
export async function readableReaction(registry: Pick<CapabilityRegistry, "execute">, context: ExecutionContext, event: EventEnvelope) {
  const data = event.data as { conversation?: string; message?: string };
  if (event.module !== "chat" || event.workspace !== context.workspace || !data.conversation || data.conversation !== event.subject || !data.message) return false;
  try {
    const message = await registry.execute("chat.message.get", { conversation: data.conversation, message: data.message, forAssistant: true }, { ...context, idempotencyKey: undefined }) as Message;
    if (message.unavailable) throw new WorkspaceError("unavailable", "Chat could not read the source message.");
    return !message.removed && !message.notice;
  } catch (error) {
    if (unavailable(error)) return false;
    throw error;
  }
}

export function chatMessageStarter(registry: Pick<CapabilityRegistry, "execute">, memberships?: Pick<Memberships, "of">) {
  async function room(context: ExecutionContext, conversation: string) {
    return await registry.execute("chat.conversation.get", { conversation }, context) as { encrypted?: boolean };
  }
  async function pairedSince(context: ExecutionContext, conversation: string, rule: string) {
    const { rules } = await registry.execute("chat.forwardrule.list", { conversation, rule, incomingOnly: true }, context) as
      { rules: { rule: { id: string }; incomingSince: number }[] };
    const pair = rules.find(row => row.rule.id === rule);
    return pair?.incomingSince;
  }
  return {
    async verify(context: ExecutionContext, definition: FlowDocument): Promise<FlowFinding[]> {
      const scheduled = definition.schedule && "on" in definition.schedule ? definition.schedule.on?.one?.with?.type : undefined;
      if (isReactionEvent(scheduled)) {
        const data = definition.schedule?.on?.one?.with.data as { conversation?: string } | undefined;
        if (!data?.conversation) return [];
        try {
          const room = await registry.execute("chat.conversation.get", { conversation: data.conversation }, context) as { encrypted?: boolean };
          if (!room.encrypted) return [];
        } catch (error) { if (!unavailable(error)) throw error; }
        return [{ severity: "error", code: "reaction_source", message: "The runner cannot read reactions in this conversation.", fix: "Choose a readable Chat conversation.", pointer: "/schedule/on/one/with/data/conversation" }];
      }
      if (scheduled === ownMentionReceived) {
        const selected = ownMentionSource(definition);
        if (selected) {
          try { await registry.execute(ownMentionCapabilities.get.id, { target: selected.target }, context); return []; }
          catch (problem) { if (!unavailable(problem)) throw problem; }
        }
        return [{ severity: "error", code: "mention_source", message: "Choose a named app conversation linked to your account.",
          fix: "Connect your own chat account and select an available source.", pointer: "/document/metadata/ownMention" }];
      }
      const source = chatStarter(definition);
      if (!source) return [];
      const finding = (code: string, message: string, fix: string, pointer = "/schedule/on/one/with/data/conversation"): FlowFinding[] =>
        [{ severity: "error", code, message, fix, pointer }];
      if (!source.conversation && source.settings === undefined && !source.channelPair) return [];
      if (!source.conversation || source.conversation.trim().startsWith("${"))
        return finding("chat_source", "Choose a fixed conversation before filtering its messages.", "Select a Chat conversation you can open.");
      if (source.settings !== undefined && !validChatFilter(source.settings))
        return finding("chat_filter", "The Chat message filter is invalid.", "Enter text to match or select an app mention.", "/document/metadata/chatMessage");
      if (source.channelPair && validChatFilter(source.settings) && source.settings.mention)
        return finding("chat_pair_mention", "Paired external messages do not carry native app mentions.", "Remove the app mention filter or choose a native Chat sender.", "/document/metadata/chatMessage/mention");
      try {
        if ((await room(context, source.conversation)).encrypted)
          return finding("chat_encrypted", "A flow cannot read an encrypted conversation.", "Choose a conversation whose messages Flows can read.");
        if (source.channelPair && await pairedSince(context, source.conversation, source.channelPair) === undefined)
          return finding("chat_pair", "This external channel is no longer paired to the conversation.", "Select an active paired external channel.", "/schedule/on/one/with/data/sender");
      } catch (problem) {
        if (!unavailable(problem)) throw problem;
        return finding("chat_unavailable", "The conversation is unavailable to this flow.", "Choose a conversation the account running the flow can open.");
      }
      return [];
    },
    async accepts(context: ExecutionContext, definition: FlowDocument, event: EventEnvelope): Promise<boolean> {
      if (event.type === ownMentionReceived) {
        const selected = ownMentionSource(definition);
        if (!selected || context.actor.kind !== "person" || event.actorid !== context.actor.id || event.subject !== context.actor.id) return false;
        const role = (await memberships?.of(context.actor.id))?.find(org => org.id === context.workspace)?.role;
        if (!role || role === "guest") return false;
        try {
          const result = await registry.execute(ownMentionCapabilities.match.id, { ...selected, event: event.id }, { ...context, role }) as { matched: boolean };
          return result.matched;
        } catch (problem) {
          if (unavailable(problem)) return false;
          throw problem;
        }
      }
      const source = chatStarter(definition);
      if (!source) return true;
      const data = event.data as { conversation?: string; message?: string };
      const filter = source.settings ?? {};
      if (!data.conversation || !data.message || !validChatFilter(filter) || source.channelPair && filter.mention) return false;
      if (source.conversation ? data.conversation !== source.conversation : source.settings !== undefined || source.channelPair) return false;
      const role = context.actor.kind === "service" ? "guest" : (await memberships?.of(context.actor.id))?.find(org => org.id === context.workspace)?.role;
      if (!role) return false;
      const reader = { ...context, role };
      try {
        if ((await room(reader, data.conversation)).encrypted) return false;
        const message = await registry.execute("chat.message.get", { conversation: data.conversation, message: data.message }, reader) as Message;
        if (message.removed || message.notice) return false;
        if (message.unavailable) throw new WorkspaceError("unavailable", "Chat has not returned the posted message yet.");
        if (source.channelPair) {
          const sender = "rule:" + source.channelPair;
          if (event.actorkind !== "service" || event.actorid !== sender || !data.message.startsWith("bridge-") ||
              message.sender.kind !== "app" || !message.sender.platform || message.sender.id !== sender) return false;
          const since = await pairedSince(reader, data.conversation, source.channelPair);
          if (since === undefined || message.sentAt <= since) return false;
        }
        if (filter.contains && !message.text.toLowerCase().includes(filter.contains.toLowerCase())) return false;
        return !filter.mention || message.mentions.some(({ ref }) => ref.kind === "connector" && ref.id === filter.mention);
      } catch (problem) {
        if (unavailable(problem)) return false;
        throw problem;
      }
    },
  };
}
