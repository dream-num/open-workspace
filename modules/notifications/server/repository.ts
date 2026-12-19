import type { AttentionDecidedVia, AttentionLevel, AttentionState } from "@open-workspace/core/attention";
import type { CommentNotificationLevel, EditNotificationLevel, NoticeAudience, NoticeChannel, NotificationBucket, NotificationSource, NotificationCall, NotificationRequest, NotificationText, NotificationUrgency, PushService } from "@open-workspace/core/notification";
import { token } from "@open-workspace/server-core/module";

/*
 * What the notifications module keeps (K3). A notification is kept as what happened, a message id with its
 * parameters, never as a sentence: it is rendered for its reader when read and when sent (GLB-025). One is kept per
 * organization, person and business key, which is what "told once" rests on (PEO-006). Devices are the phones that
 * registered for push; a delivery records that one notification went to one device, so a retry sends nothing twice.
 */

export interface StoredNotification {
  id: string;
  workspace: string;
  /** Who it is for. */
  user: string;
  /** The sender's business key: unique per organization and person. */
  key: string;
  app: string;
  category: string;
  title: NotificationText;
  body?: NotificationText;
  link?: string;
  resource?: { type: string; id: string };
  /** Who caused it, with the name they had then, shown where the directory no longer knows them. */
  actor?: { id: string; name: string };
  urgency: NotificationUrgency;
  call?: NotificationCall;
  expiresAt?: number;
  at: number;
  readAt?: number;
  /**
   * False for one that is kept only to be sent to phones or by mail, as a notice sent without the bell is (K3): it is
   * not in its person's list and not counted. Absent, it is listed.
   */
  listed?: false;
}

/**
 * A mention held before its person is told (MN1, decision 0094): what would have been told at once is kept with when
 * it is due, so that a restart loses nothing and its author can take it back until then. One row is kept per
 * organization, person and key, as one notification is kept: holding and telling rest on the same key.
 *
 * The row outlives the mention: once told or dropped it stays for a while as what became of it, with the order of
 * the newest event applied to it. Events are handed on at least once and in no order, so a mention's event that is
 * not newer than what the row has seen changes nothing: a removal that arrives before its mention wins, and an event
 * handed on again reopens nothing. A row for no person (`user` empty) says the same of everyone named at the place.
 */
export interface StoredPendingMention {
  id: string;
  workspace: string;
  /** Whom it names, who is told when it is due. Empty for what is known of everyone at the place. */
  user: string;
  /** Who made it and may undo it: the person, also where their agent made it. Empty when nobody may. */
  author: string;
  /** The business key the notification will be kept under. */
  key: string;
  app: string;
  /** Where it was made: asked about again when it is due, since a mention grants nothing (PEO-005). */
  resource?: { type: string; id: string };
  anchor?: { kind: string; id: string };
  /** Whether the person could read the place when the mention was made. */
  readable: boolean;
  /** What is told when the delay ends, as it would have been told at once. Absent in a row that only records a removal. */
  request?: NotificationRequest;
  /**
   * Who caused it and the ids its event carried, for the notification's own events when it is told. `replaces`: what
   * the person was told under the same key before is taken back when this is told, as Chat's plain notification of a
   * message is when its mention is told. `alert`: an alert its module asked for apart (Chat's), which carries nothing of
   * what its person chose: whether it tells anything is asked of that module when it is due (`MENTION_ALERTS`); where
   * it tells nothing, only `notifications.mention.told` is published, for an app that raises its own marks then.
   * `otherwise`: what the mention's own event of the same request asked, told instead where the alert tells nothing.
   * `undone`: its author took it back, and it was removed from its text afterwards: put back there, it stays undone.
   * `quiet`: written by rows held before alerts stopped carrying the person's choice, and read as `alert`.
   */
  origin: {
    actor: { id: string; name: string; kind: "person" | "agent" | "service" | "system" }; requestId: string; correlationId?: string; causationId?: string; replaces?: boolean;
    alert?: boolean; otherwise?: NotificationRequest; undone?: boolean; quiet?: boolean;
  };
  /** `held` until the delay ends; then `told`, or `dropped` with why. */
  state: "held" | "told" | "dropped";
  reason?: "undone" | "removed" | "deleted" | "access";
  /** The order of the newest event applied to the row: an event's place in the outbox. */
  order: number;
  createdAt: number;
  dueAt: number;
  /** When telling began. From then on it cannot be taken back, and another attempt goes on where the first stopped. */
  claimedAt?: number;
  /** When it was told or dropped. */
  settledAt?: number;
}

