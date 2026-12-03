import type { Migration } from "./migration.ts";

const table = `CREATE TABLE personal_contacts (
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  owner_id TEXT NOT NULL, id TEXT NOT NULL, contact TEXT NOT NULL,
  PRIMARY KEY (workspace_id, owner_id, id)
)`;
export const contactTimeMigration: Migration = { id: 324, name: "known last modification time of a personal contact",
  sqlite: "ALTER TABLE personal_contacts ADD COLUMN modified_at INTEGER;", postgres: "ALTER TABLE personal_contacts ADD COLUMN modified_at BIGINT;" };
export const contactsMigration: Migration = { id: 312, name: "personal address books", sqlite: table, postgres: table };
