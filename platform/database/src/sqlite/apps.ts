import type { OrganizationAppGrant } from "@open-workspace/core/developer";
import type { AppClient, AppCode, AppGrant, AppPolicy, AppsRepository, TokenHolder } from "@open-workspace/identity-server/apps-repository";
import { repositoryOf, type SqliteDatabase } from "./database.ts";

interface ClientRow { id: string; name: string; redirect_uris: string; uri: string | null; created_at: number }
interface GrantRow { id: string; workspace_id: string; user_id: string; client_id: string; scopes: string; created_at: number; used_at: number | null; revoked_at: number | null }
interface CodeRow {
  id: string; kind: string; client_id: string; scopes: string; user_code: string | null; redirect_uri: string | null; challenge: string | null;
  state: string; grant_id: string | null; created_at: number; expires_at: number; polled_at: number | null;
}

export const clientOf = (row: ClientRow): AppClient => ({
  id: row.id, name: row.name, redirectUris: JSON.parse(row.redirect_uris) as string[], ...(row.uri ? { uri: row.uri } : {}), createdAt: Number(row.created_at),
});
export const grantOf = (row: GrantRow): AppGrant => ({
  id: row.id, workspace: row.workspace_id, userId: row.user_id, clientId: row.client_id, scopes: row.scopes.split(" ").filter(Boolean),
  createdAt: Number(row.created_at), ...(row.used_at !== null ? { usedAt: Number(row.used_at) } : {}), ...(row.revoked_at !== null ? { revokedAt: Number(row.revoked_at) } : {}),
});
export const codeOf = (row: CodeRow): AppCode => ({
  id: row.id, kind: row.kind as AppCode["kind"], clientId: row.client_id, scopes: row.scopes.split(" ").filter(Boolean), state: row.state as AppCode["state"],
  ...(row.user_code ? { userCode: row.user_code } : {}), ...(row.redirect_uri ? { redirectUri: row.redirect_uri } : {}), ...(row.challenge ? { challenge: row.challenge } : {}),
  ...(row.grant_id ? { grantId: row.grant_id } : {}), createdAt: Number(row.created_at), expiresAt: Number(row.expires_at),
  ...(row.polled_at !== null ? { polledAt: Number(row.polled_at) } : {}),
});
const grantColumns = "oauth_grants.id, oauth_grants.workspace_id, oauth_grants.user_id, oauth_grants.client_id, oauth_grants.scopes, oauth_grants.created_at, oauth_grants.used_at, oauth_grants.revoked_at";
const clientColumns = "oauth_clients.id AS c_id, oauth_clients.name AS c_name, oauth_clients.redirect_uris AS c_redirect_uris, oauth_clients.uri AS c_uri, oauth_clients.created_at AS c_created_at";
type Joined = GrantRow & { c_id: string; c_name: string; c_redirect_uris: string; c_uri: string | null; c_created_at: number };
export const joinedClient = (row: Joined) => clientOf({ id: row.c_id, name: row.c_name, redirect_uris: row.c_redirect_uris, uri: row.c_uri, created_at: row.c_created_at });
/** The query that answers what a token stands for, the same on both databases but for the placeholder. */
export const tokenQuery = (placeholder: string) => `
  SELECT oauth_tokens.kind AS t_kind, oauth_tokens.expires_at AS t_expires_at, oauth_tokens.revoked_at AS t_revoked_at, ${grantColumns}, ${clientColumns},
    users.name AS u_name, users.email AS u_email, users.picture AS u_picture
  FROM oauth_tokens JOIN oauth_grants ON oauth_grants.id = oauth_tokens.grant_id JOIN oauth_clients ON oauth_clients.id = oauth_grants.client_id
  JOIN users ON users.id = oauth_grants.user_id WHERE oauth_tokens.id = ${placeholder}`;
