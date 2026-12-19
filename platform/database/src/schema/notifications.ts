import type { NotificationSource } from "@open-workspace/core/notification";
import type { CommentNotificationLevel, EditNotificationLevel, NoticeAudience, NoticeChannel, NotificationCall, NotificationRequest, NotificationText, NotificationUrgency, PushService } from "@open-workspace/core/notification";
import type { DeviceRevocation, StoredDelivery, StoredDevice, StoredMailState, StoredNotice, StoredNotification, StoredPendingMention, StoredPreference, StoredResourceSubscription } from "@open-workspace/notifications-server/repository";
import type { Migration } from "./migration.ts";

export const activeNotification = `NOT EXISTS (
  SELECT 1 FROM notifications_attention_items a
  WHERE a.workspace_id = notifications.workspace_id AND a.id = notifications.id AND a.state = 'dismissed'
)`;

export function sourceCondition(sources: NotificationSource[], bind: (value: string) => string) {
  if (!sources.length) return "1 = 0";
  const choices = sources.map(({ app, category }) => {
    const condition = "app = " + bind(app);
    return category === undefined ? condition : `(${condition} AND category = ${bind(category)})`;
  });
  return `(${choices.join(" OR ")}) AND ${activeNotification}`;
}

/*
 * The notifications module's tables (modules/notifications, K3). A notification is one row per organization, person
 * and business key, which is what telling once rests on; its texts are message ids with parameters, as JSON. A device
 * is one row per organization, service and token. A delivery says one notification went to one device; the stop of a
 * call's ringing is recorded under a name of its own, so the table does not reference the notifications.
 */

const tables = (big: string) => `
  CREATE TABLE notifications (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL REFERENCES workspaces (id),
    user_id TEXT NOT NULL,
    notification_key TEXT NOT NULL,
    app TEXT NOT NULL,
    category TEXT NOT NULL,
    title TEXT NOT NULL,
    body TEXT,
    link TEXT,
    resource_type TEXT,
    resource_id TEXT,
    actor TEXT,
    urgency TEXT NOT NULL,
    call_data TEXT,
    expires_at ${big},
    at ${big} NOT NULL,
    read_at ${big},
    UNIQUE (workspace_id, user_id, notification_key)
  );
  CREATE INDEX notifications_reader ON notifications (workspace_id, user_id, at);
  CREATE TABLE notification_preferences (
    workspace_id TEXT NOT NULL REFERENCES workspaces (id),
    user_id TEXT NOT NULL,
    app TEXT NOT NULL,
    in_app INTEGER NOT NULL,
    push INTEGER NOT NULL,
    changed_at ${big} NOT NULL,
    PRIMARY KEY (workspace_id, user_id, app)
  );
  CREATE TABLE notification_devices (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL REFERENCES workspaces (id),
    user_id TEXT NOT NULL,
    service TEXT NOT NULL,
    token TEXT NOT NULL,
    voip_token TEXT,
    app_id TEXT NOT NULL,
    name TEXT NOT NULL,
    environment TEXT,
    client TEXT,
    created_at ${big} NOT NULL,
    seen_at ${big} NOT NULL,
    revoked_at ${big},
    revoked_by TEXT,
    UNIQUE (workspace_id, service, token)
  );
  CREATE INDEX notification_devices_owner ON notification_devices (workspace_id, user_id);
  CREATE TABLE notification_deliveries (
    notification_id TEXT NOT NULL,
    device_id TEXT NOT NULL,
    state TEXT NOT NULL,
    at ${big} NOT NULL,
    detail TEXT,
    PRIMARY KEY (notification_id, device_id)
  );
`;

const registerGeneration = "ALTER TABLE notification_devices ADD COLUMN registration TEXT";

/*
 * K3, the owner's decision of 2026-11-25: a notification kept only to be sent to phones or by mail is not listed; the
 * notices administrators send, with who they were for and how far their sending got; and what became of the
 * workspace's own mail per organization ("" for mail of none), so that Admin shows the last failure with its reason.
 */
const noticesAndMail = (big: string) => `
  ALTER TABLE notifications ADD COLUMN listed INTEGER NOT NULL DEFAULT 1;
  CREATE TABLE notification_notices (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL REFERENCES workspaces (id),
    author TEXT NOT NULL,
    audience TEXT NOT NULL,
    channels TEXT NOT NULL,
    title TEXT NOT NULL,
    body TEXT NOT NULL,
    urgency TEXT NOT NULL,
    state TEXT NOT NULL,
    recipients INTEGER,
    created_at ${big} NOT NULL,
    sent_at ${big},
    detail TEXT
  );
  CREATE INDEX notification_notices_sent ON notification_notices (workspace_id, created_at);
  CREATE TABLE notification_mail_state (
    scope TEXT PRIMARY KEY,
    sent_at ${big},
    failed_at ${big},
    failure TEXT
  );
`;

