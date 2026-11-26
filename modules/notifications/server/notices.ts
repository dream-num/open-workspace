import { randomUUID } from "node:crypto";
import type { CapabilityDefinition, JsonSchema } from "@open-workspace/core/capability";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import { noticeChannels, type NoticeAudience, type NoticeChannel, type NoticeRequest, type NoticeView, type NotificationUrgency } from "@open-workspace/core/notification";
import type { Capability, CapabilityRegistry } from "@open-workspace/server-core/capabilities";
import type { Events } from "@open-workspace/server-core/events";
import type { Memberships } from "@open-workspace/server-core/memberships";
import type { Tasks } from "@open-workspace/server-core/tasks";
import type { NotificationsRepository, StoredNotice } from "./repository.ts";
import type { NotificationsService } from "./service.ts";

/*
 * Administrators' notices (K3, the owner's decision of 2026-11-25): an administrator writes a notice once, in one
 * language, for everyone in the organization, a group or one person, and chooses where it shows: the bell, phones,
 * mailboxes. It is told to each person as any notification is, through the same rendering, so the words around the
 * administrator's (the organization's name, the app it comes from, the mail's footer) are in each reader's language,
 * and it is listed among their notifications. Told once per person, under the notice's key.
 *
 * The capability keeps the notice and queues `notifications.notice.send`, which runs as the administrator who sent it:
 * it finds the people through the directory's own capabilities, with what that administrator may see, and tells them
 * in batches. A retry tells nobody twice.
 */

export const NOTICE_QUEUE = "notifications.notices";
export const NOTICE_SEND = "notifications.notice.send";
/** The app notices are listed under, which each person can turn off like any other. */
export const NOTICE_APP = "notices";
/** How many people one transaction tells. */
const BATCH = 200;
const LIST_DEFAULT = 20;
const LIST_MOST = 100;

const all = { version: 1, module: "notifications", channels: ["http", "mcp", "cli", "automation"], execution: "inline" } as const;
const answer = (properties: Record<string, JsonSchema>, required: string[] = Object.keys(properties)): JsonSchema => ({ type: "object", required, properties });

const audienceSchema: JsonSchema = {
  type: "object", required: ["kind"], additionalProperties: false,
  description: "Who it is for: everyone in the organization (its members, not its guests), a group with the groups it holds, or one person.",
  properties: {
    kind: { type: "string", enum: ["organization", "group", "person"] },
    id: { type: "string", description: "The group, as organization.group.list gives it, or the person's user id. Not for organization." },
  },
};
const noticeSchema: JsonSchema = answer({
  id: { type: "string" },
  audience: answer({ kind: { type: "string", enum: ["organization", "group", "person"] }, id: { type: "string" }, name: { type: "string", description: "The group's or the person's name when it was sent." } }, ["kind"]),
  title: { type: "string" }, text: { type: "string" },
  channels: { type: "array", items: { type: "string", enum: [...noticeChannels] } }, urgency: { type: "string", enum: ["normal", "high"] },
  author: answer({ id: { type: "string" }, name: { type: "string" } }), createdAt: { type: "integer" },
  state: { type: "string", enum: ["sending", "sent", "failed"] }, recipients: { type: "integer", description: "How many people were told." },
  sentAt: { type: "integer" }, detail: { type: "string", description: "Why it failed." },
}, ["id", "audience", "title", "text", "channels", "urgency", "author", "createdAt", "state"]);