export type TokenRow = Joined & { t_kind: string; t_expires_at: number; t_revoked_at: number | null; u_name: string; u_email: string | null; u_picture: string | null };
export const holderOf = (row: TokenRow): TokenHolder => ({
  kind: row.t_kind as TokenHolder["kind"], expiresAt: Number(row.t_expires_at), ...(row.t_revoked_at !== null ? { revokedAt: Number(row.t_revoked_at) } : {}),
  grant: grantOf(row), client: joinedClient(row),
  user: { id: row.user_id, name: row.u_name, ...(row.u_email ? { email: row.u_email } : {}), ...(row.u_picture ? { picture: row.u_picture } : {}) },
});
export const clientsInQuery = (placeholder: string) => `
  SELECT ${clientColumns}, oauth_client_policies.policy,
    (SELECT COUNT(*) FROM oauth_grants WHERE oauth_grants.client_id = oauth_clients.id AND oauth_grants.workspace_id = ${placeholder} AND oauth_grants.revoked_at IS NULL) AS people
  FROM oauth_clients LEFT JOIN oauth_client_policies ON oauth_client_policies.client_id = oauth_clients.id AND oauth_client_policies.workspace_id = ${placeholder}
  WHERE oauth_client_policies.policy IS NOT NULL
    OR EXISTS (SELECT 1 FROM oauth_grants WHERE oauth_grants.client_id = oauth_clients.id AND oauth_grants.workspace_id = ${placeholder})
  ORDER BY oauth_clients.name, oauth_clients.id`;
export type ClientsInRow = Joined & { policy: string | null; people: number };

export type OrganizationGrantRow = { id: string; client_id: string; user_id: string; name: string; scopes: string; created_at: number; used_at: number | null };
export const organizationGrantOf = (row: OrganizationGrantRow): OrganizationAppGrant => ({
  id: row.id, app: row.client_id, user: { id: row.user_id, name: row.name }, scopes: row.scopes.split(" ").filter(Boolean),
  grantedAt: Number(row.created_at), ...(row.used_at !== null ? { usedAt: Number(row.used_at) } : {}),
});
export const grantsInQuery = (backend: "sqlite" | "postgres") => {
  const [ws, app, after, limit] = backend === "sqlite" ? ["?1", "?2", "?3", "?4"] : ["$1", "$2", "$3", "$4"];
  return `SELECT g.id, g.client_id, g.user_id, u.name, g.scopes, g.created_at, g.used_at FROM oauth_grants g JOIN users u ON u.id = g.user_id
    WHERE g.workspace_id = ${ws} AND g.client_id = ${app} AND g.revoked_at IS NULL AND g.id > ${after}
    ORDER BY g.id LIMIT ${limit}`;
};