/*
 * MN1 (decision 0094): a mention held before its person is told. One row per organization, person and key, as one
 * notification is kept, with what is to be told and when it is due; `claimed_at` is set when telling begins, after
 * which it cannot be taken back. A row stays for a while once told or dropped, with the order of the newest event
 * applied to it (`event_order`), so that an event handed on late or again changes nothing; a sweep removes it.
 */
const pendingMentions = (big: string) => `
  CREATE TABLE notification_pending_mentions (
    workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    author_id TEXT NOT NULL,
    notification_key TEXT NOT NULL,
    app TEXT NOT NULL,
    resource_type TEXT,
    resource_id TEXT,
    anchor_kind TEXT,
    anchor_id TEXT,
    readable INTEGER NOT NULL,
    request TEXT,
    origin TEXT NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('held', 'told', 'dropped')),
    reason TEXT,
    event_order ${big} NOT NULL,
    created_at ${big} NOT NULL,
    due_at ${big} NOT NULL,
    claimed_at ${big},
    settled_at ${big},
    PRIMARY KEY (workspace_id, id),
    UNIQUE (workspace_id, user_id, notification_key)
  );
  CREATE INDEX notification_pending_mentions_due ON notification_pending_mentions (state, due_at);
  CREATE INDEX notification_pending_mentions_settled ON notification_pending_mentions (settled_at) WHERE settled_at IS NOT NULL;
  CREATE INDEX notification_pending_mentions_author ON notification_pending_mentions (workspace_id, author_id, due_at);
  CREATE INDEX notification_pending_mentions_place ON notification_pending_mentions (workspace_id, notification_key);
`;

const resourceSubscriptions = (big: string) => `
  CREATE TABLE notification_resource_subscriptions (
    workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    user_id TEXT NOT NULL,
    resource_type TEXT NOT NULL,
    resource_id TEXT NOT NULL,
    comments_level TEXT NOT NULL CHECK (comments_level IN ('all', 'yours', 'none')),
    edits_level TEXT NOT NULL CHECK (edits_level IN ('all', 'none')),
    updated_at ${big} NOT NULL,
    PRIMARY KEY (workspace_id, user_id, resource_type, resource_id)
  );
  CREATE INDEX notification_resource_subs_target ON notification_resource_subscriptions (workspace_id, resource_type, resource_id);
  CREATE INDEX notification_resource_subs_user ON notification_resource_subscriptions (workspace_id, user_id, updated_at);
`;

export const notificationsMigrations: Migration[] = [{ id: 130, name: "notifications, people's choices, their devices and deliveries", sqlite: tables("INTEGER"), postgres: tables("BIGINT") },
  { id: 131, name: "notification device registration generations", sqlite: registerGeneration, postgres: registerGeneration },
  { id: 229, name: "administrators' notices, notifications kept only for phones or mail, and what became of the workspace's own mail", sqlite: noticesAndMail("INTEGER"), postgres: noticesAndMail("BIGINT") },
  { id: 829, name: "mentions held before their people are told", sqlite: pendingMentions("INTEGER"), postgres: pendingMentions("BIGINT") },
  { id: 870, name: "per-resource comment and edit notification subscriptions", sqlite: resourceSubscriptions("INTEGER"), postgres: resourceSubscriptions("BIGINT") }];

/** The tables migration 229 adds, in the order their references keep. */
export const noticeTables = ["notification_notices", "notification_mail_state"];
/** The table migration 829 adds. */
export const pendingMentionTables = ["notification_pending_mentions"];
/** The table migration 870 adds. */
export const resourceSubscriptionTables = ["notification_resource_subscriptions"];

const json = (value: unknown) => value === undefined ? null : JSON.stringify(value);
const number = (value: number | string | null) => value === null ? undefined : Number(value);

