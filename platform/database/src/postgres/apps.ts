import type { AppPolicy, AppsRepository } from "@open-workspace/identity-server/apps-repository";
import { clientOf, clientsInQuery, grantsInQuery, organizationGrantOf, type OrganizationGrantRow, codeOf, grantOf, holderOf, joinedClient, tokenQuery, type ClientsInRow, type TokenRow } from "../sqlite/apps.ts";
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
    grantsOf: async (on, userId) => (await on.query(`
      SELECT ${grantColumns.split(", ").map((column) => `oauth_grants.${column}`).join(", ")},
        oauth_clients.id AS c_id, oauth_clients.name AS c_name, oauth_clients.redirect_uris AS c_redirect_uris, oauth_clients.uri AS c_uri, oauth_clients.created_at AS c_created_at
      FROM oauth_grants JOIN oauth_clients ON oauth_clients.id = oauth_grants.client_id
      WHERE oauth_grants.user_id = $1 AND oauth_grants.revoked_at IS NULL ORDER BY oauth_clients.name, oauth_grants.workspace_id`, [userId])).rows
      .map((row) => ({ grant: grantOf(row), client: joinedClient(row) })),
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
    async putToken(on, id, grantId, kind, now, expiresAt) {
      await on.query("INSERT INTO oauth_tokens (id, grant_id, kind, created_at, expires_at) VALUES ($1, $2, $3, $4, $5)", [id, grantId, kind, now, expiresAt]);
    },
    async token(on, id) { const [row] = (await on.query(tokenQuery("$1"), [id])).rows as TokenRow[]; return row && holderOf(row); },
    async revokeToken(on, id, now) { await on.query("UPDATE oauth_tokens SET revoked_at = $1 WHERE id = $2 AND revoked_at IS NULL", [now, id]); },
    async touchGrant(on, id, now) { await on.query("UPDATE oauth_grants SET used_at = $1 WHERE id = $2 AND (used_at IS NULL OR used_at < $3)", [now, id, now - 60_000]); },
    async sweep(on, now) {
      await on.query("DELETE FROM oauth_codes WHERE expires_at <= $1", [now]);
      await on.query("DELETE FROM oauth_tokens WHERE expires_at <= $1", [now - 24 * 60 * 60 * 1000]);
    },
  });
}
