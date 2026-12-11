import type { User } from "@open-workspace/core/api";
import type { AccountsRepository, SessionHolder, SignInAttempt, SignInWay, StoredLink, StoredPasskey } from "@open-workspace/identity-server/repository";
import { administratorSignIn, agentAccountRow, agentAccountSelect, PASSWORD_HISTORY, sessionColumns, sessionRow, type AgentAccountRow, type SessionDbRow } from "../schema/accounts.ts";
import {
  activationCodeRow, personalOnboardingRow, userAvatarRow, userProfileRow,
  type ActivationCodeDbRow, type PersonalOnboardingDbRow, type UserAvatarDbRow, type UserProfileDbRow,
} from "../schema/onboarding.ts";
import { repositoryOf, type SqliteDatabase } from "./database.ts";

interface UserRow { id: string; name: string; email: string | null; picture: string | null }
const person = (row: UserRow | undefined): User | undefined =>
  row && { id: row.id, name: row.name, email: row.email ?? undefined, picture: row.picture ?? undefined };

interface PasskeyRow { id: string; user_id: string; name: string; public_key: string; algorithm: number; sign_count: number; transports: string; created_at: number; used_at: number | null; backup_eligible: number | null }
export const passkeyOf = (row: PasskeyRow): StoredPasskey => ({
  id: row.id, userId: row.user_id, name: row.name, publicKey: row.public_key, algorithm: Number(row.algorithm), signCount: Number(row.sign_count),
  transports: JSON.parse(row.transports) as string[], createdAt: Number(row.created_at), ...(row.used_at === null ? {} : { usedAt: Number(row.used_at) }),
  ...(row.backup_eligible === null || row.backup_eligible === undefined ? {} : { backupEligible: Boolean(Number(row.backup_eligible)) }),
});
interface LinkRow { id: string; kind: string; user_id: string | null; email: string | null; issued_by: string; created_at: number; expires_at: number; used_at: number | null }
export const linkOf = (row: LinkRow): StoredLink => ({
  id: row.id, kind: row.kind as StoredLink["kind"], ...(row.user_id ? { userId: row.user_id } : {}), ...(row.email ? { email: row.email } : {}),
  issuedBy: row.issued_by, createdAt: Number(row.created_at), expiresAt: Number(row.expires_at), ...(row.used_at === null ? {} : { usedAt: Number(row.used_at) }),
});

