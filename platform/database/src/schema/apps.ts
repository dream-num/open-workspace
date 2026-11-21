import type { Migration } from "./migration.ts";

/*
 * Apps and programs signing in (K1, modules/identity): the apps that registered, each organization's word on them,
 * the grants people gave them, and the codes and tokens made from those grants, kept as hashes. A task an app asked
 * for remembers the grant, so that taking it back stops the task too.
 */

const tables = (big: string) => `
  CREATE TABLE oauth_clients (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    redirect_uris TEXT NOT NULL,
    uri TEXT,
    created_at ${big} NOT NULL
  );
  CREATE TABLE oauth_client_policies (
    workspace_id TEXT NOT NULL REFERENCES workspaces (id),
    client_id TEXT NOT NULL REFERENCES oauth_clients (id) ON DELETE CASCADE,
    policy TEXT NOT NULL,
    changed_by TEXT NOT NULL,
    changed_at ${big} NOT NULL,
    PRIMARY KEY (workspace_id, client_id)
  );
  CREATE TABLE oauth_grants (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL REFERENCES workspaces (id),
    user_id TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    client_id TEXT NOT NULL REFERENCES oauth_clients (id) ON DELETE CASCADE,
    scopes TEXT NOT NULL,
    created_at ${big} NOT NULL,
    used_at ${big},
    revoked_at ${big}
  );
  CREATE UNIQUE INDEX oauth_grants_one ON oauth_grants (workspace_id, user_id, client_id);
  CREATE INDEX oauth_grants_user ON oauth_grants (user_id);
  CREATE TABLE oauth_codes (
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL,
    client_id TEXT NOT NULL REFERENCES oauth_clients (id) ON DELETE CASCADE,
    scopes TEXT NOT NULL,
    user_code TEXT,
    redirect_uri TEXT,
    challenge TEXT,
    state TEXT NOT NULL,
    grant_id TEXT REFERENCES oauth_grants (id) ON DELETE CASCADE,
    created_at ${big} NOT NULL,
    expires_at ${big} NOT NULL,
    polled_at ${big}
  );
  CREATE UNIQUE INDEX oauth_codes_user_code ON oauth_codes (user_code);
  CREATE TABLE oauth_tokens (
    id TEXT PRIMARY KEY,
    grant_id TEXT NOT NULL REFERENCES oauth_grants (id) ON DELETE CASCADE,
    kind TEXT NOT NULL,
    created_at ${big} NOT NULL,
    expires_at ${big} NOT NULL,
    revoked_at ${big}
  );
  CREATE INDEX oauth_tokens_grant ON oauth_tokens (grant_id);
  ALTER TABLE tasks ADD COLUMN grant_id TEXT;
`;

export const appsMigrations: Migration[] = [
  { id: 11, name: "apps, their grants and tokens", sqlite: tables("INTEGER"), postgres: tables("BIGINT") },
  // The audit log names the app a call came through (AG-03).
  { id: 12, name: "the app behind an audited call", sqlite: "ALTER TABLE audit_log ADD COLUMN delegation TEXT;", postgres: "ALTER TABLE audit_log ADD COLUMN delegation TEXT;" },
];
