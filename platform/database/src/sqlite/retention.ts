import type { RetentionRepository } from "@open-workspace/server-core/retention/repository";
import {
  legalHoldColumns, legalHoldOf, legalHoldValues, retentionRuleColumns, retentionRuleOf, retentionRuleValues,
  type LegalHoldRow, type RetentionRuleRow,
} from "../schema/retention.ts";
import type { SqliteDatabase } from "./database.ts";

export function sqliteRetention(database: SqliteDatabase): RetentionRepository {
  const rulePlaceholders = Array(retentionRuleColumns.split(",").length).fill("?").join(", ");
  const upsertRule = database.prepare(`
    INSERT INTO workspace_retention_rules (${retentionRuleColumns}) VALUES (${rulePlaceholders})
    ON CONFLICT(workspace_id, id) DO UPDATE SET
      app = excluded.app,
      name = excluded.name,
      retention_days = excluded.retention_days,
      action = excluded.action,
      enabled = excluded.enabled,
      scope = excluded.scope,
      updated_by = excluded.updated_by,
      updated_at = excluded.updated_at
    RETURNING *
  `);
  const selectRule = database.prepare("SELECT * FROM workspace_retention_rules WHERE workspace_id = ? AND id = ?");
  const deleteRule = database.prepare("DELETE FROM workspace_retention_rules WHERE workspace_id = ? AND id = ? RETURNING *");
  const saveRuleTx = database.transaction((rule: Parameters<typeof retentionRuleValues>[0]) => {
    const existed = Boolean(selectRule.get(rule.workspace, rule.id));
    const row = upsertRule.get(...retentionRuleValues(rule)) as RetentionRuleRow;
    return { rule: retentionRuleOf(row), created: !existed };
  });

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
      return saveRuleTx(rule);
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
