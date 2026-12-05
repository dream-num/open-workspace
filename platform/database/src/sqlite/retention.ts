import type { RetentionRepository } from "@open-workspace/server-core/retention/repository";
import {
  legalHoldColumns, legalHoldOf, legalHoldValues, retentionRuleColumns, retentionRuleOf, retentionRuleValues,
  type LegalHoldRow, type RetentionRuleRow,
} from "../schema/retention.ts";
import type { SqliteDatabase } from "./database.ts";

export function sqliteRetention(database: SqliteDatabase): RetentionRepository {
  const rulePlaceholders = Array(retentionRuleColumns.split(",").length).fill("?").join(", ");
  const insertRule = database.prepare(
    `INSERT INTO workspace_retention_rules (${retentionRuleColumns}) VALUES (${rulePlaceholders}) ON CONFLICT(workspace_id, id) DO NOTHING`,
  );
  const updateRule = database.prepare(`
    UPDATE workspace_retention_rules
    SET app = ?, name = ?, retention_days = ?, action = ?, enabled = ?, scope = ?, updated_by = ?, updated_at = ?
    WHERE workspace_id = ? AND id = ?
    RETURNING *
  `);
  const selectRule = database.prepare("SELECT * FROM workspace_retention_rules WHERE workspace_id = ? AND id = ?");
  const deleteRule = database.prepare("DELETE FROM workspace_retention_rules WHERE workspace_id = ? AND id = ? RETURNING *");

  const holdPlaceholders = Array(legalHoldColumns.split(",").length).fill("?").join(", ");
  const insertHold = database.prepare(
    `INSERT INTO workspace_legal_holds (${legalHoldColumns}) VALUES (${holdPlaceholders}) RETURNING *`,
  );
  const selectHold = database.prepare("SELECT * FROM workspace_legal_holds WHERE workspace_id = ? AND id = ?");
  const releaseActiveHold = database.prepare(`
    UPDATE workspace_legal_holds
    SET state = 'released', released_by = ?, released_at = ?, release_reason = ?
    WHERE workspace_id = ? AND id = ? AND state = 'active'
    RETURNING *
  `);

  return {
    async listRules(workspace, filter = {}) {
      const where = ["workspace_id = ?"];
      const values: unknown[] = [workspace];
      if (filter.app !== undefined) { where.push("app = ?"); values.push(filter.app); }
      if (filter.enabled !== undefined) { where.push("enabled = ?"); values.push(filter.enabled ? 1 : 0); }
      const rows = database.prepare(
        `SELECT * FROM workspace_retention_rules WHERE ${where.join(" AND ")} ORDER BY app ASC, name ASC, id ASC`,
      ).all(...values) as RetentionRuleRow[];
      return rows.map(retentionRuleOf);
    },

    async getRule(workspace, id) {
      const row = selectRule.get(workspace, id) as RetentionRuleRow | undefined;
      return row ? retentionRuleOf(row) : undefined;
    },

    async saveRule(rule) {
      const inserted = insertRule.run(...retentionRuleValues(rule));
      if (inserted.changes > 0) {
        const row = selectRule.get(rule.workspace, rule.id) as RetentionRuleRow;
        return { rule: retentionRuleOf(row), created: true };
      }
      const updated = updateRule.get(
        rule.app, rule.name, rule.retentionDays, rule.action, rule.enabled ? 1 : 0, rule.scope ?? null,
        rule.updatedBy, rule.updatedAt, rule.workspace, rule.id,
      ) as RetentionRuleRow;
      return { rule: retentionRuleOf(updated), created: false };
    },

    async deleteRule(workspace, id) {
      const row = deleteRule.get(workspace, id) as RetentionRuleRow | undefined;
      return row ? retentionRuleOf(row) : undefined;
    },

    async listHolds(workspace, filter = {}) {
      const where = ["workspace_id = ?"];
      const values: unknown[] = [workspace];
      if (filter.app !== undefined) { where.push("app = ?"); values.push(filter.app); }
      if (filter.state !== undefined) { where.push("state = ?"); values.push(filter.state); }
      const rows = database.prepare(
        `SELECT * FROM workspace_legal_holds WHERE ${where.join(" AND ")} ORDER BY created_at DESC, id ASC`,
      ).all(...values) as LegalHoldRow[];
      return rows.map(legalHoldOf);
    },

    async getHold(workspace, id) {
      const row = selectHold.get(workspace, id) as LegalHoldRow | undefined;
      return row ? legalHoldOf(row) : undefined;
    },

    async createHold(hold) {
      const row = insertHold.get(...legalHoldValues(hold)) as LegalHoldRow;
      return legalHoldOf(row);
    },

    async releaseHold(workspace, id, patch) {
      const updated = releaseActiveHold.get(
        patch.releasedBy, patch.releasedAt, patch.releaseReason ?? null, workspace, id,
      ) as LegalHoldRow | undefined;
      if (updated) return legalHoldOf(updated);
      const existing = selectHold.get(workspace, id) as LegalHoldRow | undefined;
      return existing ? legalHoldOf(existing) : undefined;
    },
  };
}
