import { chatPlatformEvents, ownMentionReceived } from "@open-workspace/core/chat-platform-installations";
import { FLOW_PERSONAL_EVENT_METADATA, type FlowDocument } from "./index.ts";

/** Conversation and sender are ordinary CloudEvents data filters. Text and mentions require an authorized message read. */
export const chatMessageCreated = "chat.message.created";
export const isReactionEvent = (type: unknown) => type === "chat.reaction.added" || type === "chat.reaction.removed";

export interface ChatMessageFilter {
  contains?: string;
  mention?: string;
}

export function chatStarter(definition: FlowDocument) {
  const on = definition.schedule && "on" in definition.schedule ? definition.schedule.on?.one?.with : undefined;
  if (on?.type !== chatMessageCreated && on?.type !== "chat.forwardrule.message") return undefined;
  const data = on.data as { conversation?: unknown; sender?: unknown } | undefined;
  const channelPair = on.type === chatMessageCreated && typeof data?.sender === "string" ? /^rule:([a-f0-9]{64})$/.exec(data.sender)?.[1] : undefined;
  const settings = definition.document.metadata?.chatMessage;
  return { conversation: typeof data?.conversation === "string" ? data.conversation : undefined, channelPair, settings };
}

export function validChatFilter(value: unknown): value is ChatMessageFilter {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  return Object.entries(value).every(([key, entry]) => (key === "contains" || key === "mention") &&
    typeof entry === "string" && entry.trim().length > 0);
}

/** The signed starter always needs personal consent, including documents created through the API. */
export function needsPersonalActivation(definition: FlowDocument) {
  const schedule = definition.schedule;
  return definition.document.metadata?.[FLOW_PERSONAL_EVENT_METADATA] === true ||
    Boolean(schedule && "on" in schedule && schedule.on?.one?.with?.type === ownMentionReceived);
}

/** Named personal sources require a fresh check of the signed receipt; general listeners cannot consume them. */
export const personalMentionEvent = (type: unknown) => type === ownMentionReceived || type === chatPlatformEvents.mention.type;
export function ownMentionSource(definition: FlowDocument): { target: string; contains?: string } | undefined {
  const filter = definition.document.metadata?.ownMention;
  if (!filter || typeof filter !== "object" || Array.isArray(filter)) return;
  const { target, contains } = filter as Record<string, unknown>;
  if (typeof target !== "string" || !target.trim() || Object.keys(filter).some(key => key !== "target" && key !== "contains")) return;
  if (contains !== undefined && (typeof contains !== "string" || !contains.trim() || contains.length > 512)) return;
  return { target, ...(typeof contains === "string" && { contains }) };
}
