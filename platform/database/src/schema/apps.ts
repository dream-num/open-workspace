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

/*
 * Service accounts (K6, decision 0056): an organization's own callers. A service account's id is also a row among
 * the users, which names it wherever a person would be named, and a client with a grant of its own, which its
 * tokens hang on like an app's. It has no membership. A secret is kept as its SHA-256, a key as its public half.
 * A token remembers the credential it was asked with, so that revoking the credential ends the token. Failed
 * attempts are counted per account and per address, and a signed assertion's id is remembered until it runs out,
 * so that one cannot be presented twice.
 */
const serviceAccounts = (big: string) => `
  CREATE TABLE service_accounts (
    id TEXT PRIMARY KEY REFERENCES users (id) ON DELETE CASCADE,
    workspace_id TEXT NOT NULL REFERENCES workspaces (id),
    name TEXT NOT NULL,
    purpose TEXT NOT NULL,
    responsible TEXT NOT NULL,
    scopes TEXT NOT NULL,
    grant_id TEXT NOT NULL REFERENCES oauth_grants (id) ON DELETE CASCADE,
    state TEXT NOT NULL,
    version INTEGER NOT NULL,
    created_by TEXT NOT NULL,
    created_at ${big} NOT NULL
  );
  CREATE INDEX service_accounts_workspace ON service_accounts (workspace_id);
  CREATE TABLE service_account_credentials (
    id TEXT PRIMARY KEY,
    account_id TEXT NOT NULL REFERENCES service_accounts (id) ON DELETE CASCADE,
    kind TEXT NOT NULL,
    secret_hash TEXT,
    public_key TEXT,
    algorithm TEXT,
    created_by TEXT NOT NULL,
    created_at ${big} NOT NULL,
    expires_at ${big},
    revoked_at ${big},
    used_at ${big}
  );
  CREATE INDEX service_account_credentials_account ON service_account_credentials (account_id);
  CREATE TABLE credential_attempts (
    key TEXT PRIMARY KEY,
    failures INTEGER NOT NULL,
    last_at ${big} NOT NULL,
    blocked_until ${big} NOT NULL
  );
  CREATE TABLE service_account_assertions (
    id TEXT PRIMARY KEY,
    expires_at ${big} NOT NULL
  );
  ALTER TABLE oauth_tokens ADD COLUMN credential_id TEXT;
  CREATE INDEX oauth_tokens_credential ON oauth_tokens (credential_id);
`;

export const appsMigrations: Migration[] = [
  { id: 11, name: "apps, their grants and tokens", sqlite: tables("INTEGER"), postgres: tables("BIGINT") },
  // The audit log names the app a call came through (AG-03).
  { id: 12, name: "the app behind an audited call", sqlite: "ALTER TABLE audit_log ADD COLUMN delegation TEXT;", postgres: "ALTER TABLE audit_log ADD COLUMN delegation TEXT;" },
  { id: 170, name: "service accounts, their credentials and attempts", sqlite: serviceAccounts("INTEGER"), postgres: serviceAccounts("BIGINT") },
];
