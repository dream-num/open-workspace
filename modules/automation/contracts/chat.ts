import type { FlowDocument } from "./index.ts";

/** Conversation and sender are ordinary CloudEvents data filters. Text and mentions require an authorized message read. */
export const chatMessageCreated = "chat.message.created";

export interface ChatMessageFilter {
  contains?: string;
  mention?: string;
}

export function chatStarter(definition: FlowDocument) {
  const on = definition.schedule && "on" in definition.schedule ? definition.schedule.on?.one?.with : undefined;
  if (on?.type !== chatMessageCreated && on?.type !== "chat.forwardrule.message") return undefined;
  const data = on.data as { conversation?: unknown } | undefined;
  const settings = definition.document.metadata?.chatMessage;
  return { conversation: typeof data?.conversation === "string" ? data.conversation : undefined, settings };
}

export function validChatFilter(value: unknown): value is ChatMessageFilter {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  return Object.entries(value).every(([key, entry]) => (key === "contains" || key === "mention") &&
    typeof entry === "string" && entry.trim().length > 0);
}
