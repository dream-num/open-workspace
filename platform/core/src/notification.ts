import type { JsonSchema } from "./capability.ts";
import type { AgentFace, AgentOwnerBadge } from "./agent-face.ts";
import type { AttentionLevel, AttentionState, NotificationAttentionInput } from "./attention.ts";
import type { EventDefinition } from "./event.ts";
import { instantSchema, timeZoneSchema, type Instant, type TimeZoneId } from "./localization.ts";

/*
 * Notifications (K3; design/clients.md, section 2; GLB-025; PEO-006; RTC-056). A module does not write a sentence for
 * someone: it says what happened, as a message id of its own catalog with typed parameters, and for whom. The
 * notifications module keeps that, and renders it for each recipient in their language and time zone when it is read
 * in the page and when it is sent to a phone. What is kept can be rendered again; what was sent is not sent twice.
 *
 * This file holds what the three sides share: what a module hands over (`NotificationRequest`), what a reader gets
 * (`NotificationView`), a person's choices per app, the devices that registered for push, and the payloads a native
 * app receives, which are a published protocol (decision 0013): they change by addition within `v`.
 */

/** The resource type of a person's own notifications: an event about it reaches only that person (K2). */
export const NOTIFICATION_INBOX = "notifications.inbox";

/**
 * A parameter of a notification's text. Text and numbers are used as they are. A person is named by id and drawn from
 * the directory when rendered, so a renamed person reads right. An instant is shown in the reader's time zone, and
 * names the zone it was planned in when that differs (GLB-025, GLB-028).
 */
export type NotificationParam =
  | string
  | number
  | { person: string }
  | { instant: Instant; timeZone?: TimeZoneId; style?: "time" | "date" | "dateTime" };

/** A message of the sending module's catalog, by id, with its parameters. Never a sentence put together (GLB-019). */
export interface NotificationText {
  id: string;
  params?: Record<string, NotificationParam>;
}

/** How soon it should reach a phone: `high` wakes it, as a call or a direct message does. */
export type NotificationUrgency = "normal" | "high";

/** A call that rings on the recipient's devices, or stops ringing there (RTC-056). */
export interface NotificationCall {
  /** The call, as the calls module names it. */
  id: string;
  /** `ringing` rings until `expiresAt`; `stopped` stops it: answered elsewhere, cancelled or expired. */
  state: "ringing" | "stopped";
  /** When the invitation expires, in milliseconds since the epoch. */
  expiresAt?: number;
  video?: boolean;
}

/** What a module hands the notifications module: who is told what, once. */
export interface NotificationRequest {
  /** The people told, by id. Whoever caused it is left out unless `includeActor`. */
  recipients: string[];
  /** The app whose notification settings apply, and whose name the reader sees: `chat`, `calendar`, `drive`. */
  app: string;
  /** What kind of thing happened, for the phone's grouping and the list's icon: `mention`, `message`, `invitation`, `reminder`, `call`. */
  category: string;
  /**
   * The business id of what happened, the same however often it is asked: one notification per key and recipient, so
   * a retry, a second delivery of an event, or the same mention seen from two apps tells nobody twice (PEO-006).
   */
  key: string;
  title: NotificationText;
  body?: NotificationText;
  /** Where it leads in the page: an address after the origin, such as `/d/<id>` or `/#/chat/c/<id>`. */
  link?: string;
  /** What it is about, when it is about one resource. */
  resource?: { type: string; id: string };
  /** Who caused it, by id. */
  actor?: string;
  includeActor?: boolean;
  urgency?: NotificationUrgency;
  call?: NotificationCall;
  /** After this nothing is sent to a phone any more, in milliseconds since the epoch. */
  expiresAt?: number;
  /**
   * Also by mail, to each recipient's address, rendered for them as the list renders it (G7; GLB-025). Absent, the
   * notification stays in the list and on phones. Where the deployment sends no mail, nothing more happens.
   */
  mail?: NotificationMail;
  /**
   * Optional structured attention metadata (Part K): priority level, kind, decision actions, facts, evidence,
   * provenance, and second-level links. When omitted, defaults come from the owning module's `attentionKinds`.
   */
  attention?: NotificationAttentionInput;
}

/**
 * What a notification sent by mail carries besides its text. A calendar invitation carries its iCalendar object
 * (RFC 5545) with its iTIP method (RFC 5546), so that a mail program can add it and answer it; it is the same for every
 * recipient, since the event's time is written in the event's own zone and each program shows it in its reader's.
 */
export interface NotificationMail {
  calendar?: { method: "REQUEST" | "CANCEL"; content: string };
}