const definitions = {
  send: {
    ...all, id: "notifications.notice.send", kind: "command", effect: "external", idempotent: false, openWorld: true, requires: { scopes: ["write"] },
    acts: [{ act: "notify", resource: "notifications.notice", reaches: ["people", "outside"] }],
    description: "Sends a notice from the organization's administrators to everyone in the organization, a group or one person: in their notifications behind the bell, on their phones and by mail, as chosen. Written once in one language; each reader gets the words around it in theirs. Answers the notice, which notifications.notice.list shows as it is sent. For administrators.",
    input: {
      type: "object", required: ["audience", "title", "text", "channels"], additionalProperties: false,
      properties: {
        audience: audienceSchema,
        title: { type: "string", minLength: 1, maxLength: 200, description: "What the notice is about, in a line." },
        text: { type: "string", minLength: 1, maxLength: 5000, description: "The notice itself, as plain text." },
        channels: { type: "array", minItems: 1, uniqueItems: true, items: { type: "string", enum: [...noticeChannels] }, description: "bell: in the person's notifications; push: to their phones; mail: to their address, where the organization sends mail." },
        urgency: { type: "string", enum: ["normal", "high"], description: "high wakes phones, as a direct message does." },
      },
      examples: [{ audience: { kind: "organization" }, title: "Office closed on Friday", text: "The office is closed on Friday for maintenance. Please work from home.", channels: ["bell", "mail"] }],
    },
    output: noticeSchema,
  },
  list: {
    ...all, id: "notifications.notice.list", kind: "query", effect: "none", idempotent: true, openWorld: false, requires: { scopes: ["read"] },
    acts: [{ act: "read", resource: "notifications.notice" }],
    description: "Lists the notices the organization's administrators sent, newest first, with who each was for, where it showed, and how many people were told. Pass `next` as `before` to read on. For administrators.",
    input: {
      type: "object", additionalProperties: false,
      properties: { limit: { type: "integer", minimum: 1, maximum: LIST_MOST, description: "How many to answer with; 20 unless said." }, before: { type: "string", description: "A notice's id: answer the older ones." } },
    },
    output: answer({ notices: { type: "array", items: noticeSchema }, next: { type: "string" } }, ["notices"]),
  },
} satisfies Record<string, CapabilityDefinition>;

export interface NoticeOptions {
  service: NotificationsService;
  repository: NotificationsRepository;
  tasks: Tasks;
  events?: Events;
  memberships?: Memberships;
  /** The catalog, to read the directory as the administrator who sent the notice. Asked when needed. */
  registry?(): CapabilityRegistry | undefined;
  now?(): number;
}

const administers = (context: ExecutionContext) => context.role === "owner" || context.role === "admin" || context.scopes.includes("admin");
const viewOf = (notice: StoredNotice): NoticeView => {
  const { workspace: _workspace, ...rest } = notice;
  return rest;
};

interface Member { userId: string; role?: string; state?: string }
interface GroupMember { kind: "user" | "group"; id: string }

