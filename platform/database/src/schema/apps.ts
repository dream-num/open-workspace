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

/*
 * The workspace as a sign-in service for other tools (K8): the apps an organization's administrators registered,
 * each with the addresses it returns to after signing out, the details it may receive and its secret's SHA-256; the
 * keys ID tokens are signed with, each a public JSON Web Key and a reference to its sealed private half; and what an
 * authorization code carries into the ID token, the request's nonce and when the person signed in.
 */
const signInService = (big: string) => `
  CREATE TABLE sso_apps (
    id TEXT PRIMARY KEY REFERENCES oauth_clients (id) ON DELETE CASCADE,
    workspace_id TEXT NOT NULL REFERENCES workspaces (id),
    logout_uris TEXT NOT NULL,
    claims TEXT NOT NULL,
    secret_hash TEXT,
    secret_set_at ${big},
    state TEXT NOT NULL,
    version INTEGER NOT NULL,
    created_by TEXT NOT NULL,
    created_at ${big} NOT NULL
  );
  CREATE INDEX sso_apps_workspace ON sso_apps (workspace_id);
  CREATE TABLE signing_keys (
    kid TEXT PRIMARY KEY,
    algorithm TEXT NOT NULL,
    public_key TEXT NOT NULL,
    private_key TEXT NOT NULL,
    created_at ${big} NOT NULL,
    signs_from ${big} NOT NULL,
    retired_at ${big},
    withdrawn_at ${big}
  );
  ALTER TABLE oauth_codes ADD COLUMN nonce TEXT;
  ALTER TABLE oauth_codes ADD COLUMN auth_time ${big};
`;

const grantItems = (time: string) => `
  ALTER TABLE oauth_codes ADD COLUMN authorization_details TEXT;
  CREATE TABLE oauth_grant_items (
    id TEXT PRIMARY KEY, grant_id TEXT NOT NULL REFERENCES oauth_grants(id) ON DELETE CASCADE,
    acts TEXT NOT NULL, resource_kind TEXT NOT NULL, resource_id TEXT, audience TEXT,
    expires_at ${time}, confirm INTEGER NOT NULL, single_use INTEGER NOT NULL, source TEXT NOT NULL,
    granted_by TEXT NOT NULL, created_at ${time} NOT NULL, used_at ${time}, revoked_at ${time}
  );
  CREATE INDEX oauth_grant_items_grant ON oauth_grant_items(grant_id);
  CREATE INDEX oauth_grant_items_resource ON oauth_grant_items(resource_kind,resource_id);
`;

/* The credential of one mention task (AP6, AGP-084): a one-use reference and the bearer exchanged for it are rows of oauth_tokens. */
const taskCredentials = `
  ALTER TABLE oauth_clients ADD COLUMN task_only INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE oauth_tokens ADD COLUMN task_id TEXT;
  ALTER TABLE oauth_tokens ADD COLUMN task_nonce TEXT;
  ALTER TABLE oauth_tokens ADD COLUMN task_scopes TEXT;
  ALTER TABLE oauth_tokens ADD COLUMN task_recipient TEXT;
  CREATE INDEX oauth_tokens_task ON oauth_tokens(task_id) WHERE task_id IS NOT NULL;
  CREATE UNIQUE INDEX oauth_task_dispatch ON oauth_tokens(grant_id, task_id) WHERE task_nonce IS NOT NULL;
  CREATE TABLE oauth_task_decisions (
    workspace_id TEXT NOT NULL, task_id TEXT NOT NULL, decision TEXT NOT NULL,
    PRIMARY KEY (workspace_id, task_id)
  );
`;

const grantReceipts = `
  ALTER TABLE oauth_grant_items ADD COLUMN use_operation TEXT;
  ALTER TABLE oauth_grant_items ADD COLUMN use_task TEXT;
`;

const receiptActs = "ALTER TABLE oauth_grant_items ADD COLUMN use_acts TEXT;";

const terminalTrusts = (big: string) => `
  CREATE TABLE oauth_trusts (
    id TEXT PRIMARY KEY,
    grant_id TEXT NOT NULL REFERENCES oauth_grants(id) ON DELETE CASCADE,
    code_id TEXT NOT NULL UNIQUE,
    started_at ${big} NOT NULL,
    chosen_until ${big} NOT NULL,
    ended_at ${big}
  );
  CREATE INDEX oauth_trusts_standing ON oauth_trusts (grant_id) WHERE ended_at IS NULL;
  ALTER TABLE oauth_tokens ADD COLUMN trust_id TEXT;
`;

/*
 * Agent delegations (AX1; AGH-001 to AGH-005): an agent appointed to one place, a call or a Chat space, in a role and
 * for a time, with the capabilities it calls there without asking, asks about first and never calls. Kept beside the
 * grants, since an appointment is a grant bound to one place (decision 0072, item 2), and ended, never removed: the
 * audit names its id. The indexes hold what two appointing at once must not break: one delegation that has not ended
 * per place, role and agent, and one agent in a role one agent holds alone (AGH-025). A binding says which run or
 * request is an appointment's where the run's mark is gone, and outlives the end, so that a late act is refused.
 */