/** A notice an administrator sent (K3): written once, in one language, and told to each person in theirs. */
export interface StoredNotice {
  id: string;
  workspace: string;
  author: { id: string; name: string };
  /** Who it is for, with the group's or the person's name as it was when it was sent. */
  audience: NoticeAudience & { name?: string };
  channels: NoticeChannel[];
  title: string;
  text: string;
  urgency: NotificationUrgency;
  state: "sending" | "sent" | "failed";
  recipients?: number;
  createdAt: number;
  sentAt?: number;
  detail?: string;
}

/**
 * What became of the workspace's own mail for one organization, or for mail of no organization (scope ""): when a
 * message was last handed over, and when one last could not be, with what the server said.
 */
export interface StoredMailState {
  scope: string;
  sentAt?: number;
  failedAt?: number;
  failure?: string;
}

export interface StoredPreference {
  workspace: string;
  user: string;
  app: string;
  inApp: boolean;
  push: boolean;
  changedAt: number;
}

export interface StoredResourceSubscription {
  workspace: string;
  user: string;
  resourceType: string;
  resourceId: string;
  comments: CommentNotificationLevel;
  edits: EditNotificationLevel;
  updatedAt: number;
}

export type DeviceRevocation = "person" | "grant" | "service" | "membership";

export interface StoredDevice {
  id: string;
  workspace: string;
  user: string;
  service: PushService;
  /** Changes whenever an app registers this token again. Older installations have no generation. */
  registration?: string;
  token: string;
  voipToken?: string;
  appId: string;
  name: string;
  environment?: "production" | "development";
  /** The app that registered it and the grant it did so under (K1): the grant taken back, the device gets nothing. */
  client?: { id: string; name: string; grant: string };
  createdAt: number;
  seenAt: number;
  revokedAt?: number;
  revokedBy?: DeviceRevocation;
}

export interface StoredDelivery {
  notification: string;
  device: string;
  /** `sent`: the service took it. `gone`: the service said the device is no longer there. `failed`: refused for good. */
  state: "sent" | "gone" | "failed";
  at: number;
  detail?: string;
}

export interface NotificationFilter {
  resourceId?: string;
  sources?: NotificationSource[];
  since?: number;
  /** Older than this notification of the same reader. */
  before?: string;
  unread?: boolean;
  app?: string;
  limit: number;
}

export interface StoredAttentionItem {
  workspaceId: string;
  id: string;
  userId: string;
  app: string;
  kind: string;
  level: AttentionLevel;
  baseLevel: AttentionLevel;
  levelReason?: string;
  decision: boolean;
  state: AttentionState;
  snoozeUntil?: number;
  deadlineAt?: number;
  actionsJson: string;
  requiresDetailReview: boolean;
  accountText?: string;
  factsJson?: string;
  evidenceJson?: string;
  effectJson?: string;
  secondLevelLinksJson?: string;
  canUndo: boolean;
  provenanceJson?: string;
  escalatedCount: number;
  lastEscalatedAt?: number;
  delegateUserId?: string;
  onBehalfOfUserId?: string;
  decidedVia?: AttentionDecidedVia;
  decidedAction?: string;
  decidedAt?: number;
  openedAt?: number;
  presentedAt?: number;
  collapsedAt?: number;
  digestedAt?: number;
  popupSuppressed: boolean;
  createdAt: number;
  updatedAt: number;
}

export interface StoredAttentionHistory {
  workspaceId: string;
  id: string;
  itemId: string;
  at: number;
  event: string;
  actorId?: string;
  actorName?: string;
  via?: AttentionDecidedVia;
  detailJson?: string;
}

export interface StoredAttentionPreferences {
  workspaceId: string;
  userId: string;
  allowP0OutsideHours: boolean;
  cardCollapseSeconds: number;
  desktopKindsJson: string;
  digestTimesJson: string;
  digestMail: boolean;
  mutedKindsJson: string;
  kindAdjustmentsJson: string;
  delegateUserId?: string;
  updatedAt: number;
}

export type AttentionMetricEventType = "created" | "presented" | "opened" | "decided" | "snoozed" | "dismissed" | "expired" | "escalated";

