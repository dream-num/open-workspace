import type { Migration } from "./migration.ts";


/** The same setup readiness on both adapters, without fetching anyone's credentials. */
export const administratorSignIn = `SELECT 1 FROM administrators a
  WHERE a.user_id IS NOT NULL AND (
    NOT EXISTS (SELECT 1 FROM account_logins l WHERE l.user_id = a.user_id)
    OR EXISTS (SELECT 1 FROM account_passwords p WHERE p.user_id = a.user_id)
    OR EXISTS (SELECT 1 FROM account_passkeys k WHERE k.user_id = a.user_id)
  ) LIMIT 1`;

const ownAccounts = (time: string) => `
    CREATE TABLE account_logins (
      email TEXT PRIMARY KEY,
      user_id TEXT NOT NULL UNIQUE REFERENCES users (id) ON DELETE CASCADE,
      created_at ${time} NOT NULL
    );
    CREATE TABLE account_passwords (
      user_id TEXT PRIMARY KEY REFERENCES users (id) ON DELETE CASCADE,
      hash TEXT NOT NULL,
      changed_at ${time} NOT NULL
    );
    CREATE TABLE account_passkeys (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
      name TEXT NOT NULL,
      public_key TEXT NOT NULL,
      algorithm INTEGER NOT NULL,
      sign_count ${time} NOT NULL DEFAULT 0,
      transports TEXT NOT NULL DEFAULT '[]',
      created_at ${time} NOT NULL,
      used_at ${time}
    );
    CREATE INDEX account_passkeys_user ON account_passkeys (user_id);
    CREATE TABLE account_second_steps (
      user_id TEXT PRIMARY KEY REFERENCES users (id) ON DELETE CASCADE,
      secret TEXT NOT NULL,
      confirmed_at ${time},
      last_step ${time} NOT NULL DEFAULT 0
    );
    CREATE TABLE account_recovery_codes (
      user_id TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
      hash TEXT NOT NULL,
      used_at ${time},
      PRIMARY KEY (user_id, hash)
    );
    CREATE TABLE account_links (
      id TEXT PRIMARY KEY,
      kind TEXT NOT NULL,
      user_id TEXT REFERENCES users (id) ON DELETE CASCADE,
      email TEXT,
      issued_by TEXT NOT NULL,
      created_at ${time} NOT NULL,
      expires_at ${time} NOT NULL,
      used_at ${time}
    );
    CREATE INDEX account_links_user ON account_links (user_id);
    ALTER TABLE invitations ADD COLUMN link_hash TEXT;
    CREATE UNIQUE INDEX invitations_link ON invitations (link_hash);
`;

