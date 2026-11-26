import type { PlatformIgnoreReason, PlatformMention } from "@open-workspace/core/chat-platform";
import type { ChatInstallation } from "@open-workspace/core/chat-platform-installations";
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
