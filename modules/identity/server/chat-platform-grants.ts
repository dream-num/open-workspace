import type { PlatformMention } from "@open-workspace/core/chat-platform";
import type { PlatformLinkGrant } from "@open-workspace/core/chat-platform-grants";
import type { RunningModule, ServerContext, Services } from "@open-workspace/server-core/module";
import { PLATFORM_GRANT_REPOSITORY } from "./chat-platform-grants-repository.ts";
import { APPS_REPOSITORY } from "./apps-repository.ts";
import type { ChatPlatformServices } from "./chat-platform-installations.ts";
import type { ChatPlatformRepository, StoredInstallation } from "./chat-platform-repository.ts";

export const platformGrantServices = [APPS_REPOSITORY, PLATFORM_GRANT_REPOSITORY];
export function registerPlatformGrants(_context: ServerContext, _services: Services, _running: RunningModule) {}

/** Called after the unique installation insert, in the same transaction. */
export function provisionPlatformInstallationGrant(_chat: ChatPlatformServices, _installation: StoredInstallation): void {}

/** A fills in the live grant here, inside the receiver's claim transaction. */
export async function resolvePlatformMentionLink(_chat: ChatPlatformServices, store: ChatPlatformRepository, installation: StoredInstallation,
  mention: PlatformMention, now: number): Promise<{ account: string; delegation?: PlatformLinkGrant["delegation"] } | undefined> {
  const link = await store.useLink(installation.workspace, mention.speaker, now);
  return link && { account: link.account };
}