const agentDelegations = (big: string) => `
  CREATE TABLE agent_delegations (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL REFERENCES workspaces (id),
    place_type TEXT NOT NULL,
    place_id TEXT NOT NULL,
    role TEXT NOT NULL,
    agent_kind TEXT NOT NULL,
    agent_id TEXT NOT NULL,
    agent_name TEXT NOT NULL,
    agent_person TEXT,
    appointed_by TEXT NOT NULL,
    free TEXT NOT NULL,
    ask TEXT NOT NULL,
    never TEXT NOT NULL,
    source TEXT NOT NULL,
    starts_at ${big} NOT NULL,
    expires_at ${big},
    revision INTEGER NOT NULL,
    created_at ${big} NOT NULL,
    ended_at ${big},
    ended TEXT,
    ended_by TEXT
  );
  CREATE UNIQUE INDEX agent_delegations_one ON agent_delegations (workspace_id, place_type, place_id, role, agent_id) WHERE ended_at IS NULL;
  CREATE UNIQUE INDEX agent_delegations_alone ON agent_delegations (workspace_id, place_type, place_id, role) WHERE ended_at IS NULL AND role IN ('host', 'spaceAgent');
  CREATE INDEX agent_delegations_agent ON agent_delegations (workspace_id, agent_id) WHERE ended_at IS NULL;
  CREATE INDEX agent_delegations_appointer ON agent_delegations (workspace_id, appointed_by);
  CREATE INDEX agent_delegations_person ON agent_delegations (workspace_id, agent_person) WHERE agent_person IS NOT NULL;
  CREATE INDEX agent_delegations_due ON agent_delegations (expires_at) WHERE ended_at IS NULL AND expires_at IS NOT NULL;
  CREATE TABLE agent_delegation_bindings (
    workspace_id TEXT NOT NULL REFERENCES workspaces (id),
    binding TEXT NOT NULL,
    delegation_id TEXT NOT NULL REFERENCES agent_delegations (id) ON DELETE CASCADE,
    created_at ${big} NOT NULL,
    PRIMARY KEY (workspace_id, binding)
  );
  CREATE INDEX agent_delegation_bindings_of ON agent_delegation_bindings (delegation_id);
`;

export const appsMigrations: Migration[] = [
  { id: 11, name: "apps, their grants and tokens", sqlite: tables("INTEGER"), postgres: tables("BIGINT") },
  // The audit log names the app a call came through (AG-03).
  { id: 12, name: "the app behind an audited call", sqlite: "ALTER TABLE audit_log ADD COLUMN delegation TEXT;", postgres: "ALTER TABLE audit_log ADD COLUMN delegation TEXT;" },
  { id: 170, name: "service accounts, their credentials and attempts", sqlite: serviceAccounts("INTEGER"), postgres: serviceAccounts("BIGINT") },
  { id: 183, name: "sign-in apps of organizations, and the keys ID tokens are signed with", sqlite: signInService("INTEGER"), postgres: signInService("BIGINT") },
  { id: 230, name: "OAuth resource grant items", sqlite: grantItems("INTEGER"), postgres: grantItems("BIGINT") },
  { id: 245, name: "operation receipts for single-use grants", sqlite: grantReceipts, postgres: grantReceipts },
  { id: 246, name: "acts spent by a root task", sqlite: receiptActs, postgres: receiptActs },
  { id: 258, name: "the credential of one mention task: its reference, its bearer and its consent", sqlite: taskCredentials, postgres: taskCredentials },
  // A terminal its person trusts (K1; requirements-agent-permissions.md, section 11, item 23): given on one device
  // sign-in, held by the tokens issued for it and their refreshes, never by the grant's other tokens.
  { id: 262, name: "a terminal its person trusts for a while", sqlite: terminalTrusts("INTEGER"), postgres: terminalTrusts("BIGINT") },
  { id: 305, name: "organization agent profiles", sqlite: "ALTER TABLE service_accounts ADD COLUMN agent_profile TEXT;", postgres: "ALTER TABLE service_accounts ADD COLUMN agent_profile TEXT;" },
  { id: 335, name: "agents appointed to one place for a time, and the runs and requests bound to them", sqlite: agentDelegations("INTEGER"), postgres: agentDelegations("BIGINT") },
  // V.8 (migration 682): per-client outside agent policy rules (audience, allowed toolsets, read-only lock, blocked BP30 sensitivity labels).
  { id: 682, name: "outside agent client policy rules (V.8)", sqlite: "ALTER TABLE oauth_client_policies ADD COLUMN rules TEXT;", postgres: "ALTER TABLE oauth_client_policies ADD COLUMN rules TEXT;" },
  { id: 871, name: "department ownership of service accounts", sqlite: "ALTER TABLE service_accounts ADD COLUMN department_id TEXT;", postgres: "ALTER TABLE service_accounts ADD COLUMN department_id TEXT;" },
];
