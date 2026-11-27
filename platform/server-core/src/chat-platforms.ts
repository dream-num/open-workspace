import type { ChatPlatformConnector, PlatformDelivery, PlatformSupport } from "@open-workspace/core/chat-platform";
import type { ChatConversations, ChatWebhook } from "@open-workspace/core/chat-platform-targets";
import { token } from "./module.ts";

export interface ChatPlatform {
  platform: string;
  supports: Readonly<PlatformSupport>;
  /** Without a bot user id the connector can generate a manifest and read setup challenges. */
  connect(botUserId?: string): ChatPlatformConnector;
  /** After verification, identifies the destination of an event, even one the connector ignored. */
  installation(delivery: PlatformDelivery): string | undefined;
  /** Where its app reaches conversations an administrator adds as targets (BRG-002): a pasted link and, where the app may, names. */
  conversations?: ChatConversations;
}

export function chatPlatforms() {
  const entries = new Map<string, ChatPlatform>();
  // Incoming webhooks post to one conversation without an app (BRG-001), so a platform may have one without an installation.
  const webhooks = new Map<string, ChatWebhook>();
  return {
    registerWebhook(webhook: ChatWebhook) {
      if (webhooks.has(webhook.platform)) throw new Error(`The webhook of ${webhook.platform} is already registered.`);
      webhooks.set(webhook.platform, webhook);
    },
    webhook: (platform: string) => webhooks.get(platform),
    webhooks: () => [...webhooks.values()],
    register(entry: ChatPlatform) {
      if (entries.has(entry.platform)) throw new Error(`Chat platform ${entry.platform} is already registered.`);
      entries.set(entry.platform, entry);
    },
    get: (platform: string) => entries.get(platform),
    /** What an administrator chooses from: each platform, what it supports and the credentials its connector declares. */
    list: () => Array.from(entries.values(), ({ platform, supports, connect }) => {
      const { credentials, installationFrom } = connect();
      return { platform, supports, credentials: credentials.map(({ id, secret }) => ({ id, secret })), ...(installationFrom === undefined ? {} : { installationFrom }) };
    }),
  };
}
export const CHAT_PLATFORMS = token<ReturnType<typeof chatPlatforms>>("workspace.chat-platforms", "registered chat platform connectors");
