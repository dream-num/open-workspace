import { createHash, randomBytes } from "node:crypto";
import { routes } from "@open-workspace/core/api";
import type { ChatPlatformConnector, PlatformMention, PlatformRequest, PlatformSpeaker } from "@open-workspace/core/chat-platform";
import { platformLinkCapabilities as ops, platformLinkEvents } from "@open-workspace/core/chat-platform-installations";
import { WorkspaceError } from "@open-workspace/core/errors";
import { administers } from "@open-workspace/core/organization";
import type { Capability } from "@open-workspace/server-core/capabilities";
import type { ConfigurationService } from "@open-workspace/server-core/config/service";
import type { LocalizationService } from "@open-workspace/server-core/localization";
import { token } from "@open-workspace/server-core/module";
import type { ChatPlatformServices } from "./chat-platform-installations.ts";
import { platformLinkLifetime, type ChatPlatformRepository, type StoredInstallation } from "./chat-platform-repository.ts";
import english from "./messages.ts";
import chinese from "./messages.zh-CN.ts";

type PrivateRequest = Extract<PlatformRequest, { kind: "request" }>;
export type SendPrivate = (installation: StoredInstallation, request: PrivateRequest, requestId?: string) => Promise<void>;
export const CHAT_PRIVATE_SEND = token<SendPrivate>("identity.chat-private-send", "send a private chat request for an installation");

export const linkDigest = (value: string) => createHash("sha256").update(value).digest("hex");

export async function privateLinkRequest(store: ChatPlatformRepository, connector: ChatPlatformConnector, organization: string,
  mention: PlatformMention, origin: string, at: number, settings?: ConfigurationService, localization?: LocalizationService) {
  const secret = randomBytes(32).toString("base64url");
  const url = new URL(routes.platformLinkPage(secret), origin);
  const language = await localization?.defaultLanguage(organization);
  const catalog = language?.value === "zh-CN" ? chinese : english;
  const text = catalog["identity.platformLink.invitation"].replace("{url}", url.href);
  const request = connector.private({ conversation: mention.conversation, thread: mention.thread }, mention.speaker, text);
  if (request.kind === "unsupported") return;
  const minutes = await settings?.value<number>(platformLinkLifetime.key, { organization }) ?? platformLinkLifetime.default;
  if (!await store.issueLinkAddress(linkDigest(secret), { organization, speaker: mention.speaker, expiresAt: at + minutes * 60_000 })) {
    throw new Error("The chat link address could not be issued.");
  }
  return request;
}

export function linkCapabilities({ repository, events, now }: ChatPlatformServices): Capability[] {
  return [
    { definition: ops.list, run: (_input, as) => repository.links(as.workspace, as.actor.id) },
    { definition: ops.remove, run: ({ speaker }, as) => repository.atomically(async store => {
      const account = as.actor.id;
      const removed = await store.revokeLink(as.workspace, speaker as PlatformSpeaker, account, now());
      if (removed) await events.publish(as, platformLinkEvents.removed.type, { speaker, account });
      return { removed };
    }) },
    { definition: ops.adminList, run(_input, as) {
      if (!administers(as.role) && !as.scopes.includes("admin")) throw new WorkspaceError("forbidden", "Only organization administrators can list everyone's chat links.");
      return repository.links(as.workspace);
    } },
  ];
}