export function noticeCapabilities(options: NoticeOptions): Capability[] {
  const { service, repository, tasks, events } = options;
  const now = options.now ?? Date.now;
  const guard = (context: ExecutionContext) => {
    if (!administers(context)) throw new WorkspaceError("forbidden", "Only the organization's administrators send notices.");
  };

  /** Runs one of the directory's capabilities as the administrator: they read what they may see, and nothing more. */
  async function directory<T>(id: string, input: object, context: ExecutionContext): Promise<T> {
    const registry = options.registry?.();
    if (!registry) throw new WorkspaceError("not_configured", "This server has no directory to find the people a notice is for.");
    return await registry.execute(id, input, context) as T;
  }

  /** Who a notice is for, by user id: active people, a group with the groups it holds, once each. */
  async function people(audience: NoticeAudience, context: ExecutionContext): Promise<string[]> {
    if (audience.kind === "person") {
      const roles = options.memberships?.roles && await options.memberships.roles(context.workspace, [audience.id]);
      return !roles || roles.has(audience.id) ? [audience.id] : [];
    }
    const members = await directory<Member[]>("organization.member.list", {}, context);
    const active = new Map(members.filter((member) => (member.state ?? "active") === "active").map((member) => [member.userId, member.role]));
    if (audience.kind === "organization") return [...active].filter(([, role]) => role !== "guest").map(([id]) => id);
    const found = new Set<string>();
    const seen = new Set<string>();
    const walk = async (group: string) => {
      if (seen.has(group)) return;
      seen.add(group);
      for (const member of await directory<GroupMember[]>("organization.group.members", { id: group }, context)) {
        if (member.kind === "group") await walk(member.id);
        else if (active.has(member.id)) found.add(member.id);
      }
    };
    await walk(audience.id);
    return [...found];
  }

  /** The group's or the person's name, to say in the list of notices whom it was for. */
  async function named(audience: NoticeAudience, context: ExecutionContext): Promise<NoticeAudience & { name?: string }> {
    if (audience.kind === "organization") return audience;
    if (audience.kind === "person") {
      const roles = options.memberships?.roles && await options.memberships.roles(context.workspace, [audience.id]);
      if (roles && !roles.has(audience.id)) throw new WorkspaceError("not_found", "That person is not a member of this organization.", { detail: { fields: ["audience.id"] } });
      const person = (await options.memberships?.people(context.workspace, [audience.id]))?.[0];
      return { ...audience, ...(person ? { name: person.name } : {}) };
    }
    const groups = await directory<{ id: string; name: string }[]>("organization.group.list", {}, context);
    const group = groups.find((entry) => entry.id === audience.id);
    if (!group) throw new WorkspaceError("not_found", "This organization has no such group.", { detail: { fields: ["audience.id"] } });
    return { ...audience, name: group.name };
  }

  tasks.defineQueue({ name: NOTICE_QUEUE, concurrency: 2, timeoutMs: 10 * 60_000, maxWaiting: 100_000, maxWaitingPerOrganization: 1_000, organizationShare: 1 });
  tasks.define({
    kind: NOTICE_SEND, queue: NOTICE_QUEUE, maxAttempts: 5,
    description: "Tells everyone an administrator's notice is for, as they chose to be told, in batches.",
    async run(input: { notice: string }, run) {
      const { context } = run;
      const notice = await repository.notice(context.workspace, input.notice);
      if (!notice) return { skipped: "The notice is no longer kept." };
      if (notice.state !== "sending") return { skipped: "It was sent before." };
      try {
        const organization = await directory<{ name: string }>("organization.organization.get", {}, context).then((found) => found.name, () => context.workspace);
        const recipients = await people(notice.audience, context);
        // A retry finds everyone told before under the notice's key and tells them nothing: it counts on from where it was.
        let told = (run.checkpoint as { told?: number } | undefined)?.told ?? 0;
        for (let at = 0; at < recipients.length; at += BATCH) {
          const result = await service.notify(context, {
            recipients: recipients.slice(at, at + BATCH), includeActor: true, actor: notice.author.id, app: NOTICE_APP, category: "notice", key: `notice:${notice.id}`,
            urgency: notice.urgency, link: "/#/notifications",
            title: { id: "notifications.notice.title", params: { organization, title: notice.title } },
            body: { id: "notifications.notice.body", params: { text: notice.text } },
            ...(notice.channels.includes("mail") ? { mail: {} } : {}),
          }, { list: notice.channels.includes("bell"), push: notice.channels.includes("push") });
          told += result.told.length;
          await run.saveCheckpoint({ told });
        }
        const sent: StoredNotice = { ...notice, state: "sent", recipients: told, sentAt: now() };
        await repository.putNotice(sent);
        await events?.publish(context, "notifications.notice.sent", { notice: notice.id, recipients: sent.recipients });
        return { told };
      } catch (error) {
        if (error instanceof WorkspaceError && ["forbidden", "not_found", "not_configured"].includes(error.code)) {
          await repository.putNotice({ ...notice, state: "failed", detail: error.message });
        }
        throw error;
      }
    },
  });

  return [
    {
      definition: definitions.send,
      async run(input, context) {
        guard(context);
        const request = input as unknown as NoticeRequest;
        const title = request.title.trim();
        const text = request.text.trim();
        if (!title || !text) throw new WorkspaceError("invalid_input", "A notice needs a title and a text.", { detail: { fields: [!title ? "title" : "text"] } });
        if (request.audience.kind !== "organization" && !("id" in request.audience && request.audience.id)) {
          throw new WorkspaceError("invalid_input", "Name the group or the person the notice is for.", { detail: { fields: ["audience.id"] } });
        }
        const audience: NoticeAudience = request.audience.kind === "organization" ? { kind: "organization" } : { kind: request.audience.kind, id: request.audience.id };
        const notice: StoredNotice = {
          id: randomUUID(), workspace: context.workspace, author: { id: context.actor.id, name: context.actor.name }, audience: await named(audience, context),
          channels: noticeChannels.filter((channel): channel is NoticeChannel => request.channels.includes(channel)), title, text,
          urgency: (request.urgency ?? "normal") as NotificationUrgency, state: "sending", createdAt: now(),
        };
        await repository.atomically(async (store) => {
          await store.putNotice(notice);
          await events?.publish(context, "notifications.notice.created", { notice: notice.id, audience: notice.audience.kind, channels: notice.channels });
          await tasks.enqueue(NOTICE_SEND, { notice: notice.id }, context, { priority: "interactive", idempotencyKey: `${NOTICE_SEND}:${notice.id}` });
        });
        return viewOf(notice);
      },
    },
    {
      definition: definitions.list,
      async run(input, context) {
        guard(context);
        const { limit = LIST_DEFAULT, before } = input as { limit?: number; before?: string };
        const wanted = Math.min(LIST_MOST, Math.max(1, limit));
        const found = await repository.notices(context.workspace, { limit: wanted + 1, ...(before ? { before } : {}) });
        const page = found.slice(0, wanted);
        return { notices: page.map(viewOf), ...(found.length > wanted ? { next: page[page.length - 1].id } : {}) };
      },
    },
  ];
}
