import type { PlatformManifestOptions } from "@open-workspace/core/chat-platform";
import { feishuHosts, type FeishuPlatform } from "./hosts.ts";

/** What the bot needs and no more: mentions in groups, messages written to it, sending, replying and updating as the bot, and
 * reading the groups it is in, so that an administrator can add one as a target by its link or name (BRG-002). */
export const feishuScopes = ["im:message.group_at_msg:readonly", "im:message.p2p_msg:readonly", "im:message:send_as_bot", "im:chat:readonly"] as const;
export const feishuEvents = ["im.message.receive_v1"] as const;

/**
 * Feishu's developer console takes no file for a whole app, so this is what an administrator enters there, in the
 * console's own order, and under which name the console shows each credential the installation asks for (AGP-091).
 */
export function feishuManifest(platform: FeishuPlatform, { appName, requestUrl, privateChannelMessages }: PlatformManifestOptions, socketMode = false) {
  // The address is known once the App ID is entered. Until then the rest of the configuration still applies.
  const url = requestUrl === undefined ? undefined : URL.parse(requestUrl);
  if (requestUrl !== undefined && (!url || url.protocol !== "https:" || url.username || url.password || url.hash)) {
    throw new Error("The Feishu request address must be HTTPS and contain no credentials or fragment.");
  }
  return {
    console: feishuHosts[platform] + "/app",
    app: { type: "custom", name: appName, capabilities: ["bot"] },
    events: {
      ...(socketMode ? { delivery: "websocket" } : {
        delivery: "request_url", ...(requestUrl === undefined ? {} : { request_url: requestUrl }), encrypt_key: "required",
      }),
      subscribe: [...feishuEvents, ...(privateChannelMessages ? ["im.message.recalled_v1"] : [])].map(event => ({ event, as: "tenant" })),
    },
    scopes: { tenant: [...feishuScopes, ...(privateChannelMessages ? ["im:message.group_msg", "im:message:readonly"] : [])] },
    release: "required",
    credentials: { appId: "App ID", appSecret: "App Secret", ...(!socketMode && { verificationToken: "Verification Token", encryptKey: "Encrypt Key" }) },
  };
}