export const accountsMigrations: Migration[] = [{
  id: 2,
  name: "accounts",
  sqlite: `
    CREATE TABLE users (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      email TEXT,
      picture TEXT,
      created_at INTEGER NOT NULL
    );
    CREATE TABLE user_identities (
      issuer TEXT NOT NULL,
      subject TEXT NOT NULL,
      user_id TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
      PRIMARY KEY (issuer, subject)
    );
    CREATE TABLE sessions (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
      created_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL
    );
    CREATE INDEX sessions_user ON sessions (user_id);
    CREATE TABLE sign_in_attempts (
      state TEXT PRIMARY KEY,
      method TEXT NOT NULL,
      memo TEXT NOT NULL,
      return_to TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );
  `,
  postgres: `
    CREATE TABLE users (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      email TEXT,
      picture TEXT,
      created_at BIGINT NOT NULL
    );
    CREATE TABLE user_identities (
      issuer TEXT NOT NULL,
      subject TEXT NOT NULL,
      user_id TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
      PRIMARY KEY (issuer, subject)
    );
    CREATE TABLE sessions (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
      created_at BIGINT NOT NULL,
      expires_at BIGINT NOT NULL
    );
    CREATE INDEX sessions_user ON sessions (user_id);
    CREATE TABLE sign_in_attempts (
      state TEXT PRIMARY KEY,
      method TEXT NOT NULL,
      memo TEXT NOT NULL,
      return_to TEXT NOT NULL,
      created_at BIGINT NOT NULL
    );
  `,
}, {
  id: 4,
  name: "administrators",
  sqlite: `
    CREATE TABLE administrators (
      email TEXT PRIMARY KEY,
      user_id TEXT REFERENCES users (id) ON DELETE SET NULL,
      added_at INTEGER NOT NULL
    );
  `,
  postgres: `
    CREATE TABLE administrators (
      email TEXT PRIMARY KEY,
      user_id TEXT REFERENCES users (id) ON DELETE SET NULL,
      added_at BIGINT NOT NULL
    );
  `,
}, {
  // A session works in one of its person's organizations at a time, chosen by them (W4.1). Whether a person's
  // address was verified where they signed in decides which invitations and domains admit them.
  id: 7,
  name: "sessions in organizations",
  sqlite: `
    ALTER TABLE sessions ADD COLUMN workspace_id TEXT;
    ALTER TABLE users ADD COLUMN email_verified INTEGER NOT NULL DEFAULT 0;
  `,
  postgres: `
    ALTER TABLE sessions ADD COLUMN workspace_id TEXT;
    ALTER TABLE users ADD COLUMN email_verified INTEGER NOT NULL DEFAULT 0;
  `,
}, {
  // Accounts of the workspace's own (K7, decision 0059): the address each signs in with, its password's scrypt hash,
  // its passkeys' public keys, the second step's key as a reference to the sealed secrets, recovery codes and links as
  // SHA-256 hashes. An invitation link's hash is the organization module's, on its invitations; it is here because
  // the package that brought both has one step.
  id: 175,
  name: "accounts of the workspace's own",
  sqlite: ownAccounts("INTEGER"),
  postgres: ownAccounts("BIGINT"),
}];

/*
 * People's Workspace Agents as accounts (WA1, decision 0032): one per member of an organization, bound to them, with
 * the name it goes by. It has no row in `users`, `memberships` or `user_identities`: it signs in nowhere and belongs to
 * nobody but its person. Made by migration 179 with Copilot's tables of the agent, whose step it shares.
 */
export const agentAccountsTable = (big: string) => `
  CREATE TABLE agent_accounts (
    workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    id TEXT NOT NULL,
    person_id TEXT NOT NULL,
    name TEXT NOT NULL,
    created_at ${big} NOT NULL,
    updated_at ${big} NOT NULL,
    PRIMARY KEY (workspace_id, id),
    UNIQUE (workspace_id, person_id)
  );
`;

export interface AgentAccountRow { workspace_id: string; id: string; person_id: string; name: string; person_name: string | null; created_at: number | string; updated_at: number | string; paused_at?: number | string | null }
export const agentAccountRow = (row: AgentAccountRow) => ({
  workspace: row.workspace_id, id: row.id, person: row.person_id, name: row.name, personName: row.person_name ?? row.person_id,
  createdAt: Number(row.created_at), updatedAt: Number(row.updated_at), ...(row.paused_at != null ? { pausedAt: Number(row.paused_at) } : {}),
});
// AGP-041: a person pauses their own agent in My agents. The account stays, with its name and its history.
const agentPause = (big: string) => `ALTER TABLE agent_accounts ADD COLUMN paused_at ${big};`;
// Whose verified address an address is, for a grant limited to the organization (AGP-020): looked up by address in lower case.
const addressIndex = "CREATE INDEX users_address ON users (lower(email)) WHERE email IS NOT NULL;";
accountsMigrations.push({ id: 263, name: "accounts by their address", sqlite: addressIndex, postgres: addressIndex });
accountsMigrations.push({ id: 254, name: "identity: a person's agent paused by them", sqlite: agentPause("INTEGER"), postgres: agentPause("BIGINT") });
/** An agent's account with its person's name, as every read of one answers. */
export const agentAccountSelect = "SELECT a.*, u.name AS person_name FROM agent_accounts a LEFT JOIN users u ON u.id = a.person_id";

