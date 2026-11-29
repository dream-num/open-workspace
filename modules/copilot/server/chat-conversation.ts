import type { CatalogEntry } from "@open-workspace/core/capability";
import { WorkspaceError } from "@open-workspace/core/errors";
import { selectedConversationSummary } from "./conversation-summary.ts";
import type { ChatAction, ResolvedContext } from "@open-workspace/copilot-contracts";

/** Chat lists the readable root first, then its replies in conversation order. */
export function chatText(result: unknown) {
  if (!result || typeof result !== "object" || !("messages" in result) || !Array.isArray(result.messages)) {
    throw new WorkspaceError("invalid_input", "The selected Chat conversation could not be read.");
  }
  if (("older" in result && result.older) || ("newer" in result && result.newer)) {
    throw new WorkspaceError("invalid_input", "The selected conversation has more messages. Open a shorter thread to summarize it in full.");
  }
  const timeline = "root" in result ? [result.root, ...result.messages] : result.messages;
  const messages = timeline.flatMap((message: unknown) => {
    if (!message || typeof message !== "object" || ("unavailable" in message && message.unavailable)) {
      throw new WorkspaceError("invalid_input", "A message in this Chat conversation is unavailable.");
    }
    if (("removed" in message && message.removed) || ("notice" in message && message.notice)) return [];
    if (!("text" in message) || typeof message.text !== "string" || !("sender" in message) ||
        !message.sender || typeof message.sender !== "object" || !("name" in message.sender) || typeof message.sender.name !== "string") {
      throw new WorkspaceError("invalid_input", "A message in this Chat conversation is unreadable.");
    }
    return message.text.trim() ? [{ from: message.sender.name, text: message.text }] : [];
  });
  if (!messages.length) throw new WorkspaceError("invalid_input", "There are no readable text messages in this Chat conversation.");
  return { subject: "", messages };
}

/** Both shortcuts only read the selected timeline. The browser owns the person's unsent draft. */
export function chatConversation(action: ChatAction, context?: ResolvedContext) {
  const [source] = context?.contentRefs ?? [];
  const conversation = source?.resource.id;
  const thread = source?.input.thread;
  const unread = action === "summarizeUnreadChat";
  const provider = unread ? "chat.unread" : "chat.conversation";
  if (context?.moduleId !== "chat" || context.providerId !== provider || context.contentRefs.length !== 1 ||
      context.resources.length !== 1 || source?.resource.type !== "chat.conversation" || source.capability !== "chat.message.list" ||
      !conversation || source.input.conversation !== conversation || (unread && (context.surfaceId !== "chat:home" || source.input.unreadOnly !== true || thread !== undefined)) || (thread !== undefined && (typeof thread !== "string" || !thread))) {
    throw new WorkspaceError("forbidden", "Open a readable Chat conversation before using this action.");
  }
  const summarize = action !== "draftChatReply";
  return {
    ...(summarize && { summary: selectedConversationSummary(chatText) }),
    allows(entry: CatalogEntry) { return entry.id === "chat.message.list"; },
    check(id: string, input: Record<string, unknown>) {
      if (id !== "chat.message.list" || input.conversation !== conversation || input.thread !== thread) {
        throw new WorkspaceError("forbidden", "Only the open Chat conversation or thread can be read for this action.");
      }
      if (unread) return { conversation, unreadOnly: true, forAssistant: true, limit: 200 };
      if (summarize) return { conversation, ...(thread && { thread }), limit: 200, forAssistant: true };
      return { ...input, forAssistant: true };
    },
  };
}