export function sqliteApps(database: SqliteDatabase): AppsRepository {
  const putClient = database.prepare("INSERT INTO oauth_clients (id, name, redirect_uris, uri, created_at) VALUES (?, ?, ?, ?, ?)");
  const client = database.prepare("SELECT id, name, redirect_uris, uri, created_at FROM oauth_clients WHERE id = ?");
  const clientsIn = database.prepare(clientsInQuery("?1"));
  const policy = database.prepare("SELECT policy FROM oauth_client_policies WHERE workspace_id = ? AND client_id = ?");
  const setPolicy = database.prepare(`INSERT INTO oauth_client_policies (workspace_id, client_id, policy, changed_by, changed_at) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT (workspace_id, client_id) DO UPDATE SET policy = excluded.policy, changed_by = excluded.changed_by, changed_at = excluded.changed_at`);
  const dropPolicy = database.prepare("DELETE FROM oauth_client_policies WHERE workspace_id = ? AND client_id = ?");
  const grantOfStatement = database.prepare(`SELECT ${grantColumns} FROM oauth_grants WHERE workspace_id = ? AND user_id = ? AND client_id = ?`);
  const grant = database.prepare(`SELECT ${grantColumns} FROM oauth_grants WHERE id = ?`);
  const putGrant = database.prepare(`INSERT INTO oauth_grants (id, workspace_id, user_id, client_id, scopes, created_at, used_at, revoked_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (id) DO UPDATE SET scopes = excluded.scopes, created_at = excluded.created_at, used_at = excluded.used_at, revoked_at = excluded.revoked_at`);
  const grantsOf = database.prepare(`SELECT ${grantColumns}, ${clientColumns} FROM oauth_grants JOIN oauth_clients ON oauth_clients.id = oauth_grants.client_id
    WHERE oauth_grants.user_id = ? AND oauth_grants.revoked_at IS NULL ORDER BY oauth_clients.name, oauth_grants.workspace_id`);
  const grantsIn = database.prepare(grantsInQuery("sqlite"));
  const revokeGrant = database.prepare("UPDATE oauth_grants SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL");
  const revokeTokensOf = database.prepare("UPDATE oauth_tokens SET revoked_at = ? WHERE grant_id = ? AND revoked_at IS NULL");
  const putCode = database.prepare(`INSERT INTO oauth_codes (id, kind, client_id, scopes, user_code, redirect_uri, challenge, state, grant_id, created_at, expires_at, polled_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  const code = database.prepare("SELECT * FROM oauth_codes WHERE id = ?");
  const codeByUserCode = database.prepare("SELECT * FROM oauth_codes WHERE user_code = ?");
  const moveCode = database.prepare("UPDATE oauth_codes SET state = ?, grant_id = COALESCE(?, grant_id) WHERE id = ? AND state = ?");
  const pollCode = database.prepare("UPDATE oauth_codes SET polled_at = ? WHERE id = ?");
  const putToken = database.prepare("INSERT INTO oauth_tokens (id, grant_id, kind, created_at, expires_at) VALUES (?, ?, ?, ?, ?)");
  const token = database.prepare(tokenQuery("?"));
  const revokeToken = database.prepare("UPDATE oauth_tokens SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL");
  const touchGrant = database.prepare("UPDATE oauth_grants SET used_at = ? WHERE id = ? AND (used_at IS NULL OR used_at < ?)");
  const oldCodes = database.prepare("DELETE FROM oauth_codes WHERE expires_at <= ?");
  const oldTokens = database.prepare("DELETE FROM oauth_tokens WHERE expires_at <= ?");

  return repositoryOf<AppsRepository>(database, {
    putClient: (entry) => void putClient.run(entry.id, entry.name, JSON.stringify(entry.redirectUris), entry.uri ?? null, entry.createdAt),
    client: (id) => { const row = client.get(id) as ClientRow | undefined; return row && clientOf(row); },
    clientsIn: (workspace) => (clientsIn.all(workspace) as ClientsInRow[]).map((row) => ({
      client: joinedClient(row), ...(row.policy ? { policy: row.policy as AppPolicy } : {}), people: Number(row.people),
    })),
    policy: (workspace, clientId) => (policy.get(workspace, clientId) as { policy: AppPolicy } | undefined)?.policy,
    setPolicy(workspace, clientId, value, by, now) {
      if (value) setPolicy.run(workspace, clientId, value, by, now);
      else dropPolicy.run(workspace, clientId);
    },
    grantOf: (workspace, userId, clientId) => { const row = grantOfStatement.get(workspace, userId, clientId) as GrantRow | undefined; return row && grantOf(row); },
    grant: (id) => { const row = grant.get(id) as GrantRow | undefined; return row && grantOf(row); },
    putGrant: (entry) => void putGrant.run(entry.id, entry.workspace, entry.userId, entry.clientId, entry.scopes.join(" "), entry.createdAt, entry.usedAt ?? null, entry.revokedAt ?? null),
    grantsOf: (userId) => (grantsOf.all(userId) as Joined[]).map((row) => ({ grant: grantOf(row), client: joinedClient(row) })),
    grantsIn: (workspace, app, after, limit) => (grantsIn.all(workspace, app, after, limit) as OrganizationGrantRow[]).map(organizationGrantOf),
    revokeGrant(id, now) {
      revokeGrant.run(now, id);
      revokeTokensOf.run(now, id);
    },
    putCode: (entry) => void putCode.run(entry.id, entry.kind, entry.clientId, entry.scopes.join(" "), entry.userCode ?? null, entry.redirectUri ?? null,
      entry.challenge ?? null, entry.state, entry.grantId ?? null, entry.createdAt, entry.expiresAt, entry.polledAt ?? null),
    code: (id) => { const row = code.get(id) as CodeRow | undefined; return row && codeOf(row); },
    codeByUserCode: (userCode) => { const row = codeByUserCode.get(userCode) as CodeRow | undefined; return row && codeOf(row); },
    moveCode: (id, from, to, grantId) => moveCode.run(to, grantId ?? null, id, from).changes > 0,
    pollCode: (id, now) => void pollCode.run(now, id),
    putToken: (id, grantId, kind, now, expiresAt) => void putToken.run(id, grantId, kind, now, expiresAt),
    token: (id) => { const row = token.get(id) as TokenRow | undefined; return row && holderOf(row); },
    revokeToken: (id, now) => void revokeToken.run(now, id),
    touchGrant: (id, now) => void touchGrant.run(now, id, now - 60_000),
    sweep(now) {
      oldCodes.run(now);
      // An ended token is kept a day, so that one used again after it ended is still told apart from one never made.
      oldTokens.run(now - 24 * 60 * 60 * 1000);
    },
  });
}