export interface StoredAttentionMetricEvent {
  workspaceId: string;
  id: string;
  itemId: string;
  userId: string;
  departmentId?: string;
  kind: string;
  level: AttentionLevel;
  eventType: AttentionMetricEventType;
  decidedVia?: AttentionDecidedVia;
  openedBeforeDecide: boolean;
  timeToDecisionMs?: number;
  day: string;
  at: number;
}

export interface StoredP0CapAlert {
  workspaceId: string;
  id: string;
  day: string;
  userKey: string;
  p0Count: number;
  cap: number;
  topKindsJson: string;
  createdAt: number;
  acknowledgedAt?: number;
  acknowledgedBy?: string;
}

export interface AttentionItemFilter {
  states?: readonly AttentionState[];
  kind?: string;
  level?: AttentionLevel;
  limit?: number;
}

export interface NotificationsRepository {
  /** Keeps a notification unless its person was told under its key before; answers whether it was kept. */
  add(notification: StoredNotification): Promise<boolean>;
  get(workspace: string, id: string): Promise<StoredNotification | undefined>;
  /** A person's notifications, newest first. */
  list(workspace: string, user: string, filter: NotificationFilter): Promise<StoredNotification[]>;
  unreadBySource(workspace: string, user: string): Promise<NotificationBucket[]>;
  unread(workspace: string, user: string): Promise<number>;
  /** Marks these, or all when `ids` is absent, read at `readAt` or unread (`null`); answers the ids that changed. */
  mark(workspace: string, user: string, ids: string[] | undefined, readAt: number | null): Promise<string[]>;
  /** Removes a person's notifications; answers the ids that were there. */
  remove(workspace: string, user: string, ids: string[]): Promise<string[]>;
  /**
   * Removes unread entries under the key by default. Stopping a call also removes read ringing entries. An entry of
   * the `except` category stays: a held mention's telling takes what was told of the place before, not itself (MN1).
   */
  withdraw(workspace: string, key: string, users?: string[], selection?: "unread" | "all", except?: string): Promise<StoredNotification[]>;
  /** Removes an organization's notifications from before `before`, with their deliveries; answers how many. */
  sweep(workspace: string, before: number): Promise<number>;

  preferences(workspace: string, user: string): Promise<StoredPreference[]>;
  putPreference(preference: StoredPreference): Promise<void>;

  resourceSubscription(workspace: string, user: string, resource: { type: string; id: string }): Promise<StoredResourceSubscription | undefined>;
  putResourceSubscription(subscription: StoredResourceSubscription): Promise<void>;
  deleteResourceSubscription(workspace: string, user: string, resource: { type: string; id: string }): Promise<void>;
  listUserResourceSubscriptions(workspace: string, user: string, resourceType?: string): Promise<StoredResourceSubscription[]>;
  listResourceSubscribers(workspace: string, resource: { type: string; id: string }, kind: "comments" | "edits"): Promise<string[]>;

  /** A person's devices, oldest first, revoked ones included. */
  devices(workspace: string, user: string): Promise<StoredDevice[]>;
  device(workspace: string, id: string): Promise<StoredDevice | undefined>;
  /** The device a service's token is registered for in an organization, whoever's it is. */
  deviceByToken(workspace: string, service: PushService, token: string): Promise<StoredDevice | undefined>;
  putDevice(device: StoredDevice): Promise<void>;
  /** Applies a delivery result only if this active registration still owns the token. */
  finishDevice(device: StoredDevice, at: number, revokedBy?: DeviceRevocation): Promise<boolean>;

  /** The deliveries of a notification, in the order they were made. */
  deliveries(notification: string): Promise<StoredDelivery[]>;
  /** Records one, replacing an earlier one of the same notification and device. */
  putDelivery(delivery: StoredDelivery): Promise<void>;

