import type { Migration } from "./migration.ts";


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