/*
 * Approved browsers (EN2, decision 0044): each browser's public key by its thumbprint, the authenticators that tie a
 * person to a key, the approvals of keys for protected places, and the once-only values of the proofs: nonces given,
 * ids of proofs seen, DBSC's challenges and credentials (by their hash). An approval is one row per organization, key
 * and place; a new request replaces one that was declined, revoked or lapsed.
 */
const browserTables = (big: string) => `
  CREATE TABLE browser_keys (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    jwk TEXT NOT NULL,
    hardware INTEGER NOT NULL,
    name TEXT NOT NULL,
    system TEXT NOT NULL,
    created_at ${big} NOT NULL,
    verified_at ${big} NOT NULL,
    proved_at ${big},
    revoked_at ${big},
    revoked_by TEXT
  );
  CREATE INDEX browser_keys_user ON browser_keys (user_id);
  CREATE TABLE browser_authenticators (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    public_key TEXT NOT NULL,
    algorithm INTEGER NOT NULL,
    sign_count ${big} NOT NULL,
    created_at ${big} NOT NULL,
    used_at ${big}
  );
  CREATE INDEX browser_authenticators_user ON browser_authenticators (user_id);
  CREATE TABLE browser_approvals (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    user_id TEXT NOT NULL,
    key_id TEXT NOT NULL REFERENCES browser_keys (id) ON DELETE CASCADE,
    place_type TEXT NOT NULL,
    place_id TEXT NOT NULL,
    state TEXT NOT NULL,
    requested_at ${big} NOT NULL,
    decided_by TEXT,
    decided_at ${big},
    expires_at ${big},
    UNIQUE (workspace_id, key_id, place_type, place_id)
  );
  CREATE INDEX browser_approvals_user ON browser_approvals (user_id);
  CREATE INDEX browser_approvals_place ON browser_approvals (workspace_id, place_type, place_id);
  CREATE TABLE browser_once (
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL,
    key_id TEXT,
    expires_at ${big} NOT NULL
  );
  CREATE INDEX browser_once_key ON browser_once (key_id);
  CREATE INDEX browser_once_expiry ON browser_once (expires_at);
`;
accountsMigrations.push({ id: 193, name: "approved browsers: keys, authenticators, approvals and once-only values", sqlite: browserTables("INTEGER"), postgres: browserTables("BIGINT") });

/*
 * Session control (BP18, ADP-001 to ADP-003). A session remembers the browser that signed in and when it was last
 * used, so that an administrator can tell one device's session from another before ending it. A token of an app
 * remembers when its person approved the sign-in it descends from, carried through every refresh, so that an
 * organization can ask for a new sign-in after so many hours; a token issued before this step counts from its own
 * making, the earliest time known of it.
 */
const sessionControl = (big: string) => `
  ALTER TABLE sessions ADD COLUMN user_agent TEXT;
  ALTER TABLE sessions ADD COLUMN seen_at ${big};
  ALTER TABLE oauth_tokens ADD COLUMN signed_in_at ${big};
  UPDATE oauth_tokens SET signed_in_at = created_at WHERE kind IN ('access', 'refresh') AND credential_id IS NULL;
`;
accountsMigrations.push({ id: 340, name: "session devices and the sign-in an app's token descends from", sqlite: sessionControl("INTEGER"), postgres: sessionControl("BIGINT") });

/*
 * An administrator's sign-out of a member (BP18, ADP-003) is a time kept per organization and member, not only the
 * rows it removes: a sign-in that began at or before it does not count in that organization. A refresh that was under
 * way when the administrator signed the member out copies its sign-in's time, so what it mints is ended too, and a
 * session that worked elsewhere cannot come over. It says nothing of the member's other organizations.
 *
 * A grant remembers the latest sign-in of its app, which outlasts the tokens made from it: work the app queued and a
 * session it opened for a WebView hold no token, and stand on that sign-in. A grant without one is taken for ended, so
 * the step gives each grant its earliest token's sign-in, or when it was made where it has no token.
 */
