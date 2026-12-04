import type { SecurityAlertRepository } from "@open-workspace/server-core/security-alerts";
import {
  securityAlertColumns, securityAlertOf, securityAlertValues, type SecurityAlertRow,
} from "../schema/security-alerts.ts";
import type { PostgresDatabase } from "./database.ts";

const count = securityAlertColumns.split(",").length;
const insertSql = `INSERT INTO admin_security_alerts (${securityAlertColumns}) VALUES (${
  Array.from({ length: count }, (_, index) => `$${index + 1}`).join(", ")
}) ON CONFLICT (workspace_id, dedupe_key) DO NOTHING RETURNING *`;

export function postgresSecurityAlerts(database: PostgresDatabase): SecurityAlertRepository {
  return {
    async upsert(alert) {
      const inserted = await database.pool.query<SecurityAlertRow>(insertSql, securityAlertValues(alert));
      if (inserted.rows[0]) {
        return { alert: securityAlertOf(inserted.rows[0]), created: true };
      }
      const merged = await database.pool.query<SecurityAlertRow>(
        `UPDATE admin_security_alerts
         SET summary = $1, event_count = GREATEST(event_count, $2), first_seen_at = LEAST(first_seen_at, $3),
             last_seen_at = GREATEST(last_seen_at, $4), updated_at = GREATEST(updated_at, $5), audit_filter = $6
         WHERE workspace_id = $7 AND dedupe_key = $8
         RETURNING *`,
        [
          alert.summary, alert.eventCount, alert.firstSeenAt, alert.lastSeenAt,
          alert.updatedAt, JSON.stringify(alert.auditFilter), alert.workspace, alert.dedupeKey,
        ],
      );
      return { alert: securityAlertOf(merged.rows[0]), created: false };
    },
    async get(workspace, id) {
      const { rows } = await database.pool.query<SecurityAlertRow>(
        "SELECT * FROM admin_security_alerts WHERE workspace_id = $1 AND id = $2",
        [workspace, id],
      );
      return rows[0] ? securityAlertOf(rows[0]) : undefined;
    },
    async list(workspace, filter = {}) {
      const where = ["workspace_id = $1"];
      const values: unknown[] = [workspace];
      if (filter.status) { values.push(filter.status); where.push(`status = $${values.length}`); }
      if (filter.severity) { values.push(filter.severity); where.push(`severity = $${values.length}`); }
      if (filter.kind) { values.push(filter.kind); where.push(`kind = $${values.length}`); }
      if (filter.actorId) { values.push(filter.actorId); where.push(`actor_id = $${values.length}`); }
      values.push(filter.limit ?? 50);
      const { rows } = await database.pool.query<SecurityAlertRow>(
        `SELECT * FROM admin_security_alerts WHERE ${where.join(" AND ")} ORDER BY last_seen_at DESC, id ASC LIMIT $${values.length}`,
        values,
      );
      return rows.map(securityAlertOf);
    },
    async update(workspace, id, patch) {
      const sets = ["status = $1", "updated_by = $2", "updated_at = $3"];
      const values: unknown[] = [patch.status, patch.updatedBy, patch.updatedAt];
      if (patch.assignee !== undefined) {
        values.push(patch.assignee === null || patch.assignee === "" ? null : patch.assignee);
        sets.push(`assignee = $${values.length}`);
      }
      if (patch.resolutionNote !== undefined) {
        values.push(patch.resolutionNote === null || patch.resolutionNote === "" ? null : patch.resolutionNote);
        sets.push(`resolution_note = $${values.length}`);
      }
      values.push(workspace, id);
      const workspaceParam = values.length - 1;
      const idParam = values.length;
      const { rows } = await database.pool.query<SecurityAlertRow>(
        `UPDATE admin_security_alerts SET ${sets.join(", ")} WHERE workspace_id = $${workspaceParam} AND id = $${idParam} RETURNING *`,
        values,
      );
      return rows[0] ? securityAlertOf(rows[0]) : undefined;
    },
    async countOpen(workspace) {
      const { rows } = await database.pool.query<{ n: number }>(
        "SELECT COUNT(*)::integer AS n FROM admin_security_alerts WHERE workspace_id = $1 AND status IN ('open', 'acknowledged')",
        [workspace],
      );
      return Number(rows[0]?.n ?? 0);
    },
  };
}