export const notificationColumns = "id, workspace_id, user_id, notification_key, app, category, title, body, link, resource_type, resource_id, actor, urgency, call_data, expires_at, at, read_at, listed";
/** How many columns a notification has, for the placeholders of an insert. */
export const notificationColumnCount = notificationColumns.split(",").length;
export interface NotificationRow {
  id: string; workspace_id: string; user_id: string; notification_key: string; app: string; category: string; title: string; body: string | null; link: string | null;
  resource_type: string | null; resource_id: string | null; actor: string | null; urgency: string; call_data: string | null;
  expires_at: number | string | null; at: number | string; read_at: number | string | null; listed: number | boolean | null;
}
export const notificationValues = (entry: StoredNotification) => [
  entry.id, entry.workspace, entry.user, entry.key, entry.app, entry.category, JSON.stringify(entry.title), json(entry.body), entry.link ?? null,
  entry.resource?.type ?? null, entry.resource?.id ?? null, json(entry.actor), entry.urgency, json(entry.call), entry.expiresAt ?? null, entry.at, entry.readAt ?? null, entry.listed === false ? 0 : 1,
];
export const notificationRow = (row: NotificationRow): StoredNotification => ({
  id: row.id, workspace: row.workspace_id, user: row.user_id, key: row.notification_key, app: row.app, category: row.category, title: JSON.parse(row.title) as NotificationText,
  ...(row.body !== null ? { body: JSON.parse(row.body) as NotificationText } : {}), ...(row.link !== null ? { link: row.link } : {}),
  ...(row.resource_type !== null && row.resource_id !== null ? { resource: { type: row.resource_type, id: row.resource_id } } : {}),
  ...(row.actor !== null ? { actor: JSON.parse(row.actor) as { id: string; name: string } } : {}), urgency: row.urgency as NotificationUrgency,
  ...(row.call_data !== null ? { call: JSON.parse(row.call_data) as NotificationCall } : {}),
  ...(row.expires_at !== null ? { expiresAt: number(row.expires_at)! } : {}), at: Number(row.at), ...(row.read_at !== null ? { readAt: number(row.read_at)! } : {}),
  ...(row.listed !== null && !row.listed ? { listed: false as const } : {}),
});

export interface PreferenceRow { workspace_id: string; user_id: string; app: string; in_app: number | boolean; push: number | boolean; changed_at: number | string }
export const preferenceValues = (entry: StoredPreference) => [entry.workspace, entry.user, entry.app, entry.inApp ? 1 : 0, entry.push ? 1 : 0, entry.changedAt];
export const preferenceRow = (row: PreferenceRow): StoredPreference => ({
  workspace: row.workspace_id, user: row.user_id, app: row.app, inApp: Boolean(row.in_app), push: Boolean(row.push), changedAt: Number(row.changed_at),
});

export interface ResourceSubscriptionRow {
  workspace_id: string;
  user_id: string;
  resource_type: string;
  resource_id: string;
  comments_level: string;
  edits_level: string;
  updated_at: number | string;
}
export const resourceSubscriptionValues = (entry: StoredResourceSubscription) => [
  entry.workspace, entry.user, entry.resourceType, entry.resourceId, entry.comments, entry.edits, entry.updatedAt,
];
export const resourceSubscriptionRow = (row: ResourceSubscriptionRow): StoredResourceSubscription => ({
  workspace: row.workspace_id,
  user: row.user_id,
  resourceType: row.resource_type,
  resourceId: row.resource_id,
  comments: row.comments_level as CommentNotificationLevel,
  edits: row.edits_level as EditNotificationLevel,
  updatedAt: Number(row.updated_at),
});

export const deviceColumns = "id, workspace_id, user_id, service, token, voip_token, app_id, name, environment, client, created_at, seen_at, revoked_at, revoked_by, registration";
export interface DeviceRow {
  id: string; workspace_id: string; user_id: string; service: string; token: string; voip_token: string | null; app_id: string; name: string; environment: string | null;
  registration: string | null; client: string | null; created_at: number | string; seen_at: number | string; revoked_at: number | string | null; revoked_by: string | null;
}
export const deviceValues = (entry: StoredDevice) => [
  entry.id, entry.workspace, entry.user, entry.service, entry.token, entry.voipToken ?? null, entry.appId, entry.name, entry.environment ?? null, json(entry.client),
  entry.createdAt, entry.seenAt, entry.revokedAt ?? null, entry.revokedBy ?? null, entry.registration ?? null,
];
export const deviceRow = (row: DeviceRow): StoredDevice => ({
  ...(row.registration ? { registration: row.registration } : {}),
  id: row.id, workspace: row.workspace_id, user: row.user_id, service: row.service as PushService, token: row.token, ...(row.voip_token !== null ? { voipToken: row.voip_token } : {}),
  appId: row.app_id, name: row.name, ...(row.environment !== null ? { environment: row.environment as "production" | "development" } : {}),
  ...(row.client !== null ? { client: JSON.parse(row.client) as { id: string; name: string; grant: string } } : {}),
  createdAt: Number(row.created_at), seenAt: Number(row.seen_at),
  ...(row.revoked_at !== null ? { revokedAt: number(row.revoked_at)! } : {}), ...(row.revoked_by !== null ? { revokedBy: row.revoked_by as DeviceRevocation } : {}),
});

