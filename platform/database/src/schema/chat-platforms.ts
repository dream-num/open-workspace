import type { Migration } from "./migration.ts";

const tables = (time: string) => `
  CREATE TABLE chat_platform_installations (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    platform TEXT NOT NULL,
    installation TEXT NOT NULL,
    bot_user_id TEXT NOT NULL,
    signing_ref TEXT,
    token_ref TEXT,
    state TEXT NOT NULL CHECK (state IN ('pending','active','off')),
    created_by TEXT NOT NULL,
    created_at ${time} NOT NULL,
    updated_at ${time} NOT NULL,
    UNIQUE (platform, installation)
  );
  CREATE INDEX chat_platform_installations_workspace ON chat_platform_installations(workspace_id);
  CREATE TABLE chat_platform_deliveries (
    installation_id TEXT NOT NULL REFERENCES chat_platform_installations(id) ON DELETE CASCADE,
    delivery_id TEXT NOT NULL,
    received_at ${time} NOT NULL,
    outcome TEXT NOT NULL,
    mention TEXT,
    state TEXT NOT NULL CHECK (state IN ('received','handed','refused')),
    PRIMARY KEY (installation_id, delivery_id)
  );
  CREATE INDEX chat_platform_deliveries_age ON chat_platform_deliveries(installation_id, received_at);
`;

export const chatPlatformMigration: Migration = {
  id: 240, name: "identity: chat platform installations and durable deliveries", sqlite: tables("INTEGER"), postgres: tables("BIGINT"),
};
