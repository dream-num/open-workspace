import { createHash } from "node:crypto";
import { administrationLeftOut } from "@open-workspace/core/capability";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import { administers } from "@open-workspace/core/organization";
import type { Authorization, Placement } from "@open-workspace/server-core/authorization";
import type { Capability } from "@open-workspace/server-core/capabilities";
import type { AnnouncementDestination, ChatAnnouncements } from "@open-workspace/server-core/chat-posts";
import type { Memberships } from "@open-workspace/server-core/memberships";
import type { ServiceAccounts } from "@open-workspace/server-core/service-accounts";
import type { ChatProvider } from "./provider.ts";
import type { ChatRepository } from "./repository.ts";
import type { createChat } from "./service.ts";

const type = "chat.announcement";
const unavailable = () => new WorkspaceError("not_found", "This space is unavailable for this service account's announcements.");

export function organizationAnnouncements(options: {
  repository: ChatRepository; provider: ChatProvider; authorization?: Authorization; accounts?: ServiceAccounts; memberships?: Memberships;
  chat: Pick<ReturnType<typeof createChat>, "projectSent">; available(workspace: string): Promise<boolean>;
  withdrawn?(workspace: string, conversation: string, account: string): Promise<void>;
}) {
  const { repository, authorization, accounts, memberships } = options;
  authorization?.register({ type, async resolve(workspace, ids, context) {
    const placements = new Map<string, Placement>();
    for (const id of ids) {
      const space = await repository.conversation(workspace, id);
      if (space?.kind !== "space" || space.deletedAt) continue;
      if (context.actor.kind === "service") {
        // No room membership or history. Only a named grant on this distinct resource permits publication.
        placements.set(id, { owner: "", parents: [] });
      } else if (context.actor.kind === "person" && administers(context.role)) {
        const member = await repository.member(workspace, id, context.actor.id);
        if (member?.state === "active" && member.role === "manager") {
          placements.set(id, { owner: "", parents: [], boundary: { id, role: "manager" } });
        }
      }
    }
    return placements;
  } });
  const grant: Capability<{ conversation: string; account: string; enabled: boolean }> = {
    definition: { id: "chat.announcement.publisher", version: 1, module: "chat", kind: "command", execution: "inline", effect: "write", openWorld: false, idempotent: true,
      channels: ["http", "cli"], administrative: true, leftOut: administrationLeftOut, requires: { scopes: ["write"] }, acts: [{ act: "manage_access", resource: "chat.conversation", target: "conversation", reaches: ["people"] }],
      description: "An organization administrator who manages the space grants or withdraws a named service account's permission to publish reviewed announcements there. The grant gives no access to room history.",
      input: { type: "object", additionalProperties: false, required: ["conversation", "account", "enabled"], properties: { conversation: { type: "string", minLength: 1 }, account: { type: "string", minLength: 1 }, enabled: { type: "boolean" } } },
      output: { type: "object", required: ["enabled"], properties: { enabled: { type: "boolean" } } } },
    async run({ conversation, account, enabled }, context) {
      if (!authorization || !accounts) throw unavailable();
      const ref = { workspace: context.workspace, type, id: conversation };
      if (context.actor.kind !== "person" || !administers(context.role)) throw new WorkspaceError("forbidden", "An organization administrator who manages the space must change its publishers.");
      await authorization.check(context, ref, "manage_access");
      const holder = await accounts.of(account);
      if (!holder || holder.workspace !== context.workspace || (enabled && !holder.active)) throw unavailable();
      const subject = { kind: "user" as const, id: account };
      if (enabled) await authorization.grant(context, ref, subject, "editor");
      else {
        await authorization.revoke(context, ref, subject);
        // The space taken back from the organization's agent, it no longer acts there as the space's agent either.
        await options.withdrawn?.(context.workspace, conversation, account);
      }
      return { enabled };
    },
  };
  /**
   * Whether the organization's administrators gave this space to this service account: the grant above, held now by
   * an account of the organization that is not disabled. A space's manager may appoint the organization's agent only
   * where this holds (AGH-002, WSA-005).
   */
  async function given(workspace: string, conversation: string, account: string) {
    const holder = await accounts?.of(account);
    if (!authorization || !holder?.active || holder.workspace !== workspace) return false;
    const context: ExecutionContext = { workspace, actor: { id: holder.id, name: holder.name, kind: "service" }, scopes: ["read", "write"], channel: "automation", requestId: createHash("sha256").update(`${workspace}\u0000${conversation}\u0000${account}`).digest("hex") };
    return authorization.check(context, { workspace, type, id: conversation }, "edit").then(() => true, () => false);
  }
  const destination: ChatAnnouncements["destination"] = async (context, conversation) => {
    if (context.actor.kind !== "service" || !authorization || !memberships?.roles || !await options.available(context.workspace)) throw unavailable();
    await authorization.check(context, { workspace: context.workspace, type, id: conversation }, "edit");
    const account = await accounts?.of(context.actor.id);
    const space = await repository.conversation(context.workspace, conversation);
    if (!account?.active || account.workspace !== context.workspace || !account.scopes?.includes("write") || space?.kind !== "space" || space.deletedAt || !space.room || space.encrypted) throw unavailable();
    const members = (await repository.activeMemberIds(context.workspace, conversation)).sort();
    const roles = await memberships.roles(context.workspace, members);
    if (!members.length || members.some(id => !roles.has(id) || roles.get(id) === "guest")) throw unavailable();
    return { conversation, name: space.name, members, service: account.name };
  };
  const port: ChatAnnouncements = { available: options.available, destination, async goal(context, receipt) {
    const audience = await destination(context, receipt.conversation);
    if (!audience.members.includes(receipt.author) || !(await accounts?.of(context.actor.id))?.scopes?.includes("read")) return;
    const space = await repository.conversation(context.workspace, receipt.conversation);
    const source = await repository.message(context.workspace, receipt.message);
    if (!space?.room || !source || source.conversation !== space.id || source.sender !== receipt.author || source.app || source.removedAt || source.editEvent) return;
    const original = (await options.provider.read(context.workspace, space.room, [source.eventId])).get(source.eventId);
    if (original?.type !== "message" || original.room !== space.room || original.sender !== receipt.author) return;
    const message = original.message;
    if (!message.picked || message.app || message.voice || message.id !== source.id) return;
    const mentions = message.mentions.filter(({ ref }) => ref.kind === "organizationAgent");
    const match = mentions[0];
    if (mentions.length !== 1 || match.ref.id !== receipt.address || match.ref.resource.workspace !== context.workspace ||
      match.ref.resource.type !== "chat.conversation" || match.ref.resource.id !== space.id || match.ref.anchor?.kind !== "message" || match.ref.anchor.id !== source.id) return;
    return (message.text.slice(0, match.start) + message.text.slice(match.start + match.length)).trim() || undefined;
  }, async publish(context, approved: AnnouncementDestination, text, decision, authorizeSource) {
    const verify = async () => {
      await authorizeSource?.();
      const current = await destination(context, approved.conversation);
      if (current.service !== approved.service || current.name !== approved.name ||
          current.members.length !== approved.members.length || current.members.some((id, n) => id !== approved.members[n])) {
        throw new WorkspaceError("conflict", "The approved space, audience or service identity changed.");
      }
    };
    await verify();
    const space = await repository.conversation(context.workspace, approved.conversation);
    if (!space?.room) throw unavailable();
    const id = "announcement-" + createHash("sha256").update(decision.id).digest("hex");
    const message = { id, text, everyone: false, files: [], mentions: [], audience: approved.members,
      app: { connector: context.actor.id, name: approved.service, organizationAgent: true as const, requester: decision.by, task: context.taskId } };
    const sent = await options.provider.send(context.workspace, space.room, context.actor.id, message, id, verify);
    if (sent.message.id !== id || sent.message.app?.connector !== context.actor.id || sent.message.text !== text) throw new WorkspaceError("conflict", "An announcement already used this decision.");
    await options.chat.projectSent(context, space, sent);
    return id;
  } };
  return { grant, port, given };
}