export function sqliteAccounts(database: SqliteDatabase): AccountsRepository {
  // Someone signed in through a provider, or has an account of the workspace's own (K7).
  const count = database.prepare("SELECT COUNT(*) AS users FROM (SELECT user_id FROM user_identities UNION SELECT user_id FROM account_logins)");
  const userOf = database.prepare(`
    SELECT users.id, users.name, users.email, users.picture FROM user_identities
    JOIN users ON users.id = user_identities.user_id WHERE issuer = ? AND subject = ?
  `);
  const verifiedAccounts = database.prepare(`SELECT lower(email) AS address, id FROM users
    WHERE email IS NOT NULL AND email_verified = 1 AND lower(email) IN (SELECT value FROM json_each(?)) ORDER BY id`);
  const putUser = database.prepare(`
    INSERT INTO users (id, name, email, picture, created_at, email_verified) VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT (id) DO UPDATE SET
      name = CASE WHEN users.name_customized = 1 THEN users.name ELSE excluded.name END,
      email = excluded.email,
      picture = CASE WHEN users.avatar_customized = 1 THEN users.picture ELSE excluded.picture END,
      email_verified = excluded.email_verified
  `);
  const link = database.prepare("INSERT INTO user_identities (issuer, subject, user_id) VALUES (?, ?, ?)");
  const putSession = database.prepare("INSERT INTO sessions (id, user_id, created_at, expires_at, user_agent, seen_at, method) VALUES (?, ?, ?, ?, ?, ?, ?)");
  const setSessionMethod = database.prepare("UPDATE sessions SET method = ? WHERE id = ?");
  const touchSession = database.prepare("UPDATE sessions SET seen_at = ? WHERE id = ?");
  const signOut = database.prepare(`INSERT INTO member_sign_outs (workspace_id, user_id, signed_out_at) VALUES (?, ?, ?)
    ON CONFLICT (workspace_id, user_id) DO UPDATE SET signed_out_at = MAX(signed_out_at, excluded.signed_out_at)`);
  const signedOutAt = database.prepare("SELECT signed_out_at FROM member_sign_outs WHERE workspace_id = ? AND user_id = ?");
  const sessionsOf = database.prepare(`SELECT ${sessionColumns} FROM sessions WHERE user_id = ? AND expires_at > ? ORDER BY created_at DESC, id`);
  const session = database.prepare(`
    SELECT users.id, users.name, users.email, users.picture, users.email_verified, sessions.workspace_id, sessions.created_at AS signed_in_at, sessions.seen_at, sessions.method FROM sessions
    JOIN users ON users.id = sessions.user_id WHERE sessions.id = ? AND sessions.expires_at > ?
  `);
  const setSessionWorkspace = database.prepare("UPDATE sessions SET workspace_id = ? WHERE id = ?");
  const removeSession = database.prepare("DELETE FROM sessions WHERE id = ?");
  const putAttempt = database.prepare("INSERT INTO sign_in_attempts (state, method, memo, return_to, created_at) VALUES (?, ?, ?, ?, ?)");
  const attempt = database.prepare("SELECT state, method, memo, return_to, created_at FROM sign_in_attempts WHERE state = ?");
  const removeAttempt = database.prepare("DELETE FROM sign_in_attempts WHERE state = ?");
  const endedSessions = database.prepare("DELETE FROM sessions WHERE expires_at <= ?");
  const signedInAdmin = database.prepare(administratorSignIn);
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
  const pauseAgentAccount = database.prepare("UPDATE agent_accounts SET paused_at = ?, updated_at = ? WHERE workspace_id = ? AND person_id = ? AND (paused_at IS NULL) = ?");
  const memberNamed = database.prepare(`SELECT 1 FROM memberships m JOIN users u ON u.id = m.user_id
    WHERE m.workspace_id = ? AND m.state = 'active' AND (lower(u.name) = lower(?) OR lower(u.name) LIKE lower(?) || ' %') LIMIT 1`);

  // Accounts of the workspace's own (K7).
  const ownAccount = database.prepare("SELECT user_id, email FROM account_logins WHERE email = ?");
  const ownAccountOf = database.prepare("SELECT email, created_at FROM account_logins WHERE user_id = ?");
  const createOwnAccount = database.prepare("INSERT INTO account_logins (email, user_id, created_at) VALUES (?, ?, ?) ON CONFLICT DO NOTHING");
  const readdressOwnAccount = database.prepare("UPDATE account_logins SET email = ? WHERE user_id = ? AND NOT EXISTS (SELECT 1 FROM account_logins WHERE email = ?)");
  const removeAdministrator = database.prepare("DELETE FROM administrators WHERE email = ?");
  const identitiesOf = database.prepare("SELECT issuer, subject FROM user_identities WHERE user_id = ? ORDER BY issuer, subject");
  const removeUser = database.prepare("DELETE FROM users WHERE id = ?");
  const removeSessionsOf = database.prepare("DELETE FROM sessions WHERE user_id = ? AND id <> ?");
  const passwordOf = database.prepare("SELECT hash, changed_at, length FROM account_passwords WHERE user_id = ?");
  const putPassword = database.prepare(`
    INSERT INTO account_passwords (user_id, hash, changed_at, length) VALUES (?, ?, ?, ?)
    ON CONFLICT (user_id) DO UPDATE SET hash = excluded.hash, changed_at = excluded.changed_at, length = COALESCE(excluded.length, account_passwords.length)
  `);
  const retirePassword = database.prepare("INSERT INTO account_password_history (user_id, hash, retired_at) SELECT user_id, hash, ? FROM account_passwords WHERE user_id = ? AND changed_at <> ?");
  const retireRemovedPassword = database.prepare("INSERT INTO account_password_history (user_id, hash, retired_at) SELECT user_id, hash, ? FROM account_passwords WHERE user_id = ?");
  const prunePasswords = database.prepare(`DELETE FROM account_password_history WHERE user_id = ?1 AND rowid NOT IN
    (SELECT rowid FROM account_password_history WHERE user_id = ?1 ORDER BY retired_at DESC, rowid DESC LIMIT ${PASSWORD_HISTORY})`);
  const passwordHistory = database.prepare(`SELECT hash FROM account_password_history WHERE user_id = ? ORDER BY retired_at DESC, rowid DESC LIMIT ${PASSWORD_HISTORY}`);
  const notePasswordLength = database.prepare("UPDATE account_passwords SET length = ? WHERE user_id = ?");
  const removePassword = database.prepare("DELETE FROM account_passwords WHERE user_id = ?");
  const passkeysOf = database.prepare("SELECT * FROM account_passkeys WHERE user_id = ? ORDER BY created_at, id");
  const passkeyById = database.prepare("SELECT * FROM account_passkeys WHERE id = ?");
  const putPasskey = database.prepare(`
    INSERT INTO account_passkeys (id, user_id, name, public_key, algorithm, sign_count, transports, created_at, used_at, backup_eligible) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const renamePasskey = database.prepare("UPDATE account_passkeys SET name = ? WHERE user_id = ? AND id = ?");
  const removePasskey = database.prepare("DELETE FROM account_passkeys WHERE user_id = ? AND id = ?");
  const usePasskey = database.prepare("UPDATE account_passkeys SET sign_count = ?, used_at = ? WHERE id = ?");
  const secondStepOf = database.prepare("SELECT secret, confirmed_at, last_step FROM account_second_steps WHERE user_id = ?");
  const putSecondStep = database.prepare(`
    INSERT INTO account_second_steps (user_id, secret, confirmed_at, last_step) VALUES (?, ?, ?, 0)
    ON CONFLICT (user_id) DO UPDATE SET secret = excluded.secret, confirmed_at = excluded.confirmed_at
  `);
  const takeStep = database.prepare("UPDATE account_second_steps SET last_step = ? WHERE user_id = ? AND last_step < ?");
  const removeSecondStep = database.prepare("DELETE FROM account_second_steps WHERE user_id = ?");
  const removeRecoveryCodes = database.prepare("DELETE FROM account_recovery_codes WHERE user_id = ?");
  const putRecoveryCode = database.prepare("INSERT INTO account_recovery_codes (user_id, hash) VALUES (?, ?)");
  const useRecoveryCode = database.prepare("UPDATE account_recovery_codes SET used_at = ? WHERE user_id = ? AND hash = ? AND used_at IS NULL");
  const recoveryCodesLeft = database.prepare("SELECT COUNT(*) AS remaining FROM account_recovery_codes WHERE user_id = ? AND used_at IS NULL");
  const putLink = database.prepare("INSERT INTO account_links (id, kind, user_id, email, issued_by, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?)");
  const openLink = database.prepare("SELECT * FROM account_links WHERE id = ? AND used_at IS NULL AND expires_at > ?");
  const useLink = database.prepare("UPDATE account_links SET used_at = ? WHERE id = ? AND used_at IS NULL AND expires_at > ?");
  const openLinks = database.prepare(`
    SELECT * FROM account_links WHERE kind = ? AND used_at IS NULL AND expires_at > ? AND (user_id = ? OR email = ?) ORDER BY created_at
  `);
  const endedLinks = database.prepare("DELETE FROM account_links WHERE expires_at <= ?");

  // Self-service profile, avatars, personal onboarding and activation codes (migrations 695-697, 702).
  const userProfile = database.prepare("SELECT id, name, email, picture, bio, name_customized, avatar_customized FROM users WHERE id = ?");
  const updateUserName = database.prepare("UPDATE users SET name = ?, name_customized = ? WHERE id = ?");
  const updateUserBio = database.prepare("UPDATE users SET bio = ? WHERE id = ?");
  const updateUserNameAndBio = database.prepare("UPDATE users SET name = ?, name_customized = ?, bio = ? WHERE id = ?");
  const userAvatar = database.prepare("SELECT user_id, media_type, data, sha256, updated_at FROM identity_user_avatars WHERE user_id = ?");
  const setUserPictureCustom = database.prepare("UPDATE users SET picture = ?, avatar_customized = 1 WHERE id = ?");
  const putUserAvatar = database.prepare(`
    INSERT INTO identity_user_avatars (user_id, media_type, data, sha256, updated_at) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT (user_id) DO UPDATE SET media_type = excluded.media_type, data = excluded.data, sha256 = excluded.sha256, updated_at = excluded.updated_at
  `);
  const deleteUserAvatar = database.prepare("DELETE FROM identity_user_avatars WHERE user_id = ?");
  const clearUserPictureCustom = database.prepare("UPDATE users SET picture = NULL, avatar_customized = 0 WHERE id = ?");
  const personalOnboarding = database.prepare("SELECT workspace_id, user_id, state, completed_steps, updated_at FROM identity_personal_onboarding WHERE workspace_id = ? AND user_id = ?");
  const putPersonalOnboarding = database.prepare(`
    INSERT INTO identity_personal_onboarding (workspace_id, user_id, state, completed_steps, updated_at) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT (workspace_id, user_id) DO UPDATE SET state = excluded.state, completed_steps = excluded.completed_steps, updated_at = excluded.updated_at
  `);
  const putActivationCode = database.prepare(`
    INSERT INTO identity_activation_codes (id, workspace_id, user_id, email, code_hash, link_hash, require_employee_id, issued_by, created_at, expires_at, used_at, revoked_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const activationById = database.prepare("SELECT * FROM identity_activation_codes WHERE workspace_id = ? AND id = ?");
  const activationByGlobalId = database.prepare("SELECT * FROM identity_activation_codes WHERE id = ?");
  const activationByCodeHash = database.prepare("SELECT * FROM identity_activation_codes WHERE code_hash = ? ORDER BY created_at DESC, id DESC LIMIT 1");
  const activationByLinkHash = database.prepare("SELECT * FROM identity_activation_codes WHERE link_hash = ? ORDER BY created_at DESC, id DESC LIMIT 1");
  const listActivations = database.prepare("SELECT * FROM identity_activation_codes WHERE workspace_id = ? ORDER BY created_at DESC, id DESC");
  const listUserActivations = database.prepare("SELECT * FROM identity_activation_codes WHERE workspace_id = ? AND user_id = ? ORDER BY created_at DESC, id DESC");
  const claimActivation = database.prepare("UPDATE identity_activation_codes SET used_at = ? WHERE id = ? AND used_at IS NULL AND revoked_at IS NULL AND expires_at > ?");
  const revokeActivation = database.prepare("UPDATE identity_activation_codes SET revoked_at = ? WHERE workspace_id = ? AND id = ? AND used_at IS NULL AND revoked_at IS NULL");

  return repositoryOf<AccountsRepository>(database, {
    ownAccount(email) {
      const row = ownAccount.get(email.trim().toLowerCase()) as { user_id: string; email: string } | undefined;
      return row && { userId: row.user_id, email: row.email };
    },
    ownAccountOf: (userId) => (ownAccountOf.get(userId) as { email: string } | undefined)?.email,
    ownAccountSince(userId) { const row = ownAccountOf.get(userId) as { created_at: number } | undefined; return row && Number(row.created_at); },
    createOwnAccount: (email, userId, now) => createOwnAccount.run(email.trim().toLowerCase(), userId, now).changes > 0,
    readdressOwnAccount: (userId, email) => readdressOwnAccount.run(email.trim().toLowerCase(), userId, email.trim().toLowerCase()).changes > 0,
    removeAdministrator: (email) => void removeAdministrator.run(email.toLowerCase()),
    identitiesOf: (userId) => (identitiesOf.all(userId) as { issuer: string; subject: string }[]).map((row) => ({ issuer: row.issuer, subject: row.subject })),
    removeUser: (id) => void removeUser.run(id),
    removeSessionsOf: (userId, except = "") => void removeSessionsOf.run(userId, except),
    password(userId) {
      const row = passwordOf.get(userId) as { hash: string; changed_at: number; length: number | null } | undefined;
      return row && { hash: row.hash, changedAt: Number(row.changed_at), ...(row.length === null ? {} : { length: Number(row.length) }) };
    },
    putPassword(userId, hash, now, length) {
      retirePassword.run(now, userId, now);
      putPassword.run(userId, hash, now, length ?? null);
      prunePasswords.run(userId);
    },
    notePasswordLength: (userId, length) => void notePasswordLength.run(length, userId),
    passwordHistory: (userId) => (passwordHistory.all(userId) as { hash: string }[]).map((row) => row.hash),
    removePassword(userId, now = Date.now()) {
      retireRemovedPassword.run(now, userId);
      removePassword.run(userId);
      prunePasswords.run(userId);
    },
    passkeys: (userId) => (passkeysOf.all(userId) as PasskeyRow[]).map(passkeyOf),
    passkey(id) {
      const row = passkeyById.get(id) as PasskeyRow | undefined;
      return row && passkeyOf(row);
    },
    putPasskey: (entry) => void putPasskey.run(entry.id, entry.userId, entry.name, entry.publicKey, entry.algorithm, entry.signCount, JSON.stringify(entry.transports), entry.createdAt, entry.usedAt ?? null, entry.backupEligible === undefined ? null : Number(entry.backupEligible)),
    renamePasskey: (userId, id, name) => renamePasskey.run(name, userId, id).changes > 0,
    removePasskey: (userId, id) => removePasskey.run(userId, id).changes > 0,
    usePasskey: (id, signCount, now) => void usePasskey.run(signCount, now, id),
    secondStep(userId) {
      const row = secondStepOf.get(userId) as { secret: string; confirmed_at: number | null; last_step: number } | undefined;
      return row && { secret: row.secret, lastStep: row.last_step, ...(row.confirmed_at === null ? {} : { confirmedAt: row.confirmed_at }) };
    },
    putSecondStep: (userId, secret, confirmedAt) => void putSecondStep.run(userId, secret, confirmedAt ?? null),
    takeStep: (userId, step) => takeStep.run(step, userId, step).changes > 0,
    removeSecondStep(userId) {
      removeSecondStep.run(userId);
      removeRecoveryCodes.run(userId);
    },
    putRecoveryCodes(userId, hashes) {
      removeRecoveryCodes.run(userId);
      for (const hash of new Set(hashes)) putRecoveryCode.run(userId, hash);
    },
    useRecoveryCode: (userId, hash, now) => useRecoveryCode.run(now, userId, hash).changes > 0,
    recoveryCodesLeft: (userId) => (recoveryCodesLeft.get(userId) as { remaining: number }).remaining,
    putAccountLink: (entry) => void putLink.run(entry.id, entry.kind, entry.userId ?? null, entry.email?.toLowerCase() ?? null, entry.issuedBy, entry.createdAt, entry.expiresAt),
    accountLink(id, now) {
      const row = openLink.get(id, now) as LinkRow | undefined;
      return row && linkOf(row);
    },
    // Read and marked used within one turn, so a link cannot be taken twice.
    takeAccountLink(id, now) {
      const row = openLink.get(id, now) as LinkRow | undefined;
      if (!row || useLink.run(now, id, now).changes === 0) return undefined;
      return { ...linkOf(row), usedAt: now };
    },
    openAccountLinks: (kind, who, now) => (openLinks.all(kind, now, who.userId ?? null, who.email?.toLowerCase() ?? null) as LinkRow[]).map(linkOf),

    hasUser: id => Boolean(hasUser.get(id)),
    countSignedIn: () => (count.get() as { users: number }).users,
    userOf: (issuer, subject) => person(userOf.get(issuer, subject) as UserRow | undefined),
    putUser: (user, now, emailVerified = false) => void putUser.run(user.id, user.name, user.email ?? null, user.picture ?? null, now, emailVerified ? 1 : 0),
    verifiedAccounts(addresses) {
      const found = new Map<string, string[]>();
      const asked = [...new Set(addresses.map((address) => address.trim().toLowerCase()).filter(Boolean))];
      if (!asked.length) return found;
      for (const row of verifiedAccounts.all(JSON.stringify(asked)) as { address: string; id: string }[]) found.set(row.address, [...found.get(row.address) ?? [], row.id]);
      return found;
    },
    link: (issuer, subject, userId) => void link.run(issuer, subject, userId),
    putSession: (id, userId, now, expiresAt, userAgent, method) => void putSession.run(id, userId, now, expiresAt, userAgent ?? null, now, method ?? null),
    setSessionMethod: (id, method) => void setSessionMethod.run(method, id),
    touchSession: (id, now) => void touchSession.run(now, id),
    signOut: (workspace, userId, at) => void signOut.run(workspace, userId, at),
    signedOutAt(workspace, userId) { const row = signedOutAt.get(workspace, userId) as { signed_out_at: number } | undefined; return row && Number(row.signed_out_at); },
    sessionsOf: (userId, now) => (sessionsOf.all(userId, now) as unknown as SessionDbRow[]).map(sessionRow),
    session(id, now): SessionHolder | undefined {
      const row = session.get(id, now) as (UserRow & { email_verified: number; workspace_id: string | null; signed_in_at: number; seen_at: number | null; method: string | null }) | undefined;
      return row && { user: person(row)!, emailVerified: Boolean(row.email_verified), ...(row.workspace_id ? { workspace: row.workspace_id } : {}), signedInAt: Number(row.signed_in_at),
        ...(row.seen_at === null ? {} : { seenAt: Number(row.seen_at) }), ...(row.method ? { method: row.method as SignInWay } : {}) };
    },
    setSessionWorkspace: (id, workspace) => void setSessionWorkspace.run(workspace, id),
    removeSession: (id) => void removeSession.run(id),
    putAttempt: (entry) => void putAttempt.run(entry.state, entry.method, entry.memo, entry.returnTo, entry.createdAt),
    attempt(state) {
      const row = attempt.get(state) as { state: string; method: string; memo: string; return_to: string; created_at: number } | undefined;
      return row && { state: row.state, method: row.method, memo: row.memo, returnTo: row.return_to, createdAt: row.created_at } satisfies SignInAttempt;
    },
    // Read and removed within one turn, so the attempt cannot be handed out a second time in between.
    takeAttempt(state) {
      const row = attempt.get(state) as { state: string; method: string; memo: string; return_to: string; created_at: number } | undefined;
      if (!row) return undefined;
      removeAttempt.run(state);
      return { state: row.state, method: row.method, memo: row.memo, returnTo: row.return_to, createdAt: row.created_at } satisfies SignInAttempt;
    },
    hasAdministratorSignIn: () => Boolean(signedInAdmin.get()),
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
    pauseAgentAccount: (workspace, person, pausedAt, now) => pauseAgentAccount.run(pausedAt ?? null, now, workspace, person, pausedAt === undefined ? 0 : 1).changes > 0,
    memberNamed: (workspace, name) => Boolean(memberNamed.get(workspace, name, name)),
    userProfile(userId) {
      const row = userProfile.get(userId) as UserProfileDbRow | undefined;
      return row && userProfileRow(row);
    },
    updateUserName: (userId, name, customized = true) => updateUserName.run(name, customized ? 1 : 0, userId).changes > 0,
    updateUserProfile(userId, patch) {
      if (patch.name !== undefined && patch.bio !== undefined) {
        return updateUserNameAndBio.run(patch.name, (patch.nameCustomized ?? true) ? 1 : 0, patch.bio, userId).changes > 0;
      }
      if (patch.name !== undefined) {
        return updateUserName.run(patch.name, (patch.nameCustomized ?? true) ? 1 : 0, userId).changes > 0;
      }
      if (patch.bio !== undefined) {
        return updateUserBio.run(patch.bio, userId).changes > 0;
      }
      return Boolean(hasUser.get(userId));
    },
    userAvatar(userId) {
      const row = userAvatar.get(userId) as UserAvatarDbRow | undefined;
      return row && userAvatarRow(row);
    },
    putUserAvatar(avatar, pictureUrl) {
      if (setUserPictureCustom.run(pictureUrl, avatar.userId).changes === 0) return false;
      putUserAvatar.run(avatar.userId, avatar.mediaType, Buffer.from(avatar.data), avatar.sha256, avatar.updatedAt);
      return true;
    },
    removeUserAvatar(userId, portraitUrl) {
      deleteUserAvatar.run(userId);
      return portraitUrl ? setUserPictureCustom.run(portraitUrl, userId).changes > 0 : clearUserPictureCustom.run(userId).changes > 0;
    },
    personalOnboarding(workspace, userId) {
      const row = personalOnboarding.get(workspace, userId) as PersonalOnboardingDbRow | undefined;
      return row && personalOnboardingRow(row);
    },
    putPersonalOnboarding: (entry) => void putPersonalOnboarding.run(
      entry.workspace, entry.userId, entry.state, JSON.stringify(entry.completedSteps), entry.updatedAt,
    ),
    putActivationCode: (entry) => void putActivationCode.run(
      entry.id, entry.workspace, entry.userId, entry.email.trim().toLowerCase(),
      entry.codeHash, entry.linkHash, entry.requireEmployeeId ? 1 : 0, entry.issuedBy,
      entry.createdAt, entry.expiresAt, entry.usedAt ?? null, entry.revokedAt ?? null,
    ),
    activationCodeById(workspace, id) {
      const row = activationById.get(workspace, id) as ActivationCodeDbRow | undefined;
      return row && activationCodeRow(row);
    },
    activationCodeByCodeHash(codeHash) {
      const row = activationByCodeHash.get(codeHash) as ActivationCodeDbRow | undefined;
      return row && activationCodeRow(row);
    },
    activationCodeByLinkHash(linkHash) {
      const row = activationByLinkHash.get(linkHash) as ActivationCodeDbRow | undefined;
      return row && activationCodeRow(row);
    },
    activationCodes: (workspace, userId) => (
      (userId ? listUserActivations.all(workspace, userId) : listActivations.all(workspace)) as ActivationCodeDbRow[]
    ).map(activationCodeRow),
    claimActivationCode(id, now) {
      if (claimActivation.run(now, id, now).changes === 0) return undefined;
      const row = activationByGlobalId.get(id) as ActivationCodeDbRow | undefined;
      return row && activationCodeRow(row);
    },
    revokeActivationCode: (workspace, id, now) => revokeActivation.run(now, workspace, id).changes > 0,
    sweep(now, attemptsBefore) {
      endedSessions.run(now);
      staleAttempts.run(attemptsBefore);
      endedLinks.run(now);
    },
  }, { joinMethods: ["putAgentAccount"], readJoins: ["hasAdministratorSignIn", "isAdministrator", "verifiedAccounts", "signedOutAt", "userProfile", "userAvatar", "personalOnboarding", "activationCodeById", "activationCodes"] });
}
