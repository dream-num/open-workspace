import type { ChatMessage } from "@open-workspace/chat-contracts";
import type { DecisionEvidenceMenuTarget } from "@open-workspace/client-core/decision-evidence-menu";
import type { PinnedAnchor } from "@open-workspace/core/anchors";
import { normalizeAnchorQuote } from "@open-workspace/core/knowledge";

/*
 * Canonical "Use as evidence" target builder for Chat messages (BP91; Z.17 E.16, DEC-BP-116).
 */

const CHAT_MESSAGE_RESOURCE = ["chat", "message"].join(".");

export function buildChatMessageEvidenceTarget(input: {
  workspace: string;
  conversationId: string;
  conversationName?: string;
  message: Pick<ChatMessage, "id" | "text" | "thread" | "sentAt" | "edited">;
}): DecisionEvidenceMenuTarget {
  const rawText = (input.message.text ?? "").trim();
  const quote = rawText ? normalizeAnchorQuote({ exact: rawText }) : undefined;
  const revision = String(input.message.edited ?? input.message.sentAt);
  const anchor: PinnedAnchor = {
    resource: {
      workspace: input.workspace,
      type: CHAT_MESSAGE_RESOURCE,
      id: input.message.id,
    },
    anchor: {
      kind: "message",
      conversation: input.conversationId,
      ...(input.message.thread ? { thread: input.message.thread } : {}),
      ...(quote ? { quote } : {}),
    },
    ...(revision ? { revision } : {}),
  };

  return {
    anchor,
    ...(quote ? { quote, excerpt: quote.exact } : {}),
    ...(input.conversationName?.trim() ? { title: input.conversationName.trim() } : {}),
    sourceApp: "chat",
  };
}
