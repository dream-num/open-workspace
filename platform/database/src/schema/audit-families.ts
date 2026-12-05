import type { Migration } from "./migration.ts";

/*
 * Audit families & Takeout parity (BP37; AUD-BP-001 to AUD-BP-006), migration 560:
 * - Adds `scope` ('organization' | 'personal') to `data_exports` so member self-service Takeout exports
 *   coexist cleanly with organization exports under the same workspace-scoped lifecycle and retention rules.
 * - Adds capability prefix index on `audit_log` so per-family audit queries stay fast on both SQLite and PostgreSQL.
 */
const sql = `
  ALTER TABLE data_exports ADD COLUMN scope TEXT NOT NULL DEFAULT 'organization';
  CREATE INDEX IF NOT EXISTS idx_data_exports_workspace_scope ON data_exports (workspace_id, scope, created_at DESC, id ASC);
  CREATE INDEX IF NOT EXISTS audit_log_workspace_cap ON audit_log (workspace_id, capability, seq DESC);
`;

export const auditFamiliesMigration: Migration = {
  id: 560,
  name: "audit families capability index and data export scope",
  sqlite: sql,
  postgres: sql,
};
