import type { ChatPlatformConnector } from "@open-workspace/core/chat-platform";
import { dingtalkManifest } from "./manifest.ts";
import { dingtalkDeliveryId, dingtalkTenant, readDingtalk } from "./receive.ts";
import { dingtalkAuthorized, dingtalkHost, dingtalkIdentified, dingtalkRequests, dingtalkSent } from "./requests.ts";
import { dingtalkSignatureId, validDingtalkDelivery } from "./signature.ts";

export { dingtalkHost } from "./requests.ts";
export { dingtalkInstallation, directConversation } from "./receive.ts";

/**
 * A robot's plain messages are not edited and reply to no message, so an answer and each state are messages of
 * their own. Links and files are not sent, see the design.
 */
export const dingtalkSupport = { identify: true, privateReplies: true, threads: false, editAnswer: false, states: true, directMessages: true, files: false, links: false } as const;

/** The three values the developer console shows for an internal app and its robot. The robot code is also the installation's id. */
export const dingtalkCredentials = [{ id: "clientId", secret: false }, { id: "clientSecret", secret: true }, { id: "robotCode", secret: false }] as const;

/** `botUserId` is the robot code identification gave, which every robot call names. */
export function dingtalkConnector(botUserId?: string): ChatPlatformConnector {
  return {
    platform: "dingtalk",
    supports: dingtalkSupport,
    credentials: dingtalkCredentials,
    // The access token is issued for the Client ID and Secret, and every call names the robot it sends as.
    sendsWith: ["clientId", "clientSecret", "robotCode"],
    // Every message names the robot it was sent to, and the developer console shows the same RobotCode.
    installationFrom: "robotCode",
    speakerSigned: true,
    bearerHeader: "x-acs-dingtalk-access-token",
    // The sender refuses a request to any other host before it adds the access token, and sends the secret only there.
    origins: [dingtalkHost],
    exchangeOrigin: dingtalkHost,
    verify: validDingtalkDelivery,
    signatureId: dingtalkSignatureId,
    tenant: dingtalkTenant,
    deliveryId: dingtalkDeliveryId,
    read: readDingtalk,
    ...dingtalkRequests(botUserId),
    identified: dingtalkIdentified,
    authorized: dingtalkAuthorized,
    sent: dingtalkSent,
    manifest: dingtalkManifest,
  };
}
