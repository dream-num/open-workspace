import type { AppPolicy, AppsRepository } from "@open-workspace/identity-server/apps-repository";
import {
  attemptsOf, clientOf, clientsInQuery, grantsInQuery, grantsOfEntry, grantsOfQuery, organizationGrantOf, type OrganizationGrantRow, codeOf, grantOf, holderOf, joinedClient,
  serviceAccountOf, serviceAccountQuery, serviceCredentialColumns, serviceCredentialOf, tokenQuery,
  type AttemptsRow, type ClientsInRow, type GrantsOfRow, type ServiceAccountRow, type ServiceCredentialRow, type TokenRow,
} from "../sqlite/apps.ts";
import { repositoryOf, type PostgresDatabase } from "./database.ts";

const grantColumns = "id, workspace_id, user_id, client_id, scopes, created_at, used_at, revoked_at";

export function postgresApps(database: PostgresDatabase): AppsRepository {
  return repositoryOf<AppsRepository>(database, {
    async putClient(on, entry) {
      await on.query("INSERT INTO oauth_clients (id, name, redirect_uris, uri, created_at) VALUES ($1, $2, $3, $4, $5)",
        [entry.id, entry.name, JSON.stringify(entry.redirectUris), entry.uri ?? null, entry.createdAt]);
    },
    async client(on, id) {
      const [row] = (await on.query("SELECT id, name, redirect_uris, uri, created_at FROM oauth_clients WHERE id = $1", [id])).rows;
      return row && clientOf(row);
    },
    clientsIn: async (on, workspace) => ((await on.query(clientsInQuery("$1"), [workspace])).rows as ClientsInRow[]).map((row) => ({
      client: joinedClient(row), ...(row.policy ? { policy: row.policy as AppPolicy } : {}), people: Number(row.people),
    })),
    policy: async (on, workspace, clientId) => (await on.query<{ policy: AppPolicy }>(
      "SELECT policy FROM oauth_client_policies WHERE workspace_id = $1 AND client_id = $2", [workspace, clientId])).rows[0]?.policy,
    async setPolicy(on, workspace, clientId, value, by, now) {
      if (value) {
        await on.query(`INSERT INTO oauth_client_policies (workspace_id, client_id, policy, changed_by, changed_at) VALUES ($1, $2, $3, $4, $5)
          ON CONFLICT (workspace_id, client_id) DO UPDATE SET policy = excluded.policy, changed_by = excluded.changed_by, changed_at = excluded.changed_at`,
        [workspace, clientId, value, by, now]);
      } else await on.query("DELETE FROM oauth_client_policies WHERE workspace_id = $1 AND client_id = $2", [workspace, clientId]);
    },
    async grantOf(on, workspace, userId, clientId) {
      const [row] = (await on.query(`SELECT ${grantColumns} FROM oauth_grants WHERE workspace_id = $1 AND user_id = $2 AND client_id = $3`, [workspace, userId, clientId])).rows;
      return row && grantOf(row);
    },
    async grant(on, id) {
      const [row] = (await on.query(`SELECT ${grantColumns} FROM oauth_grants WHERE id = $1`, [id])).rows;
      return row && grantOf(row);
    },
    async putGrant(on, entry) {
      await on.query(`INSERT INTO oauth_grants (${grantColumns}) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
        ON CONFLICT (id) DO UPDATE SET scopes = excluded.scopes, created_at = excluded.created_at, used_at = excluded.used_at, revoked_at = excluded.revoked_at`,
      [entry.id, entry.workspace, entry.userId, entry.clientId, entry.scopes.join(" "), entry.createdAt, entry.usedAt ?? null, entry.revokedAt ?? null]);
    },
    grantsOf: async (on, userId) => (await on.query<GrantsOfRow>(grantsOfQuery("$1"), [userId])).rows.map(grantsOfEntry),
    grantsIn: async (on, workspace, app, after, limit) => (await on.query<OrganizationGrantRow>(grantsInQuery("postgres"), [workspace, app, after, limit])).rows.map(organizationGrantOf),
    async revokeGrant(on, id, now) {
      await on.query("UPDATE oauth_grants SET revoked_at = $1 WHERE id = $2 AND revoked_at IS NULL", [now, id]);
      await on.query("UPDATE oauth_tokens SET revoked_at = $1 WHERE grant_id = $2 AND revoked_at IS NULL", [now, id]);
    },
    async putCode(on, entry) {
      await on.query(`INSERT INTO oauth_codes (id, kind, client_id, scopes, user_code, redirect_uri, challenge, state, grant_id, created_at, expires_at, polled_at)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`, [entry.id, entry.kind, entry.clientId, entry.scopes.join(" "), entry.userCode ?? null,
        entry.redirectUri ?? null, entry.challenge ?? null, entry.state, entry.grantId ?? null, entry.createdAt, entry.expiresAt, entry.polledAt ?? null]);
    },
    async code(on, id) { const [row] = (await on.query("SELECT * FROM oauth_codes WHERE id = $1", [id])).rows; return row && codeOf(row); },
    async codeByUserCode(on, userCode) { const [row] = (await on.query("SELECT * FROM oauth_codes WHERE user_code = $1", [userCode])).rows; return row && codeOf(row); },
    moveCode: async (on, id, from, to, grantId) => (await on.query("UPDATE oauth_codes SET state = $1, grant_id = COALESCE($2, grant_id) WHERE id = $3 AND state = $4",
      [to, grantId ?? null, id, from])).rowCount! > 0,
    async pollCode(on, id, now) { await on.query("UPDATE oauth_codes SET polled_at = $1 WHERE id = $2", [now, id]); },
    async putToken(on, id, grantId, kind, now, expiresAt, credentialId) {
      await on.query("INSERT INTO oauth_tokens (id, grant_id, kind, created_at, expires_at, credential_id) VALUES ($1, $2, $3, $4, $5, $6)",
        [id, grantId, kind, now, expiresAt, credentialId ?? null]);
    },
    async token(on, id) { const [row] = (await on.query(tokenQuery("$1"), [id])).rows as TokenRow[]; return row && holderOf(row); },
    async revokeToken(on, id, now) { await on.query("UPDATE oauth_tokens SET revoked_at = $1 WHERE id = $2 AND revoked_at IS NULL", [now, id]); },
    async touchGrant(on, id, now) { await on.query("UPDATE oauth_grants SET used_at = $1 WHERE id = $2 AND (used_at IS NULL OR used_at < $3)", [now, id, now - 60_000]); },
    // A service account (K6): a user for its name, a client and a grant for its tokens, and its own row.
    async createServiceAccount(on, entry) {
      await on.query("INSERT INTO users (id, name, created_at) VALUES ($1, $2, $3)", [entry.id, entry.name, entry.createdAt]);
      await on.query("INSERT INTO oauth_clients (id, name, redirect_uris, uri, created_at) VALUES ($1, $2, '[]', NULL, $3)", [entry.id, entry.name, entry.createdAt]);
      await on.query(`INSERT INTO oauth_grants (${grantColumns}) VALUES ($1, $2, $3, $3, $4, $5, NULL, NULL)`,
        [entry.grantId, entry.workspace, entry.id, entry.scopes.join(" "), entry.createdAt]);
      await on.query(`INSERT INTO service_accounts (id, workspace_id, name, purpose, responsible, scopes, grant_id, state, version, created_by, created_at)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
      [entry.id, entry.workspace, entry.name, entry.purpose, entry.responsible, entry.scopes.join(" "), entry.grantId, entry.state, entry.version, entry.createdBy, entry.createdAt]);
    },
    async updateServiceAccount(on, entry, expectedVersion) {
      const changed = await on.query(`UPDATE service_accounts SET name = $1, purpose = $2, responsible = $3, scopes = $4, state = $5, version = version + 1
        WHERE id = $6 AND version = $7`, [entry.name, entry.purpose, entry.responsible, entry.scopes.join(" "), entry.state, entry.id, expectedVersion]);
      if (!changed.rowCount) return false;
      await on.query("UPDATE users SET name = $1 WHERE id = $2", [entry.name, entry.id]);
      await on.query("UPDATE oauth_clients SET name = $1 WHERE id = $2", [entry.name, entry.id]);
      await on.query("UPDATE oauth_grants SET scopes = $1 WHERE id = $2", [entry.scopes.join(" "), entry.grantId]);
      return true;
    },
    async serviceAccount(on, id) {
      const [row] = (await on.query<ServiceAccountRow>(serviceAccountQuery("service_accounts.id = $1"), [id])).rows;
      return row && serviceAccountOf(row);
    },
    serviceAccountsIn: async (on, workspace) => (await on.query<ServiceAccountRow>(serviceAccountQuery("service_accounts.workspace_id = $1"), [workspace])).rows.map(serviceAccountOf),
    async putServiceCredential(on, entry) {
      await on.query(`INSERT INTO service_account_credentials
        (id, account_id, kind, secret_hash, public_key, algorithm, created_by, created_at, expires_at, revoked_at, used_at)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`, serviceCredentialColumns(entry));
    },
    serviceCredentials: async (on, accountId) => (await on.query<ServiceCredentialRow>(
      "SELECT * FROM service_account_credentials WHERE account_id = $1 AND revoked_at IS NULL ORDER BY created_at DESC, id", [accountId])).rows.map(serviceCredentialOf),
    async expireServiceCredentials(on, accountId, except, at) {
      await on.query(`UPDATE oauth_tokens SET expires_at = $1 WHERE revoked_at IS NULL AND expires_at > $1
        AND credential_id IN (SELECT id FROM service_account_credentials WHERE account_id = $2 AND id <> $3)`, [at, accountId, except]);
      await on.query(`UPDATE service_account_credentials SET expires_at = $1
        WHERE account_id = $2 AND id <> $3 AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > $1)`, [at, accountId, except]);
    },
    async revokeServiceCredentials(on, accountId, credentialId, now) {
      const ids = (await on.query<{ id: string }>(`UPDATE service_account_credentials SET revoked_at = $1
        WHERE account_id = $2 AND revoked_at IS NULL AND ($3::text IS NULL OR id = $3) RETURNING id`, [now, accountId, credentialId ?? null])).rows.map((row) => row.id).sort();
      if (ids.length) await on.query("UPDATE oauth_tokens SET revoked_at = $1 WHERE credential_id = ANY($2::text[]) AND revoked_at IS NULL", [now, ids]);
      return ids;
    },
    async touchServiceCredential(on, id, now) {
      await on.query("UPDATE service_account_credentials SET used_at = $1 WHERE id = $2 AND (used_at IS NULL OR used_at < $3)", [now, id, now - 60_000]);
    },
    async revokeTokensOf(on, grantId, now) { await on.query("UPDATE oauth_tokens SET revoked_at = $1 WHERE grant_id = $2 AND revoked_at IS NULL", [now, grantId]); },
    async credentialAttempts(on, key) {
      const [row] = (await on.query<AttemptsRow>("SELECT failures, last_at, blocked_until FROM credential_attempts WHERE key = $1", [key])).rows;
      return row && attemptsOf(row);
    },
    failCredentialAttempt: async (on, key, now, resetBefore) => Number((await on.query<{ failures: number }>(`
      INSERT INTO credential_attempts (key, failures, last_at, blocked_until) VALUES ($1, 1, $2, 0)
      ON CONFLICT (key) DO UPDATE SET failures = CASE WHEN credential_attempts.last_at < $3 THEN 1 ELSE credential_attempts.failures + 1 END, last_at = $2
      RETURNING failures`, [key, now, resetBefore])).rows[0].failures),
    async blockCredentialAttempts(on, key, until) { await on.query("UPDATE credential_attempts SET blocked_until = $1 WHERE key = $2", [until, key]); },
    async clearCredentialAttempts(on, key) { await on.query("DELETE FROM credential_attempts WHERE key = $1", [key]); },
    useAssertion: async (on, id, expiresAt) => (await on.query(
      "INSERT INTO service_account_assertions (id, expires_at) VALUES ($1, $2) ON CONFLICT (id) DO NOTHING", [id, expiresAt])).rowCount! > 0,
    async sweep(on, now) {
      await on.query("DELETE FROM oauth_codes WHERE expires_at <= $1", [now]);
      await on.query("DELETE FROM oauth_tokens WHERE expires_at <= $1", [now - 24 * 60 * 60 * 1000]);
      await on.query("DELETE FROM credential_attempts WHERE blocked_until <= $1 AND last_at <= $2", [now, now - 24 * 60 * 60 * 1000]);
      await on.query("DELETE FROM service_account_assertions WHERE expires_at <= $1", [now]);
    },
  });
}