const signOuts = (big: string) => `
  CREATE TABLE member_sign_outs (
    workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    user_id TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    signed_out_at ${big} NOT NULL,
    PRIMARY KEY (workspace_id, user_id)
  );
  ALTER TABLE oauth_grants ADD COLUMN signed_in_at ${big};
  UPDATE oauth_grants SET signed_in_at = COALESCE((SELECT MIN(oauth_tokens.signed_in_at) FROM oauth_tokens WHERE oauth_tokens.grant_id = oauth_grants.id), oauth_grants.created_at);
`;
accountsMigrations.push({ id: 341, name: "when an administrator signed a member out of an organization", sqlite: signOuts("INTEGER"), postgres: signOuts("BIGINT") });

/*
 * When a sign-in began, for what carries none of a token's (BP18, ADP-003): a device code's person approves it later
 * than the code was asked for, so its sign-in counts from the approval; a WebView session counts from when it was
 * issued. Either, made at or before an administrator's sign-out, ends with it. Rows made before this step have none:
 * a code lives ten minutes and counts from when it was made, a WebView session lives minutes and is taken for ended.
 */
const signInTimes = (big: string) => `
  ALTER TABLE oauth_codes ADD COLUMN approved_at ${big};
  ALTER TABLE embed_sessions ADD COLUMN created_at ${big};
`;
accountsMigrations.push({ id: 343, name: "when a device code was approved and a WebView session issued", sqlite: signInTimes("INTEGER"), postgres: signInTimes("BIGINT") });

/*
 * Sign-in requirements (BP18, ADP-010 and ADP-011). A session remembers how its person signed in, so that an
 * organization that requires a second step or a security key can tell whether this session presented one; a session
 * begun before this step says nothing and satisfies no requirement. A passkey remembers whether its authenticator
 * said, when it was made, that the key may be backed up and synced: one that said so is not a security key.
 */
const signInRequirements = `
  ALTER TABLE sessions ADD COLUMN method TEXT;
  ALTER TABLE account_passkeys ADD COLUMN backup_eligible INTEGER;
`;
accountsMigrations.push({ id: 342, name: "how a session signed in and whether a passkey may be synced", sqlite: signInRequirements, postgres: signInRequirements });

/*
 * The password policy (BP18, ADP-020 and ADP-021). A password keeps its length, which is all an administrator's
 * report says of it and what an organization's least and greatest length are compared with; a password set before
 * this step has its length kept at its next sign-in. The hashes a person used before are kept, as many as the
 * policy compares a new password with, so that one used before can be refused; they sign nobody in.
 */
const passwordPolicy = (big: string) => `
  ALTER TABLE account_passwords ADD COLUMN length INTEGER;
  CREATE TABLE account_password_history (
    user_id TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    hash TEXT NOT NULL,
    retired_at ${big} NOT NULL
  );
  CREATE INDEX account_password_history_user ON account_password_history (user_id, retired_at);
`;
accountsMigrations.push({ id: 344, name: "a password's length and the passwords used before", sqlite: passwordPolicy("INTEGER"), postgres: passwordPolicy("BIGINT") });

/*
 * Organization-managed external single sign-on providers (BP18, ADP-060): OpenID Connect and SAML 2.0 Service
 * Provider configurations per organization, plus durable single-use SAML assertion replay protection. OIDC client
 * secrets live only as references into the sealed `secrets` table (`client_secret_ref`).
 */
