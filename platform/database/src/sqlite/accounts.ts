import type { User } from "@open-workspace/core/api";
import type { AccountsRepository, SessionHolder, SignInAttempt } from "@open-workspace/identity-server/repository";
import { agentAccountRow, agentAccountSelect, type AgentAccountRow } from "../schema/accounts.ts";
import { repositoryOf, type SqliteDatabase } from "./database.ts";

interface UserRow { id: string; name: string; email: string | null; picture: string | null }
const person = (row: UserRow | undefined): User | undefined =>
  row && { id: row.id, name: row.name, email: row.email ?? undefined, picture: row.picture ?? undefined };

export function sqliteAccounts(database: SqliteDatabase): AccountsRepository {
  const count = database.prepare("SELECT COUNT(DISTINCT user_id) AS users FROM user_identities");
  const userOf = database.prepare(`
    SELECT users.id, users.name, users.email, users.picture FROM user_identities
    JOIN users ON users.id = user_identities.user_id WHERE issuer = ? AND subject = ?
  `);
  const putUser = database.prepare(`
    INSERT INTO users (id, name, email, picture, created_at, email_verified) VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT (id) DO UPDATE SET name = excluded.name, email = excluded.email, picture = excluded.picture, email_verified = excluded.email_verified
  `);
  const link = database.prepare("INSERT INTO user_identities (issuer, subject, user_id) VALUES (?, ?, ?)");
  const putSession = database.prepare("INSERT INTO sessions (id, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)");
  const session = database.prepare(`
    SELECT users.id, users.name, users.email, users.picture, users.email_verified, sessions.workspace_id FROM sessions
    JOIN users ON users.id = sessions.user_id WHERE sessions.id = ? AND sessions.expires_at > ?
  `);
  const setSessionWorkspace = database.prepare("UPDATE sessions SET workspace_id = ? WHERE id = ?");
  const removeSession = database.prepare("DELETE FROM sessions WHERE id = ?");
  const putAttempt = database.prepare("INSERT INTO sign_in_attempts (state, method, memo, return_to, created_at) VALUES (?, ?, ?, ?, ?)");
  const attempt = database.prepare("SELECT state, method, memo, return_to, created_at FROM sign_in_attempts WHERE state = ?");
  const removeAttempt = database.prepare("DELETE FROM sign_in_attempts WHERE state = ?");
  const endedSessions = database.prepare("DELETE FROM sessions WHERE expires_at <= ?");
  const administrators = database.prepare("SELECT email, user_id, added_at FROM administrators ORDER BY added_at, email");
  const addAdministrator = database.prepare("INSERT INTO administrators (email, added_at) VALUES (?, ?) ON CONFLICT (email) DO NOTHING");
  const claimAdministrator = database.prepare("UPDATE administrators SET user_id = ? WHERE email = ? AND user_id IS NULL");
  const isAdministrator = database.prepare("SELECT 1 FROM administrators WHERE user_id = ?");
  const hasUser = database.prepare("SELECT 1 FROM users WHERE id = ?");
  const staleAttempts = database.prepare("DELETE FROM sign_in_attempts WHERE created_at < ?");
  const agentAccount = database.prepare(`${agentAccountSelect} WHERE a.workspace_id = ? AND a.id = ?`);
  const agentAccountOf = database.prepare(`${agentAccountSelect} WHERE a.workspace_id = ? AND a.person_id = ?`);
  const agentAccounts = database.prepare(`${agentAccountSelect} WHERE a.workspace_id = ? ORDER BY a.created_at, a.id`);
  const addAgentAccount = database.prepare("INSERT INTO agent_accounts (workspace_id, id, person_id, name, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING");
  const renameAgentAccount = database.prepare("UPDATE agent_accounts SET name = ?, updated_at = ? WHERE workspace_id = ? AND id = ? AND person_id = ?");
  const memberNamed = database.prepare(`SELECT 1 FROM memberships m JOIN users u ON u.id = m.user_id
    WHERE m.workspace_id = ? AND m.state = 'active' AND (lower(u.name) = lower(?) OR lower(u.name) LIKE lower(?) || ' %') LIMIT 1`);

  return repositoryOf<AccountsRepository>(database, {
    hasUser: id => Boolean(hasUser.get(id)),
    countSignedIn: () => (count.get() as { users: number }).users,
    userOf: (issuer, subject) => person(userOf.get(issuer, subject) as UserRow | undefined),
    putUser: (user, now, emailVerified = false) => void putUser.run(user.id, user.name, user.email ?? null, user.picture ?? null, now, emailVerified ? 1 : 0),
    link: (issuer, subject, userId) => void link.run(issuer, subject, userId),
    putSession: (id, userId, now, expiresAt) => void putSession.run(id, userId, now, expiresAt),
    session(id, now): SessionHolder | undefined {
      const row = session.get(id, now) as (UserRow & { email_verified: number; workspace_id: string | null }) | undefined;
      return row && { user: person(row)!, emailVerified: Boolean(row.email_verified), ...(row.workspace_id ? { workspace: row.workspace_id } : {}) };
    },
    setSessionWorkspace: (id, workspace) => void setSessionWorkspace.run(workspace, id),
    removeSession: (id) => void removeSession.run(id),
    putAttempt: (entry) => void putAttempt.run(entry.state, entry.method, entry.memo, entry.returnTo, entry.createdAt),
    // Read and removed within one turn, so the attempt cannot be handed out a second time in between.
    takeAttempt(state) {
      const row = attempt.get(state) as { state: string; method: string; memo: string; return_to: string; created_at: number } | undefined;
      if (!row) return undefined;
      removeAttempt.run(state);
      return { state: row.state, method: row.method, memo: row.memo, returnTo: row.return_to, createdAt: row.created_at } satisfies SignInAttempt;
    },
    administrators: () => (administrators.all() as { email: string; user_id: string | null; added_at: number }[])
      .map((row) => ({ email: row.email, userId: row.user_id ?? undefined, addedAt: row.added_at })),
    addAdministrator: (email, now) => void addAdministrator.run(email.toLowerCase(), now),
    claimAdministrator: (email, userId) => void claimAdministrator.run(userId, email.toLowerCase()),
    isAdministrator: (userId) => Boolean(isAdministrator.get(userId)),
    agentAccount: (workspace, id) => { const row = agentAccount.get(workspace, id) as AgentAccountRow | undefined; return row && agentAccountRow(row); },
    agentAccountOf: (workspace, person) => { const row = agentAccountOf.get(workspace, person) as AgentAccountRow | undefined; return row && agentAccountRow(row); },
    agentAccounts: (workspace) => (agentAccounts.all(workspace) as AgentAccountRow[]).map(agentAccountRow),
    putAgentAccount: (entry) => addAgentAccount.run(entry.workspace, entry.id, entry.person, entry.name, entry.createdAt, entry.updatedAt).changes > 0
      || renameAgentAccount.run(entry.name, entry.updatedAt, entry.workspace, entry.id, entry.person).changes > 0,
    memberNamed: (workspace, name) => Boolean(memberNamed.get(workspace, name, name)),
    sweep(now, attemptsBefore) {
      endedSessions.run(now);
      staleAttempts.run(attemptsBefore);
    },
  });
}