  /** Whether this person was told under this key before, read or not, of this category when one is given: then a mention there tells them nothing more. */
  told(workspace: string, user: string, key: string, category?: string): Promise<boolean>;
  /** What is kept of a person's mention under a key, in whatever state; with an empty `user`, what is known of everyone there. */
  mentionOf(workspace: string, user: string, key: string): Promise<StoredPendingMention | undefined>;
  /** Every row kept under a key, people's and the one for everyone, by id. */
  mentionsAt(workspace: string, key: string): Promise<StoredPendingMention[]>;
  /** Keeps a row, in place of what was kept for its person under its key. */
  putMention(mention: StoredPendingMention): Promise<void>;
  pendingMention(workspace: string, id: string): Promise<StoredPendingMention | undefined>;
  /** The mentions an author made that are still held and not being told, the soonest due first. */
  pendingMentions(workspace: string, author: string): Promise<StoredPendingMention[]>;
  /**
   * Marks a held mention as being told, at `at` unless it was marked before, and answers it; nothing when it is not
   * held any more. A mention marked so can no longer be taken back.
   */
  claimMention(workspace: string, id: string, at: number): Promise<StoredPendingMention | undefined>;
  /**
   * Ends a held mention as told or dropped; with `unclaimed`, only while telling has not begun. Answers whether it
   * did: a mention that is not held, or is being told when `unclaimed` is asked, stays as it is.
   */
  settleMention(workspace: string, id: string, end: { state: "told" | "dropped"; reason?: StoredPendingMention["reason"]; at: number; order?: number; unclaimed?: boolean }): Promise<boolean>;
  /** Forgets what ended before `settledBefore`, and what is still held though it was due before `dueBefore`; answers how many. */
  sweepMentions(settledBefore: number, dueBefore: number): Promise<number>;

  /** Keeps a notice, or its new state. */
  putNotice(notice: StoredNotice): Promise<void>;
  notice(workspace: string, id: string): Promise<StoredNotice | undefined>;
  /** An organization's notices, newest first; `before` an id answers the older ones. */
  notices(workspace: string, filter: { before?: string; limit: number }): Promise<StoredNotice[]>;

  mailState(scope: string): Promise<StoredMailState | undefined>;
  /** Records that a message was handed over, or could not be: only the newer of each is kept. */
  recordMail(scope: string, outcome: { sentAt: number } | { failedAt: number; failure: string }): Promise<void>;

  /* ---- Part K: Attention items, history, preferences, K.9 metrics, and P0 cap alerts ---- */
  putAttentionItem(item: StoredAttentionItem): Promise<void>;
  getAttentionItem(workspace: string, id: string): Promise<StoredAttentionItem | undefined>;
  listAttentionItems(workspace: string, userId: string, filter?: AttentionItemFilter): Promise<StoredAttentionItem[]>;
  /** Lists open P0 items needing escalation check plus snoozed items past snoozeUntil. */
  listEscalationCandidates(workspace: string | undefined, nowMs: number, limit?: number): Promise<StoredAttentionItem[]>;
  /** Lists undigested P3 items and collapsed-unseen items for a user. */
  listDigestCandidates(workspace: string, userId: string): Promise<StoredAttentionItem[]>;
  /** Lists distinct (workspaceId, userId) pairs that currently have undigested P3 or collapsed-unseen items. */
  listDigestPendingUsers(workspace?: string, limit?: number): Promise<{ workspaceId: string; userId: string }[]>;
  /** Counts P0 items created for a person within [dayStartMs, dayEndMs). */
  countP0ForDay(workspace: string, userId: string, dayStartMs: number, dayEndMs: number): Promise<{ count: number; kinds: string[] }>;

  addAttentionHistory(entry: StoredAttentionHistory): Promise<void>;
  listAttentionHistory(workspace: string, itemId: string): Promise<StoredAttentionHistory[]>;

  getAttentionPreferences(workspace: string, userId: string): Promise<StoredAttentionPreferences | undefined>;
  putAttentionPreferences(prefs: StoredAttentionPreferences): Promise<void>;

  addAttentionMetricEvent(entry: StoredAttentionMetricEvent): Promise<void>;
  listAttentionMetricEvents(workspace: string, filter: { from: number; to: number; departmentId?: string; kind?: string }): Promise<StoredAttentionMetricEvent[]>;

  upsertP0CapAlert(alert: StoredP0CapAlert): Promise<void>;
  listP0CapAlerts(workspace: string, filter?: { unacknowledgedOnly?: boolean; limit?: number }): Promise<StoredP0CapAlert[]>;
  acknowledgeP0CapAlert(workspace: string, id: string, actorId: string, at: number): Promise<StoredP0CapAlert | undefined>;

  atomically<T>(change: (store: NotificationsRepository) => Promise<T>): Promise<T>;
}

export const NOTIFICATIONS_REPOSITORY = token<NotificationsRepository>("notifications.repository", "where notifications, people's choices and their devices are kept");
