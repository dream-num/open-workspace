import { CHAT_PLATFORMS } from "@open-workspace/server-core/chat-platforms";
import type { ServerModule } from "@open-workspace/server-core/module";
import { chatWebhooks as webhooks } from "./webhooks.ts";

/** Registers each platform's incoming webhook, which needs no app installed: identity keeps the targets made from them. */
export const chatWebhooks: ServerModule = {
  manifest: { id: "chatwebhooks", version: "0.1.0", platform: 1, requires: [CHAT_PLATFORMS] },
  start(_context, services) {
    const platforms = services.get(CHAT_PLATFORMS);
    for (const webhook of webhooks) platforms.registerWebhook(webhook);
    return {};
  },
};
