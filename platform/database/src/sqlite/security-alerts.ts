import type { SecurityAlertRepository } from "@open-workspace/server-core/security-alerts";
import {
  securityAlertColumns, securityAlertOf, securityAlertValues, type SecurityAlertRow,
} from "../schema/security-alerts.ts";
import type { SqliteDatabase } from "./database.ts";

export function sqliteSecurityAlerts(database: SqliteDatabase): SecurityAlertRepository {
  const placeholders = Array(securityAlertColumns.split(",").length).fill("?").join(", ");
  const insert = database.prepare(`INSERT INTO admin_security_alerts (${securityAlertColumns}) VALUES (${placeholders}) ON CONFLICT(workspace_id, dedupe_key) DO NOTHING`);
  const selectByDedupe = database.prepare("SELECT * FROM admin_security_alerts WHERE workspace_id = ? AND dedupe_key = ?");
  const mergeDedupe = database.prepare(`
    UPDATE admin_security_alerts
    SET summary = ?, event_count = MAX(event_count, ?), first_seen_at = MIN(first_seen_at, ?),
        last_seen_at = MAX(last_seen_at, ?), updated_at = MAX(updated_at, ?), audit_filter = ?
    WHERE workspace_id = ? AND dedupe_key = ?
    RETURNING *
  `);
  const selectOne = database.prepare("SELECT * FROM admin_security_alerts WHERE workspace_id = ? AND id = ?");
  const countOpen = database.prepare("SELECT COUNT(*) AS n FROM admin_security_alerts WHERE workspace_id = ? AND status IN ('open', 'acknowledged')");

  return {
    async upsert(alert) {
      const inserted = insert.run(...securityAlertValues(alert));
      if (inserted.changes > 0) {
        const row = selectByDedupe.get(alert.workspace, alert.dedupeKey) as SecurityAlertRow;
        return { alert: securityAlertOf(row), created: true };
      }
      const merged = mergeDedupe.get(
        alert.summary, alert.eventCount, alert.firstSeenAt, alert.lastSeenAt,
        alert.updatedAt, JSON.stringify(alert.auditFilter), alert.workspace, alert.dedupeKey,
      ) as SecurityAlertRow;
      return { alert: securityAlertOf(merged), created: false };
    },
    async get(workspace, id) {
      const row = selectOne.get(workspace, id) as SecurityAlertRow | undefined;
      return row ? securityAlertOf(row) : undefined;
    },
    async list(workspace, filter = {}) {
      const where = ["workspace_id = ?"];
      const values: unknown[] = [workspace];
      if (filter.status) { where.push("status = ?"); values.push(filter.status); }
      if (filter.severity) { where.push("severity = ?"); values.push(filter.severity); }
      if (filter.kind) { where.push("kind = ?"); values.push(filter.kind); }
      if (filter.actorId) { where.push("actor_id = ?"); values.push(filter.actorId); }
      const limit = filter.limit ?? 50;
      const rows = database.prepare(
        `SELECT * FROM admin_security_alerts WHERE ${where.join(" AND ")} ORDER BY last_seen_at DESC, id ASC LIMIT ?`,
      ).all(...values, limit) as SecurityAlertRow[];
      return rows.map(securityAlertOf);
    },
    async update(workspace, id, patch) {
      const sets = ["status = ?", "updated_by = ?", "updated_at = ?"];
      const values: unknown[] = [patch.status, patch.updatedBy, patch.updatedAt];
      if (patch.assignee !== undefined) {
        sets.push("assignee = ?");
        values.push(patch.assignee === null || patch.assignee === "" ? null : patch.assignee);
      }
      if (patch.resolutionNote !== undefined) {
        sets.push("resolution_note = ?");
        values.push(patch.resolutionNote === null || patch.resolutionNote === "" ? null : patch.resolutionNote);
      }
      const row = database.prepare(
        `UPDATE admin_security_alerts SET ${sets.join(", ")} WHERE workspace_id = ? AND id = ? RETURNING *`,
      ).get(...values, workspace, id) as SecurityAlertRow | undefined;
      return row ? securityAlertOf(row) : undefined;
    },
    async countOpen(workspace) {
      return Number((countOpen.get(workspace) as { n: number }).n);
    },
  };
}
