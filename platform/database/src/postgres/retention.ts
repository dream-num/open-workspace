import type { RetentionRepository } from "@open-workspace/server-core/retention/repository";
import {
  legalHoldColumns, legalHoldOf, legalHoldValues, retentionRuleColumns, retentionRuleOf, retentionRuleValues,
  type LegalHoldRow, type RetentionRuleRow,
} from "../schema/retention.ts";
import type { PostgresDatabase } from "./database.ts";

const ruleColumnCount = retentionRuleColumns.split(",").length;
const insertRuleSql = `INSERT INTO workspace_retention_rules (${retentionRuleColumns}) VALUES (${
  Array.from({ length: ruleColumnCount }, (_, index) => `$${index + 1}`).join(", ")
}) ON CONFLICT (workspace_id, id) DO NOTHING RETURNING *`;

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
      const inserted = await database.pool.query<RetentionRuleRow>(insertRuleSql, retentionRuleValues(rule));
      if (inserted.rows[0]) {
        return { rule: retentionRuleOf(inserted.rows[0]), created: true };
      }
      const updated = await database.pool.query<RetentionRuleRow>(
        `UPDATE workspace_retention_rules
         SET app = $1, name = $2, retention_days = $3, action = $4, enabled = $5, scope = $6, updated_by = $7, updated_at = $8
         WHERE workspace_id = $9 AND id = $10
         RETURNING *`,
        [
          rule.app, rule.name, rule.retentionDays, rule.action, rule.enabled ? 1 : 0, rule.scope ?? null,
          rule.updatedBy, rule.updatedAt, rule.workspace, rule.id,
        ],
      );
      return { rule: retentionRuleOf(updated.rows[0]), created: false };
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
