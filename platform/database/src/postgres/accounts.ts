import { DEFAULT_WORKSPACE } from "@open-workspace/core/context";
import type { User } from "@open-workspace/core/api";
import type { AccountsRepository, SignInWay } from "@open-workspace/identity-server/repository";
import { linkOf, passkeyOf } from "../sqlite/accounts.ts";
import { administratorSignIn, agentAccountRow, agentAccountSelect, PASSWORD_HISTORY, sessionColumns, sessionRow, type AgentAccountRow, type SessionDbRow } from "../schema/accounts.ts";
import {
  activationCodeRow, personalOnboardingRow, userAvatarRow, userProfileRow,
  type ActivationCodeDbRow, type PersonalOnboardingDbRow, type UserAvatarDbRow, type UserProfileDbRow,
} from "../schema/onboarding.ts";
import { repositoryOf, type PostgresDatabase } from "./database.ts";
import { credentialReads, primaryBatch } from "./credential-reads.ts";

interface UserRow { id: string; name: string; email: string | null; picture: string | null }
const person = (row: UserRow | undefined): User | undefined =>
  row && { id: row.id, name: row.name, email: row.email ?? undefined, picture: row.picture ?? undefined };

export function postgresAccounts(database: PostgresDatabase): AccountsRepository {
  // Fold two identity inputs into the web session statement. Membership
  // selection stays with the organization's port, including custom providers.
  const sessions = credentialReads(database.primary, async (on, partition, ids) => {
    const access = partition === "web" && on === database.primary;
    const columns = access ? `, CASE WHEN EXISTS (
      SELECT 1 FROM administrators a WHERE a.user_id = users.id
    ) THEN 1 ELSE 0 END AS administrator, (
      SELECT o.signed_out_at FROM member_sign_outs o
      WHERE o.user_id = users.id AND o.workspace_id = coalesce(sessions.workspace_id, $2::text)
    ) AS signed_out_at` : "";
    const { rows } = await on.query<UserRow & {
      session: string; email_verified: number; workspace_id: string | null; signed_in_at: string; seen_at: string | null;
      method: string | null; expires_at: string; administrator?: number; signed_out_at?: string | null;
    }>(`
      SELECT sessions.id AS session, users.id, users.name, users.email, users.picture, users.email_verified,
        sessions.workspace_id, sessions.created_at AS signed_in_at, sessions.seen_at, sessions.method, sessions.expires_at${columns}
      FROM sessions JOIN users ON users.id = sessions.user_id WHERE sessions.id = ANY($1::text[])
    `, access ? [ids, DEFAULT_WORKSPACE] : [ids]);
    return new Map(rows.map(row => [row.session, row]));
  });
  // Idle sockets in the same room become active together. Lock in session
  // order across nodes and never move a later observation backwards.
  const touch = primaryBatch(database.primary, async (on, _partition, entries: { id: string; at: number }[]) => {
    const times = new Map<string, number>();
    for (const { id, at } of entries) times.set(id, Math.max(times.get(id) ?? at, at));
    if (times.size === 1) {
      const [id, at] = [...times][0];
      await on.query("UPDATE sessions SET seen_at = $1 WHERE id = $2 AND (seen_at IS NULL OR seen_at < $1)", [at, id]);
      return;
    }
    await on.query(`WITH observed AS (
      SELECT s.id, b.seen FROM sessions s JOIN unnest($1::text[], $2::bigint[]) AS b(id, seen) ON s.id = b.id
      WHERE s.seen_at IS NULL OR s.seen_at < b.seen ORDER BY s.id FOR UPDATE OF s
    ) UPDATE sessions s SET seen_at = observed.seen FROM observed WHERE s.id = observed.id`,
    [[...times.keys()], [...times.values()]]);
  });
  const signOuts = credentialReads(database.primary, async (on, workspace, users) => {
    const { rows } = await on.query<{ user_id: string; signed_out_at: string }>(
      "SELECT user_id, signed_out_at FROM member_sign_outs WHERE workspace_id = $1 AND user_id = ANY($2::text[])", [workspace, users]);
    return new Map(rows.map(row => [row.user_id, Number(row.signed_out_at)]));
  });
  const administrators = credentialReads(database.primary, async (on, _partition, users) => {
    const { rows } = await on.query<{ user_id: string }>("SELECT user_id FROM administrators WHERE user_id = ANY($1::text[])", [users]);
    return new Map(rows.map(row => [row.user_id, true]));
  });
  return repositoryOf<AccountsRepository>(database, {
    // Accounts of the workspace's own (K7).
    async ownAccount(on, email) {
      const [row] = (await on.query<{ user_id: string; email: string }>("SELECT user_id, email FROM account_logins WHERE email = $1", [email.trim().toLowerCase()])).rows;
      return row && { userId: row.user_id, email: row.email };
    },
    ownAccountOf: async (on, userId) => (await on.query<{ email: string }>("SELECT email FROM account_logins WHERE user_id = $1", [userId])).rows[0]?.email,
    async ownAccountSince(on, userId) { const [row] = (await on.query<{ created_at: string }>("SELECT created_at FROM account_logins WHERE user_id = $1", [userId])).rows; return row && Number(row.created_at); },
    createOwnAccount: async (on, email, userId, now) => (await on.query(
      "INSERT INTO account_logins (email, user_id, created_at) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING", [email.trim().toLowerCase(), userId, now])).rowCount! > 0,
    readdressOwnAccount: async (on, userId, email) => (await on.query(
      "UPDATE account_logins SET email = $1 WHERE user_id = $2 AND NOT EXISTS (SELECT 1 FROM account_logins WHERE email = $1)", [email.trim().toLowerCase(), userId])).rowCount! > 0,
    async removeAdministrator(on, email) { await on.query("DELETE FROM administrators WHERE email = $1", [email.toLowerCase()]); },
    identitiesOf: async (on, userId) => (await on.query<{ issuer: string; subject: string }>(
      "SELECT issuer, subject FROM user_identities WHERE user_id = $1 ORDER BY issuer, subject", [userId])).rows.map((row) => ({ issuer: row.issuer, subject: row.subject })),
    async removeUser(on, id) { await on.query("DELETE FROM users WHERE id = $1", [id]); },
    async removeSessionsOf(on, userId, except = "") { await on.query("DELETE FROM sessions WHERE user_id = $1 AND id <> $2", [userId, except]); },
    async password(on, userId) {
      const [row] = (await on.query<{ hash: string; changed_at: number | string; length: number | null }>("SELECT hash, changed_at, length FROM account_passwords WHERE user_id = $1", [userId])).rows;
      return row && { hash: row.hash, changedAt: Number(row.changed_at), ...(row.length === null ? {} : { length: Number(row.length) }) };
    },
    async putPassword(on, userId, hash, now, length) {
      await on.query("INSERT INTO account_password_history (user_id, hash, retired_at) SELECT user_id, hash, $2 FROM account_passwords WHERE user_id = $1 AND changed_at <> $2", [userId, now]);
      await on.query(`
        INSERT INTO account_passwords (user_id, hash, changed_at, length) VALUES ($1, $2, $3, $4)
        ON CONFLICT (user_id) DO UPDATE SET hash = excluded.hash, changed_at = excluded.changed_at, length = COALESCE(excluded.length, account_passwords.length)
      `, [userId, hash, now, length ?? null]);
      await on.query(`DELETE FROM account_password_history WHERE user_id = $1 AND ctid NOT IN
        (SELECT ctid FROM account_password_history WHERE user_id = $1 ORDER BY retired_at DESC, ctid DESC LIMIT ${PASSWORD_HISTORY})`, [userId]);
    },
    async notePasswordLength(on, userId, length) { await on.query("UPDATE account_passwords SET length = $1 WHERE user_id = $2", [length, userId]); },
    passwordHistory: async (on, userId) => (await on.query<{ hash: string }>(`SELECT hash FROM account_password_history WHERE user_id = $1 ORDER BY retired_at DESC, ctid DESC LIMIT ${PASSWORD_HISTORY}`, [userId])).rows.map((row) => row.hash),
    async removePassword(on, userId, now = Date.now()) {
      await on.query(`
        WITH removed AS (DELETE FROM account_passwords WHERE user_id = $1 RETURNING user_id, hash)
        INSERT INTO account_password_history (user_id, hash, retired_at) SELECT user_id, hash, $2 FROM removed
      `, [userId, now]);
      await on.query(`DELETE FROM account_password_history WHERE user_id = $1 AND ctid NOT IN
        (SELECT ctid FROM account_password_history WHERE user_id = $1 ORDER BY retired_at DESC, ctid DESC LIMIT ${PASSWORD_HISTORY})`, [userId]);
    },
    passkeys: async (on, userId) => (await on.query<Parameters<typeof passkeyOf>[0]>("SELECT * FROM account_passkeys WHERE user_id = $1 ORDER BY created_at, id", [userId])).rows.map(passkeyOf),
    async passkey(on, id) {
      const [row] = (await on.query<Parameters<typeof passkeyOf>[0]>("SELECT * FROM account_passkeys WHERE id = $1", [id])).rows;
      return row && passkeyOf(row);
    },
    async putPasskey(on, entry) {
      await on.query(`
        INSERT INTO account_passkeys (id, user_id, name, public_key, algorithm, sign_count, transports, created_at, used_at, backup_eligible) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
      `, [entry.id, entry.userId, entry.name, entry.publicKey, entry.algorithm, entry.signCount, JSON.stringify(entry.transports), entry.createdAt, entry.usedAt ?? null, entry.backupEligible === undefined ? null : Number(entry.backupEligible)]);
    },
    renamePasskey: async (on, userId, id, name) => (await on.query("UPDATE account_passkeys SET name = $1 WHERE user_id = $2 AND id = $3", [name, userId, id])).rowCount! > 0,
    removePasskey: async (on, userId, id) => (await on.query("DELETE FROM account_passkeys WHERE user_id = $1 AND id = $2", [userId, id])).rowCount! > 0,
    async usePasskey(on, id, signCount, now) { await on.query("UPDATE account_passkeys SET sign_count = $1, used_at = $2 WHERE id = $3", [signCount, now, id]); },
    async secondStep(on, userId) {
      const [row] = (await on.query<{ secret: string; confirmed_at: number | null; last_step: number }>(
        "SELECT secret, confirmed_at, last_step FROM account_second_steps WHERE user_id = $1", [userId])).rows;
      return row && { secret: row.secret, lastStep: row.last_step, ...(row.confirmed_at === null ? {} : { confirmedAt: row.confirmed_at }) };
    },
    async putSecondStep(on, userId, secret, confirmedAt) {
      await on.query(`
        INSERT INTO account_second_steps (user_id, secret, confirmed_at, last_step) VALUES ($1, $2, $3, 0)
        ON CONFLICT (user_id) DO UPDATE SET secret = excluded.secret, confirmed_at = excluded.confirmed_at
      `, [userId, secret, confirmedAt ?? null]);
    },
    // One statement: two requests with the same code cannot both take its step.
    takeStep: async (on, userId, step) => (await on.query("UPDATE account_second_steps SET last_step = $1 WHERE user_id = $2 AND last_step < $1", [step, userId])).rowCount! > 0,
    async removeSecondStep(on, userId) {
      await on.query("DELETE FROM account_second_steps WHERE user_id = $1", [userId]);
      await on.query("DELETE FROM account_recovery_codes WHERE user_id = $1", [userId]);
    },
    async putRecoveryCodes(on, userId, hashes) {
      await on.query("DELETE FROM account_recovery_codes WHERE user_id = $1", [userId]);
      for (const hash of new Set(hashes)) await on.query("INSERT INTO account_recovery_codes (user_id, hash) VALUES ($1, $2)", [userId, hash]);
    },
    useRecoveryCode: async (on, userId, hash, now) => (await on.query(
      "UPDATE account_recovery_codes SET used_at = $1 WHERE user_id = $2 AND hash = $3 AND used_at IS NULL", [now, userId, hash])).rowCount! > 0,
    recoveryCodesLeft: async (on, userId) => (await on.query<{ remaining: number }>(
      "SELECT COUNT(*)::integer AS remaining FROM account_recovery_codes WHERE user_id = $1 AND used_at IS NULL", [userId])).rows[0].remaining,
    async putAccountLink(on, entry) {
      await on.query("INSERT INTO account_links (id, kind, user_id, email, issued_by, created_at, expires_at) VALUES ($1, $2, $3, $4, $5, $6, $7)",
        [entry.id, entry.kind, entry.userId ?? null, entry.email?.toLowerCase() ?? null, entry.issuedBy, entry.createdAt, entry.expiresAt]);
    },
    async accountLink(on, id, now) {
      const [row] = (await on.query<Parameters<typeof linkOf>[0]>("SELECT * FROM account_links WHERE id = $1 AND used_at IS NULL AND expires_at > $2", [id, now])).rows;
      return row && linkOf(row);
    },
    // Marked used in the statement that reads it, so a link cannot be taken twice.
    async takeAccountLink(on, id, now) {
      const [row] = (await on.query<Parameters<typeof linkOf>[0]>(
        "UPDATE account_links SET used_at = $2 WHERE id = $1 AND used_at IS NULL AND expires_at > $2 RETURNING *", [id, now])).rows;
      return row && linkOf(row);
    },
    openAccountLinks: async (on, kind, who, now) => (await on.query<Parameters<typeof linkOf>[0]>(
      "SELECT * FROM account_links WHERE kind = $1 AND used_at IS NULL AND expires_at > $2 AND (user_id = $3 OR email = $4) ORDER BY created_at",
      [kind, now, who.userId ?? null, who.email?.toLowerCase() ?? null])).rows.map(linkOf),

    hasUser: async (on, id) => (await on.query("SELECT 1 FROM users WHERE id = $1", [id])).rowCount! > 0,
    countSignedIn: async (on) => (await on.query<{ users: number }>("SELECT COUNT(*)::integer AS users FROM (SELECT user_id FROM user_identities UNION SELECT user_id FROM account_logins) AS people")).rows[0].users,
    userOf: async (on, issuer, subject) => person((await on.query<UserRow>(`
      SELECT users.id, users.name, users.email, users.picture FROM user_identities
      JOIN users ON users.id = user_identities.user_id WHERE issuer = $1 AND subject = $2
    `, [issuer, subject])).rows[0]),
    async verifiedAccounts(on, addresses) {
      const found = new Map<string, string[]>();
      const asked = [...new Set(addresses.map((address) => address.trim().toLowerCase()).filter(Boolean))];
      if (!asked.length) return found;
      const { rows } = await on.query<{ address: string; id: string }>(`SELECT lower(email) AS address, id FROM users
        WHERE email IS NOT NULL AND email_verified = 1 AND lower(email) = ANY($1::text[]) ORDER BY id FOR SHARE`, [asked]);
      for (const row of rows) found.set(row.address, [...found.get(row.address) ?? [], row.id]);
      return found;
    },
    async putUser(on, user, now, emailVerified = false) {
      await on.query(`
        INSERT INTO users (id, name, email, picture, created_at, email_verified) VALUES ($1, $2, $3, $4, $5, $6)
        ON CONFLICT (id) DO UPDATE SET
          name = CASE WHEN users.name_customized THEN users.name ELSE excluded.name END,
          email = excluded.email,
          picture = CASE WHEN users.avatar_customized THEN users.picture ELSE excluded.picture END,
          email_verified = excluded.email_verified
      `, [user.id, user.name, user.email ?? null, user.picture ?? null, now, emailVerified ? 1 : 0]);
    },
    async link(on, issuer, subject, userId) {
      await on.query("INSERT INTO user_identities (issuer, subject, user_id) VALUES ($1, $2, $3)", [issuer, subject, userId]);
    },
    async putSession(on, id, userId, now, expiresAt, userAgent, method) {
      await on.query("INSERT INTO sessions (id, user_id, created_at, expires_at, user_agent, seen_at, method) VALUES ($1, $2, $3, $4, $5, $3, $6)", [id, userId, now, expiresAt, userAgent ?? null, method ?? null]);
    },
    async setSessionMethod(on, id, method) { await on.query("UPDATE sessions SET method = $1 WHERE id = $2", [method, id]); },
    touchSession: (on, id, now) => touch(on, "", { id, at: now }),
    async signOut(on, workspace, userId, at) {
      await on.query(`INSERT INTO member_sign_outs (workspace_id, user_id, signed_out_at) VALUES ($1, $2, $3)
        ON CONFLICT (workspace_id, user_id) DO UPDATE SET signed_out_at = GREATEST(member_sign_outs.signed_out_at, excluded.signed_out_at)`, [workspace, userId, at]);
    },
    async signedOutAt(on, workspace, userId) {
      return signOuts(on, workspace, userId);
    },
    async sessionsOf(on, userId, now) {
      return (await on.query<SessionDbRow>(`SELECT ${sessionColumns} FROM sessions WHERE user_id = $1 AND expires_at > $2 ORDER BY created_at DESC, id`, [userId, now])).rows.map(sessionRow);
    },
    async session(on, id, now, includeAccess) {
      const row = await sessions(on, includeAccess ? "web" : "", id);
      if (!row || !(Number(row.expires_at) > now)) return undefined;
      return { user: person(row)!, emailVerified: Boolean(row.email_verified),
        ...(row.administrator === undefined ? {} : { webAccess: {
          workspace: row.workspace_id ?? DEFAULT_WORKSPACE, administrator: Number(row.administrator) === 1,
          ...(row.signed_out_at == null ? {} : { signedOutAt: Number(row.signed_out_at) }),
        } }),
        ...(row.workspace_id ? { workspace: row.workspace_id } : {}), signedInAt: Number(row.signed_in_at),
        ...(row.seen_at === null ? {} : { seenAt: Number(row.seen_at) }), ...(row.method ? { method: row.method as SignInWay } : {}) };
    },
    async setSessionWorkspace(on, id, workspace) { await on.query("UPDATE sessions SET workspace_id = $1 WHERE id = $2", [workspace, id]); },
    async removeSession(on, id) { await on.query("DELETE FROM sessions WHERE id = $1", [id]); },
    async putAttempt(on, entry) {
      await on.query("INSERT INTO sign_in_attempts (state, method, memo, return_to, created_at) VALUES ($1, $2, $3, $4, $5)",
        [entry.state, entry.method, entry.memo, entry.returnTo, entry.createdAt]);
    },
    async attempt(on, state) {
      const [row] = (await on.query<{ state: string; method: string; memo: string; return_to: string; created_at: number }>(
        "SELECT state, method, memo, return_to, created_at FROM sign_in_attempts WHERE state = $1", [state])).rows;
      return row && { state: row.state, method: row.method, memo: row.memo, returnTo: row.return_to, createdAt: row.created_at };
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
    hasAdministratorSignIn: async on => !!(await on.query(administratorSignIn)).rowCount,
    isAdministrator: async (on, userId) => await administrators(on, "", userId) ?? false,
    agentAccount: async (on, workspace, id) => {
      const row = (await on.query<AgentAccountRow>(`${agentAccountSelect} WHERE a.workspace_id = $1 AND a.id = $2`, [workspace, id])).rows[0];
      return row && agentAccountRow(row);
    },
    agentAccountOf: async (on, workspace, person) => {
      const row = (await on.query<AgentAccountRow>(`${agentAccountSelect} WHERE a.workspace_id = $1 AND a.person_id = $2`, [workspace, person])).rows[0];
      return row && agentAccountRow(row);
    },
    agentAccounts: async (on, workspace) => (await on.query<AgentAccountRow>(`${agentAccountSelect} WHERE a.workspace_id = $1 ORDER BY a.created_at, a.id`, [workspace])).rows.map(agentAccountRow),
    async putAgentAccount(on, entry) {
      const added = await on.query("INSERT INTO agent_accounts (workspace_id, id, person_id, name, created_at, updated_at) VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT DO NOTHING",
        [entry.workspace, entry.id, entry.person, entry.name, entry.createdAt, entry.updatedAt]);
      if (added.rowCount) return true;
      const renamed = await on.query("UPDATE agent_accounts SET name = $1, updated_at = $2 WHERE workspace_id = $3 AND id = $4 AND person_id = $5",
        [entry.name, entry.updatedAt, entry.workspace, entry.id, entry.person]);
      return Boolean(renamed.rowCount);
    },
    async pauseAgentAccount(on, workspace, person, pausedAt, now) {
      const changed = await on.query("UPDATE agent_accounts SET paused_at = $1, updated_at = $2 WHERE workspace_id = $3 AND person_id = $4 AND (paused_at IS NULL) = $5",
        [pausedAt ?? null, now, workspace, person, pausedAt !== undefined]);
      return Boolean(changed.rowCount);
    },
    memberNamed: async (on, workspace, name) => (await on.query(`SELECT 1 FROM memberships m JOIN users u ON u.id = m.user_id
      WHERE m.workspace_id = $1 AND m.state = 'active' AND (lower(u.name) = lower($2) OR lower(u.name) LIKE lower($2) || ' %') LIMIT 1`, [workspace, name])).rowCount! > 0,
    async userProfile(on, userId) {
      const [row] = (await on.query<UserProfileDbRow>(
        "SELECT id, name, email, picture, bio, name_customized, avatar_customized FROM users WHERE id = $1", [userId],
      )).rows;
      return row && userProfileRow(row);
    },
    updateUserName: async (on, userId, name, customized = true) =>
      ((await on.query("UPDATE users SET name = $1, name_customized = $2 WHERE id = $3", [name, customized, userId])).rowCount ?? 0) > 0,
    async updateUserProfile(on, userId, patch) {
      const sets: string[] = [];
      const params: unknown[] = [];
      if (patch.name !== undefined) {
        params.push(patch.name, patch.nameCustomized ?? true);
        sets.push(`name = $${params.length - 1}, name_customized = $${params.length}`);
      }
      if (patch.bio !== undefined) {
        params.push(patch.bio);
        sets.push(`bio = $${params.length}`);
      }
      if (!sets.length) {
        return ((await on.query("SELECT 1 FROM users WHERE id = $1", [userId])).rowCount ?? 0) > 0;
      }
      params.push(userId);
      return ((await on.query(`UPDATE users SET ${sets.join(", ")} WHERE id = $${params.length}`, params)).rowCount ?? 0) > 0;
    },
    async userAvatar(on, userId) {
      const [row] = (await on.query<UserAvatarDbRow>(
        "SELECT user_id, media_type, data, sha256, updated_at FROM identity_user_avatars WHERE user_id = $1", [userId],
      )).rows;
      return row && userAvatarRow(row);
    },
    async putUserAvatar(on, avatar, pictureUrl) {
      const updated = await on.query("UPDATE users SET picture = $1, avatar_customized = TRUE WHERE id = $2", [pictureUrl, avatar.userId]);
      if (!updated.rowCount) return false;
      await on.query(`
        INSERT INTO identity_user_avatars (user_id, media_type, data, sha256, updated_at) VALUES ($1, $2, $3, $4, $5)
        ON CONFLICT (user_id) DO UPDATE SET media_type = excluded.media_type, data = excluded.data, sha256 = excluded.sha256, updated_at = excluded.updated_at
      `, [avatar.userId, avatar.mediaType, Buffer.from(avatar.data), avatar.sha256, avatar.updatedAt]);
      return true;
    },
    async removeUserAvatar(on, userId, portraitUrl) {
      await on.query("DELETE FROM identity_user_avatars WHERE user_id = $1", [userId]);
      return ((await on.query("UPDATE users SET picture = $2, avatar_customized = $3 WHERE id = $1", [userId, portraitUrl ?? null, Boolean(portraitUrl)])).rowCount ?? 0) > 0;
    },
    async personalOnboarding(on, workspace, userId) {
      const [row] = (await on.query<PersonalOnboardingDbRow>(
        "SELECT workspace_id, user_id, state, completed_steps, updated_at FROM identity_personal_onboarding WHERE workspace_id = $1 AND user_id = $2",
        [workspace, userId],
      )).rows;
      return row && personalOnboardingRow(row);
    },
    async putPersonalOnboarding(on, entry) {
      await on.query(`
        INSERT INTO identity_personal_onboarding (workspace_id, user_id, state, completed_steps, updated_at) VALUES ($1, $2, $3, $4, $5)
        ON CONFLICT (workspace_id, user_id) DO UPDATE SET state = excluded.state, completed_steps = excluded.completed_steps, updated_at = excluded.updated_at
      `, [entry.workspace, entry.userId, entry.state, JSON.stringify(entry.completedSteps), entry.updatedAt]);
    },
    async putActivationCode(on, entry) {
      await on.query(`
        INSERT INTO identity_activation_codes (id, workspace_id, user_id, email, code_hash, link_hash, require_employee_id, issued_by, created_at, expires_at, used_at, revoked_at)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
      `, [
        entry.id, entry.workspace, entry.userId, entry.email.trim().toLowerCase(),
        entry.codeHash, entry.linkHash, Boolean(entry.requireEmployeeId), entry.issuedBy,
        entry.createdAt, entry.expiresAt, entry.usedAt ?? null, entry.revokedAt ?? null,
      ]);
    },
    async activationCodeById(on, workspace, id) {
      const [row] = (await on.query<ActivationCodeDbRow>(
        "SELECT * FROM identity_activation_codes WHERE workspace_id = $1 AND id = $2", [workspace, id],
      )).rows;
      return row && activationCodeRow(row);
    },
    async activationCodeByCodeHash(on, codeHash) {
      const [row] = (await on.query<ActivationCodeDbRow>(
        'SELECT * FROM identity_activation_codes WHERE code_hash = $1 ORDER BY created_at DESC, id COLLATE "C" DESC LIMIT 1',
        [codeHash],
      )).rows;
      return row && activationCodeRow(row);
    },
    async activationCodeByLinkHash(on, linkHash) {
      const [row] = (await on.query<ActivationCodeDbRow>(
        'SELECT * FROM identity_activation_codes WHERE link_hash = $1 ORDER BY created_at DESC, id COLLATE "C" DESC LIMIT 1',
        [linkHash],
      )).rows;
      return row && activationCodeRow(row);
    },
    activationCodes: async (on, workspace, userId) => (await (userId
      ? on.query<ActivationCodeDbRow>(
          'SELECT * FROM identity_activation_codes WHERE workspace_id = $1 AND user_id = $2 ORDER BY created_at DESC, id COLLATE "C" DESC',
          [workspace, userId],
        )
      : on.query<ActivationCodeDbRow>(
          'SELECT * FROM identity_activation_codes WHERE workspace_id = $1 ORDER BY created_at DESC, id COLLATE "C" DESC',
          [workspace],
        )
    )).rows.map(activationCodeRow),
    async claimActivationCode(on, id, now) {
      const [row] = (await on.query<ActivationCodeDbRow>(
        "UPDATE identity_activation_codes SET used_at = $2 WHERE id = $1 AND used_at IS NULL AND revoked_at IS NULL AND expires_at > $2 RETURNING *",
        [id, now],
      )).rows;
      return row && activationCodeRow(row);
    },
    revokeActivationCode: async (on, workspace, id, now) => ((await on.query(
      "UPDATE identity_activation_codes SET revoked_at = $3 WHERE workspace_id = $1 AND id = $2 AND used_at IS NULL AND revoked_at IS NULL",
      [workspace, id, now],
    )).rowCount ?? 0) > 0,
    async sweep(on, now, attemptsBefore) {
      await on.query("DELETE FROM sessions WHERE expires_at <= $1", [now]);
      await on.query("DELETE FROM sign_in_attempts WHERE created_at < $1", [attemptsBefore]);
      await on.query("DELETE FROM account_links WHERE expires_at <= $1", [now]);
    },
  }, { lock: "identity", joinMethods: ["putAgentAccount"], readJoins: ["hasAdministratorSignIn", "isAdministrator", "verifiedAccounts", "signedOutAt", "userProfile", "userAvatar", "personalOnboarding", "activationCodeById", "activationCodes"] });
}
