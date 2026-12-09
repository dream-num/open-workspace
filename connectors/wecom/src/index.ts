import type { ChatPlatformConnector } from "@open-workspace/core/chat-platform";
import { openWecom, validWecomDelivery } from "./crypto.ts";
import { wecomManifest } from "./manifest.ts";
import { readWecom, wecomDeliveryId } from "./receive.ts";
import { wecomAuthorized, wecomHost, wecomIdentified, wecomRequests, wecomSent } from "./requests.ts";

export { decryptWecom, decodeEncodingAesKey, encryptWecom, openWecom, validWecomDelivery, verifyWecomSignature, wecomSignature, wecomTimestampWindow } from "./crypto.ts";
export { directConversation, wecomDeliveryId, wecomInstallation } from "./receive.ts";
export { wecomHost } from "./requests.ts";
export { buildWecomStanceTemplateCard, parseWecomStanceAction } from "./stances.ts";

/**
 * WeCom's plain text app and appchat messages cannot be edited in place and do not thread replies.
 * Links and files are not sent in plain text (see DESIGN.md).
 */
export const wecomSupport = { identify: true, privateReplies: true, threads: false, editAnswer: false, states: true, directMessages: true, files: false, links: false } as const;

/** The five values WeCom's admin console issues for a self-built app with encrypted callbacks. CorpID is also the installation's id. */
export const wecomCredentials = [
  { id: "corpId", secret: false },
  { id: "agentId", secret: false },
  { id: "secret", secret: true },
  { id: "token", secret: true },
  { id: "encodingAesKey", secret: true },
] as const;

/** `botUserId` is the numeric AgentId confirmed by `cgi-bin/agent/get`, which every app message names. */
export function wecomConnector(botUserId?: string): ChatPlatformConnector {
  return {
    platform: "wecom",
    supports: wecomSupport,
    credentials: wecomCredentials,
    // The access_token is issued for CorpID and Secret, and cgi-bin/agent/get and cgi-bin/message/send name AgentId.
    sendsWith: ["corpId", "agentId", "secret"],
    // Every callback event is authenticated against CorpID (both as AES receiveId and <ToUserName>).
    installationFrom: "corpId",
    // WeCom signs the encrypted XML payload with SHA-1 over [token, timestamp, nonce, encrypt] and encrypts the
    // message body (including speaker and CorpID) with AES-256-CBC, so who spoke comes signed with the message.
    speakerSigned: true,
    // WeCom carries access_token in the URL query string rather than an Authorization header.
    bearerQueryParam: "access_token",
    // GET callback URL verification answers with the decrypted echostr as plain text.
    challengeMethod: "GET",
    challengeFormat: "text",
    origins: [wecomHost],
    exchangeOrigin: wecomHost,
    verify: validWecomDelivery,
    open: openWecom,
    deliveryId: wecomDeliveryId,
    read: delivery => readWecom(delivery, botUserId),
    ...wecomRequests(botUserId),
    identified: wecomIdentified,
    authorized: wecomAuthorized,
    sent: wecomSent,
    manifest: wecomManifest,
  };
}
