import type { Migration } from "./migration.ts";

const table = `CREATE TABLE personal_contacts (
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  owner_id TEXT NOT NULL, id TEXT NOT NULL, contact TEXT NOT NULL,
  PRIMARY KEY (workspace_id, owner_id, id)
)`;
export const contactsMigration: Migration = { id: 312, name: "personal address books", sqlite: table, postgres: table };
