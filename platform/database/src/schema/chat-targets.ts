import type { Migration } from "./migration.ts";

// The places on chat platforms a message can go (BR2, BRG-001 to BRG-006): a webhook, whose address and secrets are
// references into the secret store, or a conversation an installed app reaches, by the platform's id, which goes when
// its installation goes. `shown` is the name a target is shown by, folded, so that no two in an organization look alike;
// `address_key` a hash of a webhook's platform and address, so that one address is one target of an organization.
const tables = (time: string) => `
  CREATE TABLE chat_targets (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    platform TEXT NOT NULL,
    connection TEXT NOT NULL CHECK (connection IN ('webhook','app')),
    kind TEXT NOT NULL CHECK (kind IN ('conversation','person')),
    installation_id TEXT REFERENCES chat_platform_installations(id) ON DELETE CASCADE,
    conversation TEXT,
    workspace_name TEXT,
    name TEXT NOT NULL,
    shown TEXT NOT NULL,
    secrets TEXT NOT NULL DEFAULT '{}',
    address_key TEXT,
    audience TEXT NOT NULL,
    tested TEXT,
    created_by TEXT NOT NULL,
    created_at ${time} NOT NULL,
    updated_at ${time} NOT NULL,
    CHECK ((connection = 'app') = (installation_id IS NOT NULL AND conversation IS NOT NULL)),
    CHECK ((connection = 'webhook') = (address_key IS NOT NULL)),
    UNIQUE (workspace_id, shown),
    UNIQUE (workspace_id, address_key),
    UNIQUE (installation_id, conversation)
  );
  CREATE INDEX chat_targets_workspace ON chat_targets(workspace_id);
`;

export const chatTargetsMigrations: Migration[] = [
  { id: 276, name: "identity: chat platform targets", sqlite: tables("INTEGER"), postgres: tables("BIGINT") },
  { id: 321, name: "identity: per-target Bot write consent", sqlite: "ALTER TABLE chat_targets ADD COLUMN paired_write TEXT", postgres: "ALTER TABLE chat_targets ADD COLUMN paired_write TEXT" },
];
export const chatTargetsTables = ["chat_targets"];
