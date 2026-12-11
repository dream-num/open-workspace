import type { Migration } from "./migration.ts";

const table = `CREATE TABLE personal_contacts (
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  owner_id TEXT NOT NULL, id TEXT NOT NULL, contact TEXT NOT NULL,
  PRIMARY KEY (workspace_id, owner_id, id)
)`;
export const contactTimeMigration: Migration = { id: 324, name: "known last modification time of a personal contact",
  sqlite: "ALTER TABLE personal_contacts ADD COLUMN modified_at INTEGER;", postgres: "ALTER TABLE personal_contacts ADD COLUMN modified_at BIGINT;" };
export const contactsMigration: Migration = { id: 312, name: "personal address books", sqlite: table, postgres: table };

const bp50Schema = (bigint: "INTEGER" | "BIGINT") => `
CREATE TABLE contact_labels (
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  owner_id TEXT NOT NULL,
  id TEXT NOT NULL,
  name TEXT NOT NULL,
  color TEXT,
  created_at ${bigint} NOT NULL,
  updated_at ${bigint} NOT NULL,
  PRIMARY KEY (workspace_id, owner_id, id)
);
CREATE INDEX idx_contact_labels_owner ON contact_labels(workspace_id, owner_id);

CREATE TABLE contact_label_members (
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  owner_id TEXT NOT NULL,
  label_id TEXT NOT NULL,
  contact_id TEXT NOT NULL,
  PRIMARY KEY (workspace_id, owner_id, label_id, contact_id),
  FOREIGN KEY (workspace_id, owner_id, label_id) REFERENCES contact_labels(workspace_id, owner_id, id) ON DELETE CASCADE,
  FOREIGN KEY (workspace_id, owner_id, contact_id) REFERENCES personal_contacts(workspace_id, owner_id, id) ON DELETE CASCADE
);
CREATE INDEX idx_contact_label_members_contact ON contact_label_members(workspace_id, owner_id, contact_id);

CREATE TABLE other_contacts (
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  owner_id TEXT NOT NULL,
  id TEXT NOT NULL,
  email TEXT NOT NULL,
  name TEXT NOT NULL,
  phone TEXT,
  source TEXT NOT NULL,
  interaction_count INTEGER NOT NULL DEFAULT 1,
  first_seen_at ${bigint} NOT NULL,
  last_seen_at ${bigint} NOT NULL,
  dismissed INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (workspace_id, owner_id, id),
  UNIQUE (workspace_id, owner_id, email)
);
CREATE INDEX idx_other_contacts_owner ON other_contacts(workspace_id, owner_id, dismissed, last_seen_at);

CREATE TABLE shared_external_contacts (
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  id TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1,
  contact TEXT NOT NULL,
  created_by TEXT NOT NULL,
  created_at ${bigint} NOT NULL,
  updated_at ${bigint} NOT NULL,
  PRIMARY KEY (workspace_id, id)
);
CREATE INDEX idx_shared_external_contacts_workspace ON shared_external_contacts(workspace_id);

CREATE TABLE contact_sync_state (
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  owner_id TEXT NOT NULL,
  ctag TEXT NOT NULL,
  updated_at ${bigint} NOT NULL,
  PRIMARY KEY (workspace_id, owner_id)
);
`;

export const contactsBp50Migration: Migration = {
  id: 490,
  name: "contacts labels, other contacts, shared external contacts and carddav sync state",
  sqlite: bp50Schema("INTEGER"),
  postgres: bp50Schema("BIGINT"),
};

export const contactsBp50Tables = [
  "contact_labels",
  "contact_label_members",
  "other_contacts",
  "shared_external_contacts",
  "contact_sync_state",
] as const;

const recoverySchema = (time: string) => `
ALTER TABLE personal_contacts ADD COLUMN interactions INTEGER NOT NULL DEFAULT 0;
CREATE TABLE contact_trash (
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  owner_id TEXT NOT NULL, id TEXT NOT NULL, deleted_at ${time} NOT NULL, entry TEXT NOT NULL,
  PRIMARY KEY (workspace_id, owner_id, id)
);
CREATE INDEX contact_trash_age ON contact_trash(deleted_at);
CREATE TABLE dismissed_contact_pairs (
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  owner_id TEXT NOT NULL, pair TEXT NOT NULL, PRIMARY KEY (workspace_id, owner_id, pair)
);`;

export const contactRecoveryMigration: Migration = {
  id: 835, name: "recoverable personal contacts and dismissed duplicate suggestions",
  sqlite: recoverySchema("INTEGER"), postgres: recoverySchema("BIGINT"),
};
