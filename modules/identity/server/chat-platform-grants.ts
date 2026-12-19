import { platformAnswerLinksSchema, type PlatformAnswer, type PlatformMention, type PlatformSpeaker } from "@open-workspace/core/chat-platform";
import { platformMentionReply, type PlatformLinkGrant } from "@open-workspace/core/chat-platform-grants";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import { authorizationDetailType, type AuthorizationDetail } from "@open-workspace/core/grant";
import { AUTHORIZATION, type Placement } from "@open-workspace/server-core/authorization";
import { CHAT_PLATFORMS } from "@open-workspace/server-core/chat-platforms";
import type { RunningModule, ServerContext, Services } from "@open-workspace/server-core/module";
import { TASKS } from "@open-workspace/server-core/tasks";
import { TIME } from "@open-workspace/server-core/time";
import { grantTo } from "./apps.ts";
import { APPS_REPOSITORY } from "./apps-repository.ts";
import { holdsReply, replyDestination, replyItemParent, requireLiveReply } from "./chat-platform-deliveries.ts";
import { PLATFORM_GRANT_REPOSITORY } from "./chat-platform-grants-repository.ts";
import type { ChatPlatformServices } from "./chat-platform-installations.ts";
import { CHAT_PLATFORM_REPOSITORY, type ChatPlatformRepository, type StoredInstallation } from "./chat-platform-repository.ts";
import { platformAnswerRequest, queuePlatformRequest } from "./chat-platform-sender.ts";
import { approvedItems, grantOffers, recordGrants, revokeAppGrant } from "./grants.ts";

export const platformGrantServices = [APPS_REPOSITORY, PLATFORM_GRANT_REPOSITORY, AUTHORIZATION];
export const platformReplyCapability = "identity.platform.mention.reply";
const id = { type: "string", minLength: 1 };

export function registerPlatformGrants(server: ServerContext, services: Services, running: RunningModule) {
  const authorization = services.find(AUTHORIZATION), repository = services.find(CHAT_PLATFORM_REPOSITORY);
  const grants = services.find(PLATFORM_GRANT_REPOSITORY), platforms = services.find(CHAT_PLATFORMS), tasks = services.find(TASKS);
  if (!authorization || !repository || !grants || !platforms || !tasks) return;
  const clock = services.find(TIME);
  const now = clock ? () => Date.parse(clock.now()) : Date.now;
  authorization.register({ type: platformMentionReply.resource, async resolve(workspace, ids, as) {
    const placements = new Map<string, Placement>();
    const client = as.delegation?.client;
    if (!client || workspace !== as.workspace) return placements;
    // A verified delivery sits under its installation client. Admission checks the speaker before consuming a single use.
    const prefix = client + "/";
    await repository.atomically(async store => {
      for (const target of ids) {
        if (!target.startsWith(prefix)) continue;
        const verified = await replyDestination(store, grants, as, client, target.slice(prefix.length));
        if (verified) placements.set(target, { owner: verified.row.createdBy, parents: [replyItemParent(verified.item.id), client], boundary: { id: client, role: "commenter" } });
      }
    });
    return placements;
  } });
  running.capabilities = [...running.capabilities ?? [], {
    definition: { id: platformReplyCapability, module: "identity", version: 1, kind: "command", effect: "external", idempotent: false, openWorld: true,
      description: "Queue the installation bot's answer to a verified delivery under the original speaker's delegation. The stored mention determines the conversation and thread.",
      acts: [{ ...platformMentionReply, reaches: ["outside"] }], execution: "inline", channels: ["http", "mcp", "cli", "automation"],
      requires: { scopes: ["write"] }, input: { type: "object", additionalProperties: false, required: ["installationId", "deliveryId", "text"],
        properties: { installationId: id, deliveryId: id, text: id, links: platformAnswerLinksSchema } },
      output: { type: "object", required: ["task"], properties: { task: id } } },
    async resources({ installationId, deliveryId }, as) {
      await repository.atomically(store => requireLiveReply(store, grants, tasks, as, String(installationId), String(deliveryId), now()));
      return [{ resource: { workspace: as.workspace, type: platformMentionReply.resource, id: installationId + "/" + deliveryId }, action: "comment" }];
    },
    // The reply goes to the thread where its speaker mentioned the bot, which the stored mention fixes: it is that
    // person's own asking, and is not confirmed again (section 13.1 of the agent permissions, the owner's answer 21).
    async askedByItsPerson({ installationId, deliveryId }, as) {
      if (typeof installationId !== "string" || typeof deliveryId !== "string") return false;
      await repository.atomically(store => requireLiveReply(store, grants, tasks, as, installationId, deliveryId, now()));
      return true;
    },
    async run({ installationId, deliveryId, text, links }, as) {
      const local = String(installationId), delivery = String(deliveryId);
      return repository.atomically(async store => {
        const { row, mention } = await requireLiveReply(store, grants, tasks, as, local, delivery, now());
        const connector = platforms.get(row.platform)?.connect(row.botUserId);
        if (!connector) throw new WorkspaceError("unsupported", "The chat platform cannot answer this mention.");
        const request = platformAnswerRequest(connector, { conversation: mention.conversation, thread: mention.thread, directMessage: mention.directMessage,
          text: String(text), links: links as PlatformAnswer["links"] }, server.config.url);
        const task = await queuePlatformRequest(tasks, as, local, request, delivery);
        if (!("id" in task)) throw new WorkspaceError("unsupported", "The chat platform cannot answer this mention.");
        return { task: task.id };
      });
    },
  }];
}

