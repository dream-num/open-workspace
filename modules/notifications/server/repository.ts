import type { NoticeAudience, NoticeChannel, NotificationCall, NotificationText, NotificationUrgency, PushService } from "@open-workspace/core/notification";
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
  /** Older than this notification of the same reader. */
  before?: string;
  unread?: boolean;
  app?: string;
  limit: number;
}

export interface NotificationsRepository {
  /** Keeps a notification unless its person was told under its key before; answers whether it was kept. */
  add(notification: StoredNotification): Promise<boolean>;
  get(workspace: string, id: string): Promise<StoredNotification | undefined>;
  /** A person's notifications, newest first. */
  list(workspace: string, user: string, filter: NotificationFilter): Promise<StoredNotification[]>;
  unread(workspace: string, user: string): Promise<number>;
  /** Marks these, or all when `ids` is absent, read at `readAt` or unread (`null`); answers the ids that changed. */
  mark(workspace: string, user: string, ids: string[] | undefined, readAt: number | null): Promise<string[]>;
  /** Removes a person's notifications; answers the ids that were there. */
  remove(workspace: string, user: string, ids: string[]): Promise<string[]>;
  /** Removes unread entries under the key by default. Stopping a call also removes read ringing entries. */
  withdraw(workspace: string, key: string, users?: string[], selection?: "unread" | "all"): Promise<StoredNotification[]>;
  /** Removes an organization's notifications from before `before`, with their deliveries; answers how many. */
  sweep(workspace: string, before: number): Promise<number>;

  preferences(workspace: string, user: string): Promise<StoredPreference[]>;
  putPreference(preference: StoredPreference): Promise<void>;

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

  /** Keeps a notice, or its new state. */
  putNotice(notice: StoredNotice): Promise<void>;
  notice(workspace: string, id: string): Promise<StoredNotice | undefined>;
  /** An organization's notices, newest first; `before` an id answers the older ones. */
  notices(workspace: string, filter: { before?: string; limit: number }): Promise<StoredNotice[]>;

  mailState(scope: string): Promise<StoredMailState | undefined>;
  /** Records that a message was handed over, or could not be: only the newer of each is kept. */
  recordMail(scope: string, outcome: { sentAt: number } | { failedAt: number; failure: string }): Promise<void>;

  atomically<T>(change: (store: NotificationsRepository) => Promise<T>): Promise<T>;
}

export const NOTIFICATIONS_REPOSITORY = token<NotificationsRepository>("notifications.repository", "where notifications, people's choices and their devices are kept");
