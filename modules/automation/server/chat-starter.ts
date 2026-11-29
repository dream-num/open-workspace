import type { FlowDocument, FlowFinding } from "@open-workspace/automation-contracts";
import { chatStarter, validChatFilter } from "@open-workspace/automation-contracts/chat";
import type { ExecutionContext } from "@open-workspace/core/context";
import { isWorkspaceError, WorkspaceError } from "@open-workspace/core/errors";
import type { EventEnvelope } from "@open-workspace/core/event";
import type { CapabilityRegistry } from "@open-workspace/server-core/capabilities";
import type { Memberships } from "@open-workspace/server-core/memberships";

interface Message {
  text: string;
  mentions: { ref: { kind: string; id: string } }[];
  removed?: unknown;
  notice?: unknown;
  unavailable?: boolean;
}

export function chatMessageStarter(registry: Pick<CapabilityRegistry, "execute">, memberships?: Pick<Memberships, "of">) {
  const unavailable = (problem: unknown) => isWorkspaceError(problem) && ["not_found", "forbidden", "not_enabled", "unauthenticated"].includes(problem.code);
  async function room(context: ExecutionContext, conversation: string) {
    return await registry.execute("chat.conversation.get", { conversation }, context) as { encrypted?: boolean };
  }
  return {
    async verify(context: ExecutionContext, definition: FlowDocument): Promise<FlowFinding[]> {
      const source = chatStarter(definition);
      if (!source) return [];
      const finding = (code: string, message: string, fix: string, pointer = "/schedule/on/one/with/data/conversation"): FlowFinding[] =>
        [{ severity: "error", code, message, fix, pointer }];
      if (!source.conversation && source.settings === undefined) return [];
      if (!source.conversation || source.conversation.trim().startsWith("${"))
        return finding("chat_source", "Choose a fixed conversation before filtering its messages.", "Select a Chat conversation you can open.");
      if (source.settings !== undefined && !validChatFilter(source.settings))
        return finding("chat_filter", "The Chat message filter is invalid.", "Use fixed text or an app mention of up to 512 characters.", "/document/metadata/chatMessage");
      try {
        if ((await room(context, source.conversation)).encrypted)
          return finding("chat_encrypted", "A flow cannot read an encrypted conversation.", "Choose a conversation whose messages Flows can read.");
      } catch (problem) {
        if (!unavailable(problem)) throw problem;
        return finding("chat_unavailable", "The conversation is unavailable to this flow.", "Choose a conversation the account running the flow can open.");
      }
      return [];
    },
    async accepts(context: ExecutionContext, definition: FlowDocument, event: EventEnvelope): Promise<boolean> {
      const source = chatStarter(definition);
      if (!source) return true;
      const data = event.data as { conversation?: string; message?: string };
      const filter = source.settings ?? {};
      if (!data.conversation || !data.message || !validChatFilter(filter)) return false;
      if (source.conversation ? data.conversation !== source.conversation : source.settings !== undefined) return false;
      const role = context.actor.kind === "service" ? "guest" : (await memberships?.of(context.actor.id))?.find(org => org.id === context.workspace)?.role;
      if (!role) return false;
      const reader = { ...context, role };
      try {
        if ((await room(reader, data.conversation)).encrypted) return false;
        const message = await registry.execute("chat.message.get", { conversation: data.conversation, message: data.message }, reader) as Message;
        if (message.removed || message.notice) return false;
        if (message.unavailable) throw new WorkspaceError("unavailable", "Chat has not returned the posted message yet.");
        if (filter.contains && !message.text.toLowerCase().includes(filter.contains.toLowerCase())) return false;
        return !filter.mention || message.mentions.some(({ ref }) => ref.kind === "connector" && ref.id === filter.mention);
      } catch (problem) {
        if (unavailable(problem)) return false;
        throw problem;
      }
    },
  };
}
