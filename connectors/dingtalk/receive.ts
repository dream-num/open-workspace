import type { PlatformDelivery, PlatformEvent } from "@open-workspace/core/chat-platform";
import { id, parsed, record } from "./values.ts";

/**
 * A direct conversation with the robot has no id the robot's send call takes: DingTalk addresses it by the person's
 * userId. So its conversation is this prefix and that userId. A group's is DingTalk's `conversationId`, which is
 * Base64 and has no colon.
 */
export const directConversation = "user:";

function message(delivery: PlatformDelivery) {
  return typeof delivery?.rawBody === "string" ? parsed(delivery.rawBody) : undefined;
}

/** The robot the message was sent to, by the robot code the developer console shows. */
export function dingtalkInstallation(delivery: PlatformDelivery): string | undefined {
  const code = message(delivery)?.robotCode;
  return id(code) ? code : undefined;
}

/**
 * The organization the robot belongs to, `chatbotCorpId`. DingTalk's signature does not cover it, and a speaker's link
 * is found by it, so identity keeps the first one a verified post names and refuses a post that names another.
 */
export function dingtalkTenant(delivery: PlatformDelivery): string | undefined {
  const corp = message(delivery)?.chatbotCorpId;
  return id(corp) ? corp : undefined;
}

/** DingTalk names a message by its `msgId`, which a second sending of it repeats. */
export function dingtalkDeliveryId(delivery: PlatformDelivery): string | undefined {
  const value = message(delivery)?.msgId;
  return id(value) ? value : undefined;
}

export function readDingtalk(delivery: PlatformDelivery): PlatformEvent {
  const value = message(delivery);
  if (!value) return { kind: "ignored", reason: "unreadable" };
  const { robotCode, msgId, conversationType, conversationId, senderId, chatbotUserId, senderStaffId, senderCorpId, chatbotCorpId, createAt } = value;
  if (!id(robotCode) || !id(msgId) || (conversationType !== "1" && conversationType !== "2")) return { kind: "ignored", reason: "incomplete" };
  if (id(senderId) && senderId === chatbotUserId) return { kind: "ignored", reason: "from_a_bot" };
  // The robot belongs to one organization. A speaker of another, in a group shared across organizations, is outside it.
  if (!id(chatbotCorpId)) return { kind: "ignored", reason: "incomplete" };
  if (senderCorpId !== chatbotCorpId) return { kind: "ignored", reason: "outside_installation" };
  // In a group the robot is sent what mentions it; what it is sent without its mention is not for it.
  if (conversationType === "2" && value.isInAtList !== true) return { kind: "ignored", reason: "not_a_mention" };
  if (value.msgtype !== "text") return { kind: "ignored", reason: "not_a_mention" };
  const text = record(value.text) && typeof value.text.content === "string" ? value.text.content : undefined;
  if (text === undefined || !id(senderStaffId) || !id(conversationId) || typeof createAt !== "number" || !Number.isSafeInteger(createAt)) {
    return { kind: "ignored", reason: "incomplete" };
  }
  return { kind: "mention", mention: {
    installation: robotCode, speaker: { platform: "dingtalk", workspace: chatbotCorpId, user: senderStaffId },
    // DingTalk takes the robot's own mention out of the text, and leaves the space that followed it.
    text: text.trim(), conversation: conversationType === "1" ? directConversation + senderStaffId : conversationId, deliveryId: msgId, sentAt: createAt,
  } };
}