export interface DeliveryRow { notification_id: string; device_id: string; state: string; at: number | string; detail: string | null }
export const deliveryValues = (entry: StoredDelivery) => [entry.notification, entry.device, entry.state, entry.at, entry.detail ?? null];
export const deliveryRow = (row: DeliveryRow): StoredDelivery => ({
  notification: row.notification_id, device: row.device_id, state: row.state as StoredDelivery["state"], at: Number(row.at), ...(row.detail !== null ? { detail: row.detail } : {}),
});

export const noticeColumns = "id, workspace_id, author, audience, channels, title, body, urgency, state, recipients, created_at, sent_at, detail";
export interface NoticeRow {
  id: string; workspace_id: string; author: string; audience: string; channels: string; title: string; body: string; urgency: string; state: string;
  recipients: number | string | null; created_at: number | string; sent_at: number | string | null; detail: string | null;
}
export const noticeValues = (entry: StoredNotice) => [
  entry.id, entry.workspace, JSON.stringify(entry.author), JSON.stringify(entry.audience), JSON.stringify(entry.channels), entry.title, entry.text, entry.urgency, entry.state,
  entry.recipients ?? null, entry.createdAt, entry.sentAt ?? null, entry.detail ?? null,
];
export const noticeRow = (row: NoticeRow): StoredNotice => ({
  id: row.id, workspace: row.workspace_id, author: JSON.parse(row.author) as StoredNotice["author"], audience: JSON.parse(row.audience) as NoticeAudience & { name?: string },
  channels: JSON.parse(row.channels) as NoticeChannel[], title: row.title, text: row.body, urgency: row.urgency as NotificationUrgency, state: row.state as StoredNotice["state"],
  ...(row.recipients !== null ? { recipients: Number(row.recipients) } : {}), createdAt: Number(row.created_at),
  ...(row.sent_at !== null ? { sentAt: Number(row.sent_at) } : {}), ...(row.detail !== null ? { detail: row.detail } : {}),
});

export interface MailStateRow { scope: string; sent_at: number | string | null; failed_at: number | string | null; failure: string | null }
export const mailStateRow = (row: MailStateRow): StoredMailState => ({
  scope: row.scope, ...(row.sent_at !== null ? { sentAt: Number(row.sent_at) } : {}),
  ...(row.failed_at !== null ? { failedAt: Number(row.failed_at) } : {}), ...(row.failure !== null ? { failure: row.failure } : {}),
});

export const pendingMentionColumns = "workspace_id, id, user_id, author_id, notification_key, app, resource_type, resource_id, anchor_kind, anchor_id, readable, request, origin, state, reason, event_order, created_at, due_at, claimed_at, settled_at";
export const pendingMentionColumnCount = pendingMentionColumns.split(",").length;
export interface PendingMentionRow {
  workspace_id: string; id: string; user_id: string; author_id: string; notification_key: string; app: string; resource_type: string | null; resource_id: string | null;
  anchor_kind: string | null; anchor_id: string | null; readable: number | boolean; request: string | null; origin: string; state: string; reason: string | null;
  event_order: number | string; created_at: number | string; due_at: number | string; claimed_at: number | string | null; settled_at: number | string | null;
}
export const pendingMentionValues = (entry: StoredPendingMention) => [
  entry.workspace, entry.id, entry.user, entry.author, entry.key, entry.app, entry.resource?.type ?? null, entry.resource?.id ?? null, entry.anchor?.kind ?? null, entry.anchor?.id ?? null,
  entry.readable ? 1 : 0, json(entry.request), JSON.stringify(entry.origin), entry.state, entry.reason ?? null, entry.order, entry.createdAt, entry.dueAt, entry.claimedAt ?? null, entry.settledAt ?? null,
];
export const pendingMentionRow = (row: PendingMentionRow): StoredPendingMention => ({
  id: row.id, workspace: row.workspace_id, user: row.user_id, author: row.author_id, key: row.notification_key, app: row.app,
  ...(row.resource_type !== null && row.resource_id !== null ? { resource: { type: row.resource_type, id: row.resource_id } } : {}),
  ...(row.anchor_kind !== null && row.anchor_id !== null ? { anchor: { kind: row.anchor_kind, id: row.anchor_id } } : {}),
  readable: Boolean(row.readable), ...(row.request !== null ? { request: JSON.parse(row.request) as NotificationRequest } : {}), origin: JSON.parse(row.origin) as StoredPendingMention["origin"],
  state: row.state as StoredPendingMention["state"], ...(row.reason !== null ? { reason: row.reason as NonNullable<StoredPendingMention["reason"]> } : {}), order: Number(row.event_order),
  createdAt: Number(row.created_at), dueAt: Number(row.due_at), ...(row.claimed_at !== null ? { claimedAt: Number(row.claimed_at) } : {}),
  ...(row.settled_at !== null ? { settledAt: Number(row.settled_at) } : {}),
});
