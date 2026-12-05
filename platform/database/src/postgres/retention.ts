import type { RetentionRepository } from "@open-workspace/server-core/retention/repository";
import {
  legalHoldColumns, legalHoldOf, legalHoldValues, retentionRuleColumns, retentionRuleOf, retentionRuleValues,
  type LegalHoldRow, type RetentionRuleRow,
} from "../schema/retention.ts";
import type { PostgresDatabase } from "./database.ts";

const ruleColumnCount = retentionRuleColumns.split(",").length;
const upsertRuleSql = `INSERT INTO workspace_retention_rules (${retentionRuleColumns}) VALUES (${
  Array.from({ length: ruleColumnCount }, (_, index) => `$${index + 1}`).join(", ")
}) ON CONFLICT (workspace_id, id) DO UPDATE SET
  app = EXCLUDED.app,
  name = EXCLUDED.name,
  retention_days = EXCLUDED.retention_days,
  action = EXCLUDED.action,
  enabled = EXCLUDED.enabled,
  scope = EXCLUDED.scope,
  updated_by = EXCLUDED.updated_by,
  updated_at = EXCLUDED.updated_at
RETURNING *, (xmax = 0) AS created`;

const holdColumnCount = legalHoldColumns.split(",").length;
const insertHoldSql = `INSERT INTO workspace_legal_holds (${legalHoldColumns}) VALUES (${
  Array.from({ length: holdColumnCount }, (_, index) => `$${index + 1}`).join(", ")
}) RETURNING *`;

export function postgresRetention(database: PostgresDatabase): RetentionRepository {
  return {
    async listRules(workspace, filter = {}) {
      const where = ["workspace_id = $1"];
      const values: unknown[] = [workspace];
      if (filter.app !== undefined) { values.push(filter.app); where.push(`app = $${values.length}`); }
      if (filter.enabled !== undefined) { values.push(filter.enabled ? 1 : 0); where.push(`enabled = $${values.length}`); }
      const { rows } = await database.pool.query<RetentionRuleRow>(
        `SELECT * FROM workspace_retention_rules WHERE ${where.join(" AND ")} ORDER BY app ASC, name ASC, id ASC`,
        values,
      );
      return rows.map(retentionRuleOf);
    },

    async getRule(workspace, id) {
      const { rows } = await database.pool.query<RetentionRuleRow>(
        "SELECT * FROM workspace_retention_rules WHERE workspace_id = $1 AND id = $2",
        [workspace, id],
      );
      return rows[0] ? retentionRuleOf(rows[0]) : undefined;
    },

    async saveRule(rule) {
      const { rows } = await database.pool.query<RetentionRuleRow & { created: boolean }>(
        upsertRuleSql,
        retentionRuleValues(rule),
      );
      return { rule: retentionRuleOf(rows[0]), created: Boolean(rows[0].created) };
    },

    async deleteRule(workspace, id) {
      const { rows } = await database.pool.query<RetentionRuleRow>(
        "DELETE FROM workspace_retention_rules WHERE workspace_id = $1 AND id = $2 RETURNING *",
        [workspace, id],
      );
      return rows[0] ? retentionRuleOf(rows[0]) : undefined;
    },

    async listHolds(workspace, filter = {}) {
      const where = ["workspace_id = $1"];
      const values: unknown[] = [workspace];
      if (filter.app !== undefined) { values.push(filter.app); where.push(`app = $${values.length}`); }
      if (filter.state !== undefined) { values.push(filter.state); where.push(`state = $${values.length}`); }
      const { rows } = await database.pool.query<LegalHoldRow>(
        `SELECT * FROM workspace_legal_holds WHERE ${where.join(" AND ")} ORDER BY created_at DESC, id ASC`,
        values,
      );
      return rows.map(legalHoldOf);
    },

    async getHold(workspace, id) {
      const { rows } = await database.pool.query<LegalHoldRow>(
        "SELECT * FROM workspace_legal_holds WHERE workspace_id = $1 AND id = $2",
        [workspace, id],
      );
      return rows[0] ? legalHoldOf(rows[0]) : undefined;
    },

    async createHold(hold) {
      const { rows } = await database.pool.query<LegalHoldRow>(insertHoldSql, legalHoldValues(hold));
      return legalHoldOf(rows[0]);
    },

    async releaseHold(workspace, id, patch) {
      const updated = await database.pool.query<LegalHoldRow>(
        `UPDATE workspace_legal_holds
         SET state = 'released', released_by = $1, released_at = $2, release_reason = $3
         WHERE workspace_id = $4 AND id = $5 AND state = 'active'
         RETURNING *`,
        [patch.releasedBy, patch.releasedAt, patch.releaseReason ?? null, workspace, id],
      );
      if (updated.rows[0]) return legalHoldOf(updated.rows[0]);
      const existing = await database.pool.query<LegalHoldRow>(
        "SELECT * FROM workspace_legal_holds WHERE workspace_id = $1 AND id = $2",
        [workspace, id],
      );
      return existing.rows[0] ? legalHoldOf(existing.rows[0]) : undefined;
    },
  };
}
