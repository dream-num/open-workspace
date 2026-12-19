import { createHash, randomBytes } from "node:crypto";
import { routes } from "@open-workspace/core/api";
import type { ChatPlatformConnector, PlatformMention, PlatformRequest, PlatformSent, PlatformSpeaker } from "@open-workspace/core/chat-platform";
import { platformLinkCapabilities as ops, platformLinkEvents } from "@open-workspace/core/chat-platform-installations";
import { WorkspaceError } from "@open-workspace/core/errors";
import { administers } from "@open-workspace/core/organization";
import type { Capability } from "@open-workspace/server-core/capabilities";
import type { ConfigurationService } from "@open-workspace/server-core/config/service";
import type { LocalizationService } from "@open-workspace/server-core/localization";
import { token } from "@open-workspace/server-core/module";
import type { ChatPlatformServices } from "./chat-platform-installations.ts";
import { revokePlatformLinkGrants } from "./chat-platform-grants.ts";
import type { PlatformGrantRepository } from "./chat-platform-grants-repository.ts";
import { platformLinkLifetime, type ChatPlatformRepository, type StoredInstallation } from "./chat-platform-repository.ts";
import english from "./messages.ts";
import chinese from "./messages.zh-CN.ts";

export type PrivateRequest = Extract<PlatformRequest, { kind: "request" }>;
/** Sends at once, outside the queue, and answers what the platform said. */
export type SendPrivate = (installation: StoredInstallation, request: PrivateRequest, requestId?: string) => Promise<PlatformSent | void>;
export const CHAT_PRIVATE_SEND = token<SendPrivate>("identity.chat-private-send", "send a private chat request for an installation");

export const linkDigest = (value: string) => createHash("sha256").update(value).digest("hex");

export async function privateLinkRequest(store: ChatPlatformRepository, grants: PlatformGrantRepository, connector: ChatPlatformConnector, installation: StoredInstallation,
  mention: PlatformMention, origin: string, at: number, settings?: ConfigurationService, localization?: LocalizationService) {
  const organization = installation.workspace;
  const secret = randomBytes(32).toString("base64url");
  const url = new URL(routes.platformLinkPage(secret), origin);
  const language = await localization?.defaultLanguage(organization);
  const catalog = language?.value === "zh-CN" ? chinese : english;
  const text = catalog["identity.platformLink.invitation"].replace("{url}", url.href);
  const target = { conversation: mention.conversation, thread: mention.thread, directMessage: mention.directMessage, actionUrl: url.href };
  const request = connector.private(target, mention.speaker, text);
  if (request.kind === "unsupported") return;
  const minutes = await settings?.value<number>(platformLinkLifetime.key, { organization }) ?? platformLinkLifetime.default;
  const hash = linkDigest(secret);
  if (!await store.issueLinkAddress(hash, { organization, speaker: mention.speaker, expiresAt: at + minutes * 60_000 })) {
    throw new Error("The chat link address could not be issued.");
  }
  await grants.bindAddress(hash, installation.id);
  // Where the platform will not let the bot write to the person alone, the thread is told what to do: no link in it.
  // What to do depends on the platform, so a platform's own words come first.
  const refused = (catalog as Record<string, string>)[`identity.platformLink.privateRefused.${connector.platform}`] ?? catalog["identity.platformLink.privateRefused"];
  return { request, notice: connector.answer({ ...target, text: refused }) };
}

export function linkCapabilities(chat: ChatPlatformServices): Capability[] {
  const { repository, events, now } = chat;
  return [
    { definition: ops.list, run: (_input, as) => repository.links(as.workspace, as.actor.id) },
    { definition: ops.remove, run: ({ speaker }, as) => repository.atomically(async store => {
      const account = as.actor.id;
      const at = now();
      const removed = await store.revokeLink(as.workspace, speaker as PlatformSpeaker, account, at);
      if (removed) {
        await revokePlatformLinkGrants(chat, as, speaker as PlatformSpeaker, at);
        await events.publish(as, platformLinkEvents.removed.type, { speaker, account });
      }
      return { removed };
    }) },
    { definition: ops.adminList, run(_input, as) {
      if (!administers(as.role) && !as.scopes.includes("admin")) throw new WorkspaceError("forbidden", "Only organization administrators can list everyone's chat links.");
      return repository.links(as.workspace);
    } },
  ];
}
