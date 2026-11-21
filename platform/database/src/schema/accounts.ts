import type { Migration } from "./migration.ts";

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
}];
