import type { ChatPlatformConnector } from "@open-workspace/core/chat-platform";
import { openFeishu } from "./encryption.ts";
import type { FeishuPlatform } from "./hosts.ts";
import { feishuManifest } from "./manifest.ts";
import { feishuDeliveryId, readFeishu } from "./receive.ts";
import { feishuAuthorized, feishuIdentified, feishuRequests, feishuSent } from "./requests.ts";
import { validFeishuDelivery } from "./signature.ts";

export { feishuHosts, type FeishuPlatform } from "./hosts.ts";

/** Feishu sends files. This connector does not build them yet. */
export const feishuSupport = { identify: true, privateReplies: true, threads: true, editAnswer: true, states: true, directMessages: true, files: false, links: true } as const;

/** `platform` chooses the service: `feishu` for open.feishu.cn, `lark` for open.larksuite.com. */
export function feishuConnector(botUserId?: string, platform: FeishuPlatform = "feishu"): ChatPlatformConnector {
  return {
    platform,
    supports: feishuSupport,
    verify: validFeishuDelivery,
    open: openFeishu,
    deliveryId: feishuDeliveryId,
    read: delivery => readFeishu(delivery, botUserId, platform),
    ...feishuRequests(platform),
    identified: feishuIdentified,
    authorized: feishuAuthorized,
    sent: feishuSent,
    manifest: options => feishuManifest(platform, options),
  };
}
