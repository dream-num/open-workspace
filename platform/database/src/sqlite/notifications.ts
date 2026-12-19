import type { NotificationsRepository } from "@open-workspace/notifications-server/repository";
import {
  attentionHistoryColumns,
  attentionHistoryFromRow,
  attentionHistoryValues,
  attentionItemColumns,
  attentionItemFromRow,
  attentionItemValues,
  attentionMetricEventColumns,
  attentionMetricEventFromRow,
  attentionMetricEventValues,
  attentionPreferencesColumns,
  attentionPreferencesFromRow,
  attentionPreferencesValues,
  p0CapAlertColumns,
  p0CapAlertFromRow,
  p0CapAlertValues,
  type AttentionHistoryRow,
  type AttentionItemRow,
  type AttentionMetricEventRow,
  type AttentionPreferencesRow,
  type P0CapAlertRow,
} from "../schema/attention.ts";
import {
  activeNotification, sourceCondition, deliveryRow, deliveryValues, deviceColumns, deviceRow, deviceValues, mailStateRow, noticeColumns, noticeRow, noticeValues, notificationColumnCount, notificationColumns,
  notificationRow, notificationValues, pendingMentionColumnCount, pendingMentionColumns, pendingMentionRow, pendingMentionValues, preferenceRow, preferenceValues, resourceSubscriptionRow, resourceSubscriptionValues,
  type DeliveryRow, type DeviceRow, type MailStateRow, type NoticeRow, type NotificationRow, type PendingMentionRow, type PreferenceRow, type ResourceSubscriptionRow,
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
  const resourceSub = sql("SELECT * FROM notification_resource_subscriptions WHERE workspace_id = ? AND user_id = ? AND resource_type = ? AND resource_id = ?");
  const putResourceSub = sql(`INSERT INTO notification_resource_subscriptions (workspace_id, user_id, resource_type, resource_id, comments_level, edits_level, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (workspace_id, user_id, resource_type, resource_id) DO UPDATE SET comments_level = excluded.comments_level, edits_level = excluded.edits_level, updated_at = excluded.updated_at`);
  const deleteResourceSub = sql("DELETE FROM notification_resource_subscriptions WHERE workspace_id = ? AND user_id = ? AND resource_type = ? AND resource_id = ?");
  const listUserResourceSubs = sql("SELECT * FROM notification_resource_subscriptions WHERE workspace_id = ? AND user_id = ? AND (? IS NULL OR resource_type = ?) ORDER BY updated_at DESC, resource_id ASC");
  const listCommentSubs = sql("SELECT user_id FROM notification_resource_subscriptions WHERE workspace_id = ? AND resource_type = ? AND resource_id = ? AND comments_level = 'all' ORDER BY user_id ASC");
  const listEditSubs = sql("SELECT user_id FROM notification_resource_subscriptions WHERE workspace_id = ? AND resource_type = ? AND resource_id = ? AND edits_level = 'all' ORDER BY user_id ASC");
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
  const told = sql("SELECT 1 AS n FROM notifications WHERE workspace_id = ? AND user_id = ? AND notification_key = ? AND (? IS NULL OR category = ?)");
  const mentionOf = sql("SELECT * FROM notification_pending_mentions WHERE workspace_id = ? AND user_id = ? AND notification_key = ?");
  const mentionsAt = sql("SELECT * FROM notification_pending_mentions WHERE workspace_id = ? AND notification_key = ? ORDER BY id");
  const dropMention = sql("DELETE FROM notification_pending_mentions WHERE workspace_id = ? AND user_id = ? AND notification_key = ?");
  const putMention = sql(`INSERT INTO notification_pending_mentions (${pendingMentionColumns}) VALUES (${marks(pendingMentionColumnCount)})`);
  const pendingMention = sql("SELECT * FROM notification_pending_mentions WHERE workspace_id = ? AND id = ?");
  const pendingMentions = sql("SELECT * FROM notification_pending_mentions WHERE workspace_id = ? AND author_id = ? AND user_id <> '' AND state = 'held' AND claimed_at IS NULL ORDER BY due_at, id");
  const claimMention = sql("UPDATE notification_pending_mentions SET claimed_at = COALESCE(claimed_at, ?) WHERE workspace_id = ? AND id = ? AND state = 'held'");
  const settle = "UPDATE notification_pending_mentions SET state = ?, reason = ?, settled_at = ?, event_order = COALESCE(?, event_order) WHERE workspace_id = ? AND id = ? AND state = 'held'";
  const settleMention = sql(settle);
  const settleUnclaimed = sql(`${settle} AND claimed_at IS NULL`);
  // Each half is answered by an index of its own: what is still held by its due time, what ended by when it ended.
  const sweepMentions = sql("DELETE FROM notification_pending_mentions WHERE (state = 'held' AND due_at < ?) OR (settled_at < ? AND state <> 'held')");
  const notice = sql("SELECT * FROM notification_notices WHERE workspace_id = ? AND id = ?");
  const mailState = sql("SELECT * FROM notification_mail_state WHERE scope = ?");
  const mailSent = sql(`INSERT INTO notification_mail_state (scope, sent_at) VALUES (?, ?)
    ON CONFLICT (scope) DO UPDATE SET sent_at = MAX(COALESCE(sent_at, excluded.sent_at), excluded.sent_at)`);
  const mailFailed = sql(`INSERT INTO notification_mail_state (scope, failed_at, failure) VALUES (?, ?, ?)
    ON CONFLICT (scope) DO UPDATE SET failure = CASE WHEN failed_at IS NULL OR failed_at < excluded.failed_at THEN excluded.failure ELSE failure END,
      failed_at = MAX(COALESCE(failed_at, excluded.failed_at), excluded.failed_at)`);
  /** Removes these notifications with their deliveries and any linked attention rows. */
  const drop = (ids: string[]) => {
    if (!ids.length) return;
    sql(`DELETE FROM notification_deliveries WHERE notification_id IN (${marks(ids.length)})`).run(...ids);
    sql(`DELETE FROM notifications_attention_items WHERE id IN (${marks(ids.length)})`).run(...ids);
    sql(`DELETE FROM notifications WHERE id IN (${marks(ids.length)})`).run(...ids);
  };
  const attentionItemUpdateCols = attentionItemColumns.filter((c) => c !== "workspace_id" && c !== "id");
  const putAttentionItem = sql(`INSERT INTO notifications_attention_items (${attentionItemColumns.join(", ")}) VALUES (${marks(attentionItemColumns.length)})
    ON CONFLICT (workspace_id, id) DO UPDATE SET ${attentionItemUpdateCols.map((c) => `${c} = excluded.${c}`).join(", ")}`);
  const getAttentionItem = sql("SELECT * FROM notifications_attention_items WHERE workspace_id = ? AND id = ?");
  const addAttentionHistory = sql(`INSERT INTO notifications_attention_history (${attentionHistoryColumns.join(", ")}) VALUES (${marks(attentionHistoryColumns.length)})`);
  const listAttentionHistory = sql("SELECT * FROM notifications_attention_history WHERE workspace_id = ? AND item_id = ? ORDER BY at ASC, id ASC");
  const getAttentionPreferences = sql("SELECT * FROM notifications_attention_preferences WHERE workspace_id = ? AND user_id = ?");
  const prefUpdateCols = attentionPreferencesColumns.filter((c) => c !== "workspace_id" && c !== "user_id");
  const putAttentionPreferences = sql(`INSERT INTO notifications_attention_preferences (${attentionPreferencesColumns.join(", ")}) VALUES (${marks(attentionPreferencesColumns.length)})
    ON CONFLICT (workspace_id, user_id) DO UPDATE SET ${prefUpdateCols.map((c) => `${c} = excluded.${c}`).join(", ")}`);
  const addAttentionMetricEvent = sql(`INSERT INTO notifications_attention_metrics_events (${attentionMetricEventColumns.join(", ")}) VALUES (${marks(attentionMetricEventColumns.length)})`);
  const upsertP0CapAlert = sql(`INSERT INTO notifications_p0_cap_alerts (${p0CapAlertColumns.join(", ")}) VALUES (${marks(p0CapAlertColumns.length)})
    ON CONFLICT (workspace_id, day, user_key) DO UPDATE SET p0_count = excluded.p0_count, cap = excluded.cap, top_kinds_json = excluded.top_kinds_json`);
  const ackP0CapAlert = sql("UPDATE notifications_p0_cap_alerts SET acknowledged_at = ?, acknowledged_by = ? WHERE workspace_id = ? AND id = ? RETURNING *");
  return repositoryOf<NotificationsRepository>(database, {
    add: (entry) => add.run(...notificationValues(entry)).changes === 1,
    get: (workspace, id) => { const row = get.get(workspace, id) as NotificationRow | undefined; return row && notificationRow(row); },
    list: (workspace, user, { before, unread: onlyUnread, app, limit, sources, since, resourceId }) => {
      const where = ["workspace_id = ?", "user_id = ?", "listed = 1"];
      const values: unknown[] = [workspace, user];
      if (sources) where.push(sourceCondition(sources, value => { values.push(value); return "?"; }));
      if (resourceId !== undefined) {
        values.push(resourceId);
        where.push("resource_id = ?");
      }
      if (since !== undefined) {
        values.push(since);
        where.push("at >= ?");
      }
      if (before !== undefined) {
        where.push("(at, id) < (SELECT at, id FROM notifications WHERE id = ? AND workspace_id = ? AND user_id = ?)");
        values.push(before, workspace, user);
      }
      if (onlyUnread) where.push("read_at IS NULL");
      if (app) { where.push("app = ?"); values.push(app); }
      return (sql(`SELECT * FROM notifications WHERE ${where.join(" AND ")} ORDER BY at DESC, id DESC LIMIT ?`).all(...values, limit) as NotificationRow[]).map(notificationRow);
    },
    unreadBySource: (workspace, user) => sql(`SELECT app, category, COUNT(*) AS unread FROM notifications WHERE workspace_id = ? AND user_id = ?
      AND read_at IS NULL AND listed = 1 AND ${activeNotification} GROUP BY app, category`).all(workspace, user) as { app: string; category: string; unread: number }[],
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
    withdraw: (workspace, key, users, selection = "unread", except) => {
      if (users && !users.length) return [];
      const which = users ? ` AND user_id IN (${marks(users.length)})` : "";
      const unread = selection === "all" ? "" : " AND read_at IS NULL";
      const kept = except === undefined ? "" : " AND category <> ?";
      const found = (sql(`SELECT * FROM notifications WHERE workspace_id = ? AND notification_key = ?${unread}${which}${kept} ORDER BY id`)
        .all(workspace, key, ...(users ?? []), ...(except === undefined ? [] : [except])) as NotificationRow[]).map(notificationRow);
      drop(found.map((entry) => entry.id));
      return found;
    },
    sweep: (workspace, before) => {
      sql("DELETE FROM notification_deliveries WHERE notification_id IN (SELECT id FROM notifications WHERE workspace_id = ? AND at < ?)").run(workspace, before);
      sql("DELETE FROM notifications_attention_items WHERE workspace_id = ? AND id IN (SELECT id FROM notifications WHERE workspace_id = ? AND at < ?)").run(workspace, workspace, before);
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
    told: (workspace, user, key, category) => told.get(workspace, user, key, category ?? null, category ?? null) !== undefined,
    mentionOf: (workspace, user, key) => { const row = mentionOf.get(workspace, user, key) as PendingMentionRow | undefined; return row && pendingMentionRow(row); },
    mentionsAt: (workspace, key) => (mentionsAt.all(workspace, key) as PendingMentionRow[]).map(pendingMentionRow),
    putMention: (entry) => {
      dropMention.run(entry.workspace, entry.user, entry.key);
      putMention.run(...pendingMentionValues(entry));
    },
    pendingMention: (workspace, id) => { const row = pendingMention.get(workspace, id) as PendingMentionRow | undefined; return row && pendingMentionRow(row); },
    pendingMentions: (workspace, author) => (pendingMentions.all(workspace, author) as PendingMentionRow[]).map(pendingMentionRow),
    claimMention: (workspace, id, at) => {
      claimMention.run(at, workspace, id);
      const row = pendingMention.get(workspace, id) as PendingMentionRow | undefined;
      return row && row.state === "held" ? pendingMentionRow(row) : undefined;
    },
    settleMention: (workspace, id, end) => (end.unclaimed ? settleUnclaimed : settleMention).run(end.state, end.reason ?? null, end.at, end.order ?? null, workspace, id).changes === 1,
    sweepMentions: (settledBefore, dueBefore) => sweepMentions.run(dueBefore, settledBefore).changes,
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
    putAttentionItem: (item) => void putAttentionItem.run(...attentionItemValues(item)),
    getAttentionItem: (workspace, id) => {
      const row = getAttentionItem.get(workspace, id) as AttentionItemRow | undefined;
      return row && attentionItemFromRow(row);
    },
    listAttentionItems: (workspace, userId, filter = {}) => {
      const where = ["workspace_id = ?", "user_id = ?"];
      const values: unknown[] = [workspace, userId];
      if (filter.states?.length) {
        where.push(`state IN (${marks(filter.states.length)})`);
        values.push(...filter.states);
      }
      if (filter.kind) { where.push("kind = ?"); values.push(filter.kind); }
      if (filter.level) { where.push("level = ?"); values.push(filter.level); }
      const limitClause = filter.limit ? " LIMIT ?" : "";
      if (filter.limit) values.push(filter.limit);
      return (sql(`SELECT * FROM notifications_attention_items WHERE ${where.join(" AND ")} ORDER BY created_at DESC, id DESC${limitClause}`).all(...values) as AttentionItemRow[]).map(attentionItemFromRow);
    },
    listEscalationCandidates: (workspace, nowMs, limit = 500) => {
      const where = [
        "((a.level = 'P0' AND a.state IN ('new', 'presented', 'seen') AND a.escalated_count < 2 AND a.on_behalf_of_user_id IS NULL) OR (a.state = 'snoozed' AND a.snooze_until IS NOT NULL AND a.snooze_until <= ?) OR (a.state IN ('new', 'presented', 'seen', 'snoozed') AND n.expires_at IS NOT NULL AND n.expires_at <= ?))",
      ];
      const values: unknown[] = [nowMs, nowMs];
      if (workspace) { where.unshift("a.workspace_id = ?"); values.unshift(workspace); }
      return (sql(`SELECT a.* FROM notifications_attention_items a LEFT JOIN notifications n ON n.workspace_id = a.workspace_id AND n.id = a.id WHERE ${where.join(" AND ")} ORDER BY a.created_at ASC, a.id ASC LIMIT ?`).all(...values, limit) as AttentionItemRow[]).map(attentionItemFromRow);
    },
    listDigestCandidates: (workspace, userId) => {
      return (sql(`SELECT * FROM notifications_attention_items
        WHERE workspace_id = ? AND user_id = ? AND digested_at IS NULL AND kind <> 'notifications.digest' AND state = 'new'
          AND (level = 'P3' OR (collapsed_at IS NOT NULL AND opened_at IS NULL))
        ORDER BY created_at ASC, id ASC`).all(workspace, userId) as AttentionItemRow[]).map(attentionItemFromRow);
    },
    listDigestPendingUsers: (workspace, limit = 500) => {
      const where = [
        "digested_at IS NULL",
        "kind <> 'notifications.digest'",
        "state = 'new'",
        "(level = 'P3' OR (collapsed_at IS NOT NULL AND opened_at IS NULL))",
      ];
      const values: unknown[] = [];
      if (workspace) { where.unshift("workspace_id = ?"); values.push(workspace); }
      const rows = sql(`SELECT DISTINCT workspace_id, user_id FROM notifications_attention_items WHERE ${where.join(" AND ")} ORDER BY workspace_id ASC, user_id ASC LIMIT ?`)
        .all(...values, limit) as { workspace_id: string; user_id: string }[];
      return rows.map((row) => ({ workspaceId: row.workspace_id, userId: row.user_id }));
    },
    countP0ForDay: (workspace, userId, dayStartMs, dayEndMs) => {
      const rows = sql("SELECT kind FROM notifications_attention_items WHERE workspace_id = ? AND user_id = ? AND level = 'P0' AND created_at >= ? AND created_at < ?")
        .all(workspace, userId, dayStartMs, dayEndMs) as { kind: string }[];
      return { count: rows.length, kinds: rows.map((r) => r.kind) };
    },
    addAttentionHistory: (entry) => void addAttentionHistory.run(...attentionHistoryValues(entry)),
    listAttentionHistory: (workspace, itemId) => (listAttentionHistory.all(workspace, itemId) as AttentionHistoryRow[]).map(attentionHistoryFromRow),
    getAttentionPreferences: (workspace, userId) => {
      const row = getAttentionPreferences.get(workspace, userId) as AttentionPreferencesRow | undefined;
      return row && attentionPreferencesFromRow(row);
    },
    putAttentionPreferences: (prefs) => void putAttentionPreferences.run(...attentionPreferencesValues(prefs)),
    addAttentionMetricEvent: (entry) => void addAttentionMetricEvent.run(...attentionMetricEventValues(entry)),
    listAttentionMetricEvents: (workspace, filter) => {
      const where = ["workspace_id = ?", "at >= ?", "at <= ?"];
      const values: unknown[] = [workspace, filter.from, filter.to];
      if (filter.departmentId) { where.push("department_id = ?"); values.push(filter.departmentId); }
      if (filter.kind) { where.push("kind = ?"); values.push(filter.kind); }
      return (sql(`SELECT * FROM notifications_attention_metrics_events WHERE ${where.join(" AND ")} ORDER BY at ASC, id ASC`).all(...values) as AttentionMetricEventRow[]).map(attentionMetricEventFromRow);
    },
    upsertP0CapAlert: (alert) => void upsertP0CapAlert.run(...p0CapAlertValues(alert)),
    listP0CapAlerts: (workspace, filter = {}) => {
      const where = ["workspace_id = ?"];
      const values: unknown[] = [workspace];
      if (filter.unacknowledgedOnly) where.push("acknowledged_at IS NULL");
      const limitClause = filter.limit ? " LIMIT ?" : "";
      if (filter.limit) values.push(filter.limit);
      return (sql(`SELECT * FROM notifications_p0_cap_alerts WHERE ${where.join(" AND ")} ORDER BY created_at DESC, id DESC${limitClause}`).all(...values) as P0CapAlertRow[]).map(p0CapAlertFromRow);
    },
    acknowledgeP0CapAlert: (workspace, id, actorId, at) => {
      const row = ackP0CapAlert.get(at, actorId, workspace, id) as P0CapAlertRow | undefined;
      return row && p0CapAlertFromRow(row);
    },
    resourceSubscription: (workspace, user, resource) => {
      const row = resourceSub.get(workspace, user, resource.type, resource.id) as ResourceSubscriptionRow | undefined;
      return row && resourceSubscriptionRow(row);
    },
    putResourceSubscription: (entry) => void putResourceSub.run(...resourceSubscriptionValues(entry)),
    deleteResourceSubscription: (workspace, user, resource) => void deleteResourceSub.run(workspace, user, resource.type, resource.id),
    listUserResourceSubscriptions: (workspace, user, resourceType) =>
      (listUserResourceSubs.all(workspace, user, resourceType ?? null, resourceType ?? null) as ResourceSubscriptionRow[]).map(resourceSubscriptionRow),
    listResourceSubscribers: (workspace, resource, kind) =>
      ((kind === "comments" ? listCommentSubs : listEditSubs).all(workspace, resource.type, resource.id) as { user_id: string }[]).map((row) => row.user_id),
  }, { joins: true });
}