const ssoProviders = (big: string) => `
  CREATE TABLE sso_providers (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    protocol TEXT NOT NULL,
    name TEXT NOT NULL,
    enabled INTEGER NOT NULL DEFAULT 1,
    domains TEXT NOT NULL DEFAULT '[]',
    issuer TEXT,
    client_id TEXT,
    client_secret_ref TEXT,
    scopes TEXT,
    idp_entity_id TEXT,
    sso_url TEXT,
    certificate_pem TEXT,
    version INTEGER NOT NULL DEFAULT 1,
    created_by TEXT NOT NULL,
    created_at ${big} NOT NULL,
    updated_at ${big} NOT NULL
  );
  CREATE INDEX sso_providers_workspace ON sso_providers (workspace_id);
  CREATE TABLE saml_assertions (
    provider_id TEXT NOT NULL REFERENCES sso_providers (id) ON DELETE CASCADE,
    assertion_id TEXT NOT NULL,
    expires_at ${big} NOT NULL,
    PRIMARY KEY (provider_id, assertion_id)
  );
  CREATE INDEX saml_assertions_expiry ON saml_assertions (expires_at);
`;
accountsMigrations.push({ id: 348, name: "organization SSO identity providers and SAML assertion replay cache", sqlite: ssoProviders("INTEGER"), postgres: ssoProviders("BIGINT") });

export interface SsoProviderDbRow {
  id: string; workspace_id: string; protocol: string; name: string; enabled: number | boolean; domains: string;
  issuer: string | null; client_id: string | null; client_secret_ref: string | null; scopes: string | null;
  idp_entity_id: string | null; sso_url: string | null; certificate_pem: string | null;
  version: number; created_by: string; created_at: number | string; updated_at: number | string;
}
export const ssoProviderRow = (row: SsoProviderDbRow) => ({
  id: row.id, workspace: row.workspace_id, protocol: row.protocol as "oidc" | "saml", name: row.name,
  enabled: Boolean(Number(row.enabled)), domains: JSON.parse(row.domains) as string[],
  ...(row.issuer !== null ? { issuer: row.issuer } : {}),
  ...(row.client_id !== null ? { clientId: row.client_id } : {}),
  ...(row.client_secret_ref !== null ? { clientSecretRef: row.client_secret_ref } : {}),
  ...(row.scopes !== null ? { scopes: JSON.parse(row.scopes) as string[] } : {}),
  ...(row.idp_entity_id !== null ? { idpEntityId: row.idp_entity_id } : {}),
  ...(row.sso_url !== null ? { ssoUrl: row.sso_url } : {}),
  ...(row.certificate_pem !== null ? { certificatePem: row.certificate_pem } : {}),
  version: Number(row.version), createdBy: row.created_by, createdAt: Number(row.created_at), updatedAt: Number(row.updated_at),
});

/** How many passwords used before a new one is compared with: Windows Server's "Enforce password history" default. */
export const PASSWORD_HISTORY = 24;

/** The columns of a session an administrator is shown, the same on both databases. */
export const sessionColumns = "id, workspace_id, created_at, expires_at, user_agent, seen_at, method";
export interface SessionDbRow { id: string; workspace_id: string | null; created_at: number | string; expires_at: number | string; user_agent: string | null; seen_at: number | string | null; method: string | null }
export const sessionRow = (row: SessionDbRow) => ({
  id: row.id, createdAt: Number(row.created_at), expiresAt: Number(row.expires_at),
  ...(row.workspace_id ? { workspace: row.workspace_id } : {}), ...(row.user_agent ? { userAgent: row.user_agent } : {}),
  ...(row.seen_at === null ? {} : { seenAt: Number(row.seen_at) }), ...(row.method ? { method: row.method } : {}),
});

