import type { ChatPlatformConnector } from "@open-workspace/core/chat-platform";
import { openFeishu } from "./encryption.ts";
import { feishuHosts, type FeishuPlatform } from "./hosts.ts";
import { feishuManifest } from "./manifest.ts";
import { feishuDeliveryId, feishuPrivateMessage, feishuTenant, readFeishu } from "./receive.ts";
import { feishuAuthorized, feishuIdentified, feishuRequests, feishuSent } from "./requests.ts";
import { validFeishuDelivery } from "./signature.ts";

export { feishuHosts, type FeishuPlatform } from "./hosts.ts";
export { buildFeishuStanceCard, parseFeishuStanceAction } from "./stances.ts";

/** Feishu sends files. This connector does not build them yet. */
export const feishuSupport = { identify: true, privateReplies: true, threads: true, editAnswer: true, states: true, directMessages: true, files: false, links: true } as const;

/** The four values the developer console issues for an app. The App ID is public and is also the installation's id. */
export const feishuCredentials = [
  { id: "appId", secret: false }, { id: "appSecret", secret: true }, { id: "verificationToken", secret: true }, { id: "encryptKey", secret: true },
] as const;

/** `platform` chooses the service: `feishu` for open.feishu.cn, `lark` for open.larksuite.com. */
export function feishuConnector(botUserId?: string, platform: FeishuPlatform = "feishu", socketMode = false): ChatPlatformConnector {
  return {
    platform,
    supports: feishuSupport,
    credentials: socketMode ? feishuCredentials.filter(({ id }) => id === "appId" || id === "appSecret") : feishuCredentials,
    // The tenant access token is issued for the app's id and secret.
    sendsWith: ["appId", "appSecret"],
    // Feishu authenticates the event through its encrypted callback or the app’s long connection.
    speakerSigned: true,
    // Every event names the app it was sent to, and the developer console shows the same App ID.
    installationFrom: "appId",
    // Feishu's host or Lark's: the sender refuses a request to any other before it adds the tenant access token,
    // and the exchange of the app's secret goes there too.
    origins: [feishuHosts[platform]],
    exchangeOrigin: feishuHosts[platform],
    verify: validFeishuDelivery,
    open: openFeishu,
    deliveryId: feishuDeliveryId,
    tenant: feishuTenant,
    privateMessage: delivery => feishuPrivateMessage(delivery, platform, botUserId),
    read: delivery => readFeishu(delivery, botUserId, platform),
    ...feishuRequests(platform),
    identified: feishuIdentified,
    authorized: feishuAuthorized,
    sent: feishuSent,
    manifest: options => feishuManifest(platform, options, socketMode),
  };
}
