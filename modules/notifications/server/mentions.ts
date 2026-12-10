import { randomUUID } from "node:crypto";
import { SYSTEM_ACTOR, type ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import {
  DEFAULT_MENTION_DELAY_SECONDS, MENTION_DELAY_SETTING, MOST_MENTION_DELAY_SECONDS, mentionHoldEventTypes, type MentionAnchor, type MentionDropReason, type PendingMention,
} from "@open-workspace/core/mention";
import type { NotificationRequest } from "@open-workspace/core/notification";
import type { Authorization } from "@open-workspace/server-core/authorization";
import { placesOf, type ConfigurationService } from "@open-workspace/server-core/config/service";
import type { Events } from "@open-workspace/server-core/events";
import type { Memberships } from "@open-workspace/server-core/memberships";
import type { Tasks } from "@open-workspace/server-core/tasks";
import type { NotificationsRepository, StoredPendingMention } from "./repository.ts";

/*
 * Mentions held before their people are told (MN1, decision 0094, points 2 and 3). The one place where the delay is
 * kept, for every app: a module publishes its mention as before, and what would have been told at once is held here
 * for the delay the organization sets, with a task due when it ends.
 *
 * - Held, a mention is recorded with what is to be told and when. It survives a restart, since both the row and the
 *   task are stored, and a closed page neither loses nor hastens it: nothing of the delay is in a page.
 * - Until the delay ends its author may take it back (`notifications.mention.undo`), and it is dropped when the module
 *   says the mention was removed or its place deleted. Then nobody is told.
 * - When the delay ends, the task marks it as being told, from which moment it can no longer be taken back, asks once
 *   more whether the person still belongs to the organization and may still read the place (a mention grants nothing,
 *   PEO-005), and tells them through the same `notify` as everything else: the list, the bell, the card, the phones.
 *   The notification's key makes a second attempt tell nobody twice (PEO-006), so a held mention is told exactly once.
 * - A delay of 0 holds nothing: the mention is told at once, as it was before this package.
 *
 * The author learns of each step by an event about their own inbox, which the live channel carries to them alone.
 */

export const MENTION_QUEUE = "notifications.mentions";
export const MENTION_TELL = "notifications.mention.tell";

/** What a listened event hands over about one mention of one person. */
export interface MentionToHold {
  /** Whom it names. */
  person: string;
  /** Who made it, and may take it back. */
  author?: string;
  resource?: { type: string; id: string };
  anchor?: MentionAnchor;
  /** Whether the person could read the place when it was made; absent, they could. */
  readable?: boolean;
  /** What is told: at once without a delay, otherwise when it ends. */
  request: NotificationRequest;
}

export interface MentionHolds {
  /** Tells of a mention at once where the organization has no delay, and holds it for the delay otherwise. */
  hold(context: ExecutionContext, mention: MentionToHold): Promise<"told" | "held" | "kept" | "nothing">;
  /** A mention is gone from its place, for one person or for everyone named there: what is still held tells nobody. */
  removed(context: ExecutionContext, key: string, person: string | undefined, reason: Extract<MentionDropReason, "removed" | "deleted">): Promise<string[]>;
  /** The mentions the caller made whose people are not told yet, the soonest due first. */
  pending(context: ExecutionContext): Promise<{ mentions: PendingMention[]; delaySeconds: number }>;
  /** Takes one of the caller's held mentions back: its person is never told of it. */
  undo(context: ExecutionContext, id: string): Promise<{ mention: PendingMention }>;
  /** The organization's delay, in seconds. */
  delay(workspace: string): Promise<number>;
}

export interface MentionHoldOptions {
  repository: NotificationsRepository;
  tasks: Tasks;
  configuration: ConfigurationService;
  /** The notifications service's own `notify`. */
  notify(context: ExecutionContext, request: NotificationRequest): Promise<{ told: string[] }>;
  events?: Events;
  memberships?: Memberships;
  /** Asked when a mention is due: whoever decides access may start after this module. */
  authorization?(): Authorization | undefined;
  /** Whether the organization has notifications on. */
  isOn?(workspace: string): Promise<boolean>;
  now?(): number;
  log?(error: unknown): void;
}

export function createMentionHolds(options: MentionHoldOptions): MentionHolds {
  const { repository, tasks, configuration, events } = options;
  const now = options.now ?? Date.now;
  const log = options.log ?? (() => {});

  const systemContext = (workspace: string, from?: ExecutionContext): ExecutionContext => ({
    workspace, actor: SYSTEM_ACTOR, scopes: [], channel: "automation", requestId: randomUUID(),
    ...(from ? { correlationId: from.correlationId ?? from.requestId, causationId: from.requestId } : {}),
  });
  /** An event about the author's inbox: the live channel sends it to that person alone (K2). */
  const tell = async (context: ExecutionContext, type: string, author: string, data: object) => {
    if (author) await events?.publish(context, type, data, { subject: author });
  };
  /** Whoever the caller may take mentions back for: themselves, and the agent they act through. */
  const authorsOf = (context: ExecutionContext) => {
    if (context.actor.kind === "system") throw new WorkspaceError("forbidden", "Held mentions belong to whoever made them: the workspace itself has none to list or undo.");
    return [...new Set([context.actor.id, context.actor.agent?.id].filter((id): id is string => Boolean(id)))];
  };

  async function delay(workspace: string) {
    const seconds = await configuration.value<number>(MENTION_DELAY_SETTING, placesOf(workspace)) ?? DEFAULT_MENTION_DELAY_SECONDS;
    return Number.isFinite(seconds) ? Math.min(MOST_MENTION_DELAY_SECONDS, Math.max(0, Math.floor(seconds))) : DEFAULT_MENTION_DELAY_SECONDS;
  }

  async function views(workspace: string, held: StoredPendingMention[]): Promise<PendingMention[]> {
    const names = new Map<string, string>();
    if (held.length && options.memberships) {
      try { for (const member of await options.memberships.people(workspace, [...new Set(held.map((entry) => entry.user))])) names.set(member.id, member.name); } catch (error) { log(error); }
    }
    return held.map((entry) => ({
      id: entry.id, person: { id: entry.user, name: names.get(entry.user) ?? entry.user }, app: entry.app,
      ...(entry.resource ? { resource: entry.resource } : {}), ...(entry.anchor ? { anchor: entry.anchor } : {}), createdAt: entry.createdAt, dueAt: entry.dueAt,
    }));
  }

  /** Why a mention that is due tells nobody after all; nothing when it is to be told. */
  async function lost(pending: StoredPendingMention): Promise<MentionDropReason | undefined> {
    const { workspace, user } = pending;
    // Whoever left the organization in the meantime is told nothing of it.
    const roles = options.memberships?.roles && await options.memberships.roles(workspace, [user]).catch((error: unknown) => { log(error); return undefined; });
    if (roles && !roles.has(user)) return "access";
    // One who could not read the place when they were mentioned is told only that they were (PEO-005), as before.
    if (!pending.readable || !pending.resource) return undefined;
    const authorization = options.authorization?.();
    if (!authorization) return undefined;
    const reader: ExecutionContext = { workspace, actor: { id: user, name: user, kind: "person" }, scopes: ["read"], channel: "automation", requestId: randomUUID() };
    try {
      await authorization.check(reader, { workspace, type: pending.resource.type, id: pending.resource.id }, "read");
      return undefined;
    } catch (error) {
      // No role on it, or one below reading: the place is gone or no longer theirs to read. Anything else is not an
      // answer about access, such as a type nothing here decides about, and does not keep them from being told.
      if (error instanceof WorkspaceError && (error.code === "not_found" || error.code === "forbidden")) return "access";
      if (!(error instanceof WorkspaceError && error.code === "unsupported")) log(error);
      return undefined;
    }
  }

  tasks.defineQueue({
    name: MENTION_QUEUE, concurrency: 8, timeoutMs: 60_000, maxWaiting: 1_000_000, maxWaitingPerOrganization: 100_000, organizationShare: 4,
  });
  tasks.define({
    kind: MENTION_TELL, queue: MENTION_QUEUE, maxAttempts: 8,
    description: "Tells the person a held mention names, once the organization's delay has ended and the mention is still there.",
    async run(input: { mention: string }, { context }) {
      const pending = await repository.claimMention(context.workspace, input.mention, now());
      if (!pending) return { skipped: "It was undone or removed before its person was told." };
      const origin: ExecutionContext = {
        workspace: pending.workspace, actor: pending.origin.actor, scopes: [], channel: "automation", requestId: pending.origin.requestId,
        ...(pending.origin.correlationId ? { correlationId: pending.origin.correlationId } : {}), ...(pending.origin.causationId ? { causationId: pending.origin.causationId } : {}),
      };
      const reason = await lost(pending);
      if (reason) {
        await repository.atomically(async (store) => {
          await store.finishMention(pending.workspace, pending.id);
          await tell(origin, mentionHoldEventTypes.dropped, pending.author, { mention: pending.id, person: pending.user, reason });
        });
        return { dropped: reason };
      }
      // Kept under the mention's key, so an attempt after a failure below tells nobody a second time.
      const { told } = await options.notify(origin, pending.request);
      await repository.atomically(async (store) => {
        await store.finishMention(pending.workspace, pending.id);
        await tell(origin, mentionHoldEventTypes.told, pending.author, { mention: pending.id, person: pending.user });
      });
      return { told: told.length };
    },
  });

  return {
    delay,

    async hold(context, mention) {
      const { request } = mention;
      const seconds = await delay(context.workspace);
      if (seconds <= 0) {
        await options.notify(context, request);
        return "told";
      }
      if (options.isOn && !await options.isOn(context.workspace)) return "nothing";
      // Whoever names themselves is told nothing, held or not.
      if (!mention.person || (!request.includeActor && mention.person === request.actor)) return "nothing";
      const at = now();
      const pending: StoredPendingMention = {
        id: randomUUID(), workspace: context.workspace, user: mention.person, author: mention.author ?? "", key: request.key, app: request.app,
        ...(mention.resource ? { resource: mention.resource } : {}), ...(mention.anchor ? { anchor: mention.anchor } : {}), readable: mention.readable !== false,
        request: { ...request, recipients: [mention.person] },
        origin: {
          actor: { id: context.actor.id, name: context.actor.name, kind: context.actor.kind }, requestId: context.requestId,
          ...(context.correlationId ? { correlationId: context.correlationId } : {}), ...(context.causationId ? { causationId: context.causationId } : {}),
        },
        createdAt: at, dueAt: at + seconds * 1000,
      };
      return repository.atomically(async (store) => {
        // Told of this place before, or held for it already: once is enough (PEO-006).
        if (await store.told(pending.workspace, pending.user, pending.key) || !await store.holdMention(pending)) return "kept" as const;
        await tasks.enqueue(MENTION_TELL, { mention: pending.id }, systemContext(context.workspace, context),
          { runAfter: pending.dueAt, priority: "interactive", idempotencyKey: `${MENTION_TELL}:${pending.id}` });
        await tell(context, mentionHoldEventTypes.held, pending.author, {
          mention: pending.id, person: pending.user, app: pending.app, ...(pending.resource ? { resource: pending.resource } : {}), ...(pending.anchor ? { anchor: pending.anchor } : {}), dueAt: pending.dueAt,
        });
        return "held" as const;
      });
    },

    async removed(context, key, person, reason) {
      return repository.atomically(async (store) => {
        const dropped = await store.dropMentions(context.workspace, { key, ...(person ? { user: person } : {}) });
        for (const entry of dropped) await tell(context, mentionHoldEventTypes.dropped, entry.author, { mention: entry.id, person: entry.user, reason });
        return dropped.map((entry) => entry.id);
      });
    },

    async pending(context) {
      const held = (await Promise.all(authorsOf(context).map((author) => repository.pendingMentions(context.workspace, author)))).flat()
        .sort((left, right) => left.dueAt - right.dueAt || left.id.localeCompare(right.id));
      return { mentions: await views(context.workspace, held), delaySeconds: await delay(context.workspace) };
    },

    async undo(context, id) {
      const authors = authorsOf(context);
      const undone = await repository.atomically(async (store) => {
        for (const author of authors) {
          const [dropped] = await store.dropMentions(context.workspace, { id, author });
          if (!dropped) continue;
          await tell(context, mentionHoldEventTypes.dropped, dropped.author, { mention: dropped.id, person: dropped.user, reason: "undone" satisfies MentionDropReason });
          return dropped;
        }
        return undefined;
      });
      if (undone) return { mention: (await views(context.workspace, [undone]))[0] };
      const found = await repository.pendingMention(context.workspace, id);
      if (found && authors.includes(found.author)) {
        throw new WorkspaceError("conflict", "This mention is being told right now: the delay has ended, and it can no longer be undone.", { hint: "Remove the mention from where it was written instead." });
      }
      throw new WorkspaceError("not_found", "No such held mention of yours: its person was told already, or it was taken back.", { hint: "List what is still held with `notifications.mention.pending`." });
    },
  };
}