/** A notification as its reader sees it, rendered in their language and time zone when it was read. */
export interface NotificationView {
  id: string;
  app: string;
  category: string;
  title: string;
  body?: string;
  link?: string;
  resource?: { type: string; id: string };
  actor?: { id: string; name: string; picture?: string };
  /** The reader's own agent sent this. Its current name and the state of its face when shown. */
  personalAgent?: { id: string; name: string; face?: AgentFace; owner?: AgentOwnerBadge; state: "waiting" | "done" | "blocked" };
  /** When it happened, in milliseconds since the epoch. */
  at: number;
  /** When its reader read it, or absent while it is unread. */
  readAt?: number;
  urgency: NotificationUrgency;
  /** Part K unified attention summary attached when an attention record exists for this notification. */
  level?: AttentionLevel;
  kind?: string;
  state?: AttentionState;
  decision?: boolean;
  requiresDetailReview?: boolean;
  popupSuppressed?: boolean;
}

/** An application can contribute several sources to a reader's feed. */
export interface NotificationSource {
  app: string;
  category?: string;
}

export interface NotificationBucket {
  app: string;
  category: string;
  unread: number;
}

export function matchesNotification(source: NotificationSource, entry: NotificationSource) {
  return source.app === entry.app && (source.category === undefined || source.category === entry.category);
}

export interface NotificationPage {
  notifications: NotificationView[];
  /** How many of the reader's notifications are unread, in all. */
  unread: number;
  /** Pass as `before` to read on, when there is more. */
  next?: string;
}

/** The title and text shown by a desktop or phone when it has no separate sender field. */
export function notificationAlert(view: Pick<NotificationView, "title" | "body" | "personalAgent">) {
  if (view.personalAgent) return { title: view.personalAgent.name, body: [view.title, view.body].filter(Boolean).join("\n") };
  return { title: view.title, ...(view.body ? { body: view.body } : {}) };
}

/** A person's choice for one app: whether it shows in the list at all, and whether it reaches their phones. */
export interface NotificationPreference {
  app: string;
  inApp: boolean;
  push: boolean;
}

/** What a person chose, with every app that can tell them something. */
export interface NotificationPreferences {
  apps: NotificationPreference[];
  /** Whether the organization lets notifications leave for phones at all. */
  pushAllowed: boolean;
}

/** Per-resource comment notification level (aligned with Google Docs Notification settings). */
export const commentNotificationLevels = ["all", "yours", "none"] as const;
export type CommentNotificationLevel = (typeof commentNotificationLevels)[number];

/** Per-resource edit notification level (aligned with Google Docs Notification settings). */
export const editNotificationLevels = ["all", "none"] as const;
export type EditNotificationLevel = (typeof editNotificationLevels)[number];

/** Default per-resource notification setting when the person has not customized a resource. */
export const DEFAULT_RESOURCE_SUBSCRIPTION: { comments: CommentNotificationLevel; edits: EditNotificationLevel } = {
  comments: "yours",
  edits: "none",
};

/** A person's notification subscription for a specific workspace resource (such as a Drive file). */
export interface ResourceNotificationSubscription {
  resource: { type: string; id: string };
  comments: CommentNotificationLevel;
  edits: EditNotificationLevel;
  updatedAt?: number;
}

/**
 * The services a phone is reached through. Apple's for iOS; Google's for Android; a phone maker's own where Google's
 * messaging is not available, as on phones sold in mainland China (decision 0015).
 */
export const pushServices = ["apns", "fcm", "huawei", "honor", "xiaomi", "oppo", "vivo"] as const;
export type PushService = (typeof pushServices)[number];

export interface PushTestDelivery {
  device: string;
  name: string;
  service: PushService;
  state: "pending" | "accepted" | "gone" | "failed" | "disabled";
}

/** What an app sends to register the device it runs on. */
export interface DeviceRegistration {
  service: PushService;
  /** The token the service gave the app for this device. Registering it again replaces what was kept for it. */
  token: string;
  /** iOS: the PushKit token, for calls reported to CallKit. Absent where the app may not use CallKit. */
  voipToken?: string;
  /** The app's bundle id or package name, which names the credentials the deployment sends with. */
  appId: string;
  /** What the person calls the device: "Grace's iPhone". */
  name?: string;
  /** iOS: `development` for a build that registered with Apple's sandbox. */
  environment?: "production" | "development";
}

/** A registered device, as its person sees it. Its tokens are never shown. */
export interface DeviceView {
  id: string;
  service: PushService;
  appId: string;
  name: string;
  /** Whether calls ring through CallKit on it. */
  voip: boolean;
  /** The app that registered it, when one signed in for the person did (K1). */
  client?: { id: string; name: string };
  createdAt: number;
  /** When it last registered or was last sent something. */
  seenAt: number;
  /** Set once it gets nothing any more, with why: the person, their app's grant taken back, or the service said it is gone. */
  revokedAt?: number;
  revokedBy?: "person" | "grant" | "service" | "membership";
}

