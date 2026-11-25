import type { NotificationsRepository } from "@open-workspace/notifications-server/repository";
import {
  deliveryRow, deliveryValues, deviceColumns, deviceRow, deviceValues, mailStateRow, noticeColumns, noticeRow, noticeValues, notificationColumnCount, notificationColumns,
  notificationRow, notificationValues, preferenceRow, preferenceValues, type DeliveryRow, type DeviceRow, type MailStateRow, type NoticeRow, type NotificationRow, type PreferenceRow,
} from "../schema/notifications.ts";
import { repositoryOf, type SqliteDatabase } from "./database.ts";

/*
 * Notifications in SQLite (schema/notifications.ts). Joins a transaction it is called in, as the outbox does: a module
 * that tells someone inside its own change keeps the notification with that change or not at all.
 */
export function sqliteNotifications(database: SqliteDatabase): NotificationsRepository {
  const sql = (text: string) => database.prepare(text);
  const marks = (count: number) => Array.from({ length: count }, () => "?").join(", ");
  const add = sql(`INSERT INTO notifications (${notificationColumns}) VALUES (${marks(notificationColumnCount)}) ON CONFLICT (workspace_id, user_id, notification_key) DO NOTHING`);
  const get = sql("SELECT * FROM notifications WHERE workspace_id = ? AND id = ?");
  const unread = sql("SELECT COUNT(*) AS n FROM notifications WHERE workspace_id = ? AND user_id = ? AND read_at IS NULL AND listed = 1");
  const preferences = sql("SELECT * FROM notification_preferences WHERE workspace_id = ? AND user_id = ? ORDER BY app");
  const putPreference = sql(`INSERT INTO notification_preferences (workspace_id, user_id, app, in_app, push, changed_at) VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT (workspace_id, user_id, app) DO UPDATE SET in_app = excluded.in_app, push = excluded.push, changed_at = excluded.changed_at`);
  const devices = sql("SELECT * FROM notification_devices WHERE workspace_id = ? AND user_id = ? ORDER BY created_at, id");
  const device = sql("SELECT * FROM notification_devices WHERE workspace_id = ? AND id = ?");
  const deviceByToken = sql("SELECT * FROM notification_devices WHERE workspace_id = ? AND service = ? AND token = ?");
  const matchRegistration = "workspace_id = ? AND user_id = ? AND id = ? AND registration IS ? AND revoked_at IS NULL";
  const seenDevice = sql(`UPDATE notification_devices SET seen_at = MAX(seen_at, ?) WHERE ${matchRegistration}`);
  const revokeDevice = sql(`UPDATE notification_devices SET revoked_at = ?, revoked_by = ? WHERE ${matchRegistration}`);
  const dropToken = sql("DELETE FROM notification_devices WHERE workspace_id = ? AND service = ? AND token = ? AND id <> ?");
  const putDevice = sql(`INSERT INTO notification_devices (${deviceColumns}) VALUES (${marks(15)})
    ON CONFLICT (id) DO UPDATE SET workspace_id = excluded.workspace_id, user_id = excluded.user_id, service = excluded.service, token = excluded.token,
      voip_token = excluded.voip_token, app_id = excluded.app_id, name = excluded.name, environment = excluded.environment, client = excluded.client,
      created_at = excluded.created_at, seen_at = excluded.seen_at, revoked_at = excluded.revoked_at, revoked_by = excluded.revoked_by, registration = excluded.registration`);
  const deliveries = sql("SELECT * FROM notification_deliveries WHERE notification_id = ? ORDER BY at, device_id");
  const putDelivery = sql(`INSERT INTO notification_deliveries (notification_id, device_id, state, at, detail) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT (notification_id, device_id) DO UPDATE SET state = excluded.state, at = excluded.at, detail = excluded.detail`);
  const putNotice = sql(`INSERT INTO notification_notices (${noticeColumns}) VALUES (${marks(13)})
    ON CONFLICT (id) DO UPDATE SET state = excluded.state, recipients = excluded.recipients, sent_at = excluded.sent_at, detail = excluded.detail,
      audience = excluded.audience, channels = excluded.channels, title = excluded.title, body = excluded.body, urgency = excluded.urgency`);
  const notice = sql("SELECT * FROM notification_notices WHERE workspace_id = ? AND id = ?");
  const mailState = sql("SELECT * FROM notification_mail_state WHERE scope = ?");
  const mailSent = sql(`INSERT INTO notification_mail_state (scope, sent_at) VALUES (?, ?)
    ON CONFLICT (scope) DO UPDATE SET sent_at = MAX(COALESCE(sent_at, excluded.sent_at), excluded.sent_at)`);
  const mailFailed = sql(`INSERT INTO notification_mail_state (scope, failed_at, failure) VALUES (?, ?, ?)
    ON CONFLICT (scope) DO UPDATE SET failure = CASE WHEN failed_at IS NULL OR failed_at < excluded.failed_at THEN excluded.failure ELSE failure END,
      failed_at = MAX(COALESCE(failed_at, excluded.failed_at), excluded.failed_at)`);
  /** Removes these notifications with their deliveries. */
  const drop = (ids: string[]) => {
    if (!ids.length) return;
    sql(`DELETE FROM notification_deliveries WHERE notification_id IN (${marks(ids.length)})`).run(...ids);
    sql(`DELETE FROM notifications WHERE id IN (${marks(ids.length)})`).run(...ids);
  };
  return repositoryOf<NotificationsRepository>(database, {
    add: (entry) => add.run(...notificationValues(entry)).changes === 1,
    get: (workspace, id) => { const row = get.get(workspace, id) as NotificationRow | undefined; return row && notificationRow(row); },
    list: (workspace, user, { before, unread: onlyUnread, app, limit }) => {
      const where = ["workspace_id = ?", "user_id = ?", "listed = 1"];
      const values: unknown[] = [workspace, user];
      if (before !== undefined) {
        where.push("(at, id) < (SELECT at, id FROM notifications WHERE id = ? AND workspace_id = ? AND user_id = ?)");
        values.push(before, workspace, user);
      }
      if (onlyUnread) where.push("read_at IS NULL");
      if (app) { where.push("app = ?"); values.push(app); }
      return (sql(`SELECT * FROM notifications WHERE ${where.join(" AND ")} ORDER BY at DESC, id DESC LIMIT ?`).all(...values, limit) as NotificationRow[]).map(notificationRow);
    },
    unread: (workspace, user) => Number((unread.get(workspace, user) as { n: number }).n),
    mark: (workspace, user, ids, readAt) => {
      if (ids && !ids.length) return [];
      const which = ids ? ` AND id IN (${marks(ids.length)})` : "";
      const statement = readAt === null
        ? sql(`UPDATE notifications SET read_at = NULL WHERE workspace_id = ? AND user_id = ? AND listed = 1 AND read_at IS NOT NULL${which} RETURNING id`)
        : sql(`UPDATE notifications SET read_at = ? WHERE workspace_id = ? AND user_id = ? AND listed = 1 AND read_at IS NULL${which} RETURNING id`);
      return (statement.all(...(readAt === null ? [] : [readAt]), workspace, user, ...(ids ?? [])) as { id: string }[]).map((row) => row.id);
    },
    remove: (workspace, user, ids) => {
      if (!ids.length) return [];
      const found = (sql(`SELECT id FROM notifications WHERE workspace_id = ? AND user_id = ? AND id IN (${marks(ids.length)})`).all(workspace, user, ...ids) as { id: string }[]).map((row) => row.id);
      drop(found);
      return found;
    },
    withdraw: (workspace, key, users, selection = "unread") => {
      if (users && !users.length) return [];
      const which = users ? ` AND user_id IN (${marks(users.length)})` : "";
      const unread = selection === "all" ? "" : " AND read_at IS NULL";
      const found = (sql(`SELECT * FROM notifications WHERE workspace_id = ? AND notification_key = ?${unread}${which} ORDER BY id`).all(workspace, key, ...(users ?? [])) as NotificationRow[]).map(notificationRow);
      drop(found.map((entry) => entry.id));
      return found;
    },
    sweep: (workspace, before) => {
      sql("DELETE FROM notification_deliveries WHERE notification_id IN (SELECT id FROM notifications WHERE workspace_id = ? AND at < ?)").run(workspace, before);
      // The records of stopped ringing belong to no notification any more; they go by their own age.
      sql("DELETE FROM notification_deliveries WHERE notification_id LIKE 'stop:%' AND at < ?").run(before);
      return sql("DELETE FROM notifications WHERE workspace_id = ? AND at < ?").run(workspace, before).changes;
    },
    preferences: (workspace, user) => (preferences.all(workspace, user) as PreferenceRow[]).map(preferenceRow),
    putPreference: (entry) => void putPreference.run(...preferenceValues(entry)),
    devices: (workspace, user) => (devices.all(workspace, user) as DeviceRow[]).map(deviceRow),
    device: (workspace, id) => { const row = device.get(workspace, id) as DeviceRow | undefined; return row && deviceRow(row); },
    deviceByToken: (workspace, service, token) => { const row = deviceByToken.get(workspace, service, token) as DeviceRow | undefined; return row && deviceRow(row); },
    putDevice: (entry) => {
      // A token registered again under another device is that device's now.
      dropToken.run(entry.workspace, entry.service, entry.token, entry.id);
      putDevice.run(...deviceValues(entry));
    },
    finishDevice: (entry, at, by) => {
      const match = [entry.workspace, entry.user, entry.id, entry.registration ?? null];
      const result = by ? revokeDevice.run(at, by, ...match) : seenDevice.run(at, ...match);
      return result.changes === 1;
    },
    deliveries: (notification) => (deliveries.all(notification) as DeliveryRow[]).map(deliveryRow),
    putDelivery: (entry) => void putDelivery.run(...deliveryValues(entry)),
    putNotice: (entry) => void putNotice.run(...noticeValues(entry)),
    notice: (workspace, id) => { const row = notice.get(workspace, id) as NoticeRow | undefined; return row && noticeRow(row); },
    notices: (workspace, { before, limit }) => {
      const older = before === undefined ? "" : " AND (created_at, id) < (SELECT created_at, id FROM notification_notices WHERE id = ? AND workspace_id = ?)";
      return (sql(`SELECT * FROM notification_notices WHERE workspace_id = ?${older} ORDER BY created_at DESC, id DESC LIMIT ?`)
        .all(workspace, ...(before === undefined ? [] : [before, workspace]), limit) as NoticeRow[]).map(noticeRow);
    },
    mailState: (scope) => { const row = mailState.get(scope) as MailStateRow | undefined; return row && mailStateRow(row); },
    recordMail: (scope, outcome) => {
      if ("sentAt" in outcome) mailSent.run(scope, outcome.sentAt);
      else mailFailed.run(scope, outcome.failedAt, outcome.failure);
    },
  }, { joins: true });
}
