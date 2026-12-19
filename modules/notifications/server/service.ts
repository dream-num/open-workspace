import { randomUUID } from "node:crypto";
import { agentArtworkUrl } from "@open-workspace/core/agent-face";
import { SYSTEM_ACTOR, type ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import { administers } from "@open-workspace/core/organization";
import type { LocalizationContext } from "@open-workspace/core/localization";
import {
  DEFAULT_RESOURCE_SUBSCRIPTION, NOTIFICATION_INBOX, PUSH_PAYLOAD_VERSION, notificationAlert, type CommentNotificationLevel, type EditNotificationLevel, type NotificationBucket, type DeviceRegistration, type DeviceView, type NotificationPage, type NotificationPreference,
  type NotificationPreferences, type NotificationRequest, type NotificationView, type PushPayload, type PushService, type PushTestDelivery, type ResourceNotificationSubscription,
} from "@open-workspace/core/notification";
import { placesOf, type ConfigurationService } from "@open-workspace/server-core/config/service";
import type { InsideAgentFeed } from "@open-workspace/server-core/agent-feed";
import type { Authorization } from "@open-workspace/server-core/authorization";
import type { Events } from "@open-workspace/server-core/events";
import type { Identity } from "@open-workspace/server-core/identity";
import { productLocalization, type LocalizationService } from "@open-workspace/server-core/localization";
import type { Memberships } from "@open-workspace/server-core/memberships";
import type { HandoverCheck, Notifications } from "@open-workspace/server-core/notifications";
import type { OutboundMail } from "@open-workspace/server-core/outbound-mail";
import type { Requests } from "@open-workspace/server-core/requests";
import { RetryLater, type Tasks } from "@open-workspace/server-core/tasks";
import { safeAttentionHref, type AttentionAction, type AttentionKindOverride } from "@open-workspace/core/attention";
import type { PushMessage, PushProvider, PushSettings } from "./push/provider.ts";
import { checkManufacturerGateway, sendManufacturerCall } from "./push/makers.ts";
import { personalSenders } from "./personal-agent.ts";
import type { Renderer } from "./render.ts";
import type { DeviceRevocation, NotificationFilter, NotificationsRepository, StoredAttentionItem, StoredDevice, StoredNotification } from "./repository.ts";

/** Pre-resolved cross-repository inputs gathered outside `notifications.atomically` so joined transactions never nest reads. */
export interface PreparedNotificationAttention {
  p0DailyCap: number;
  delegates: Map<string, { delegateUserId?: string; delegatedTo?: { userId: string; onBehalfOf: string } }>;
  kindOverrides?: Map<string, AttentionKindOverride>;
}

/** Optional Part K attention hook attached by `modules/notifications/server/index.ts`. */
export interface NotificationAttentionHook {
  prepareForNotification?(
    workspace: string,
    recipients: readonly string[],
    request: NotificationRequest,
    at: number,
  ): Promise<PreparedNotificationAttention>;
  createForNotification(
    store: NotificationsRepository,
    context: ExecutionContext,
    notification: StoredNotification,
    request: NotificationRequest,
    departmentId?: string,
    prepared?: PreparedNotificationAttention,
  ): Promise<{ item: StoredAttentionItem; suppressPush: boolean; delegatedTo?: { userId: string; onBehalfOf: string } }>;
  afterNotify(
    context: ExecutionContext,
    notification: StoredNotification,
    request: NotificationRequest,
    created: { item: StoredAttentionItem; delegatedTo?: { userId: string; onBehalfOf: string } },
  ): Promise<void>;
  recordReaction?(workspace: string, userId: string, kind: string, reaction: "ignore" | "snooze" | "quick_act"): Promise<void>;
}

/*
 * The notifications service (K3): what the port, the capabilities and the worker's tasks all run.
 *
 * - `notify` keeps one notification per recipient and business key, publishes `notifications.notification.created` to
 *   the recipient's inbox, which the live channel carries to their pages (K2), and queues the push. It reads nothing
 *   of another module, so it can be called inside the sender's transaction.
 * - Reading renders: the list a person asks for is written in their language and time zone as they are now (GLB-025).
 * - Sending renders too, once per device, in the task `notifications.push.send`: for the recipient as they are when it
 *   runs, to every device that is still theirs. A device whose app lost its grant, whose person left, or which its
 *   service no longer knows is revoked and gets nothing. What went to a device is recorded, so a retry or a change of
 *   language sends nothing twice.
 * - Mailing renders as well (G7, GLB-025): a notification its module asks to send by mail is written, in the task
 *   `notifications.mail.send`, in its recipient's language, format region and time zone as they are when it runs,
 *   never the sender's, and sent once to their address. A calendar's iTIP object goes with it as it was handed over.
 */

export const PUSH_QUEUE = "notifications.push";
export const PUSH_SEND = "notifications.push.send";
export const PUSH_STOP = "notifications.push.stop";
export const MAIL_QUEUE = "notifications.mail";
export const MAIL_SEND = "notifications.mail.send";
/** What a notification's mail is recorded under among its deliveries, beside the devices: it is sent once. */
export const MAIL_DELIVERY = "mail";

/** How often an organization's old notifications are looked for. */
const SWEEP_EVERY_MS = 60 * 60_000;
const DAY_MS = 86_400_000;
const LIST_DEFAULT = 20;
const LIST_MOST = 100;
/** A push of a call that rings lives at least this long, so that a slow service still delivers it in time to ring. */
const RING_FLOOR_SECONDS = 15;

/** An app that can tell people something, as the settings list it. */
export interface NotificationSource { app: string }

/** Where a notification goes besides being kept, for what the module tells itself, as a notice (K3). */
export interface Delivery {
  /** Receive the identifier of the exact record this operation created. */
  stored?(id: string): void;
  /**
   * The record's id, for one recipient: chosen by the caller where it must recognize the record later, as a held
   * mention does to tell nobody twice however often its telling is tried (MN1).
   */
  id?: string;
  /** False: not in its person's list and not counted, only sent to phones or by mail. */
  list?: boolean;
  /** False: not to phones, whatever its person chose. */
  push?: boolean;
}

export interface NotificationsService extends Notifications {
  /** `notify`, choosing where it goes: a notice sent without the bell, or without push. */
  notify(context: ExecutionContext, request: NotificationRequest, delivery?: Delivery): Promise<{ told: string[] }>;
  /** Withdraws notifications for a business key; `selection = "all"` removes already-read items as well (CHAT-114). */
  withdraw(context: ExecutionContext, key: string, selection?: "unread" | "all"): Promise<void>;
  /** The apps whose notifications a person can choose about: those that registered texts or whose events are listened to. */
  source(app: string): void;
  list(context: ExecutionContext, input: Partial<NotificationFilter>): Promise<NotificationPage>;
  count(context: ExecutionContext, bySource?: boolean): Promise<{ unread: number; sources?: NotificationBucket[] }>;
  read(context: ExecutionContext, input: { ids?: string[]; all?: boolean; read?: boolean }): Promise<{ changed: string[]; unread: number }>;
  remove(context: ExecutionContext, ids: string[]): Promise<{ removed: string[]; unread: number }>;
  preferences(context: ExecutionContext): Promise<NotificationPreferences>;
  prefer(context: ExecutionContext, change: { app: string; inApp?: boolean; push?: boolean }): Promise<NotificationPreferences>;
  getResourceSubscription(context: ExecutionContext, resource: { type: string; id: string }): Promise<ResourceNotificationSubscription>;
  setResourceSubscription(context: ExecutionContext, input: { resource: { type: string; id: string }; comments?: CommentNotificationLevel; edits?: EditNotificationLevel }): Promise<ResourceNotificationSubscription>;
  listResourceSubscriptions(context: ExecutionContext, resourceType?: string): Promise<ResourceNotificationSubscription[]>;
  resourceSubscribers(workspace: string, resource: { type: string; id: string }, kind: "comments" | "edits"): Promise<string[]>;
  resourceSubscription(workspace: string, user: string, resource: { type: string; id: string }): Promise<{ comments: CommentNotificationLevel; edits: EditNotificationLevel }>;
  devices(context: ExecutionContext): Promise<DeviceView[]>;
  register(context: ExecutionContext, registration: DeviceRegistration): Promise<DeviceView>;
  revoke(context: ExecutionContext, device: string): Promise<DeviceView>;
  /** Which push services the organization can send through now. */
  services(workspace: string): Promise<Record<PushService, boolean>>;
  manufacturerCalls(workspace: string): Promise<{ enabled: boolean; configured: boolean }>;
  checkManufacturerCalls(context: ExecutionContext): ReturnType<typeof checkManufacturerGateway>;
  testDeliveries(context: ExecutionContext, id: string): Promise<PushTestDelivery[]>;
  /** Stops a call's ringing, as `notify` does for a stopped call, and answers the notifications that rang. */
  stop(context: ExecutionContext, request: NotificationRequest): Promise<{ user: string; actor?: { id: string; name: string }; at: number }[]>;
  /** Attaches the Part K attention engine once constructed. */
  attachAttention?(hook: NotificationAttentionHook): void;
  /** Handing over attention does not grant the delegate access to a resource. */
  assertCanHandOver(context: ExecutionContext, notification: StoredNotification, delegate: string, kind: string): Promise<void>;
  /** Renders stored notifications in one recipient's language and time zone, keyed by notification id. */
  renderNotifications?(workspace: string, stored: StoredNotification[], user: string): Promise<Map<string, NotificationView>>;
}

export interface ServiceOptions {
  authorization?(): Authorization | undefined;
  requiresRead?(app: string, type: string): boolean;
  repository: NotificationsRepository;
  tasks: Tasks;
  renderer: Renderer;
  configuration: ConfigurationService;
  providers: PushProvider[];
  events?: Events;
  localization?: LocalizationService;
  memberships?: Memberships;
  personalIdentity?: InsideAgentFeed["identity"];
  requests?: Pick<Requests, "fromPersonalAgent">;
  /** Asked when needed: whoever answers who is calling may start after this module. */
  identity?(): Identity | undefined;
  /** Whether the organization has notifications on. */
  isOn?(workspace: string): Promise<boolean>;
  /** Whatever sends the deployment's mail (OUTBOUND_MAIL), asked when a mail is due: absent, nothing is mailed. */
  mail?(): OutboundMail | undefined;
  /** The workspace's own address, which a mail's link starts with. */
  origin?(): string | undefined;
  /** Addresses of the push services that replace the settings', for the tests' stand-in. */
  endpoints?(): Record<string, string>;
  now?(): number;
  log?(error: unknown): void;
}

const deviceView = (device: StoredDevice): DeviceView => ({
  id: device.id, service: device.service, appId: device.appId, name: device.name, voip: Boolean(device.voipToken),
  ...(device.client ? { client: { id: device.client.id, name: device.client.name } } : {}), createdAt: device.createdAt, seenAt: device.seenAt,
  ...(device.revokedAt !== undefined ? { revokedAt: device.revokedAt, revokedBy: device.revokedBy ?? "person" } : {}),
});

const person = (context: ExecutionContext) => {
  if (context.actor.kind === "system") throw new WorkspaceError("forbidden", "Notifications belong to a person: the workspace itself has none.");
  return context.actor.id;
};

export function createNotifications(options: ServiceOptions): NotificationsService {
  const { repository, tasks, renderer, configuration, events } = options;
  const now = options.now ?? Date.now;
  const log = options.log ?? (() => {});
  const providers = new Map(options.providers.map((provider) => [provider.service, provider]));
  const sources = new Set<string>();
  const handoverChecks = new Map<string, HandoverCheck>();
  const swept = new Map<string, number>();
  let attentionHook: NotificationAttentionHook | undefined;

  const systemContext = (workspace: string, from?: ExecutionContext): ExecutionContext => ({
    workspace, actor: SYSTEM_ACTOR, scopes: [], channel: "automation", requestId: randomUUID(),
    ...(from ? { correlationId: from.correlationId ?? from.requestId, causationId: from.requestId } : {}),
  });
  /** An event about a person's inbox: the live channel sends it to that person alone (K2). */
  const tell = async (context: ExecutionContext, type: string, user: string, data: object) => { await events?.publish(context, type, data, { subject: user }); };
  const preferenceOf = async (store: NotificationsRepository, workspace: string, user: string, app: string): Promise<NotificationPreference> => {
    const kept = (await store.preferences(workspace, user)).find((entry) => entry.app === app);
    return { app, inApp: kept?.inApp ?? true, push: kept?.push ?? true };
  };
  const pushAllowed = async (workspace: string) => await configuration.value<boolean>("notifications.push.enabled", placesOf(workspace)) ?? true;
  const manufacturerCallsEnabled = async (workspace: string) => await configuration.value<boolean>("notifications.oemCalls.enabled", placesOf(workspace)) ?? false;

  /** Removes what an organization kept longer than it keeps notifications, now and then. */
  async function sweep(workspace: string) {
    if (now() - (swept.get(workspace) ?? 0) < SWEEP_EVERY_MS) return;
    swept.set(workspace, now());
    const days = await configuration.value<number>("notifications.retentionDays", placesOf(workspace)) ?? 30;
    const cutoff = now() - days * DAY_MS;
    await repository.atomically(store => store.sweep(workspace, cutoff));
  }

  function settingsOf(workspace: string): PushSettings {
    const at = placesOf(workspace);
    return {
      value: async (key) => options.endpoints?.()[key] ?? await configuration.value<string>(key, at),
      secret: (key) => configuration.secret(key, at),
    };
  }

  const names = async (workspace: string, ids: string[], kept: Map<string, string>) => {
    const wanted = [...new Set(ids)];
    if (wanted.length && options.memberships) {
      try { for (const member of await options.memberships.people(workspace, wanted)) kept.set(member.id, member.name); } catch (error) { log(error); }
    }
    return kept;
  };

  async function blockedTargets(workspace: string, stored: StoredNotification[]) {
    // History outlives access. Check each protected target once per page, including a page hydrated for the bell.
    const authorization = options.authorization?.();
    const readable = new Map<string, boolean>();
    const blocked = new Set<string>();
    for (const row of stored) {
      const resource = row.resource;
      if (!resource || !options.requiresRead?.(row.app, resource.type)) continue;
      if (!authorization) {
        blocked.add(row.id);
        continue;
      }
      const key = JSON.stringify([row.user, resource.type, resource.id]);
      if (!readable.has(key)) {
        try {
          await authorization.check({
            workspace, actor: { id: row.user, name: row.user, kind: "person" }, scopes: ["read"], channel: "automation", requestId: randomUUID(),
          }, { workspace, ...resource }, "read");
          readable.set(key, true);
        } catch (error) {
          if (!(error instanceof WorkspaceError && (error.code === "not_found" || error.code === "forbidden"))) log(error);
          readable.set(key, false);
        }
      }
      if (!readable.get(key)) blocked.add(row.id);
    }
    return blocked;
  }

  /** Notifications as one reader sees them: every person named as the directory names them now. */
  async function views(workspace: string, stored: StoredNotification[], reader: LocalizationContext): Promise<NotificationView[]> {
    const blocked = await blockedTargets(workspace, stored);
    const kept = new Map<string, string>();
    const pictures = new Map<string, string>();
    const ids = stored.flatMap((entry) => [...renderer.people(entry.title), ...renderer.people(entry.body), ...(entry.actor ? [entry.actor.id] : [])]);
    // Someone who left is still named as they were when it happened.
    for (const entry of stored) if (entry.actor) kept.set(entry.actor.id, entry.actor.name);
    if (ids.length && options.memberships) {
      try {
        for (const member of await options.memberships.people(workspace, [...new Set(ids)])) {
          kept.set(member.id, member.name);
          if (member.picture) pictures.set(member.id, member.picture);
        }
      } catch (error) { log(error); }
    }
    const senders = await personalSenders(stored, options.personalIdentity, options.requests);
    let recipientOwner: NonNullable<NotificationView["personalAgent"]>["owner"];
    if (senders.size > 0 && stored[0] && options.memberships) {
      const ownerId = stored[0].user;
      try {
        const display = options.memberships.memberDisplay
          ? (await options.memberships.memberDisplay(workspace, [ownerId]).catch(() => undefined))?.get(ownerId)
          : undefined;
        if (display) {
          recipientOwner = {
            kind: "person",
            id: ownerId,
            ...(display.name ? { name: display.name } : {}),
            ...(display.picture ? { picture: display.picture } : {}),
            state: display.state,
          };
        } else {
          const [member] = await options.memberships.people(workspace, [ownerId]);
          if (member) {
            recipientOwner = {
              kind: "person",
              id: ownerId,
              ...(member.name ? { name: member.name } : {}),
              ...(member.picture ? { picture: member.picture } : {}),
            };
          }
        }
      } catch (error) { log(error); }
    }
    const attentionItems = attentionHook
      ? new Map(
          (await Promise.all(stored.map(async (entry) => [entry.id, await repository.getAttentionItem(workspace, entry.id)] as const)))
            .filter((pair): pair is readonly [string, StoredAttentionItem] => Boolean(pair[1])),
        )
      : undefined;
    return stored.map((entry) => {
      if (blocked.has(entry.id)) return {
        id: entry.id, app: entry.app, category: entry.category, title: renderer.text({ id: "notifications.unavailable" }, reader, kept),
        at: entry.at, urgency: entry.urgency, ...(entry.readAt !== undefined ? { readAt: entry.readAt } : {}),
      };
      const rawPersonalAgent = senders.get(entry.id);
      const personalAgent = rawPersonalAgent
        ? { ...rawPersonalAgent, ...(recipientOwner ? { owner: recipientOwner } : {}) }
        : undefined;
      const title = personalAgent ? { ...entry.title, params: { ...entry.title.params, [entry.app === "requests" ? "who" : "agent"]: personalAgent.name } } : entry.title;
      const attn = attentionItems?.get(entry.id);
      const safeLink = safeAttentionHref(entry.link);
      return {
        id: entry.id, app: entry.app, category: entry.category, title: renderer.text(title, reader, kept), ...(personalAgent ? { personalAgent } : {}),
        ...(entry.body ? { body: renderer.text(entry.body, reader, kept) } : {}), ...(safeLink ? { link: safeLink } : {}),
        ...(entry.resource ? { resource: entry.resource } : {}),
        ...(entry.actor ? { actor: { id: entry.actor.id, name: kept.get(entry.actor.id) ?? entry.actor.name, ...(pictures.has(entry.actor.id) ? { picture: pictures.get(entry.actor.id)! } : {}) } } : {}),
        at: entry.at, ...(entry.readAt !== undefined ? { readAt: entry.readAt } : {}), urgency: entry.urgency,
        ...(attn ? {
          level: attn.level, kind: attn.kind, state: attn.state, decision: attn.decision, requiresDetailReview: attn.requiresDetailReview,
          ...(attn.popupSuppressed ? { popupSuppressed: true } : {}),
        } : {}),
      };
    });
  }
  const readerOf = async (context: ExecutionContext) =>
    context.localization ?? await options.localization?.resolve({ workspace: context.workspace, user: context.actor.id }) ?? productLocalization;

  async function revokeDevice(device: StoredDevice, by: DeviceRevocation, context: ExecutionContext) {
    if (device.revokedAt !== undefined) return device;
    return repository.atomically(async (store) => {
      const at = now();
      if (await store.finishDevice(device, at, by)) {
        await tell(context, "notifications.device.revoked", device.user, { device: device.id, by });
        return { ...device, revokedAt: at, revokedBy: by };
      }
      return store.device(device.workspace, device.id);
    });
  }

  /** Recheck the person, app grant and registration immediately before dispatching to one phone. */
  async function currentDevice(context: ExecutionContext, queued: StoredDevice) {
    const { workspace, user } = queued;
    if (queued.revokedAt !== undefined) return;
    const roles = options.memberships?.roles && await options.memberships.roles(workspace, [user]);
    if (roles && !roles.has(user)) {
      await revokeDevice(queued, "membership", context);
      return;
    }
    if (!queued.client) {
      await revokeDevice(queued, "grant", context);
      return;
    }
    const identity = options.identity?.();
    if (!identity?.delegation) return;
    const principal = await identity.delegation(queued.client.grant, { id: user, name: user });
    if (principal?.via?.grant !== queued.client.grant || principal.via.client !== queued.client.id ||
        principal.user.id !== user || principal.workspace?.id !== workspace) {
      await revokeDevice(queued, "grant", context);
      return;
    }
    const current = await repository.device(workspace, queued.id);
    if (current?.user === user && current.registration === queued.registration && current.revokedAt === undefined) return current;
  }

  /** Sends one message to each device, records what became of it, and asks to be run again when a service was busy. */
  async function send(context: ExecutionContext, notification: string, devices: StoredDevice[], message: PushMessage) {
    const done = new Set((await repository.deliveries(notification)).map((delivery) => delivery.device));
    let retry: { detail: string; afterMs: number } | undefined;
    const outcome: Record<string, number> = {};
    const useGateway = Boolean(message.payload.call) && await manufacturerCallsEnabled(context.workspace);
    const settings = settingsOf(context.workspace);
    for (const queued of devices) {
      if (done.has(queued.id)) continue;
      const device = await currentDevice(context, queued);
      if (!device) continue;
      const provider = providers.get(device.service);
      const deliver = useGateway && device.service !== "apns" && device.service !== "fcm" ? sendManufacturerCall : provider?.send;
      const result = deliver
        ? await deliver(device, message, settings).catch((error: unknown) => ({ state: "retry" as const, detail: (error as Error).message, afterMs: undefined }))
        : { state: "unconfigured" as const, detail: `Nothing here sends through ${device.service}.` };
      outcome[result.state] = (outcome[result.state] ?? 0) + 1;
      if (result.state === "retry") {
        retry = { detail: result.detail ?? "A push service was busy.", afterMs: Math.max(retry?.afterMs ?? 0, result.afterMs ?? 5_000) };
        continue;
      }
      if (result.state === "gone") await revokeDevice(device, "service", context);
      if (result.state === "sent") await repository.finishDevice(device, now());
      await repository.putDelivery({
        notification, device: device.id, state: result.state === "sent" ? "sent" : result.state === "gone" ? "gone" : "failed", at: now(),
        ...(result.detail ? { detail: result.detail } : {}),
      });
    }
    if (retry) throw new RetryLater(retry.detail, retry.afterMs, { unavailable: true });
    return outcome;
  }

  const payloadOf = (stored: Pick<StoredNotification, "id" | "workspace" | "app" | "category" | "link" | "call">, unread: number, caller?: { id: string; name: string }): PushPayload => ({
    v: PUSH_PAYLOAD_VERSION, kind: stored.call ? "call" : "notification", notification: stored.id, workspace: stored.workspace, app: stored.app, category: stored.category,
    ...(stored.link ? { link: stored.link } : {}), unread,
    ...(stored.call ? { call: { id: stored.call.id, state: stored.call.state, ...(stored.call.expiresAt !== undefined ? { expiresAt: stored.call.expiresAt } : {}), ...(stored.call.video ? { video: true } : {}), ...(caller ? { caller } : {}) } } : {}),
  });

  tasks.defineQueue({
    name: PUSH_QUEUE, concurrency: 8, timeoutMs: 60_000, maxWaiting: 1_000_000, maxWaitingPerOrganization: 100_000, organizationShare: 4,
    breaker: { failures: 20, cooldownMs: 30_000 },
  });
  tasks.define({
    kind: PUSH_SEND, queue: PUSH_QUEUE, maxAttempts: 8,
    description: "Sends one notification to its person's phones, in their language and time zone.",
    async run(input: { notification: string; escalation?: number }, { context }) {
      const stored = await repository.get(context.workspace, input.notification);
      // Taken back, removed, or read in the page before it left: there is nothing to tell a phone.
      if (!stored) return { skipped: "The notification is no longer kept." };
      if (stored.readAt !== undefined) return { skipped: "It was read before it was sent." };
      if (stored.expiresAt !== undefined && stored.expiresAt <= now()) return { skipped: "It expired before it was sent." };
      if (!await pushAllowed(context.workspace)) return { skipped: "The organization sends nothing to phones." };
      if (!(await preferenceOf(repository, context.workspace, stored.user, stored.app)).push) return { skipped: "Its person turned the app's push notifications off." };
      const devices = await repository.devices(context.workspace, stored.user);
      if (!devices.length) return { skipped: "Its person has no device registered." };
      const reader = await options.localization?.resolve({ workspace: context.workspace, user: stored.user }) ?? productLocalization;
      const [view] = await views(context.workspace, [stored], reader);
      if (stored.resource && !view.resource) return { skipped: "The recipient can no longer read the target." };
      const unread = await repository.unread(context.workspace, stored.user);
      const ttl = await configuration.value<number>("notifications.push.ttlSeconds", placesOf(context.workspace)) ?? 2_419_200;
      const ends = stored.call?.expiresAt ?? stored.expiresAt;
      const payload = payloadOf(stored, unread, view.actor && { id: view.actor.id, name: view.actor.name });
      if (attentionHook) {
        const attn = await repository.getAttentionItem(context.workspace, stored.id);
        if (attn) {
          payload.level = attn.level;
          try {
            const actions = JSON.parse(attn.actionsJson) as AttentionAction[];
            const primary = actions.find((a) => a.primary) ?? actions[0];
            if (primary && !attn.requiresDetailReview) {
              payload.primaryAction = { id: primary.id, label: primary.label, capability: primary.capability };
            }
          } catch { /* ignore malformed action json */ }
        }
      }
      if (view.personalAgent) {
        const { id, name, face, state } = view.personalAgent;
        const image = face && agentArtworkUrl(options.origin?.(), face, state);
        payload.personalAgent = { id, name, ...(face && { face }), state, ...(image && { image }) };
      }
      const deliveryKey = input.escalation ? `escalate:${input.escalation}:${stored.id}` : stored.id;
      const message: PushMessage = {
        ...notificationAlert(view), payload,
        urgency: stored.urgency, collapse: stored.call ? `call-${stored.call.id}` : stored.id, thread: stored.app, badge: unread,
        ttlSeconds: ends !== undefined ? Math.max(stored.call ? RING_FLOOR_SECONDS : 60, Math.min(ttl, Math.ceil((ends - now()) / 1000))) : ttl,
      };
      return send(context, deliveryKey, devices, message);
    },
  });
  tasks.define({
    kind: PUSH_STOP, queue: PUSH_QUEUE, maxAttempts: 5,
    description: "Tells the phones a call rang on to stop ringing.",
    async run(input: { notification: string; user: string; app: string; category: string; call: string; expiresAt?: number; devices: string[] }, { context }) {
      const wanted = new Set(input.devices);
      const devices = (await repository.devices(context.workspace, input.user)).filter((device) => wanted.has(device.id));
      if (!devices.length) return { skipped: "No device was rung." };
      const unread = await repository.unread(context.workspace, input.user);
      const message: PushMessage = {
        title: "", payload: payloadOf({ id: input.notification, workspace: context.workspace, app: input.app, category: input.category, call: { id: input.call, state: "stopped", expiresAt: input.expiresAt } }, unread),
        urgency: "high", collapse: `call-${input.call}`, thread: input.app, badge: unread, ttlSeconds: 60, silent: true,
      };
      // Recorded under a name of its own: the ring's record is gone with its notification.
      return send(context, `stop:${input.notification}`, devices, message);
    },
  });

  tasks.defineQueue({
    name: MAIL_QUEUE, concurrency: 4, timeoutMs: 60_000, maxWaiting: 1_000_000, maxWaitingPerOrganization: 100_000, organizationShare: 4,
    breaker: { failures: 20, cooldownMs: 30_000 },
  });
  tasks.define({
    kind: MAIL_SEND, queue: MAIL_QUEUE, maxAttempts: 8,
    description: "Sends one notification by mail to its person, written in their language, format region and time zone.",
    async run(input: { notification: string; calendar?: NonNullable<NotificationRequest["mail"]>["calendar"] }, { context }) {
      const stored = await repository.get(context.workspace, input.notification);
      // Taken back before it left, as an invitation to an event cancelled since: there is nothing to send.
      if (!stored) return { skipped: "The notification is no longer kept." };
      if (stored.expiresAt !== undefined && stored.expiresAt <= now()) return { skipped: "It expired before it was sent." };
      if ((await repository.deliveries(stored.id)).some((delivery) => delivery.device === MAIL_DELIVERY)) return { skipped: "It was mailed before." };
      if (await configuration.value<boolean>("notifications.mail.enabled", placesOf(context.workspace)) === false) return { skipped: "The organization sends no notification mail." };
      const outbound = options.mail?.();
      if (!outbound) return { skipped: "This deployment sends no mail." };
      // Present, the workspace's own mail still leaves only as the organization chose (K3).
      if (outbound.ready && !await outbound.ready(context.workspace)) return { skipped: "The organization chose no way to send mail." };
      const address = options.memberships ? (await options.memberships.people(context.workspace, [stored.user]).catch(() => []))[0]?.email : undefined;
      if (!address) return { skipped: "Its person has no address the workspace knows." };
      // Written for the recipient as they are now: their language, their format region, their zone (GLB-025).
      const reader = await options.localization?.resolve({ workspace: context.workspace, user: stored.user }) ?? productLocalization;
      const [view] = await views(context.workspace, [stored], reader);
      if (stored.resource && !view.resource) return { skipped: "The recipient can no longer read the target." };
      const origin = options.origin?.()?.replace(/\/+$/, "");
      const none = new Map<string, string>();
      const text = [
        view.title, ...(view.body ? ["", view.body] : []),
        ...(view.link && origin ? ["", renderer.text({ id: "notifications.mail.open", params: { link: `${origin}${view.link}` } }, reader, none)] : []),
        "", "--", renderer.text({ id: "notifications.mail.footer" }, reader, none),
      ].join("\n");
      try {
        await outbound.send({ to: address, subject: view.title, text, language: reader.uiLocale, workspace: context.workspace, ...(input.calendar ? { calendar: input.calendar } : {}) });
      } catch (error) {
        throw new RetryLater(`The mail could not be handed over: ${(error as Error).message}`, 30_000, { unavailable: true });
      }
      await repository.putDelivery({ notification: stored.id, device: MAIL_DELIVERY, state: "sent", at: now() });
      return { sent: 1, language: reader.uiLocale, timeZone: reader.timeZone };
    },
  });

  /** Removes the ringing entry even if the invitee has read it, and queues a stop for their devices. */
  async function stop(context: ExecutionContext, request: NotificationRequest): Promise<StoredNotification[]> {
    return repository.atomically(async (store) => {
      const rang = await store.withdraw(context.workspace, request.key, request.recipients, "all");
      for (const { id, user, call } of rang) {
        await tell(context, "notifications.notification.read", user, { notifications: [id], state: "removed" });
        const rung = (await store.devices(context.workspace, user)).filter((device) => device.revokedAt === undefined).map((device) => device.id);
        if (rung.length) {
          await tasks.enqueue(PUSH_STOP, { notification: id, user, app: request.app, category: request.category, call: request.call!.id, expiresAt: call?.expiresAt, devices: rung }, systemContext(context.workspace, context),
            { priority: "interactive", idempotencyKey: `${PUSH_STOP}:${id}` });
        }
      }
      return rang;
    });
  }

  return {
    available: async workspace => await options.isOn?.(workspace) ?? true,
    attachAttention(hook) { attentionHook = hook; },
    async recordAttentionReaction(workspace, userId, kind, reaction) {
      await attentionHook?.recordReaction?.(workspace, userId, kind, reaction);
    },
    registerHandoverCheck(kind, check) { handoverChecks.set(kind, check); },
    async assertCanHandOver(context, notification, delegate, kind) {
      const blocked = await blockedTargets(context.workspace, [{ ...notification, user: delegate }]);
      const check = handoverChecks.get(kind);
      if (blocked.has(notification.id) || (check && (!notification.resource || !await check(context.workspace, notification.resource, delegate)))) {
        throw new WorkspaceError("forbidden", renderer.text({ id: "notifications.delegateNeedsAccess" }, await readerOf(context), new Map()));
      }
    },
    async renderNotifications(workspace, stored, user) {
      if (!stored.length) return new Map();
      const reader = await options.localization?.resolve({ workspace, user }) ?? productLocalization;
      const rendered = await views(workspace, stored, reader);
      return new Map(rendered.map((view) => [view.id, view]));
    },
    catalog(module, messages) {
      renderer.catalog(module, messages);
      sources.add(module);
    },
    source(app) { sources.add(app); },

    async notify(context, request, delivery = {}) {
      if (options.isOn && !await options.isOn(context.workspace)) return { told: [] };
      if (!renderer.knows(request.title.id)) throw new Error(`${request.title.id} is in no catalog: a module registers its notification texts with catalog() while it starts.`);
      if (request.body && !renderer.knows(request.body.id)) throw new Error(`${request.body.id} is in no catalog: a module registers its notification texts with catalog() while it starts.`);
      if (request.call?.state === "stopped") return { told: (await stop(context, request)).map((entry) => entry.user) };
      const recipients = [...new Set(request.recipients)].filter((user) => user && (request.includeActor || user !== request.actor));
      if (delivery.id !== undefined && recipients.length > 1) throw new Error("A notification's own id is for one recipient: each recipient's notification is a record of its own.");
      const actor = request.actor ? { id: request.actor, name: request.actor === context.actor.id ? context.actor.name : request.actor } : undefined;
      const at = now();
      const told: string[] = [];
      const postCommit: { stored: StoredNotification; created: Awaited<ReturnType<NotificationAttentionHook["createForNotification"]>> }[] = [];
      // Resolve recipients' primary departments BEFORE opening the notifications transaction (cross-repo reads cannot run inside atomically).
      let recipientDepartments: Map<string, string | undefined> | undefined;
      if (attentionHook && recipients.length > 0 && options.memberships?.memberProfiles) {
        try {
          const profiles = await options.memberships.memberProfiles(context.workspace, recipients);
          recipientDepartments = new Map(
            [...profiles.entries()].map(([uid, profile]) => [uid, profile.primaryDepartmentId ?? undefined]),
          );
        } catch {
          // May be called from inside another module's transaction; omit departmentId safely.
        }
      }
      let preparedAttention: PreparedNotificationAttention | undefined;
      if (attentionHook?.prepareForNotification && recipients.length > 0 && (delivery.list !== false || request.attention)) {
        try {
          preparedAttention = await attentionHook.prepareForNotification(context.workspace, recipients, request, at);
        } catch {
          // May be called from inside another module's transaction; fall back safely to defaults without cross-repo reads.
          preparedAttention = { p0DailyCap: 5, delegates: new Map() };
        }
      }
      await repository.atomically(async (store) => {
        for (const user of recipients) {
          const preference = await preferenceOf(store, context.workspace, user, request.app);
          // Turned off for the list, an app tells its person nothing at all.
          if (!preference.inApp) continue;
          if (request.resource) {
            const sub = await store.resourceSubscription(context.workspace, user, request.resource);
            const isCommentAlert = request.category === "comment" || request.category === "reply" || (request.app === "office" && request.category === "mention");
            if (sub?.comments === "none" && isCommentAlert) continue;
            if (request.category === "edit" && (sub?.edits ?? DEFAULT_RESOURCE_SUBSCRIPTION.edits) === "none") continue;
          }
          const stored: StoredNotification = {
            id: delivery.id ?? randomUUID(), workspace: context.workspace, user, key: request.key, app: request.app, category: request.category, title: request.title,
            ...(request.body ? { body: request.body } : {}), ...(request.link ? { link: request.link } : {}), ...(request.resource ? { resource: request.resource } : {}),
            ...(actor ? { actor } : {}), urgency: request.urgency ?? "normal", ...(request.call ? { call: request.call } : {}),
            ...(request.expiresAt !== undefined || request.call?.expiresAt !== undefined ? { expiresAt: request.expiresAt ?? request.call!.expiresAt! } : {}), at,
            ...(delivery.list === false ? { listed: false as const } : {}),
          };
          // Told under this key before: once is enough (PEO-006).
          if (!await store.add(stored)) continue;
          delivery.stored?.(stored.id);
          told.push(user);
          let suppressPush = false;
          if (attentionHook && (delivery.list !== false || request.attention)) {
            const created = await attentionHook.createForNotification(store, context, stored, request, recipientDepartments?.get(user), preparedAttention);
            suppressPush = created.suppressPush;
            postCommit.push({ stored, created });
          }
          // Kept only for phones or mail, it does not show in the list, so the pages are not told of it.
          if (delivery.list !== false) await tell(context, "notifications.notification.created", user, { notification: stored.id, app: stored.app, category: stored.category, urgency: stored.urgency });
          if (preference.push && delivery.push !== false && !suppressPush) {
            await tasks.enqueue(PUSH_SEND, { notification: stored.id }, systemContext(context.workspace, context),
              { priority: stored.urgency === "high" ? "interactive" : "batch", idempotencyKey: `${PUSH_SEND}:${stored.id}` });
          }
          // By mail too where the module asks and the deployment sends mail: rendered for the recipient when it is sent.
          if (request.mail && options.mail?.()) {
            await tasks.enqueue(MAIL_SEND, { notification: stored.id, ...(request.mail.calendar ? { calendar: request.mail.calendar } : {}) }, systemContext(context.workspace, context),
              { priority: "batch", idempotencyKey: `${MAIL_SEND}:${stored.id}` });
          }
        }
      });
      if (attentionHook) {
        for (const entry of postCommit) {
          await attentionHook.afterNotify(context, entry.stored, request, entry.created);
        }
      }
      sources.add(request.app);
      return { told };
    },

    async withdraw(context, key, selection) {
      await repository.atomically(async (store) => {
        for (const { id, user } of await store.withdraw(context.workspace, key, undefined, selection)) await tell(context, "notifications.notification.read", user, { notifications: [id], state: "removed" });
      });
    },

    async list(context, input) {
      const user = person(context);
      await sweep(context.workspace);
      const limit = Math.min(LIST_MOST, Math.max(1, input.limit ?? LIST_DEFAULT));
      // A delivery during localization belongs to the next page snapshot, including its unread count.
      const { found, unread } = await repository.atomically(async store => {
        const found = await store.list(context.workspace, user, {
          limit: limit + 1, sources: input.sources, since: input.since, ...(input.before ? { before: input.before } : {}), ...(input.unread ? { unread: true } : {}), ...(input.app ? { app: input.app } : {}),
        });
        return { found, unread: await store.unread(context.workspace, user) };
      });
      const page = found.slice(0, limit);
      return {
        notifications: await views(context.workspace, page, await readerOf(context)), unread,
        ...(found.length > limit ? { next: page[page.length - 1].id } : {}),
      };
    },
    async count(context, bySource) {
      const user = person(context);
      if (!bySource) return { unread: await repository.unread(context.workspace, user) };
      await sweep(context.workspace);
      return repository.atomically(async store => ({
        unread: await store.unread(context.workspace, user),
        sources: await store.unreadBySource(context.workspace, user),
      }));
    },

    async read(context, input) {
      const user = person(context);
      if (!input.all && !input.ids?.length) throw new WorkspaceError("invalid_input", "Name the notifications to mark, or say all.", { detail: { fields: ["ids", "all"] }, hint: "Give `ids`, as `notifications.notification.list` answers them, or set `all` to true." });
      const state = input.read === false ? "unread" : "read";
      const stamp = now();
      return repository.atomically(async (store) => {
        const changed = await store.mark(context.workspace, user, input.all ? undefined : input.ids, state === "read" ? stamp : null);
        if (attentionHook && state === "read" && changed.length) {
          for (const id of changed) {
            const attn = await store.getAttentionItem(context.workspace, id);
            // Non-decision notices marked read transition to seen; decision items stay in their to-do state until decided or dismissed.
            if (attn && !attn.decision && (attn.state === "new" || attn.state === "presented")) {
              await store.putAttentionItem({ ...attn, state: "seen", openedAt: attn.openedAt ?? stamp, updatedAt: stamp });
              await tell(context, "notifications.attention.updated", user, { itemId: attn.id, state: "seen", level: attn.level, via: "bell" });
            }
          }
        }
        if (changed.length) await tell(context, "notifications.notification.read", user, { ...(input.all ? {} : { notifications: changed }), state });
        return { changed, unread: await store.unread(context.workspace, user) };
      });
    },
    async remove(context, ids) {
      const user = person(context);
      return repository.atomically(async (store) => {
        const removed = await store.remove(context.workspace, user, ids);
        if (removed.length) await tell(context, "notifications.notification.read", user, { notifications: removed, state: "removed" });
        return { removed, unread: await store.unread(context.workspace, user) };
      });
    },

    async preferences(context) {
      const user = person(context);
      const kept = await repository.preferences(context.workspace, user);
      const apps = [...new Set([...sources, ...kept.map((entry) => entry.app)])].sort();
      return {
        apps: apps.map((app) => { const own = kept.find((entry) => entry.app === app); return { app, inApp: own?.inApp ?? true, push: own?.push ?? true }; }),
        pushAllowed: await pushAllowed(context.workspace),
      };
    },
    async prefer(context, change) {
      const user = person(context);
      await repository.atomically(async (store) => {
        const current = await preferenceOf(store, context.workspace, user, change.app);
        const inApp = change.inApp ?? current.inApp;
        // What is not in the list does not reach a phone either.
        await store.putPreference({ workspace: context.workspace, user, app: change.app, inApp, push: inApp && (change.push ?? current.push), changedAt: now() });
        await tell(context, "notifications.preference.changed", user, { app: change.app });
      });
      return this.preferences(context);
    },

    async getResourceSubscription(context, resource) {
      const user = person(context);
      const authorization = options.authorization?.();
      if (authorization && resource.type === "drive.file") {
        await authorization.check(context, { workspace: context.workspace, ...resource }, "read");
      }
      const stored = await repository.resourceSubscription(context.workspace, user, resource);
      return stored
        ? { resource: { type: stored.resourceType, id: stored.resourceId }, comments: stored.comments, edits: stored.edits, updatedAt: stored.updatedAt }
        : { resource: { ...resource }, ...DEFAULT_RESOURCE_SUBSCRIPTION };
    },
    async setResourceSubscription(context, input) {
      const user = person(context);
      const authorization = options.authorization?.();
      if (authorization && input.resource.type === "drive.file") {
        await authorization.check(context, { workspace: context.workspace, ...input.resource }, "read");
      }
      const at = now();
      return repository.atomically(async (store) => {
        const existing = await store.resourceSubscription(context.workspace, user, input.resource);
        const comments = input.comments ?? existing?.comments ?? DEFAULT_RESOURCE_SUBSCRIPTION.comments;
        const edits = input.edits ?? existing?.edits ?? DEFAULT_RESOURCE_SUBSCRIPTION.edits;
        if (comments === DEFAULT_RESOURCE_SUBSCRIPTION.comments && edits === DEFAULT_RESOURCE_SUBSCRIPTION.edits) {
          await store.deleteResourceSubscription(context.workspace, user, input.resource);
        } else {
          await store.putResourceSubscription({
            workspace: context.workspace, user, resourceType: input.resource.type, resourceId: input.resource.id,
            comments, edits, updatedAt: at,
          });
        }
        await tell(context, "notifications.subscription.changed", user, {
          resourceType: input.resource.type, resourceId: input.resource.id, comments, edits,
        });
        return { resource: { ...input.resource }, comments, edits, updatedAt: at };
      });
    },
    async listResourceSubscriptions(context, resourceType) {
      const user = person(context);
      const rows = await repository.listUserResourceSubscriptions(context.workspace, user, resourceType);
      return rows.map((row) => ({
        resource: { type: row.resourceType, id: row.resourceId },
        comments: row.comments,
        edits: row.edits,
        updatedAt: row.updatedAt,
      }));
    },
    async resourceSubscribers(workspace, resource, kind) {
      return repository.listResourceSubscribers(workspace, resource, kind);
    },
    async resourceSubscription(workspace, user, resource) {
      const stored = await repository.resourceSubscription(workspace, user, resource);
      return stored ? { comments: stored.comments, edits: stored.edits } : { ...DEFAULT_RESOURCE_SUBSCRIPTION };
    },

    async devices(context) { return (await repository.devices(context.workspace, person(context))).map(deviceView); },
    async register(context, registration) {
      const user = person(context);
      const app = context.delegation;
      if (!app) throw new WorkspaceError("forbidden", "Register the device through its signed-in mobile app.");
      const at = now();
      return repository.atomically(async (store) => {
        // The token's device is whoever's registered it last: a phone handed on tells its old person nothing more.
        const known = await store.deviceByToken(context.workspace, registration.service, registration.token);
        const same = known?.user === user ? known : undefined;
        const device: StoredDevice = {
          id: same?.id ?? randomUUID(), workspace: context.workspace, user, service: registration.service, token: registration.token,
          ...(registration.voipToken ? { voipToken: registration.voipToken } : {}), appId: registration.appId,
          name: registration.name?.trim() || same?.name || context.delegation?.name || registration.appId,
          ...(registration.environment ? { environment: registration.environment } : {}),
          client: { id: app.client, name: app.name, grant: app.grant },
          registration: randomUUID(), createdAt: same?.createdAt ?? at, seenAt: at,
        };
        await store.putDevice(device);
        await tell(context, "notifications.device.registered", user, { device: device.id, service: device.service });
        return deviceView(device);
      });
    },
    async revoke(context, id) {
      const user = person(context);
      let device = await repository.device(context.workspace, id);
      while (device?.user === user) {
        if (device.revokedAt !== undefined) return deviceView(device);
        device = await revokeDevice(device, "person", context);
      }
      throw new WorkspaceError("not_found", "No such device of yours.", { hint: "List your devices with `notifications.device.list`." });
    },

    async stop(context, request) {
      return (await stop(context, request)).map((entry) => ({ user: entry.user, ...(entry.actor ? { actor: entry.actor } : {}), at: entry.at }));
    },

    async testDeliveries(context, id) {
      const user = person(context);
      const notification = await repository.get(context.workspace, id);
      if (notification?.user !== user || notification.app !== "notifications" || notification.category !== "test") {
        throw new WorkspaceError("not_found", "No such test notification of yours.");
      }
      const [devices, deliveries, push, preference] = await Promise.all([repository.devices(context.workspace, user), repository.deliveries(id),
        pushAllowed(context.workspace), preferenceOf(repository, context.workspace, user, "notifications")]);
      const receipts = new Map(deliveries.map(delivery => [delivery.device, delivery.state]));
      return devices.filter(device => device.createdAt <= notification.at && (device.revokedAt === undefined || device.revokedAt >= notification.at))
        .map(device => {
          const state = receipts.get(device.id);
          return { device: device.id, name: device.name, service: device.service,
            state: state === "sent" ? "accepted" : state ?? (!push || !preference.push || device.revokedAt !== undefined ? "disabled" : "pending") };
        });
    },
    async checkManufacturerCalls(context) {
      if (!administers(context.role) && !context.scopes.includes("admin")) throw new WorkspaceError("forbidden", "Only administrators can check the manufacturer call gateway.");
      return checkManufacturerGateway(settingsOf(context.workspace), context.workspace);
    },
    async manufacturerCalls(workspace) {
      const settings = settingsOf(workspace);
      const [enabled, endpoint, token] = await Promise.all([manufacturerCallsEnabled(workspace), settings.value("notifications.oemCalls.endpoint"), settings.secret("notifications.oemCalls.token")]);
      return { enabled, configured: Boolean(endpoint && token) };
    },
    async services(workspace) {
      const settings = settingsOf(workspace);
      const entries = await Promise.all(options.providers.map(async (provider) => {
        const set = await Promise.all(provider.needs.map(async (key) => configuration.definition(key)?.type === "secret" ? Boolean(await settings.secret(key)) : Boolean(await settings.value(key))));
        return [provider.service, set.every(Boolean)] as const;
      }));
      return Object.fromEntries(entries) as Record<PushService, boolean>;
    },
  };
}

/** The resource every event of a person's notifications is about. */
export const INBOX = NOTIFICATION_INBOX;