/** The version of the push payloads below. */
export const PUSH_PAYLOAD_VERSION = 1;

/**
 * What a native app finds in a push, whichever service carried it: under `ow` in an APNs payload, and as the `data`
 * of the others, where every value is a string and this object is the JSON of `ow`. The text shown is in the
 * service's own fields, already in the person's language.
 */
export interface PushPayload {
  v: typeof PUSH_PAYLOAD_VERSION;
  kind: "notification" | "call";
  /** The notification, to mark it read with `notifications.notification.read`. */
  notification: string;
  /** The organization it belongs to. */
  workspace: string;
  app: string;
  category: string;
  /** Where it leads, as an address after the workspace's origin. */
  link?: string;
  /** The person's unread notifications after this one. */
  unread: number;
  /** For `kind: "call"`: only what ringing needs (RTC-056). */
  call?: { id: string; state: "ringing" | "stopped"; expiresAt?: number; video?: boolean; caller?: { id: string; name: string } };
  /** The recipient's own agent; image is its publicly fetchable static drawing when the workspace has an HTTPS origin. */
  personalAgent?: NonNullable<NotificationView["personalAgent"]> & { image?: string };
  /** Part K priority level and optional primary action label/id for mobile actionable push notifications. */
  level?: AttentionLevel;
  primaryAction?: { id: string; label: string; capability: string };
}

const notificationData = (properties: Record<string, JsonSchema>, required: string[]): JsonSchema & { type: "object" } => ({ type: "object", required, properties });
const notificationId = { type: "string", description: "The notification, as notifications.notification.list gives it." };

/** The events of the notifications module. Those about a notification are about its reader's inbox, which only they read. */
export const notificationEvents: EventDefinition[] = [{
  type: "notifications.notification.created", version: 1, resource: NOTIFICATION_INBOX,
  description: "Someone was told something: a notification was added to their list. Its subject is the person; read it with notifications.notification.list. A mention (category `mention`) is told when the organization's delay ends (notifications.mention.delaySeconds), or never when it was undone or taken out first; another notification of the same place, such as Chat's of the message, may come before it and is then replaced by it.",
  data: notificationData({ notification: notificationId, app: { type: "string" }, category: { type: "string" }, urgency: { type: "string", enum: ["normal", "high"] } }, ["notification", "app", "category"]),
}, {
  type: "notifications.notification.read", version: 1, resource: NOTIFICATION_INBOX,
  description: "A person read notifications, marked them unread again or removed them, on one of their devices. `notifications` is absent when it was all of them.",
  data: notificationData({ notifications: { type: "array", items: { type: "string" } }, state: { type: "string", enum: ["read", "unread", "removed"] } }, ["state"]),
}, {
  type: "notifications.preference.changed", version: 1, resource: NOTIFICATION_INBOX,
  description: "A person changed what an app may tell them: in the list, on their phones.",
  data: notificationData({ app: { type: "string" } }, ["app"]),
}, {
  type: "notifications.subscription.changed", version: 1, resource: NOTIFICATION_INBOX,
  description: "A person changed their comment or edit notification level for a specific resource.",
  data: notificationData({
    resourceType: { type: "string" },
    resourceId: { type: "string" },
    comments: { type: "string", enum: [...commentNotificationLevels] },
    edits: { type: "string", enum: [...editNotificationLevels] },
  }, ["resourceType", "resourceId", "comments", "edits"]),
}, {
  type: "notifications.device.registered", version: 1, resource: NOTIFICATION_INBOX,
  description: "A person's phone registered for push notifications, or registered again with a new token.",
  data: notificationData({ device: { type: "string", description: "The device, as notifications.device.list gives it." }, service: { type: "string", enum: [...pushServices] } }, ["device", "service"]),
}, {
  type: "notifications.device.revoked", version: 1, resource: NOTIFICATION_INBOX,
  description: "A device gets nothing any more: its person removed it, the app that registered it lost its grant, or its push service said it is gone.",
  data: notificationData({ device: { type: "string" }, by: { type: "string", enum: ["person", "grant", "service", "membership"] } }, ["device", "by"]),
}];

/** A text of a notification, as a module's schema of its own input or event may carry one. */
export const notificationTextSchema: JsonSchema = {
  type: "object", required: ["id"], additionalProperties: false,
  properties: {
    id: { type: "string", description: "A message id of the sending module's catalog." },
    params: {
      type: "object",
      description: "Named arguments for the recipient's localized message.",
      additionalProperties: {
        oneOf: [
          { type: "string" }, { type: "number" },
          { type: "object", required: ["person"], additionalProperties: false, properties: { person: { type: "string" } } },
          {
            type: "object", required: ["instant"], additionalProperties: false,
            properties: { instant: instantSchema, timeZone: timeZoneSchema, style: { enum: ["time", "date", "dateTime"] } },
          },
        ],
      },
    },
  },
};

