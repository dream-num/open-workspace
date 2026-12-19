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
import { repositoryOf, type PostgresDatabase, type Queryable } from "./database.ts";

/* Notifications in PostgreSQL (schema/notifications.ts). Joins a transaction it is called in, as the outbox does. */
export function postgresNotifications(database: PostgresDatabase): NotificationsRepository {
  const marks = (count: number, from = 1) => Array.from({ length: count }, (_, index) => `$${from + index}`).join(", ");
  /** Removes these notifications with their deliveries and any linked attention rows. */
  const drop = async (on: Queryable, ids: string[]) => {
    if (!ids.length) return;
    await on.query("DELETE FROM notification_deliveries WHERE notification_id = ANY($1)", [ids]);
    await on.query("DELETE FROM notifications_attention_items WHERE id = ANY($1)", [ids]);
    await on.query("DELETE FROM notifications WHERE id = ANY($1)", [ids]);
  };
  const attentionItemUpdateCols = attentionItemColumns.filter((c) => c !== "workspace_id" && c !== "id");
  const prefUpdateCols = attentionPreferencesColumns.filter((c) => c !== "workspace_id" && c !== "user_id");
  return repositoryOf<NotificationsRepository>(database, {
    add: async (on, entry) => (await on.query(`INSERT INTO notifications (${notificationColumns}) VALUES (${marks(notificationColumnCount)})
      ON CONFLICT (workspace_id, user_id, notification_key) DO NOTHING`, notificationValues(entry))).rowCount === 1,
    get: async (on, workspace, id) => { const row = (await on.query<NotificationRow>("SELECT * FROM notifications WHERE workspace_id = $1 AND id = $2", [workspace, id])).rows[0]; return row && notificationRow(row); },
    list: async (on, workspace, user, { before, unread, app, limit, sources, since, resourceId }) => {
      const where = ["workspace_id = $1", "user_id = $2", "listed = 1"];
      const values: unknown[] = [workspace, user];
      if (sources) where.push(sourceCondition(sources, value => { values.push(value); return `$${values.length}`; }));
      if (resourceId !== undefined) {
        values.push(resourceId);
        where.push(`resource_id = $${values.length}`);
      }
      if (since !== undefined) {
        values.push(since);
        where.push(`at >= $${values.length}`);
      }
      if (before !== undefined) {
        values.push(before);
        where.push(`(at, id) < (SELECT at, id FROM notifications WHERE id = $${values.length} AND workspace_id = $1 AND user_id = $2)`);
      }
      if (unread) where.push("read_at IS NULL");
      if (app) { values.push(app); where.push(`app = $${values.length}`); }
      values.push(limit);
      return (await on.query<NotificationRow>(`SELECT * FROM notifications WHERE ${where.join(" AND ")} ORDER BY at DESC, id DESC LIMIT $${values.length}`, values)).rows.map(notificationRow);
    },
    unreadBySource: async (on, workspace, user) => (await on.query<{ app: string; category: string; unread: number }>(
      `SELECT app, category, COUNT(*)::int AS unread FROM notifications WHERE workspace_id = $1 AND user_id = $2
       AND read_at IS NULL AND listed = 1 AND ${activeNotification} GROUP BY app, category`, [workspace, user])).rows,
    unread: async (on, workspace, user) => Number((await on.query<{ n: string }>("SELECT COUNT(*) AS n FROM notifications WHERE workspace_id = $1 AND user_id = $2 AND read_at IS NULL AND listed = 1", [workspace, user])).rows[0].n),
    mark: async (on, workspace, user, ids, readAt) => {
      if (ids && !ids.length) return [];
      const values: unknown[] = [workspace, user];
      let which = "";
      if (ids) { values.push(ids); which = ` AND id = ANY($${values.length})`; }
      if (readAt === null) {
        return (await on.query<{ id: string }>(`UPDATE notifications SET read_at = NULL WHERE workspace_id = $1 AND user_id = $2 AND listed = 1 AND read_at IS NOT NULL${which} RETURNING id`, values)).rows.map((row) => row.id);
      }
      values.push(readAt);
      return (await on.query<{ id: string }>(`UPDATE notifications SET read_at = $${values.length} WHERE workspace_id = $1 AND user_id = $2 AND listed = 1 AND read_at IS NULL${which} RETURNING id`, values)).rows.map((row) => row.id);
    },
    remove: async (on, workspace, user, ids) => {
      if (!ids.length) return [];
      const found = (await on.query<{ id: string }>("SELECT id FROM notifications WHERE workspace_id = $1 AND user_id = $2 AND id = ANY($3)", [workspace, user, ids])).rows.map((row) => row.id);
      await drop(on, found);
      return found;
    },
    withdraw: async (on, workspace, key, users, selection = "unread", except) => {
      const found = (await on.query<NotificationRow>(
        `SELECT * FROM notifications WHERE workspace_id = $1 AND notification_key = $2
         AND ($3::boolean OR read_at IS NULL) AND ($4::text[] IS NULL OR user_id = ANY($4::text[])) AND ($5::text IS NULL OR category <> $5::text) ORDER BY id`,
        [workspace, key, selection === "all", users ?? null, except ?? null],
      )).rows.map(notificationRow);
      await drop(on, found.map((entry) => entry.id));
      return found;
    },
    sweep: async (on, workspace, before) => {
      await on.query("DELETE FROM notification_deliveries WHERE notification_id IN (SELECT id FROM notifications WHERE workspace_id = $1 AND at < $2)", [workspace, before]);
      await on.query("DELETE FROM notifications_attention_items WHERE workspace_id = $1 AND id IN (SELECT id FROM notifications WHERE workspace_id = $1 AND at < $2)", [workspace, before]);
      // The records of stopped ringing belong to no notification any more; they go by their own age.
      await on.query("DELETE FROM notification_deliveries WHERE notification_id LIKE 'stop:%' AND at < $1", [before]);
      return (await on.query("DELETE FROM notifications WHERE workspace_id = $1 AND at < $2", [workspace, before])).rowCount ?? 0;
    },
    preferences: async (on, workspace, user) => (await on.query<PreferenceRow>("SELECT * FROM notification_preferences WHERE workspace_id = $1 AND user_id = $2 ORDER BY app", [workspace, user])).rows.map(preferenceRow),
    async putPreference(on, entry) {
      await on.query(`INSERT INTO notification_preferences (workspace_id, user_id, app, in_app, push, changed_at) VALUES ($1, $2, $3, $4, $5, $6)
        ON CONFLICT (workspace_id, user_id, app) DO UPDATE SET in_app = excluded.in_app, push = excluded.push, changed_at = excluded.changed_at`, preferenceValues(entry));
    },
    resourceSubscription: async (on, workspace, user, resource) => {
      const row = (await on.query<ResourceSubscriptionRow>(
        "SELECT * FROM notification_resource_subscriptions WHERE workspace_id = $1 AND user_id = $2 AND resource_type = $3 AND resource_id = $4",
        [workspace, user, resource.type, resource.id],
      )).rows[0];
      return row && resourceSubscriptionRow(row);
    },
    async putResourceSubscription(on, entry) {
      await on.query(
        `INSERT INTO notification_resource_subscriptions (workspace_id, user_id, resource_type, resource_id, comments_level, edits_level, updated_at) VALUES ($1, $2, $3, $4, $5, $6, $7)
         ON CONFLICT (workspace_id, user_id, resource_type, resource_id) DO UPDATE SET comments_level = excluded.comments_level, edits_level = excluded.edits_level, updated_at = excluded.updated_at`,
        resourceSubscriptionValues(entry),
      );
    },
    async deleteResourceSubscription(on, workspace, user, resource) {
      await on.query(
        "DELETE FROM notification_resource_subscriptions WHERE workspace_id = $1 AND user_id = $2 AND resource_type = $3 AND resource_id = $4",
        [workspace, user, resource.type, resource.id],
      );
    },
    listUserResourceSubscriptions: async (on, workspace, user, resourceType) => (await on.query<ResourceSubscriptionRow>(
      "SELECT * FROM notification_resource_subscriptions WHERE workspace_id = $1 AND user_id = $2 AND ($3::text IS NULL OR resource_type = $3::text) ORDER BY updated_at DESC, resource_id COLLATE \"C\" ASC",
      [workspace, user, resourceType ?? null],
    )).rows.map(resourceSubscriptionRow),
    listResourceSubscribers: async (on, workspace, resource, kind) => (await on.query<{ user_id: string }>(
      kind === "comments"
        ? "SELECT user_id FROM notification_resource_subscriptions WHERE workspace_id = $1 AND resource_type = $2 AND resource_id = $3 AND comments_level = 'all' ORDER BY user_id COLLATE \"C\" ASC"
        : "SELECT user_id FROM notification_resource_subscriptions WHERE workspace_id = $1 AND resource_type = $2 AND resource_id = $3 AND edits_level = 'all' ORDER BY user_id COLLATE \"C\" ASC",
      [workspace, resource.type, resource.id],
    )).rows.map((row) => row.user_id),
    devices: async (on, workspace, user) => (await on.query<DeviceRow>("SELECT * FROM notification_devices WHERE workspace_id = $1 AND user_id = $2 ORDER BY created_at, id", [workspace, user])).rows.map(deviceRow),
    device: async (on, workspace, id) => { const row = (await on.query<DeviceRow>("SELECT * FROM notification_devices WHERE workspace_id = $1 AND id = $2", [workspace, id])).rows[0]; return row && deviceRow(row); },
    deviceByToken: async (on, workspace, service, token) => {
      const row = (await on.query<DeviceRow>("SELECT * FROM notification_devices WHERE workspace_id = $1 AND service = $2 AND token = $3", [workspace, service, token])).rows[0];
      return row && deviceRow(row);
    },
    async putDevice(on, entry) {
      // A token registered again under another device is that device's now.
      await on.query("DELETE FROM notification_devices WHERE workspace_id = $1 AND service = $2 AND token = $3 AND id <> $4", [entry.workspace, entry.service, entry.token, entry.id]);
      await on.query(`INSERT INTO notification_devices (${deviceColumns}) VALUES (${marks(15)})
        ON CONFLICT (id) DO UPDATE SET workspace_id = excluded.workspace_id, user_id = excluded.user_id, service = excluded.service, token = excluded.token,
          voip_token = excluded.voip_token, app_id = excluded.app_id, name = excluded.name, environment = excluded.environment, client = excluded.client,
          created_at = excluded.created_at, seen_at = excluded.seen_at, revoked_at = excluded.revoked_at, revoked_by = excluded.revoked_by, registration = excluded.registration`, deviceValues(entry));
    },
    async finishDevice(on, entry, at, by) {
      const match = "workspace_id = $1 AND user_id = $2 AND id = $3 AND registration IS NOT DISTINCT FROM $4 AND revoked_at IS NULL";
      const values = [entry.workspace, entry.user, entry.id, entry.registration ?? null, at];
      const result = by
        ? await on.query(`UPDATE notification_devices SET revoked_at = $5, revoked_by = $6 WHERE ${match}`, [...values, by])
        : await on.query(`UPDATE notification_devices SET seen_at = GREATEST(seen_at, $5) WHERE ${match}`, values);
      return result.rowCount === 1;
    },
    deliveries: async (on, notification) => (await on.query<DeliveryRow>("SELECT * FROM notification_deliveries WHERE notification_id = $1 ORDER BY at, device_id", [notification])).rows.map(deliveryRow),
    async putDelivery(on, entry) {
      await on.query(`INSERT INTO notification_deliveries (notification_id, device_id, state, at, detail) VALUES ($1, $2, $3, $4, $5)
        ON CONFLICT (notification_id, device_id) DO UPDATE SET state = excluded.state, at = excluded.at, detail = excluded.detail`, deliveryValues(entry));
    },
    told: async (on, workspace, user, key, category) =>
      (await on.query("SELECT 1 FROM notifications WHERE workspace_id = $1 AND user_id = $2 AND notification_key = $3 AND ($4::text IS NULL OR category = $4::text)", [workspace, user, key, category ?? null])).rows.length > 0,
    mentionOf: async (on, workspace, user, key) => {
      const row = (await on.query<PendingMentionRow>("SELECT * FROM notification_pending_mentions WHERE workspace_id = $1 AND user_id = $2 AND notification_key = $3", [workspace, user, key])).rows[0];
      return row && pendingMentionRow(row);
    },
    mentionsAt: async (on, workspace, key) => (await on.query<PendingMentionRow>(
      "SELECT * FROM notification_pending_mentions WHERE workspace_id = $1 AND notification_key = $2 ORDER BY id", [workspace, key])).rows.map(pendingMentionRow),
    async putMention(on, entry) {
      await on.query("DELETE FROM notification_pending_mentions WHERE workspace_id = $1 AND user_id = $2 AND notification_key = $3", [entry.workspace, entry.user, entry.key]);
      await on.query(`INSERT INTO notification_pending_mentions (${pendingMentionColumns}) VALUES (${marks(pendingMentionColumnCount)})`, pendingMentionValues(entry));
    },
    pendingMention: async (on, workspace, id) => {
      const row = (await on.query<PendingMentionRow>("SELECT * FROM notification_pending_mentions WHERE workspace_id = $1 AND id = $2", [workspace, id])).rows[0];
      return row && pendingMentionRow(row);
    },
    pendingMentions: async (on, workspace, author) => (await on.query<PendingMentionRow>(
      "SELECT * FROM notification_pending_mentions WHERE workspace_id = $1 AND author_id = $2 AND user_id <> '' AND state = 'held' AND claimed_at IS NULL ORDER BY due_at, id", [workspace, author])).rows.map(pendingMentionRow),
    claimMention: async (on, workspace, id, at) => {
      const row = (await on.query<PendingMentionRow>(
        "UPDATE notification_pending_mentions SET claimed_at = COALESCE(claimed_at, $3) WHERE workspace_id = $1 AND id = $2 AND state = 'held' RETURNING *", [workspace, id, at])).rows[0];
      return row && pendingMentionRow(row);
    },
    settleMention: async (on, workspace, id, end) => (await on.query(
      `UPDATE notification_pending_mentions SET state = $3, reason = $4, settled_at = $5, event_order = COALESCE($6::bigint, event_order)
       WHERE workspace_id = $1 AND id = $2 AND state = 'held'${end.unclaimed ? " AND claimed_at IS NULL" : ""}`,
      [workspace, id, end.state, end.reason ?? null, end.at, end.order ?? null])).rowCount === 1,
    sweepMentions: async (on, settledBefore, dueBefore) => (await on.query(
      // Each half is answered by an index of its own: what is still held by its due time, what ended by when it ended.
      "DELETE FROM notification_pending_mentions WHERE (state = 'held' AND due_at < $2) OR (settled_at < $1 AND state <> 'held')", [settledBefore, dueBefore])).rowCount ?? 0,
    async putNotice(on, entry) {
      await on.query(`INSERT INTO notification_notices (${noticeColumns}) VALUES (${marks(13)})
        ON CONFLICT (id) DO UPDATE SET state = excluded.state, recipients = excluded.recipients, sent_at = excluded.sent_at, detail = excluded.detail,
          audience = excluded.audience, channels = excluded.channels, title = excluded.title, body = excluded.body, urgency = excluded.urgency`, noticeValues(entry));
    },
    notice: async (on, workspace, id) => { const row = (await on.query<NoticeRow>("SELECT * FROM notification_notices WHERE workspace_id = $1 AND id = $2", [workspace, id])).rows[0]; return row && noticeRow(row); },
    notices: async (on, workspace, { before, limit }) => {
      const values: unknown[] = [workspace, limit];
      let older = "";
      if (before !== undefined) { values.push(before); older = " AND (created_at, id) < (SELECT created_at, id FROM notification_notices WHERE id = $3 AND workspace_id = $1)"; }
      return (await on.query<NoticeRow>(`SELECT * FROM notification_notices WHERE workspace_id = $1${older} ORDER BY created_at DESC, id DESC LIMIT $2`, values)).rows.map(noticeRow);
    },
    mailState: async (on, scope) => { const row = (await on.query<MailStateRow>("SELECT * FROM notification_mail_state WHERE scope = $1", [scope])).rows[0]; return row && mailStateRow(row); },
    async recordMail(on, scope, outcome) {
      if ("sentAt" in outcome) {
        await on.query(`INSERT INTO notification_mail_state (scope, sent_at) VALUES ($1, $2)
          ON CONFLICT (scope) DO UPDATE SET sent_at = GREATEST(notification_mail_state.sent_at, excluded.sent_at)`, [scope, outcome.sentAt]);
        return;
      }
      await on.query(`INSERT INTO notification_mail_state (scope, failed_at, failure) VALUES ($1, $2, $3)
        ON CONFLICT (scope) DO UPDATE SET
          failure = CASE WHEN notification_mail_state.failed_at IS NULL OR notification_mail_state.failed_at < excluded.failed_at THEN excluded.failure ELSE notification_mail_state.failure END,
          failed_at = GREATEST(notification_mail_state.failed_at, excluded.failed_at)`, [scope, outcome.failedAt, outcome.failure]);
    },
    async putAttentionItem(on, item) {
      await on.query(
        `INSERT INTO notifications_attention_items (${attentionItemColumns.join(", ")}) VALUES (${marks(attentionItemColumns.length)})
         ON CONFLICT (workspace_id, id) DO UPDATE SET ${attentionItemUpdateCols.map((c) => `${c} = excluded.${c}`).join(", ")}`,
        attentionItemValues(item),
      );
    },
    getAttentionItem: async (on, workspace, id) => {
      const row = (await on.query<AttentionItemRow>("SELECT * FROM notifications_attention_items WHERE workspace_id = $1 AND id = $2", [workspace, id])).rows[0];
      return row && attentionItemFromRow(row);
    },
    listAttentionItems: async (on, workspace, userId, filter = {}) => {
      const where = ["workspace_id = $1", "user_id = $2"];
      const values: unknown[] = [workspace, userId];
      if (filter.states?.length) {
        values.push([...filter.states]);
        where.push(`state = ANY($${values.length}::text[])`);
      }
      if (filter.kind) { values.push(filter.kind); where.push(`kind = $${values.length}`); }
      if (filter.level) { values.push(filter.level); where.push(`level = $${values.length}`); }
      let limitClause = "";
      if (filter.limit) { values.push(filter.limit); limitClause = ` LIMIT $${values.length}`; }
      return (await on.query<AttentionItemRow>(
        `SELECT * FROM notifications_attention_items WHERE ${where.join(" AND ")} ORDER BY created_at DESC, id COLLATE "C" DESC${limitClause}`,
        values,
      )).rows.map(attentionItemFromRow);
    },
    listEscalationCandidates: async (on, workspace, nowMs, limit = 500) => {
      const values: unknown[] = [nowMs];
      const where = [
        "((a.level = 'P0' AND a.state IN ('new', 'presented', 'seen') AND a.escalated_count < 2 AND a.on_behalf_of_user_id IS NULL) OR (a.state = 'snoozed' AND a.snooze_until IS NOT NULL AND a.snooze_until <= $1) OR (a.state IN ('new', 'presented', 'seen', 'snoozed') AND n.expires_at IS NOT NULL AND n.expires_at <= $1))",
      ];
      if (workspace) {
        values.push(workspace);
        where.unshift(`a.workspace_id = $${values.length}`);
      }
      values.push(limit);
      return (await on.query<AttentionItemRow>(
        `SELECT a.* FROM notifications_attention_items a LEFT JOIN notifications n ON n.workspace_id = a.workspace_id AND n.id = a.id WHERE ${where.join(" AND ")} ORDER BY a.created_at ASC, a.id COLLATE "C" ASC LIMIT $${values.length}`,
        values,
      )).rows.map(attentionItemFromRow);
    },
    listDigestCandidates: async (on, workspace, userId) => {
      return (await on.query<AttentionItemRow>(
        `SELECT * FROM notifications_attention_items
         WHERE workspace_id = $1 AND user_id = $2 AND digested_at IS NULL AND kind <> 'notifications.digest' AND state = 'new'
           AND (level = 'P3' OR (collapsed_at IS NOT NULL AND opened_at IS NULL))
         ORDER BY created_at ASC, id COLLATE "C" ASC`,
        [workspace, userId],
      )).rows.map(attentionItemFromRow);
    },
    listDigestPendingUsers: async (on, workspace, limit = 500) => {
      const where = [
        "digested_at IS NULL",
        "kind <> 'notifications.digest'",
        "state = 'new'",
        "(level = 'P3' OR (collapsed_at IS NOT NULL AND opened_at IS NULL))",
      ];
      const values: unknown[] = [];
      if (workspace) { values.push(workspace); where.unshift(`workspace_id = $${values.length}`); }
      values.push(limit);
      const rows = (await on.query<{ workspace_id: string; user_id: string }>(
        `SELECT DISTINCT workspace_id, user_id FROM notifications_attention_items WHERE ${where.join(" AND ")} ORDER BY workspace_id COLLATE "C" ASC, user_id COLLATE "C" ASC LIMIT $${values.length}`,
        values,
      )).rows;
      return rows.map((row) => ({ workspaceId: row.workspace_id, userId: row.user_id }));
    },
    countP0ForDay: async (on, workspace, userId, dayStartMs, dayEndMs) => {
      const rows = (await on.query<{ kind: string }>(
        "SELECT kind FROM notifications_attention_items WHERE workspace_id = $1 AND user_id = $2 AND level = 'P0' AND created_at >= $3 AND created_at < $4",
        [workspace, userId, dayStartMs, dayEndMs],
      )).rows;
      return { count: rows.length, kinds: rows.map((r) => r.kind) };
    },
    async addAttentionHistory(on, entry) {
      await on.query(
        `INSERT INTO notifications_attention_history (${attentionHistoryColumns.join(", ")}) VALUES (${marks(attentionHistoryColumns.length)})`,
        attentionHistoryValues(entry),
      );
    },
    listAttentionHistory: async (on, workspace, itemId) => {
      return (await on.query<AttentionHistoryRow>(
        'SELECT * FROM notifications_attention_history WHERE workspace_id = $1 AND item_id = $2 ORDER BY at ASC, id COLLATE "C" ASC',
        [workspace, itemId],
      )).rows.map(attentionHistoryFromRow);
    },
    getAttentionPreferences: async (on, workspace, userId) => {
      const row = (await on.query<AttentionPreferencesRow>(
        "SELECT * FROM notifications_attention_preferences WHERE workspace_id = $1 AND user_id = $2",
        [workspace, userId],
      )).rows[0];
      return row && attentionPreferencesFromRow(row);
    },
    async putAttentionPreferences(on, prefs) {
      await on.query(
        `INSERT INTO notifications_attention_preferences (${attentionPreferencesColumns.join(", ")}) VALUES (${marks(attentionPreferencesColumns.length)})
         ON CONFLICT (workspace_id, user_id) DO UPDATE SET ${prefUpdateCols.map((c) => `${c} = excluded.${c}`).join(", ")}`,
        attentionPreferencesValues(prefs),
      );
    },
    async addAttentionMetricEvent(on, entry) {
      await on.query(
        `INSERT INTO notifications_attention_metrics_events (${attentionMetricEventColumns.join(", ")}) VALUES (${marks(attentionMetricEventColumns.length)})`,
        attentionMetricEventValues(entry),
      );
    },
    listAttentionMetricEvents: async (on, workspace, filter) => {
      const where = ["workspace_id = $1", "at >= $2", "at <= $3"];
      const values: unknown[] = [workspace, filter.from, filter.to];
      if (filter.departmentId) { values.push(filter.departmentId); where.push(`department_id = $${values.length}`); }
      if (filter.kind) { values.push(filter.kind); where.push(`kind = $${values.length}`); }
      return (await on.query<AttentionMetricEventRow>(
        `SELECT * FROM notifications_attention_metrics_events WHERE ${where.join(" AND ")} ORDER BY at ASC, id COLLATE "C" ASC`,
        values,
      )).rows.map(attentionMetricEventFromRow);
    },
    async upsertP0CapAlert(on, alert) {
      await on.query(
        `INSERT INTO notifications_p0_cap_alerts (${p0CapAlertColumns.join(", ")}) VALUES (${marks(p0CapAlertColumns.length)})
         ON CONFLICT (workspace_id, day, user_key) DO UPDATE SET p0_count = excluded.p0_count, cap = excluded.cap, top_kinds_json = excluded.top_kinds_json`,
        p0CapAlertValues(alert),
      );
    },
    listP0CapAlerts: async (on, workspace, filter = {}) => {
      const where = ["workspace_id = $1"];
      const values: unknown[] = [workspace];
      if (filter.unacknowledgedOnly) where.push("acknowledged_at IS NULL");
      let limitClause = "";
      if (filter.limit) { values.push(filter.limit); limitClause = ` LIMIT $${values.length}`; }
      return (await on.query<P0CapAlertRow>(
        `SELECT * FROM notifications_p0_cap_alerts WHERE ${where.join(" AND ")} ORDER BY created_at DESC, id COLLATE "C" DESC${limitClause}`,
        values,
      )).rows.map(p0CapAlertFromRow);
    },
    acknowledgeP0CapAlert: async (on, workspace, id, actorId, at) => {
      const row = (await on.query<P0CapAlertRow>(
        "UPDATE notifications_p0_cap_alerts SET acknowledged_at = $1, acknowledged_by = $2 WHERE workspace_id = $3 AND id = $4 RETURNING *",
        [at, actorId, workspace, id],
      )).rows[0];
      return row && p0CapAlertFromRow(row);
    },
  }, { lock: "notifications", joins: true });
}
