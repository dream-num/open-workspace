import type { User } from "@open-workspace/core/api";
import type { AccountsRepository } from "@open-workspace/identity-server/repository";
import { repositoryOf, type PostgresDatabase } from "./database.ts";

interface UserRow { id: string; name: string; email: string | null; picture: string | null }
const person = (row: UserRow | undefined): User | undefined =>
  row && { id: row.id, name: row.name, email: row.email ?? undefined, picture: row.picture ?? undefined };

export function postgresAccounts(database: PostgresDatabase): AccountsRepository {
  return repositoryOf<AccountsRepository>(database, {
    hasUser: async (on, id) => (await on.query("SELECT 1 FROM users WHERE id = $1", [id])).rowCount! > 0,
    countSignedIn: async (on) => (await on.query<{ users: number }>("SELECT COUNT(DISTINCT user_id)::integer AS users FROM user_identities")).rows[0].users,
    userOf: async (on, issuer, subject) => person((await on.query<UserRow>(`
      SELECT users.id, users.name, users.email, users.picture FROM user_identities
      JOIN users ON users.id = user_identities.user_id WHERE issuer = $1 AND subject = $2
    `, [issuer, subject])).rows[0]),
    async putUser(on, user, now, emailVerified = false) {
      await on.query(`
        INSERT INTO users (id, name, email, picture, created_at, email_verified) VALUES ($1, $2, $3, $4, $5, $6)
        ON CONFLICT (id) DO UPDATE SET name = excluded.name, email = excluded.email, picture = excluded.picture, email_verified = excluded.email_verified
      `, [user.id, user.name, user.email ?? null, user.picture ?? null, now, emailVerified ? 1 : 0]);
    },
    async link(on, issuer, subject, userId) {
      await on.query("INSERT INTO user_identities (issuer, subject, user_id) VALUES ($1, $2, $3)", [issuer, subject, userId]);
    },
    async putSession(on, id, userId, now, expiresAt) {
      await on.query("INSERT INTO sessions (id, user_id, created_at, expires_at) VALUES ($1, $2, $3, $4)", [id, userId, now, expiresAt]);
    },
    async session(on, id, now) {
      const [row] = (await on.query<UserRow & { email_verified: number; workspace_id: string | null }>(`
        SELECT users.id, users.name, users.email, users.picture, users.email_verified, sessions.workspace_id FROM sessions
        JOIN users ON users.id = sessions.user_id WHERE sessions.id = $1 AND sessions.expires_at > $2
      `, [id, now])).rows;
      return row && { user: person(row)!, emailVerified: Boolean(row.email_verified), ...(row.workspace_id ? { workspace: row.workspace_id } : {}) };
    },
    async setSessionWorkspace(on, id, workspace) { await on.query("UPDATE sessions SET workspace_id = $1 WHERE id = $2", [workspace, id]); },
    async removeSession(on, id) { await on.query("DELETE FROM sessions WHERE id = $1", [id]); },
    async putAttempt(on, entry) {
      await on.query("INSERT INTO sign_in_attempts (state, method, memo, return_to, created_at) VALUES ($1, $2, $3, $4, $5)",
        [entry.state, entry.method, entry.memo, entry.returnTo, entry.createdAt]);
    },
    // Read and removed in one statement, so the attempt cannot be handed out a second time.
    async takeAttempt(on, state) {
      const [row] = (await on.query<{ state: string; method: string; memo: string; return_to: string; created_at: number }>(
        "DELETE FROM sign_in_attempts WHERE state = $1 RETURNING state, method, memo, return_to, created_at", [state])).rows;
      return row && { state: row.state, method: row.method, memo: row.memo, returnTo: row.return_to, createdAt: row.created_at };
    },
    administrators: async (on) => (await on.query<{ email: string; user_id: string | null; added_at: number }>(
      "SELECT email, user_id, added_at FROM administrators ORDER BY added_at, email")).rows
      .map((row) => ({ email: row.email, userId: row.user_id ?? undefined, addedAt: row.added_at })),
    async addAdministrator(on, email, now) {
      await on.query("INSERT INTO administrators (email, added_at) VALUES ($1, $2) ON CONFLICT (email) DO NOTHING", [email.toLowerCase(), now]);
    },
    async claimAdministrator(on, email, userId) {
      await on.query("UPDATE administrators SET user_id = $1 WHERE email = $2 AND user_id IS NULL", [userId, email.toLowerCase()]);
    },
    isAdministrator: async (on, userId) => (await on.query("SELECT 1 FROM administrators WHERE user_id = $1", [userId])).rowCount! > 0,
    async sweep(on, now, attemptsBefore) {
      await on.query("DELETE FROM sessions WHERE expires_at <= $1", [now]);
      await on.query("DELETE FROM sign_in_attempts WHERE created_at < $1", [attemptsBefore]);
    },
  });
}