/*
 * The workspace's own mail and administrators' notices (K3, the owner's decision of 2026-11-25). The notifications
 * package sends the mail the workspace sends of its own accord, as each organization's administrators chose in Admin,
 * and lets them send a notice to everyone, a group or one person, which each reader gets in their own language.
 */

/** How an organization's own mail leaves: not at all, through its own mail server, or through an outside SMTP relay. */
export const mailRoutes = ["off", "server", "smtp"] as const;
export type MailRoute = (typeof mailRoutes)[number];

/** A DNS record a sending domain needs, with its value where the route knows it. */
export interface SenderRecord {
  /** SPF names the servers that may send for the domain, DKIM signs its mail, DMARC says what to do with mail that fails both. */
  purpose: "spf" | "dkim" | "dmarc";
  type: "TXT" | "CNAME";
  /** The host it is published at, such as `example.com` or `default._domainkey.example.com`. */
  name: string;
  /** Absent where only whoever runs the sending server knows it, such as a relay's own DKIM key. */
  value?: string;
}

/** How an organization's own mail leaves and whether it does, as Admin shows it. Never a password. */
export interface MailSenderView {
  route: MailRoute;
  /** `not_configured`: nothing is sent. `ready`: mail leaves. `failing`: set up, and the last message could not be handed over. */
  state: "not_configured" | "ready" | "failing";
  /** Why nothing is sent, while it is not configured. */
  reason?: string;
  /** Whom the mail is from: the address set, or `no-reply` at the primary verified domain; the name set, or the organization's. */
  from?: { address: string; name: string; addressFrom: "setting" | "domain"; nameFrom: "setting" | "organization" };
  /** The domains the organization verified, the primary first. */
  domains: string[];
  /** Whether the sender's address is at one of them. */
  verified: boolean;
  /** The organization's own mail server, where a module offers one. */
  server: { offered: boolean; ready: boolean; module?: string; host?: string; reason?: string };
  /** The relay as set, without its password: only whether one is kept. */
  smtp: { host?: string; port: number; security: "starttls" | "tls" | "none"; user?: string; password: boolean };
  /** When the last message was handed over. */
  lastSent?: number;
  /** The last message that could not be, with what the server said. */
  lastFailure?: { at: number; reason: string };
  /** The DNS records the sender's domain needs for the chosen route. */
  records: SenderRecord[];
}

/** Where a notice shows: the list behind the bell, people's phones, their mailboxes. */
export const noticeChannels = ["bell", "push", "mail"] as const;
export type NoticeChannel = (typeof noticeChannels)[number];

/** Who a notice is for. */
export type NoticeAudience = { kind: "organization" } | { kind: "group"; id: string } | { kind: "person"; id: string };

/** What an administrator writes once, in one language; every reader gets it within texts of their own language. */
export interface NoticeRequest {
  audience: NoticeAudience;
  title: string;
  text: string;
  channels: NoticeChannel[];
  urgency?: NotificationUrgency;
}

/** A notice as the organization's administrators see it in the list of those sent. */
export interface NoticeView {
  id: string;
  audience: NoticeAudience & { name?: string };
  title: string;
  text: string;
  channels: NoticeChannel[];
  urgency: NotificationUrgency;
  author: { id: string; name: string };
  createdAt: number;
  /** `sending` while its task tells people, `sent` once everyone was told, `failed` with `detail`. */
  state: "sending" | "sent" | "failed";
  /** How many people were told. */
  recipients?: number;
  sentAt?: number;
  detail?: string;
}

/** The events of administrators' notices. They carry ids and counts, never the notice's words. */
export const noticeEvents: EventDefinition[] = [{
  type: "notifications.notice.created", version: 1,
  description: "An administrator sent a notice to everyone in the organization, a group or one person. Read it with notifications.notice.list.",
  data: notificationData({
    notice: { type: "string", description: "The notice, as notifications.notice.list gives it." }, audience: { type: "string", enum: ["organization", "group", "person"] },
    channels: { type: "array", items: { type: "string", enum: [...noticeChannels] } },
  }, ["notice", "audience", "channels"]),
}, {
  type: "notifications.notice.sent", version: 1,
  description: "Everyone a notice is for was told: it is in their lists, on its way to their phones and mailboxes as chosen. `recipients` says how many people.",
  data: notificationData({ notice: { type: "string", description: "The notice, as notifications.notice.list gives it." }, recipients: { type: "integer" } }, ["notice", "recipients"]),
}];