function stores(chat: Pick<ChatPlatformServices, "apps" | "grants">) {
  if (!chat.apps || !chat.grants) throw new WorkspaceError("not_configured", "Platform consent requires the installation and app grant stores.");
  return { apps: chat.apps, grants: chat.grants };
}

/** The local installation id is also the id of its dedicated OAuth client. */
export async function provisionPlatformInstallationGrant(chat: ChatPlatformServices, installation: StoredInstallation) {
  const { apps } = stores(chat);
  await apps.putClient({ id: installation.id, name: installation.appName, redirectUris: [], createdAt: installation.createdAt });
}

export async function platformLinkOffer(chat: ChatPlatformServices, installation: StoredInstallation) {
  if (installation.state !== "active") return;
  const details: AuthorizationDetail[] = [{ type: authorizationDetailType, actions: [platformMentionReply.act],
    resource: { kind: platformMentionReply.resource, id: installation.id } }];
  const reader = await chat.configuration?.snapshot({ organization: installation.workspace });
  return { app: { id: installation.id, name: installation.appName }, items: await grantOffers(reader, installation.workspace, installation.id, details) };
}

export async function approvePlatformLink(chat: ChatPlatformServices, as: ExecutionContext, speaker: PlatformSpeaker,
  offer: NonNullable<Awaited<ReturnType<typeof platformLinkOffer>>>, selected: unknown, now: number) {
  const { apps, grants } = stores(chat);
  const items = approvedItems(offer.items, selected);
  if (!items.length) throw new WorkspaceError("invalid_input", "Select at least one grant item.");
  const grant = await grantTo(apps, as.actor.id, as.workspace, offer.app.id, ["read", "write"], now);
  const { delegation } = chat.identity;
  const principal = delegation && await grants.withTransactionReads(() => delegation(grant.id, { id: as.actor.id, name: as.actor.id }));
  if (!principal?.via || principal.workspace?.id !== as.workspace) throw new WorkspaceError("forbidden", "This app cannot act for this account in this organization.");
  const [reply] = await recordGrants(apps, chat.events, as, grant.id, items, now);
  await grants.bindLink(as.workspace, speaker, grant.id, reply);
}

export async function revokePlatformLinkGrants(chat: ChatPlatformServices, as: ExecutionContext, speaker: PlatformSpeaker, now: number) {
  const { apps, grants } = stores(chat);
  for (const id of new Set(await grants.unbindLink(as.workspace, speaker))) {
    const grant = await apps.grant(id);
    if (grant?.workspace === as.workspace && grant.userId === as.actor.id && grant.revokedAt === undefined) await revokeAppGrant(apps, chat.events, grant, now, as);
  }
}

/** Called in the claim transaction. Only the executing capability consumes a single-use item. */
export async function resolvePlatformMentionLink(chat: Pick<ChatPlatformServices, "apps" | "grants" | "identity">, store: ChatPlatformRepository, installation: StoredInstallation,
  mention: PlatformMention, now: number): Promise<(PlatformLinkGrant & { item: string }) | undefined> {
  const link = await currentMentionLink(chat, installation, mention.speaker, now, true);
  if (link) await store.useLink(installation.workspace, mention.speaker, now);
  return link;
}

/** Reading a saved Flow source must not record a new use of the outside account. */
export async function currentMentionLink(chat: Pick<ChatPlatformServices, "apps" | "grants" | "identity">, installation: StoredInstallation,
  speaker: PlatformSpeaker, now: number, inClaim = false): Promise<(PlatformLinkGrant & { item: string }) | undefined> {
  const { delegation } = chat.identity;
  if (!chat.grants || !chat.apps || installation.state !== "active" || !delegation) return;
  const { grants, apps } = stores(chat);
  const link = await grants.linkedGrant(installation.workspace, speaker, installation.id);
  if (!link) return;
  const items = await apps.grantItems(link.grant);
  const item = items.find(item => item.id === link.item && holdsReply(item, installation.id, now));
  if (!item) return;
  const resolve = () => delegation(link.grant, { id: link.account, name: link.account });
  const principal = await (inClaim ? grants.withTransactionReads(resolve) : resolve());
  if (principal?.workspace?.id === installation.workspace && principal.via?.client === installation.id) {
    return { account: link.account, delegation: principal.via, item: item.id };
  }
}
