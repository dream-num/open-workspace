import type { PlatformDelivery } from "@open-workspace/core/chat-platform";
import { dingtalkSign } from "./signature.ts";

export const clientId = "dingtestclient";
export const clientSecret = "test-client-secret";
export const robotCode = "dingtestrobot";
/** A value for each credential the connector declares, as an administrator enters them. */
export const testCredentials = { clientId, clientSecret, robotCode };
export const accessToken = "test-access-token";
export const now = 1_800_000_000_000;
export const corp = "dingtestcorp";
export const staffId = "test-staff";
export const conversationId = "cidTestConversation==";
export const chatbotUserId = "$:LWCP_v1:$test-robot";

/** A delivery as DingTalk posts it: the body, and its time in milliseconds signed with the client secret. */
export function signed(rawBody: string, timestamp = String(now), secret = clientSecret): PlatformDelivery {
  return { headers: { "content-type": "application/json; charset=utf-8", timestamp, sign: dingtalkSign(timestamp, secret) }, rawBody };
}

const base64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
/**
 * The same signature spelled another way: the last character before the padding with its two unused bits set to
 * `bits` (1 to 3). A Base64 decoder ignores those bits, so the spelling decodes to the same 32 bytes.
 */
export function respelled(sign: string, bits: 1 | 2 | 3): string {
  const last = base64.indexOf(sign[42]);
  return sign.slice(0, 42) + base64[(last & ~3) | bits] + "=";
}

/** A text message that mentions the robot in a group, with the fields DingTalk's page on receiving messages lists. */
export const mention = {
  conversationId, atUsers: [{ dingtalkId: chatbotUserId }], chatbotCorpId: corp, chatbotUserId, msgId: "msgtestmessage",
  senderNick: "Test Speaker", isAdmin: false, senderStaffId: staffId, sessionWebhookExpiredTime: now + 5_400_000, createAt: now - 123,
  senderCorpId: corp, conversationType: "2", senderId: "$:LWCP_v1:$test-speaker", conversationTitle: "Test group", isInAtList: true,
  sessionWebhook: "https://oapi.dingtalk.com/robot/sendBySession?session=test-session", text: { content: " hello" }, msgtype: "text", robotCode,
};

export const message = (changes: object = {}) => JSON.stringify({ ...mention, ...changes });
