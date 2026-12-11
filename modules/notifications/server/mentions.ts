import { randomUUID } from "node:crypto";
import { SYSTEM_ACTOR, type ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import {
  DEFAULT_MENTION_DELAY_SECONDS, MENTION_DELAY_SETTING, MOST_MENTION_DELAY_SECONDS, mentionHoldEventTypes, type MentionAnchor, type MentionDropReason, type PendingMention,
  type PendingMentions,
} from "@open-workspace/core/mention";
import type { NotificationRequest } from "@open-workspace/core/notification";
import type { Authorization } from "@open-workspace/server-core/authorization";
import { placesOf, type ConfigurationService } from "@open-workspace/server-core/config/service";
import type { Events } from "@open-workspace/server-core/events";
import type { Memberships } from "@open-workspace/server-core/memberships";
import type { MentionAlerts } from "@open-workspace/server-core/notifications";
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
 * - Events are handed on at least once and in no order. A row therefore outlives its mention, with the order of the
 *   newest event applied to it (the event's place in the outbox): a mention's event that is not newer than what the
 *   row has seen changes nothing. So a removal handled before its mention still wins, since it leaves a row the
 *   mention is older than, and an event handed on again after an undo or a telling reopens nothing. What one request
 *   published about one person at one place is one mention, though it may be two events (Chat asks for the alert and
 *   publishes the mention): once told, undone, or dropped when the delay ended, neither reopens it, whichever comes last.
 * - A person named again at a place by a later request, once their earlier mention there ended (told, undone or
 *   removed), is a new mention: held, shown to its author with Undo, and told again when the delay ends. Nothing here
 *   asks what the person did with the notification of the earlier one, so what its author sees, and whether the person
 *   is told, never depend on it: told once per mention, not once per person and place (PEO-006).
 * - A module that knows its mentions by ids of their own says when one is back rather than new (`putBackAfter`, MN2: an
 *   Undo and Redo, a cut and paste). That is the same mention, whoever put it back: held again while the delay from when
 *   it was first made, or the one it was held for here, still runs, and telling nobody after it, told before or not.
 *   The first needs no row, since the row of a mention long ended is gone.
 * - When the delay ends, the task marks the row as being told, from which moment it can no longer be taken back, asks
 *   once more whether the person still belongs to the organization and may still read the place (a mention grants
 *   nothing, PEO-005), and tells them through the same `notify` as everything else. If that cannot be asked now the
 *   task fails and is tried again: nobody is told on a guess. What the person was told under the key before gives way
 *   to the mention, which is kept under an id of its own, so a second attempt finds it and tells nobody twice: a held
 *   mention is told exactly once.
 * - A delay of 0 holds nothing: the mention is told at once, unless a removal of it was handled first, and the key
 *   tells nobody twice. Its author sees no notice then, whatever happens.
 * - An alert a module asks for apart from its mention events (Chat's `chat.alert.requested`) carries nothing of what
 *   its person chose: whether it tells them anything is asked of that module on the server when it is due
 *   (`MENTION_ALERTS`), so a member's mute, None or pause reaches nobody else by any event.
 *
 * The author learns of each step by an event about their own inbox, which the live channel carries to them alone.
 */

export const MENTION_QUEUE = "notifications.mentions";
export const MENTION_TELL = "notifications.mention.tell";
/** How long a row is kept after it ended, or after it was due and never told: long enough for any event handed on late. */
const KEPT_MS = 86_400_000;
const SWEEP_EVERY_MS = 60 * 60_000;

/** What a listened event hands over about one mention of one person. */
export interface MentionToHold {
  /** Whom it names. */
  person: string;
  /** Who made it, and may take it back: the person, also where their agent wrote it. */
  author?: string;
  resource?: { type: string; id: string };
  anchor?: MentionAnchor;
  /** Whether the person could read the place when it was made; absent, they could. */
  readable?: boolean;
  /** What is told: at once without a delay, otherwise when it ends. */
  request: NotificationRequest;
  /**
   * Told at once, without a delay: what the person was told under the same key before, of another category, is taken
   * back first (Chat's plain notification of the message). A held mention always takes the place of what was told
   * under its key before.
   */
  replaces?: boolean;
  /**
   * Asked for apart by its module, as Chat's alert is: whether it tells anything is asked of that module when it is
   * due (`MENTION_ALERTS`). Where it tells nothing, its app only hears that the delay ended (`notifications.mention.told`).
   */
  alert?: boolean;
  /** The mention is back, not new: how long after it was first made, in milliseconds. */
  putBackAfter?: number;
  /** The order of the event that made it: its place in the outbox, or the one its module gave. */
  order: number;
}

export interface MentionHolds {
  /** Tells of a mention at once where the organization has no delay, and holds it for the delay otherwise. */
  hold(context: ExecutionContext, mention: MentionToHold): Promise<"told" | "held" | "kept" | "nothing">;
  /**
   * A mention is gone from its place, for one person or for everyone named there, by an event of this order: what is
   * still held tells nobody, and a mention's event that is older tells nobody either when it is handled after this.
   */
  removed(context: ExecutionContext, key: string, person: string | undefined, reason: Extract<MentionDropReason, "removed" | "deleted">, order: number): Promise<string[]>;
  /** The mentions the caller made whose people are not told yet, the soonest due first. */
  pending(context: ExecutionContext): Promise<PendingMentions>;
  /** Takes one of the caller's held mentions back: its person is never told of it. */
  undo(context: ExecutionContext, id: string): Promise<{ mention: PendingMention }>;
  /** The organization's delay, in seconds. */
  delay(workspace: string): Promise<number>;
}

export interface MentionHoldOptions {
  repository: NotificationsRepository;
  tasks: Tasks;
  configuration: ConfigurationService;
  /** The notifications service's own `notify`; `id`, the notification's own id, for one recipient. */
  notify(context: ExecutionContext, request: NotificationRequest, delivery?: { id?: string }): Promise<{ told: string[] }>;
  events?: Events;
  memberships?: Memberships;
  /** Asked when a mention is due: whoever decides access may start after this module. */
  authorization?(): Authorization | undefined;
  /** Asked when an alert is due whether it tells its person anything: the module that asked for it may start later. */
  alerts?(): MentionAlerts | undefined;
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
    await events?.publish(context, type, data, author ? { subject: author } : {});
  };
  const placeOf = (entry: Pick<StoredPendingMention, "app" | "resource" | "anchor">) =>
    ({ app: entry.app, ...(entry.resource ? { resource: entry.resource } : {}), ...(entry.anchor ? { anchor: entry.anchor } : {}) });
  /** What ended long ago, and what was never told though long due, is forgotten now and then. */
  let swept = 0;
  const sweep = async () => {
    if (now() - swept < SWEEP_EVERY_MS) return;
    swept = now();
    await repository.sweepMentions(now() - KEPT_MS, now() - KEPT_MS).catch(log);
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

  /** What cannot be asked now: the task waits for the service, beyond its attempts, and tries again. */
  const unreachable = (what: string, error: unknown) =>
    new WorkspaceError("unavailable", `${what} could not be asked: ${(error as Error)?.message ?? String(error)}`, { retryable: true, retryAfter: 5 });

  /**
   * Why a mention that is due tells nobody after all; nothing when it is to be told. What cannot be asked now is not
   * guessed: the task waits until it can be, however long that takes, and the row stays marked as being told meanwhile.
   * A row still held a day after it was due is swept, and its task then finds nothing to tell.
   */
  async function lost(pending: StoredPendingMention): Promise<MentionDropReason | undefined> {
    const { workspace, user } = pending;
    // Whoever left the organization in the meantime is told nothing of it.
    let roles: Map<string, unknown> | undefined;
    try {
      roles = options.memberships?.roles && await options.memberships.roles(workspace, [user]);
    } catch (error) {
      throw unreachable(`Whether ${user} still belongs to the organization`, error);
    }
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
      // No role on it, or one below reading: the place is gone or no longer theirs to read.
      if (error instanceof WorkspaceError && (error.code === "not_found" || error.code === "forbidden")) return "access";
      // A type nothing here decides about cannot be asked about at all: the person is told, and the log says so.
      if (error instanceof WorkspaceError && error.code === "unsupported") {
        log(new Error(`A mention in ${pending.resource.type} was told without asking who may read it: nothing decides access to that type.`));
        return undefined;
      }
      throw unreachable(`Whether ${user} may still read the place`, error);
    }
  }

  /**
   * Whether an alert tells its person anything now, by their own choices in its place, which only its module knows and
   * no event carries. One that cannot be asked now is waited for. Without a module to ask, as where Chat was left out
   * of a copy while its alerts were held, it tells nothing: nobody is told on a guess, and nothing raises its marks.
   */
  async function alertTells(workspace: string, user: string, resource?: { type: string; id: string }, anchor?: MentionAnchor): Promise<boolean> {
    const alerts = options.alerts?.();
    if (!alerts || !resource) {
      log(new Error(`An alert for ${user} told nothing: no module answers whether it tells anything.`));
      return false;
    }
    try {
      return await alerts.tells(workspace, user, { resource, ...(anchor ? { anchor } : {}) });
    } catch (error) {
      throw unreachable(`Whether the alert tells ${user} anything`, error);
    }
  }
  /** Rows written before alerts stopped carrying the person's choice said `quiet`: they are asked about like any alert. */
  const asks = (origin: StoredPendingMention["origin"]) => origin.alert === true || origin.quiet === true;

  /**
   * What a due mention tells: its request; for an alert its module says tells nothing, what the mention's own event of
   * the same request asked instead (Chat's member picked by name is told on the bell, as before MN1), or nothing.
   */
  async function telling(pending: StoredPendingMention): Promise<NotificationRequest | undefined> {
    if (!asks(pending.origin) || await alertTells(pending.workspace, pending.user, pending.resource, pending.anchor)) return pending.request;
    return pending.origin.otherwise;
  }

  /** Takes back what a person was told under a key, read or not; of another category than `except` when one is given. */
  const withdraw = (store: NotificationsRepository, origin: ExecutionContext, user: string, key: string, except?: string) =>
    store.withdraw(origin.workspace, key, [user], "all", except).then(async (gone) => {
      for (const { id } of gone) await events?.publish(origin, "notifications.notification.read", { notifications: [id], state: "removed" }, { subject: user });
    });

  /**
   * Tells a mention at once, with no delay. What the person was told of the place before, of another category, gives
   * way to it (`replaces`, Chat's plain notification of the message); the notification's key tells nobody twice.
   */
  async function deliverAtOnce(origin: ExecutionContext, user: string, request: NotificationRequest, replaces: boolean) {
    if (replaces) await repository.atomically((store) => withdraw(store, origin, user, request.key, request.category));
    return options.notify(origin, request);
  }

  /**
   * Tells a held mention once, however often it is tried, as the new mention it is. Whatever the person was told under
   * its key before gives way to it, read, unread or removed by them alike: an earlier mention of the place, or Chat's
   * plain notification of the message. So they are told of it, and nobody learns anything from whether they kept the
   * earlier one. The mention is kept under the row's own id: an attempt after one that told it and then failed before
   * the row was settled finds it, as its person left it, and tells nobody a second time: no second entry, no second push.
   */
  async function deliverHeld(origin: ExecutionContext, pending: StoredPendingMention, request: NotificationRequest) {
    const toldBefore = await repository.atomically(async (store) => {
      const ours = await store.get(origin.workspace, pending.id);
      if (ours) return true;
      await withdraw(store, origin, pending.user, request.key);
      return false;
    });
    return toldBefore ? { told: [] } : options.notify(origin, request, { id: pending.id });
  }

  tasks.defineQueue({
    name: MENTION_QUEUE, concurrency: 8, timeoutMs: 60_000, maxWaiting: 1_000_000, maxWaitingPerOrganization: 100_000, organizationShare: 4,
  });
  tasks.define({
    kind: MENTION_TELL, queue: MENTION_QUEUE, maxAttempts: 8, waitForService: true,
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
          if (await store.settleMention(pending.workspace, pending.id, { state: "dropped", reason, at: now() })) {
            await tell(origin, mentionHoldEventTypes.dropped, pending.author, { mention: pending.id, person: pending.user, reason, ...placeOf(pending) });
          }
        });
        return { dropped: reason };
      }
      if (!pending.request) return { skipped: "Nothing is to be told of it." };
      const request = await telling(pending);
      const { told } = request ? await deliverHeld(origin, pending, request) : { told: [] };
      await repository.atomically(async (store) => {
        if (await store.settleMention(pending.workspace, pending.id, { state: "told", at: now() })) {
          await tell(origin, mentionHoldEventTypes.told, pending.author, { mention: pending.id, person: pending.user, ...placeOf(pending) });
        }
      });
      return { told: told.length };
    },
  });

  return {
    delay,

    async hold(context, mention) {
      const { request, order } = mention;
      const workspace = context.workspace;
      if (options.isOn && !await options.isOn(workspace)) return "nothing";
      // Whoever names themselves is told nothing, held or not.
      if (!mention.person || (!request.includeActor && mention.person === request.actor)) return "nothing";
      const seconds = await delay(workspace);
      // Back after its delay would have ended: whoever it names was told of it, or was not to be. Never told again.
      const putBack = mention.putBackAfter !== undefined;
      const late = putBack && mention.putBackAfter! >= seconds * 1000;
      await sweep();
      const at = now();
      const pending: StoredPendingMention = {
        id: randomUUID(), workspace, user: mention.person, author: mention.author ?? "", key: request.key, app: request.app,
        ...(mention.resource ? { resource: mention.resource } : {}), ...(mention.anchor ? { anchor: mention.anchor } : {}), readable: mention.readable !== false,
        request: { ...request, recipients: [mention.person] },
        origin: {
          actor: { id: context.actor.id, name: context.actor.name, kind: context.actor.kind }, requestId: context.requestId,
          ...(context.correlationId ? { correlationId: context.correlationId } : {}), ...(context.causationId ? { causationId: context.causationId } : {}),
          ...(mention.replaces ? { replaces: true } : {}), ...(mention.alert ? { alert: true } : {}),
        },
        state: "held", order, createdAt: at, dueAt: at + seconds * 1000,
      };
      /** Whether this event still has something to say: not when the place, or this person's row, has seen a newer one. */
      const stale = async (store: NotificationsRepository) => {
        const everyone = await store.mentionOf(workspace, "", request.key);
        if (everyone && order <= everyone.order) return "nothing" as const;
        const kept = await store.mentionOf(workspace, mention.person, request.key);
        if (!kept) return late ? "nothing" as const : undefined;
        // The mention's own event of the same request, while its alert is held: what it asks is told in the alert's place
        // where the alert turns out to tell nothing (Chat's mention event of a member who muted the conversation is still
        // told on the bell, as before MN1). Whether it does is asked only when it is due. Handled the other way round, the
        // row becomes the alert with the same fallback, so what is told does not depend on which event came first.
        if (kept.state === "held" && kept.claimedAt === undefined && kept.origin.requestId === context.requestId && !kept.origin.otherwise) {
          if (asks(kept.origin) && !mention.alert) {
            await store.putMention({ ...kept, origin: { ...kept.origin, otherwise: pending.request }, order: Math.max(order, kept.order) });
            return "kept" as const;
          }
          if (!asks(kept.origin) && mention.alert && kept.request) {
            await store.putMention({ ...kept, request: pending.request, origin: { ...kept.origin, alert: true, otherwise: kept.request }, order: Math.max(order, kept.order) });
            return "kept" as const;
          }
        }
        // Handed on again, or older than what the row has seen, such as the removal handled before it: nothing.
        if (order <= kept.order) return "kept" as const;
        // Held already: one row per person and place, so a second mention there meanwhile adds nothing (DESIGN.md, Open)
        // but its order. A removal from between the two, handled after both, is then known to be older, and drops nothing.
        if (kept.state === "held") {
          if (kept.claimedAt === undefined) await store.putMention({ ...kept, order });
          return "kept" as const;
        }
        // Back in its place: held again only where it was taken out before anyone was told. Told, or refused when its
        // delay ended, it has had its telling; and one its author undid stays undone, wherever its text goes. A delivery
        // can be behind the place itself, so the delay it was held for here counts too: its person was not told before
        // that ended.
        if (putBack) return kept.state === "told" || kept.reason === "access" || kept.reason === "undone" || kept.origin.undone || (late && at >= kept.dueAt) ? "kept" as const : undefined;
        // Another event of the mention the row was made from: one request names a person at a place once, though a
        // module may say so in two events (Chat asks for the alert and publishes the mention). A telling, an Undo, or a
        // drop when the delay ended has no order of its own among the events, so a later one of them is no newer mention.
        if (kept.origin.requestId === context.requestId && (kept.state === "told" || kept.reason === "undone" || kept.reason === "access")) return "kept" as const;
        // Ended, and named again by a later request: a new mention, whatever the person did with the earlier one.
        return undefined;
      };
      if (seconds <= 0) {
        const refused = await stale(repository);
        if (refused) return refused;
        const request = mention.alert && !await alertTells(workspace, mention.person, mention.resource, mention.anchor) ? undefined : pending.request;
        if (request) await deliverAtOnce(context, mention.person, request, mention.replaces === true);
        await tell(context, mentionHoldEventTypes.told, pending.author, { mention: pending.id, person: pending.user, ...placeOf(pending) });
        return "told";
      }
      return repository.atomically(async (store) => {
        const refused = await stale(store);
        if (refused) return refused;
        // Held whatever the person keeps of the place: their own list is not asked, so its author's notice says nothing
        // of it. What they were told there before gives way to this mention when it is told (`deliverHeld`).
        await store.putMention(pending);
        await tasks.enqueue(MENTION_TELL, { mention: pending.id }, systemContext(workspace, context),
          { runAfter: pending.dueAt, priority: "interactive", idempotencyKey: `${MENTION_TELL}:${pending.id}` });
        await tell(context, mentionHoldEventTypes.held, pending.author, { mention: pending.id, person: pending.user, ...placeOf(pending), dueAt: pending.dueAt });
        return "held" as const;
      });
    },

    async removed(context, key, person, reason, order) {
      const workspace = context.workspace;
      return repository.atomically(async (store) => {
        const dropped: string[] = [];
        const rows = person ? [await store.mentionOf(workspace, person, key)].filter((row): row is StoredPendingMention => Boolean(row)) : (await store.mentionsAt(workspace, key)).filter((row) => row.user !== "");
        for (const row of rows) {
          // A removal older than what the row has seen says nothing new: the mention was made again after it.
          if (order < row.order) continue;
          if (row.state === "held") {
            if (!await store.settleMention(workspace, row.id, { state: "dropped", reason, at: now(), order, unclaimed: true })) continue;
            await tell(context, mentionHoldEventTypes.dropped, row.author, { mention: row.id, person: row.user, reason, ...placeOf(row) });
            dropped.push(row.id);
          } else if (row.state === "dropped") {
            // The newest event applied to the row says why it ended now: a mention made after it is a newer one. That
            // its author took it back is kept beside it, for the same mention put back in its place.
            await store.putMention({ ...row, ...(row.reason === "undone" ? { origin: { ...row.origin, undone: true } } : {}), order, reason });
          }
        }
        // Remembered also where nothing is held yet: the mention's own event may be handled after this one.
        const target = person ?? "";
        const known = person ? rows[0] : await store.mentionOf(workspace, "", key);
        if (!known || (!person && order > known.order)) {
          await store.putMention({
            id: known?.id ?? randomUUID(), workspace, user: target, author: "", key, app: "", readable: true,
            origin: { actor: { id: context.actor.id, name: context.actor.name, kind: context.actor.kind }, requestId: context.requestId },
            state: "dropped", reason, order, createdAt: now(), dueAt: now(), settledAt: now(),
          });
        }
        return dropped;
      });
    },

    async pending(context) {
      const held = (await Promise.all(authorsOf(context).map((author) => repository.pendingMentions(context.workspace, author)))).flat()
        .sort((left, right) => left.dueAt - right.dueAt || left.id.localeCompare(right.id));
      return { mentions: await views(context.workspace, held), delaySeconds: await delay(context.workspace), at: now() };
    },

    async undo(context, id) {
      const authors = authorsOf(context);
      const found = await repository.pendingMention(context.workspace, id);
      if (found && found.user && authors.includes(found.author) && found.state === "held") {
        const undone = await repository.atomically(async (store) => {
          if (!await store.settleMention(context.workspace, id, { state: "dropped", reason: "undone", at: now(), unclaimed: true })) return false;
          await tell(context, mentionHoldEventTypes.dropped, found.author, { mention: found.id, person: found.user, reason: "undone" satisfies MentionDropReason, ...placeOf(found) });
          return true;
        });
        if (undone) return { mention: (await views(context.workspace, [found]))[0] };
        throw new WorkspaceError("conflict", "This mention is being told right now: the delay has ended, and it can no longer be undone.", { hint: "Remove the mention from where it was written instead." });
      }
      throw new WorkspaceError("not_found", "No such held mention of yours: its person was told already, or it was taken back.", { hint: "List what is still held with `notifications.mention.pending`." });
    },
  };
}
