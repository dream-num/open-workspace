import type { ChatMessage } from "@open-workspace/chat-contracts";
import type { PinnedAnchor } from "@open-workspace/core/anchors";
import { normalizeAnchorQuote } from "@open-workspace/core/knowledge";

/*
 * Canonical project communication anchor for Chat messages (BP91; Z.17 E.16, DEC-BP-116).
 */

const CHAT_MESSAGE_RESOURCE = ["chat", "message"].join(".");

export function buildChatMessageEvidenceTarget(input: {
  workspace: string;
  conversationId: string;
  message: Pick<ChatMessage, "id" | "text" | "thread" | "sentAt" | "edited">;
}): PinnedAnchor {
  const rawText = (input.message.text ?? "").trim();
  const quote = rawText ? normalizeAnchorQuote({ exact: rawText }) : undefined;
  const revision = String(input.message.edited ?? input.message.sentAt);
  return {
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
}