export interface BrowserKeyDbRow {
  id: string; user_id: string; jwk: string; hardware: number | boolean; name: string; system: string; created_at: number | string; verified_at: number | string;
  proved_at: number | string | null; revoked_at: number | string | null; revoked_by: string | null;
}
export const browserKeyRow = (row: BrowserKeyDbRow) => ({
  id: row.id, user: row.user_id, jwk: row.jwk, hardware: Boolean(Number(row.hardware)), name: row.name, system: row.system,
  createdAt: Number(row.created_at), verifiedAt: Number(row.verified_at),
  ...(row.proved_at === null ? {} : { provedAt: Number(row.proved_at) }),
  ...(row.revoked_at === null ? {} : { revokedAt: Number(row.revoked_at) }), ...(row.revoked_by === null ? {} : { revokedBy: row.revoked_by }),
});
export interface AuthenticatorDbRow { id: string; user_id: string; public_key: string; algorithm: number; sign_count: number | string; created_at: number | string; used_at: number | string | null }
export const authenticatorRow = (row: AuthenticatorDbRow) => ({
  id: row.id, user: row.user_id, publicKey: row.public_key, algorithm: Number(row.algorithm), signCount: Number(row.sign_count), createdAt: Number(row.created_at),
  ...(row.used_at === null ? {} : { usedAt: Number(row.used_at) }),
});
export interface ApprovalDbRow {
  id: string; workspace_id: string; user_id: string; key_id: string; place_type: string; place_id: string; state: string; requested_at: number | string;
  decided_by: string | null; decided_at: number | string | null; expires_at: number | string | null;
}
export const approvalRow = (row: ApprovalDbRow) => ({
  id: row.id, workspace: row.workspace_id, user: row.user_id, key: row.key_id, place: { type: row.place_type, id: row.place_id },
  state: row.state as "pending" | "approved" | "declined" | "revoked", requestedAt: Number(row.requested_at),
  ...(row.decided_by === null ? {} : { decidedBy: row.decided_by }), ...(row.decided_at === null ? {} : { decidedAt: Number(row.decided_at) }),
  ...(row.expires_at === null ? {} : { expiresAt: Number(row.expires_at) }),
});

/*
 * Inbound SCIM 2.0 bearer tokens and externalId resource mappings (BP31; migration 485).
 * Tokens are stored strictly as per-token salted SHA-256 hashes bound to a single workspace, with
 * ON DELETE CASCADE to workspaces.
 */
const scimTablesSql = (big: string) => `
  CREATE TABLE identity_scim_tokens (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    prefix TEXT NOT NULL,
    salt TEXT NOT NULL,
    token_hash TEXT NOT NULL UNIQUE,
    created_by TEXT NOT NULL,
    created_at ${big} NOT NULL,
    last_used_at ${big},
    expires_at ${big},
    revoked_at ${big}
  );
  CREATE INDEX identity_scim_tokens_workspace ON identity_scim_tokens (workspace_id);
  CREATE TABLE identity_scim_mappings (
    workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    resource_type TEXT NOT NULL,
    resource_id TEXT NOT NULL,
    external_id TEXT NOT NULL,
    updated_at ${big} NOT NULL,
    PRIMARY KEY (workspace_id, resource_type, resource_id),
    UNIQUE (workspace_id, resource_type, external_id)
  );
  CREATE INDEX identity_scim_mappings_external ON identity_scim_mappings (workspace_id, resource_type, external_id);
`;
accountsMigrations.push({ id: 485, name: "inbound SCIM 2.0 bearer tokens and externalId mappings", sqlite: scimTablesSql("INTEGER"), postgres: scimTablesSql("BIGINT") });

export interface ScimTokenDbRow {
  id: string; workspace_id: string; name: string; prefix: string; salt: string; token_hash: string;
  created_by: string; created_at: number | string; last_used_at: number | string | null;
  expires_at: number | string | null; revoked_at: number | string | null;
}
export const scimTokenRow = (row: ScimTokenDbRow) => ({
  id: row.id, workspace: row.workspace_id, name: row.name, prefix: row.prefix, salt: row.salt, tokenHash: row.token_hash,
  createdBy: row.created_by, createdAt: Number(row.created_at),
  ...(row.last_used_at === null ? {} : { lastUsedAt: Number(row.last_used_at) }),
  ...(row.expires_at === null ? {} : { expiresAt: Number(row.expires_at) }),
  ...(row.revoked_at === null ? {} : { revokedAt: Number(row.revoked_at) }),
});

export interface ScimMappingDbRow {
  workspace_id: string; resource_type: string; resource_id: string; external_id: string; updated_at: number | string;
}
export const scimMappingRow = (row: ScimMappingDbRow) => ({
  workspace: row.workspace_id,
  resourceType: row.resource_type as "User" | "Group",
  resourceId: row.resource_id,
  externalId: row.external_id,
  updatedAt: Number(row.updated_at),
});
