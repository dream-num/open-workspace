import type { PlatformIgnoreReason, PlatformMention } from "@open-workspace/core/chat-platform";
import type { ChatInstallation } from "@open-workspace/core/chat-platform-installations";
import type { ConfigDefinition } from "@open-workspace/core/configuration";
import type { ConfigurationService } from "@open-workspace/server-core/config/service";
import { token } from "@open-workspace/server-core/module";

export interface StoredInstallation extends Omit<ChatInstallation, "signingSecretSet" | "botTokenSet"> {
  workspace: string;
  signingRef?: string;
  tokenRef?: string;
}

export interface StoredChatDelivery {
  installationId: string;
  deliveryId: string;
  receivedAt: number;
  outcome: "mention" | PlatformIgnoreReason;
  mention?: PlatformMention;
  state: "received" | "handed" | "refused";
}

export interface ChatPlatformRepository {
  installations(workspace: string): Promise<StoredInstallation[]>;
  installation(workspace: string, id: string): Promise<StoredInstallation | undefined>;
  destination(platform: string, installation: string): Promise<StoredInstallation | undefined>;
  create(row: StoredInstallation): Promise<boolean>;
  update(row: StoredInstallation): Promise<void>;
  remove(workspace: string, id: string): Promise<void>;
  claim(row: StoredChatDelivery): Promise<boolean>;
  delivery(installationId: string, deliveryId: string): Promise<StoredChatDelivery | undefined>;
  workspacesWithDeliveries(): Promise<string[]>;
  purge(workspace: string, before: number): Promise<void>;
  atomically<T>(change: (store: ChatPlatformRepository) => Promise<T>): Promise<T>;
}

export const CHAT_PLATFORM_REPOSITORY = token<ChatPlatformRepository>("identity.chat-platform-repository", "chat installations and their received deliveries");

export const chatDeliveryRetention = {
  key: "identity.chatDeliveryRetentionDays", version: 1, type: "integer", label: "Chat delivery retention in days",
  description: "How long to keep signed chat deliveries and their mention text for this organization.",
  default: 7, minimum: 1, scopes: ["organization"], effect: "live",
} satisfies ConfigDefinition;

export async function purgeChatDeliveries(store: ChatPlatformRepository, settings: ConfigurationService, now: number) {
  for (const organization of await store.workspacesWithDeliveries()) {
    const days = await settings.value<number>(chatDeliveryRetention.key, { organization }) ?? chatDeliveryRetention.default;
    await store.purge(organization, now - days * 86_400_000);
  }
}
