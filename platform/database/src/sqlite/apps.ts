import type { OAuthClientPolicyRules } from "@open-workspace/core/api";
import type { GrantItem } from "@open-workspace/core/grant";
import type { OrganizationAppGrant } from "@open-workspace/core/developer";
import type {
  AppClient, AppCode, AppGrant, AppPolicy, AppsRepository, CredentialAttempts, ServiceAccountEntry, SsoAppEntry, StoredServiceAccount, StoredServiceCredential,
  StoredSigningKey, StoredSsoApp, TerminalTrust, TokenHolder,
} from "@open-workspace/identity-server/apps-repository";
import { platformAppMethods } from "../chat-platform-grants.ts";
import { repositoryOf, type SqliteDatabase } from "./database.ts";

interface ClientRow { task_only?: number; id: string; name: string; redirect_uris: string; uri: string | null; created_at: number }
export interface ItemRow {
  id: string; grant_id: string; acts: string; resource_kind: string; resource_id: string | null;
  audience: string | null; expires_at: number | null; confirm: number; source: GrantItem["source"];
  granted_by: string; created_at: number; used_at: number | null; revoked_at: number | null;
}
export const itemOf = (row: ItemRow): GrantItem => ({
  id: row.id, grant: row.grant_id, acts: JSON.parse(row.acts), resource: { kind: row.resource_kind, ...(row.resource_id === null ? {} : { id: row.resource_id }) },
  ...(row.audience === null ? {} : { audience: JSON.parse(row.audience) }), ...(row.expires_at === null ? {} : { expiresAt: Number(row.expires_at) }),
  confirm: Boolean(row.confirm), source: row.source, grantedBy: row.granted_by, createdAt: Number(row.created_at),
  ...(row.used_at === null ? {} : { usedAt: Number(row.used_at) }), ...(row.revoked_at === null ? {} : { revokedAt: Number(row.revoked_at) }),
});
export const itemColumns = "id,grant_id,acts,resource_kind,resource_id,audience,expires_at,confirm,single_use,source,granted_by,created_at,used_at,revoked_at";
export const itemValues = (item: GrantItem, once = false) => [item.id, item.grant, JSON.stringify(item.acts), item.resource.kind, item.resource.id ?? null,
  item.audience ? JSON.stringify(item.audience) : null, item.expiresAt ?? null, Number(item.confirm), Number(once), item.source, item.grantedBy,
  item.createdAt, item.usedAt ?? null, item.revokedAt ?? null];
interface GrantRow { id: string; workspace_id: string; user_id: string; client_id: string; scopes: string; created_at: number; used_at: number | null; revoked_at: number | null }
interface CodeRow {
  authorization_details: string | null;
  id: string; kind: string; client_id: string; scopes: string; user_code: string | null; redirect_uri: string | null; challenge: string | null;
  state: string; grant_id: string | null; created_at: number; expires_at: number; polled_at: number | null; nonce: string | null; auth_time: number | null; approved_at?: number | string | null;
}

export const clientOf = (row: ClientRow): AppClient => ({
  id: row.id, name: row.name, ...(row.task_only ? { taskOnly: true } : {}), redirectUris: JSON.parse(row.redirect_uris) as string[], ...(row.uri ? { uri: row.uri } : {}), createdAt: Number(row.created_at),
});
export const grantOf = (row: GrantRow): AppGrant => ({
  id: row.id, workspace: row.workspace_id, userId: row.user_id, clientId: row.client_id, scopes: row.scopes.split(" ").filter(Boolean),
  createdAt: Number(row.created_at), ...(row.used_at !== null ? { usedAt: Number(row.used_at) } : {}), ...(row.revoked_at !== null ? { revokedAt: Number(row.revoked_at) } : {}),
});
export const codeOf = (row: CodeRow): AppCode => ({
  id: row.id, kind: row.kind as AppCode["kind"], clientId: row.client_id, scopes: row.scopes.split(" ").filter(Boolean), state: row.state as AppCode["state"],
  ...(row.authorization_details ? { authorizationDetails: JSON.parse(row.authorization_details) } : {}),
  ...(row.user_code ? { userCode: row.user_code } : {}), ...(row.redirect_uri ? { redirectUri: row.redirect_uri } : {}), ...(row.challenge ? { challenge: row.challenge } : {}),
  ...(row.grant_id ? { grantId: row.grant_id } : {}), createdAt: Number(row.created_at), expiresAt: Number(row.expires_at),
  ...(row.polled_at !== null ? { polledAt: Number(row.polled_at) } : {}),
  ...(row.nonce !== null && row.nonce !== undefined ? { nonce: row.nonce } : {}), ...(row.auth_time !== null && row.auth_time !== undefined ? { authTime: Number(row.auth_time) } : {}),
  ...(row.approved_at !== null && row.approved_at !== undefined ? { approvedAt: Number(row.approved_at) } : {}),
});
/** A code's columns in the order putCode writes them, the same on both databases. */
export const codeColumns = (entry: AppCode) => [entry.id, entry.kind, entry.clientId, entry.scopes.join(" "), entry.userCode ?? null, entry.redirectUri ?? null,
  entry.challenge ?? null, entry.state, entry.grantId ?? null, entry.createdAt, entry.expiresAt, entry.polledAt ?? null, entry.nonce ?? null, entry.authTime ?? null, entry.authorizationDetails ? JSON.stringify(entry.authorizationDetails) : null];
const grantColumns = "oauth_grants.id, oauth_grants.workspace_id, oauth_grants.user_id, oauth_grants.client_id, oauth_grants.scopes, oauth_grants.created_at, oauth_grants.used_at, oauth_grants.revoked_at";
const clientColumns = "oauth_clients.id AS c_id, oauth_clients.name AS c_name, oauth_clients.redirect_uris AS c_redirect_uris, oauth_clients.uri AS c_uri, oauth_clients.created_at AS c_created_at, oauth_clients.task_only AS c_task_only";
type Joined = GrantRow & { c_id: string; c_name: string; c_redirect_uris: string; c_uri: string | null; c_created_at: number; c_task_only: number };
export const joinedClient = (row: Joined) => clientOf({ id: row.c_id, name: row.c_name, redirect_uris: row.c_redirect_uris, uri: row.c_uri, created_at: row.c_created_at, task_only: row.c_task_only });
/** A retry can renew an expired, unspent reference. A spent or revoked one must keep its state. */
export const taskReferenceQuery = (values: string) => `INSERT INTO oauth_tokens (id, grant_id, task_id, created_at, expires_at, task_nonce, task_recipient, kind)
    VALUES (${values}, 'task-reference')
    ON CONFLICT (grant_id, task_id) WHERE task_nonce IS NOT NULL DO UPDATE SET
      id = excluded.id, task_nonce = excluded.task_nonce, created_at = excluded.created_at, expires_at = excluded.expires_at
    WHERE oauth_tokens.task_recipient = excluded.task_recipient AND oauth_tokens.kind = 'task-reference' AND oauth_tokens.revoked_at IS NULL AND oauth_tokens.expires_at <= excluded.created_at`;
/* ---- a terminal its person trusts (K1), the same statements on both databases but for the placeholders ---- */

export const trustColumns = "oauth_trusts.id AS tr_id, oauth_trusts.grant_id AS tr_grant, oauth_trusts.started_at AS tr_started_at, oauth_trusts.chosen_until AS tr_until, oauth_trusts.ended_at AS tr_ended_at";
export interface TrustRow { tr_id: string | null; tr_grant: string | null; tr_started_at: number | null; tr_until: number | null; tr_ended_at: number | null }
export const trustOf = (row: TrustRow): TerminalTrust | undefined => row.tr_id === null || row.tr_grant === null ? undefined : {
  id: row.tr_id, grant: row.tr_grant, startedAt: Number(row.tr_started_at), until: Number(row.tr_until), ...(row.tr_ended_at !== null ? { endedAt: Number(row.tr_ended_at) } : {}),
};
const trustField = (row: TrustRow) => { const trust = trustOf(row); return trust ? { trust } : {}; };
export const trustQuery = (where: string) => `SELECT ${trustColumns} FROM oauth_trusts WHERE ${where}`;
/** The trusts of an organization's grants that have not ended, each with its app, which ending them answers. */
export const standingTrustsInQuery = (placeholder: string) => `SELECT ${trustColumns}, oauth_grants.client_id AS tr_app FROM oauth_trusts
  JOIN oauth_grants ON oauth_grants.id = oauth_trusts.grant_id WHERE oauth_grants.workspace_id = ${placeholder} AND oauth_trusts.ended_at IS NULL ORDER BY oauth_trusts.started_at, oauth_trusts.id`;
export const endTrustsInStatement = (at: string, workspace: string) => `UPDATE oauth_trusts SET ended_at = ${at}
  WHERE ended_at IS NULL AND grant_id IN (SELECT id FROM oauth_grants WHERE workspace_id = ${workspace})`;
/** The trusts of a grant that have not ended, which ending them answers. */
export const standingTrustsQuery = (placeholder: string) => trustQuery(`grant_id = ${placeholder} AND ended_at IS NULL ORDER BY started_at, id`);

/** The query that answers what a token stands for, the same on both databases but for the placeholder. */
export const tokenQuery = (placeholder: string) => `
  SELECT oauth_tokens.kind AS t_kind, oauth_tokens.task_id, oauth_tokens.task_scopes, oauth_tokens.task_recipient, oauth_tokens.expires_at AS t_expires_at, oauth_tokens.revoked_at AS t_revoked_at, oauth_tokens.signed_in_at AS t_signed_in_at, ${grantColumns}, ${clientColumns},
    users.name AS u_name, users.email AS u_email, users.picture AS u_picture, users.email_verified AS u_email_verified,
    service_accounts.state AS s_state, workspaces.name AS s_workspace_name, sso_apps.id AS o_id, ${trustColumns}
  FROM oauth_tokens JOIN oauth_grants ON oauth_grants.id = oauth_tokens.grant_id JOIN oauth_clients ON oauth_clients.id = oauth_grants.client_id
  JOIN users ON users.id = oauth_grants.user_id
  LEFT JOIN oauth_trusts ON oauth_trusts.id = oauth_tokens.trust_id AND oauth_trusts.grant_id = oauth_tokens.grant_id
  LEFT JOIN service_accounts ON service_accounts.grant_id = oauth_grants.id LEFT JOIN workspaces ON workspaces.id = service_accounts.workspace_id
  LEFT JOIN sso_apps ON sso_apps.id = oauth_grants.client_id
  WHERE oauth_tokens.id = ${placeholder}`;
export type TokenRow = Joined & TrustRow & {
  t_kind: string; task_recipient: string | null; task_scopes: string | null; task_id: string | null; t_expires_at: number; t_revoked_at: number | null; t_signed_in_at: number | string | null; u_name: string; u_email: string | null; u_picture: string | null;
  s_state: string | null; s_workspace_name: string | null; u_email_verified: number | null; o_id: string | null;
};
export const holderOf = (row: TokenRow): TokenHolder => ({
  kind: row.t_kind as TokenHolder["kind"], expiresAt: Number(row.t_expires_at), ...(row.t_revoked_at !== null ? { revokedAt: Number(row.t_revoked_at) } : {}),
  ...(row.t_signed_in_at === null || row.t_signed_in_at === undefined ? {} : { signedInAt: Number(row.t_signed_in_at) }),
  ...(row.task_recipient ? { taskRecipient: row.task_recipient } : {}),
  ...(row.task_scopes != null ? { taskScopes: row.task_scopes.split(" ").filter(Boolean) } : {}),
  ...(row.task_id !== null ? { task: row.task_id } : {}),
  ...trustField(row),
  grant: grantOf(row), client: joinedClient(row),
  user: { id: row.user_id, name: row.u_name, ...(row.u_email ? { email: row.u_email } : {}), ...(row.u_picture ? { picture: row.u_picture } : {}) },
  ...(row.s_state ? { service: { state: row.s_state as StoredServiceAccount["state"], workspaceName: row.s_workspace_name ?? "" } } : {}),
  ...(row.o_id ? { signIn: true as const } : {}), ...(Number(row.u_email_verified) ? { emailVerified: true as const } : {}),
});
const unusedDynamicClientFilter = `
  task_only = 0
  AND NOT EXISTS (SELECT 1 FROM oauth_grants WHERE oauth_grants.client_id = oauth_clients.id)
  AND NOT EXISTS (SELECT 1 FROM oauth_client_policies WHERE oauth_client_policies.client_id = oauth_clients.id)
  AND NOT EXISTS (SELECT 1 FROM service_accounts WHERE service_accounts.id = oauth_clients.id)
  AND NOT EXISTS (SELECT 1 FROM sso_apps WHERE sso_apps.id = oauth_clients.id)
  AND NOT EXISTS (SELECT 1 FROM chat_platform_installations WHERE chat_platform_installations.id = oauth_clients.id)`;
export const pruneUnusedClientsQuery = (placeholder: string) =>
  `DELETE FROM oauth_clients WHERE created_at <= ${placeholder} AND ${unusedDynamicClientFilter} AND NOT EXISTS (SELECT 1 FROM oauth_codes WHERE oauth_codes.client_id = oauth_clients.id)`;
export const countUnusedClientsQuery = `SELECT COUNT(*) AS count FROM oauth_clients WHERE ${unusedDynamicClientFilter}`;

export const clientsInQuery = (placeholder: string) => `
  SELECT ${clientColumns}, oauth_client_policies.policy, oauth_client_policies.rules,
    (SELECT COUNT(*) FROM oauth_grants WHERE oauth_grants.client_id = oauth_clients.id AND oauth_grants.workspace_id = ${placeholder} AND oauth_grants.revoked_at IS NULL) AS people
  FROM oauth_clients LEFT JOIN oauth_client_policies ON oauth_client_policies.client_id = oauth_clients.id AND oauth_client_policies.workspace_id = ${placeholder}
  WHERE (oauth_client_policies.policy IS NOT NULL
    OR EXISTS (SELECT 1 FROM oauth_grants WHERE oauth_grants.client_id = oauth_clients.id AND oauth_grants.workspace_id = ${placeholder}))
    AND NOT EXISTS (SELECT 1 FROM service_accounts WHERE service_accounts.id = oauth_clients.id)
    AND NOT EXISTS (SELECT 1 FROM sso_apps WHERE sso_apps.id = oauth_clients.id)
  ORDER BY oauth_clients.name, oauth_clients.id`;
export type ClientsInRow = Joined & { policy: string | null; rules: string | null; people: number };
export const parsePolicy = (raw: string | null | undefined): AppPolicy | undefined => raw === "trusted" || raw === "blocked" ? raw : undefined;
export const parsePolicyRules = (raw: string | null | undefined): OAuthClientPolicyRules | undefined => {
  if (!raw) return undefined;
  try {
    const parsed = JSON.parse(raw) as OAuthClientPolicyRules;
    return parsed && typeof parsed === "object" && Object.keys(parsed).length > 0 ? parsed : undefined;
  } catch {
    return undefined;
  }
};

export type OrganizationGrantRow = { id: string; client_id: string; user_id: string; name: string; scopes: string; created_at: number; used_at: number | null };
export const organizationGrantOf = (row: OrganizationGrantRow): OrganizationAppGrant => ({
  id: row.id, app: row.client_id, user: { id: row.user_id, name: row.name }, scopes: row.scopes.split(" ").filter(Boolean),
  grantedAt: Number(row.created_at), ...(row.used_at !== null ? { usedAt: Number(row.used_at) } : {}),
});
export const grantsInQuery = (backend: "sqlite" | "postgres") => {
  const [ws, app, after, limit] = backend === "sqlite" ? ["?1", "?2", "?3", "?4"] : ["$1", "$2", "$3", "$4"];
  return `SELECT g.id, g.client_id, g.user_id, u.name, g.scopes, g.created_at, g.used_at FROM oauth_grants g JOIN users u ON u.id = g.user_id
    WHERE g.workspace_id = ${ws} AND g.client_id = ${app} AND g.revoked_at IS NULL AND g.id > ${after}
      AND NOT EXISTS (SELECT 1 FROM service_accounts WHERE service_accounts.grant_id = g.id)
    ORDER BY g.id LIMIT ${limit}`;
};

/**
 * A person's grants with the organization each is for, and the latest trust of each that has not ended. A service
 * account's own grant is not a person's and is left out.
 */
export const grantsOfQuery = (placeholder: string) => `
  SELECT ${grantColumns}, ${clientColumns}, workspaces.name AS w_name, ${trustColumns} FROM oauth_grants JOIN oauth_clients ON oauth_clients.id = oauth_grants.client_id
  LEFT JOIN workspaces ON workspaces.id = oauth_grants.workspace_id
  LEFT JOIN oauth_trusts ON oauth_trusts.id = (SELECT id FROM oauth_trusts WHERE oauth_trusts.grant_id = oauth_grants.id AND oauth_trusts.ended_at IS NULL ORDER BY started_at DESC, id LIMIT 1)
  WHERE oauth_grants.user_id = ${placeholder} AND oauth_grants.revoked_at IS NULL
    AND NOT EXISTS (SELECT 1 FROM service_accounts WHERE service_accounts.grant_id = oauth_grants.id)
  ORDER BY oauth_clients.name, oauth_grants.workspace_id`;
export type GrantsOfRow = Joined & TrustRow & { w_name: string | null };
export const grantsOfEntry = (row: GrantsOfRow) => ({ grant: grantOf(row), client: joinedClient(row), ...(row.w_name ? { workspaceName: row.w_name } : {}), ...trustField(row) });

/* ---- service accounts (K6): the same statements on both databases but for the placeholders ---- */

export interface ServiceAccountRow {
  department_id: string | null;
  agent_profile: string | null;
  id: string; workspace_id: string; name: string; purpose: string; responsible: string; scopes: string; grant_id: string; state: string; version: number;
  created_by: string; created_at: number; workspace_name: string | null; responsible_name: string | null; used_at: number | null;
}
export const serviceAccountOf = (row: ServiceAccountRow): ServiceAccountEntry => ({
  ...(row.department_id && { departmentId: row.department_id }),
  ...(row.agent_profile && { agentProfile: JSON.parse(row.agent_profile) as StoredServiceAccount["agentProfile"] }),
  id: row.id, workspace: row.workspace_id, name: row.name, purpose: row.purpose, responsible: row.responsible, scopes: row.scopes.split(" ").filter(Boolean),
  grantId: row.grant_id, state: row.state as StoredServiceAccount["state"], version: Number(row.version), createdBy: row.created_by, createdAt: Number(row.created_at),
  workspaceName: row.workspace_name ?? "", responsibleName: row.responsible_name ?? row.responsible, ...(row.used_at !== null ? { usedAt: Number(row.used_at) } : {}),
});
export const serviceAccountQuery = (where: string) => `
  SELECT service_accounts.*, workspaces.name AS workspace_name, answering.name AS responsible_name, oauth_grants.used_at AS used_at
  FROM service_accounts JOIN workspaces ON workspaces.id = service_accounts.workspace_id JOIN oauth_grants ON oauth_grants.id = service_accounts.grant_id
  LEFT JOIN users AS answering ON answering.id = service_accounts.responsible
  WHERE ${where} ORDER BY service_accounts.name, service_accounts.id`;
export interface ServiceCredentialRow {
  id: string; account_id: string; kind: string; secret_hash: string | null; public_key: string | null; algorithm: string | null;
  created_by: string; created_at: number; expires_at: number | null; revoked_at: number | null; used_at: number | null;
}
export const serviceCredentialOf = (row: ServiceCredentialRow): StoredServiceCredential => ({
  id: row.id, accountId: row.account_id, kind: row.kind as StoredServiceCredential["kind"],
  ...(row.secret_hash ? { secretHash: row.secret_hash } : {}), ...(row.public_key ? { publicKey: row.public_key } : {}), ...(row.algorithm ? { algorithm: row.algorithm } : {}),
  createdBy: row.created_by, createdAt: Number(row.created_at), ...(row.expires_at !== null ? { expiresAt: Number(row.expires_at) } : {}),
  ...(row.revoked_at !== null ? { revokedAt: Number(row.revoked_at) } : {}), ...(row.used_at !== null ? { usedAt: Number(row.used_at) } : {}),
});
export const serviceCredentialColumns = (entry: StoredServiceCredential) => [entry.id, entry.accountId, entry.kind, entry.secretHash ?? null, entry.publicKey ?? null,
  entry.algorithm ?? null, entry.createdBy, entry.createdAt, entry.expiresAt ?? null, entry.revokedAt ?? null, entry.usedAt ?? null];
/* ---- sign-in apps and signing keys (K8): the same statements on both databases but for the placeholders ---- */

export interface SsoAppRow {
  id: string; workspace_id: string; logout_uris: string; claims: string; secret_hash: string | null; secret_set_at: number | null; state: string; version: number;
  created_by: string; created_at: number; name: string; uri: string | null; redirect_uris: string; people: number; used_at: number | null; workspace_name: string | null;
}
export const ssoAppOf = (row: SsoAppRow): SsoAppEntry => ({
  id: row.id, workspace: row.workspace_id, name: row.name, ...(row.uri ? { uri: row.uri } : {}), redirectUris: JSON.parse(row.redirect_uris) as string[],
  logoutUris: JSON.parse(row.logout_uris) as string[], claims: row.claims.split(" ").filter(Boolean),
  ...(row.secret_hash ? { secretHash: row.secret_hash } : {}), ...(row.secret_set_at !== null ? { secretSetAt: Number(row.secret_set_at) } : {}),
  state: row.state as StoredSsoApp["state"], version: Number(row.version), createdBy: row.created_by, createdAt: Number(row.created_at),
  workspaceName: row.workspace_name ?? "", people: Number(row.people), ...(row.used_at !== null ? { usedAt: Number(row.used_at) } : {}),
});
export const ssoAppQuery = (where: string) => `
  SELECT sso_apps.*, oauth_clients.name, oauth_clients.uri, oauth_clients.redirect_uris, workspaces.name AS workspace_name,
    (SELECT COUNT(*) FROM oauth_grants WHERE oauth_grants.client_id = sso_apps.id AND oauth_grants.revoked_at IS NULL) AS people,
    (SELECT MAX(oauth_grants.used_at) FROM oauth_grants WHERE oauth_grants.client_id = sso_apps.id) AS used_at
  FROM sso_apps JOIN oauth_clients ON oauth_clients.id = sso_apps.id LEFT JOIN workspaces ON workspaces.id = sso_apps.workspace_id
  WHERE ${where} ORDER BY oauth_clients.name, sso_apps.id`;
export const ssoAppColumns = (entry: StoredSsoApp) => [entry.id, entry.workspace, JSON.stringify(entry.logoutUris), entry.claims.join(" "), entry.secretHash ?? null,
  entry.secretSetAt ?? null, entry.state, entry.version, entry.createdBy, entry.createdAt];
export interface SigningKeyRow {
  kid: string; algorithm: string; public_key: string; private_key: string; created_at: number; signs_from: number; retired_at: number | null; withdrawn_at: number | null;
}
export const signingKeyOf = (row: SigningKeyRow): StoredSigningKey => ({
  kid: row.kid, algorithm: row.algorithm, publicKey: row.public_key, privateKey: row.private_key, createdAt: Number(row.created_at), signsFrom: Number(row.signs_from),
  ...(row.retired_at !== null ? { retiredAt: Number(row.retired_at) } : {}), ...(row.withdrawn_at !== null ? { withdrawnAt: Number(row.withdrawn_at) } : {}),
});
export const signingKeyColumns = (key: StoredSigningKey) => [key.kid, key.algorithm, key.publicKey, key.privateKey, key.createdAt, key.signsFrom, key.retiredAt ?? null, key.withdrawnAt ?? null];

export interface AttemptsRow { failures: number; last_at: number; blocked_until: number }
export const attemptsOf = (row: AttemptsRow): CredentialAttempts => ({ failures: Number(row.failures), lastAt: Number(row.last_at), blockedUntil: Number(row.blocked_until) });

export function sqliteApps(database: SqliteDatabase): AppsRepository {
  const putClient = database.prepare("INSERT INTO oauth_clients (id, name, redirect_uris, uri, created_at) VALUES (?, ?, ?, ?, ?)");
  const ensureTaskClient = database.prepare("INSERT INTO oauth_clients (id, name, redirect_uris, created_at, task_only) VALUES (?, ?, '[]', ?, 1) ON CONFLICT (id) DO NOTHING");
  const client = database.prepare("SELECT id, name, redirect_uris, uri, created_at, task_only FROM oauth_clients WHERE id = ?");
  const clientsIn = database.prepare(clientsInQuery("?1"));
  const policy = database.prepare("SELECT policy, rules FROM oauth_client_policies WHERE workspace_id = ? AND client_id = ?");
  const setPolicy = database.prepare(`INSERT INTO oauth_client_policies (workspace_id, client_id, policy, changed_by, changed_at, rules) VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT (workspace_id, client_id) DO UPDATE SET policy = excluded.policy, changed_by = excluded.changed_by, changed_at = excluded.changed_at, rules = excluded.rules`);
  const dropPolicy = database.prepare("DELETE FROM oauth_client_policies WHERE workspace_id = ? AND client_id = ?");
  const grantOfStatement = database.prepare(`SELECT ${grantColumns} FROM oauth_grants WHERE workspace_id = ? AND user_id = ? AND client_id = ?`);
  const grant = database.prepare(`SELECT ${grantColumns} FROM oauth_grants WHERE id = ?`);
  const insertItem = database.prepare(`INSERT INTO oauth_grant_items (${itemColumns}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  const byGrant = database.prepare(`SELECT * FROM oauth_grant_items WHERE grant_id = ? ORDER BY created_at,id`);
  const byPerson = database.prepare(`SELECT i.* FROM oauth_grant_items i JOIN oauth_grants g ON i.grant_id = g.id
    WHERE g.user_id = ? AND g.workspace_id = COALESCE(?,g.workspace_id) AND g.client_id = COALESCE(?,g.client_id) ORDER BY i.created_at,i.id`);
  const revokeItem = database.prepare(`UPDATE oauth_grant_items SET revoked_at = ?, use_operation = NULL, use_task = NULL, use_acts = NULL WHERE id = ? AND (revoked_at IS NULL OR use_operation IS NOT NULL)`);
  const recordReceipt = database.prepare("UPDATE oauth_grant_items SET use_acts = ?, use_operation = ?, use_task = ? WHERE id = ? AND single_use = 1");
  const bindReceipts = database.prepare("UPDATE oauth_grant_items SET use_task = ? WHERE grant_id = ? AND use_operation = ? AND use_task IS NULL");
  const receipts = database.prepare("SELECT id, COALESCE(use_acts, CASE WHEN use_operation = ? THEN acts ELSE '[]' END) AS spent FROM oauth_grant_items WHERE grant_id = ? AND use_operation IN (?, ?) AND use_task IS ?");
  const touchItem = database.prepare(`UPDATE oauth_grant_items SET used_at = ?, revoked_at = CASE WHEN single_use = 1 THEN ? ELSE NULL END
    WHERE id = ? AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > ?)`);
  const narrowItem = database.prepare(`UPDATE oauth_grant_items SET acts = ?, expires_at = ?, confirm = ? WHERE id = ? AND revoked_at IS NULL`);
  const endItems = database.prepare(`UPDATE oauth_grant_items SET revoked_at = ?, use_operation = NULL, use_task = NULL, use_acts = NULL WHERE grant_id = ? AND (revoked_at IS NULL OR use_operation IS NOT NULL)`);
  const putGrant = database.prepare(`INSERT INTO oauth_grants (id, workspace_id, user_id, client_id, scopes, created_at, used_at, revoked_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (id) DO UPDATE SET scopes = excluded.scopes, created_at = excluded.created_at, used_at = excluded.used_at, revoked_at = excluded.revoked_at`);
  const grantsOf = database.prepare(grantsOfQuery("?"));
  const grantsIn = database.prepare(grantsInQuery("sqlite"));
  const revokeGrant = database.prepare("UPDATE oauth_grants SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL");
  const putTrust = database.prepare("INSERT INTO oauth_trusts (id, grant_id, code_id, started_at, chosen_until) VALUES (?, ?, ?, ?, ?)");
  const trustOfCode = database.prepare(trustQuery("code_id = ?"));
  const trustById = database.prepare(trustQuery("id = ?"));
  const standingTrusts = database.prepare(standingTrustsQuery("?"));
  const endTrusts = database.prepare("UPDATE oauth_trusts SET ended_at = ? WHERE grant_id = ? AND ended_at IS NULL");
  const standingTrustsIn = database.prepare(standingTrustsInQuery("?"));
  const endTrustsIn = database.prepare(endTrustsInStatement("?", "?"));
  // A trust that ended, or ran out by its person's choice, is kept a day and then forgotten, as an ended token is.
  const oldTrusts = database.prepare("DELETE FROM oauth_trusts WHERE ended_at <= ?1 OR chosen_until <= ?1");
  const revokeTokensOf = database.prepare("UPDATE oauth_tokens SET revoked_at = ? WHERE grant_id = ? AND revoked_at IS NULL");
  const lastSignInOf = database.prepare("SELECT signed_in_at AS latest FROM oauth_grants WHERE id = ?");
  const noteSignIn = database.prepare("UPDATE oauth_grants SET signed_in_at = ?1 WHERE id = ?2 AND (signed_in_at IS NULL OR signed_in_at < ?1)");
  const expireTokensOf = database.prepare("UPDATE oauth_tokens SET expires_at = ?1 WHERE grant_id = ?2 AND revoked_at IS NULL AND expires_at > ?1");
  const putCode = database.prepare(`INSERT INTO oauth_codes (id, kind, client_id, scopes, user_code, redirect_uri, challenge, state, grant_id, created_at, expires_at, polled_at,
    nonce, auth_time, authorization_details) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  const code = database.prepare("SELECT * FROM oauth_codes WHERE id = ?");
  const codeByUserCode = database.prepare("SELECT * FROM oauth_codes WHERE user_code = ?");
  const moveCode = database.prepare("UPDATE oauth_codes SET state = ?, grant_id = COALESCE(?, grant_id), approved_at = COALESCE(?, approved_at) WHERE id = ? AND state = ?");
  const pollCode = database.prepare("UPDATE oauth_codes SET polled_at = ? WHERE id = ?");
  const putToken = database.prepare("INSERT INTO oauth_tokens (id, grant_id, kind, created_at, expires_at, credential_id, trust_id, signed_in_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)");
  const token = database.prepare(tokenQuery("?"));
  const decision = database.prepare("SELECT decision FROM oauth_task_decisions WHERE workspace_id = ? AND task_id = ?");
  const approveTask = database.prepare("INSERT INTO oauth_task_decisions VALUES (?, ?, 'approved') ON CONFLICT DO NOTHING");
  const endTask = database.prepare("INSERT INTO oauth_task_decisions VALUES (?, ?, 'ended') ON CONFLICT (workspace_id, task_id) DO UPDATE SET decision = 'ended'");
  const putTaskReference = database.prepare(taskReferenceQuery("?, ?, ?, ?, ?, ?, ?"));
  const dispatch = database.prepare("SELECT task_nonce FROM oauth_tokens WHERE grant_id = ? AND task_id = ? AND task_recipient = ? AND revoked_at IS NULL");
  const exchangeTaskReference = database.prepare(`UPDATE oauth_tokens SET id = ?, kind = 'task-access', created_at = ?, expires_at = ?, task_scopes = ?
    WHERE id = ? AND kind = 'task-reference' AND revoked_at IS NULL AND expires_at > ?`);
  const revokeTaskCredentials = database.prepare(`UPDATE oauth_tokens SET revoked_at = ? WHERE task_id = ? AND revoked_at IS NULL
    AND grant_id IN (SELECT id FROM oauth_grants WHERE workspace_id = ?)`);
  const revokeToken = database.prepare("UPDATE oauth_tokens SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL");
  const touchGrant = database.prepare("UPDATE oauth_grants SET used_at = ? WHERE id = ? AND (used_at IS NULL OR used_at < ?)");
  const oldCodes = database.prepare("DELETE FROM oauth_codes WHERE expires_at <= ?");
  const oldTokens = database.prepare("DELETE FROM oauth_tokens WHERE expires_at <= ?");
  const pruneUnusedClientsStmt = database.prepare(pruneUnusedClientsQuery("?"));
  const countUnusedClientsStmt = database.prepare(countUnusedClientsQuery);
  // A service account (K6): a user for its name, a client and a grant for its tokens, and its own row.
  const putServiceUser = database.prepare("INSERT INTO users (id, name, created_at) VALUES (?, ?, ?)");
  const nameServiceUser = database.prepare("UPDATE users SET name = ? WHERE id = ?");
  const nameClient = database.prepare("UPDATE oauth_clients SET name = ? WHERE id = ?");
  const scopeGrant = database.prepare("UPDATE oauth_grants SET scopes = ? WHERE id = ?");
  const putServiceAccount = database.prepare(`INSERT INTO service_accounts (id, workspace_id, name, purpose, responsible, scopes, grant_id, state, version, created_by, created_at, agent_profile, department_id)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  const updateServiceAccount = database.prepare("UPDATE service_accounts SET name = ?, purpose = ?, responsible = ?, scopes = ?, state = ?, agent_profile = ?, version = version + 1 WHERE id = ? AND version = ?");
  const serviceAccount = database.prepare(serviceAccountQuery("service_accounts.id = ?"));
  const serviceAccountsIn = database.prepare(serviceAccountQuery("service_accounts.workspace_id = ?"));
  const putServiceCredential = database.prepare(`INSERT INTO service_account_credentials
    (id, account_id, kind, secret_hash, public_key, algorithm, created_by, created_at, expires_at, revoked_at, used_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  const serviceCredentials = database.prepare("SELECT * FROM service_account_credentials WHERE account_id = ? AND revoked_at IS NULL ORDER BY created_at DESC, id");
  const expireCredentials = database.prepare(`UPDATE service_account_credentials SET expires_at = ?1
    WHERE account_id = ?2 AND id <> ?3 AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > ?1)`);
  const expireCredentialTokens = database.prepare(`UPDATE oauth_tokens SET expires_at = ?1 WHERE revoked_at IS NULL AND expires_at > ?1
    AND credential_id IN (SELECT id FROM service_account_credentials WHERE account_id = ?2 AND id <> ?3)`);
  const standingCredentials = database.prepare("SELECT id FROM service_account_credentials WHERE account_id = ?1 AND revoked_at IS NULL AND (?2 IS NULL OR id = ?2) ORDER BY id");
  const revokeCredential = database.prepare("UPDATE service_account_credentials SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL");
  const revokeCredentialTokens = database.prepare("UPDATE oauth_tokens SET revoked_at = ? WHERE credential_id = ? AND revoked_at IS NULL");
  const touchCredential = database.prepare("UPDATE service_account_credentials SET used_at = ? WHERE id = ? AND (used_at IS NULL OR used_at < ?)");
  const attempts = database.prepare("SELECT failures, last_at, blocked_until FROM credential_attempts WHERE key = ?");
  const failAttempt = database.prepare(`INSERT INTO credential_attempts (key, failures, last_at, blocked_until) VALUES (?1, 1, ?2, 0)
    ON CONFLICT (key) DO UPDATE SET failures = CASE WHEN credential_attempts.last_at < ?3 THEN 1 ELSE credential_attempts.failures + 1 END, last_at = ?2
    RETURNING failures`);
  const blockAttempts = database.prepare("UPDATE credential_attempts SET blocked_until = ? WHERE key = ?");
  const clearAttempts = database.prepare("DELETE FROM credential_attempts WHERE key = ?");
  const useAssertion = database.prepare("INSERT INTO service_account_assertions (id, expires_at) VALUES (?, ?) ON CONFLICT (id) DO NOTHING");
  const oldAttempts = database.prepare("DELETE FROM credential_attempts WHERE blocked_until <= ?1 AND last_at <= ?2");
  const oldAssertions = database.prepare("DELETE FROM service_account_assertions WHERE expires_at <= ?");
  // Sign-in apps and signing keys (K8).
  const putSsoApp = database.prepare(`INSERT INTO sso_apps (id, workspace_id, logout_uris, claims, secret_hash, secret_set_at, state, version, created_by, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  const updateSsoApp = database.prepare(`UPDATE sso_apps SET logout_uris = ?, claims = ?, secret_hash = ?, secret_set_at = ?, state = ?, version = version + 1
    WHERE id = ? AND version = ?`);
  const reclient = database.prepare("UPDATE oauth_clients SET name = ?, uri = ?, redirect_uris = ? WHERE id = ?");
  const ssoApp = database.prepare(ssoAppQuery("sso_apps.id = ?"));
  const ssoAppsIn = database.prepare(ssoAppQuery("sso_apps.workspace_id = ?"));
  const dropAppTokens = database.prepare("DELETE FROM oauth_tokens WHERE grant_id IN (SELECT id FROM oauth_grants WHERE client_id = ?)");
  const dropAppCodes = database.prepare("DELETE FROM oauth_codes WHERE client_id = ?");
  const dropAppGrants = database.prepare("DELETE FROM oauth_grants WHERE client_id = ?");
  const dropAppPolicies = database.prepare("DELETE FROM oauth_client_policies WHERE client_id = ?");
  const dropSsoApp = database.prepare("DELETE FROM sso_apps WHERE id = ?");
  const dropClient = database.prepare("DELETE FROM oauth_clients WHERE id = ?");
  const signingKeys = database.prepare("SELECT * FROM signing_keys WHERE withdrawn_at IS NULL ORDER BY signs_from, kid");
  const putSigningKey = database.prepare("INSERT INTO signing_keys (kid, algorithm, public_key, private_key, created_at, signs_from, retired_at, withdrawn_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)");
  const retireKeys = database.prepare("UPDATE signing_keys SET retired_at = ?1 WHERE kid <> ?2 AND retired_at IS NULL AND signs_from <= ?1");
  const withdrawable = database.prepare("SELECT kid FROM signing_keys WHERE kid <> ? AND withdrawn_at IS NULL ORDER BY kid");
  const withdrawKey = database.prepare("UPDATE signing_keys SET withdrawn_at = ? WHERE kid = ?");
  const droppable = database.prepare("SELECT kid, private_key FROM signing_keys WHERE withdrawn_at IS NOT NULL OR retired_at <= ?");
  const dropKey = database.prepare("DELETE FROM signing_keys WHERE kid = ?");

  return repositoryOf<AppsRepository>(database, {
    ensureTaskClient: (id, now) => void ensureTaskClient.run(id, id, now),
    putClient: (entry) => void putClient.run(entry.id, entry.name, JSON.stringify(entry.redirectUris), entry.uri ?? null, entry.createdAt),
    client: (id) => { const row = client.get(id) as ClientRow | undefined; return row && clientOf(row); },
    clientsIn: (workspace) => (clientsIn.all(workspace) as ClientsInRow[]).map((row) => {
      const p = parsePolicy(row.policy);
      const r = parsePolicyRules(row.rules);
      return { client: joinedClient(row), ...(p ? { policy: p } : {}), ...(r ? { rules: r } : {}), people: Number(row.people) };
    }),
    policy: (workspace, clientId) => parsePolicy((policy.get(workspace, clientId) as { policy: string } | undefined)?.policy),
    policyRules: (workspace, clientId) => parsePolicyRules((policy.get(workspace, clientId) as { rules: string | null } | undefined)?.rules),
    setPolicy(workspace, clientId, value, by, now, rules) {
      const serialized = rules && Object.keys(rules).length > 0 ? JSON.stringify(rules) : null;
      if (value || serialized) setPolicy.run(workspace, clientId, value ?? "default", by, now, serialized);
      else dropPolicy.run(workspace, clientId);
    },
    grantOf: (workspace, userId, clientId) => { const row = grantOfStatement.get(workspace, userId, clientId) as GrantRow | undefined; return row && grantOf(row); },
    grant: (id) => { const row = grant.get(id) as GrantRow | undefined; return row && grantOf(row); },
    putGrantItem: (item, once) => void insertItem.run(...itemValues(item, once)),
    grantItems: id => (byGrant.all(id) as ItemRow[]).map(itemOf),
    grantItemsOf: (user, workspace, app) => (byPerson.all(user, workspace ?? null, app ?? null) as ItemRow[]).map(itemOf),
    revokeGrantItem: (id, now) => revokeItem.run(now, id).changes === 1,
    recordGrantReceipt: (id, acts, operation, task) => void recordReceipt.run(JSON.stringify(acts), operation, task ?? null, id),
    bindGrantReceipts: (grant, operation, task) => void bindReceipts.run(task, grant, operation),
    grantReceipts: (grant, operation, root, inherited) => {
      const rows = receipts.all(operation, grant, operation, inherited ?? null, root ?? null) as { id: string; spent: string }[];
      return new Map(rows.map(row => [row.id, JSON.parse(row.spent) as string[]]));
    },
    touchGrantItem: (id, now) => touchItem.run(now, now, id, now).changes === 1,
    narrowGrantItem: (id, acts, expiresAt, confirm) => void narrowItem.run(JSON.stringify(acts), expiresAt ?? null, Number(confirm), id),
    putGrant: (entry) => void putGrant.run(entry.id, entry.workspace, entry.userId, entry.clientId, entry.scopes.join(" "), entry.createdAt, entry.usedAt ?? null, entry.revokedAt ?? null),
    grantsOf: (userId) => (grantsOf.all(userId) as GrantsOfRow[]).map(grantsOfEntry),
    grantsIn: (workspace, app, after, limit) => (grantsIn.all(workspace, app, after, limit) as OrganizationGrantRow[]).map(organizationGrantOf),
    putTrust: (trust, code) => void putTrust.run(trust.id, trust.grant, code, trust.startedAt, trust.until),
    trustOfCode: (code) => trustOf((trustOfCode.get(code) ?? { tr_id: null }) as TrustRow),
    trust: (id) => trustOf((trustById.get(id) ?? { tr_id: null }) as TrustRow),
    endTrusts(grantId, now) {
      const standing = (standingTrusts.all(grantId) as unknown as TrustRow[]).map((row) => trustOf(row)!);
      endTrusts.run(now, grantId);
      return standing;
    },
    endTrustsIn(workspace, now) {
      const standing = (standingTrustsIn.all(workspace) as unknown as (TrustRow & { tr_app: string })[]).map((row) => ({ ...trustOf(row)!, app: row.tr_app }));
      endTrustsIn.run(now, workspace);
      return standing;
    },
    revokeGrant(id, now) {
      revokeGrant.run(now, id);
      endTrusts.run(now, id);
      endItems.run(now, id);
      revokeTokensOf.run(now, id);
    },
    putCode: (entry) => void putCode.run(...codeColumns(entry)),
    code: (id) => { const row = code.get(id) as CodeRow | undefined; return row && codeOf(row); },
    codeByUserCode: (userCode) => { const row = codeByUserCode.get(userCode) as CodeRow | undefined; return row && codeOf(row); },
    moveCode: (id, from, to, grantId, approvedAt) => moveCode.run(to, grantId ?? null, approvedAt ?? null, id, from).changes > 0,
    pollCode: (id, now) => void pollCode.run(now, id),
    putToken: (id, grantId, kind, now, expiresAt, credentialId, trust, signedInAt) => void putToken.run(id, grantId, kind, now, expiresAt, credentialId ?? null, trust ?? null, signedInAt ?? null),
    taskDecision: (workspace, task) => (decision.get(workspace, task) as { decision: "approved" | "ended" } | undefined)?.decision,
    approveTaskOnce: (workspace, task) => approveTask.run(workspace, task).changes === 1,
    putTaskReference(id, grant, task, now, expiresAt, nonce, recipient) {
      putTaskReference.run(id, grant, task, now, expiresAt, nonce, recipient);
      return (dispatch.get(grant, task, recipient) as { task_nonce: string } | undefined)?.task_nonce;
    },
    exchangeTaskReference: (reference, token, now, expiresAt, scopes) => exchangeTaskReference.run(token, now, expiresAt, scopes.join(" "), reference, now).changes === 1,
    revokeTaskCredentials(workspace, task, now) {
      endTask.run(workspace, task);
      revokeTaskCredentials.run(now, task, workspace);
    },
    token: (id) => { const row = token.get(id) as TokenRow | undefined; return row && holderOf(row); },
    revokeToken: (id, now) => void revokeToken.run(now, id),
    touchGrant: (id, now) => void touchGrant.run(now, id, now - 60_000),
    createServiceAccount(entry) {
      putServiceUser.run(entry.id, entry.name, entry.createdAt);
      putClient.run(entry.id, entry.name, "[]", null, entry.createdAt);
      putGrant.run(entry.grantId, entry.workspace, entry.id, entry.id, entry.scopes.join(" "), entry.createdAt, null, null);
      putServiceAccount.run(entry.id, entry.workspace, entry.name, entry.purpose, entry.responsible, entry.scopes.join(" "), entry.grantId, entry.state, entry.version,
        entry.createdBy, entry.createdAt, entry.agentProfile ? JSON.stringify(entry.agentProfile) : null, entry.departmentId ?? null);
    },
    updateServiceAccount(entry, expectedVersion) {
      if (!updateServiceAccount.run(entry.name, entry.purpose, entry.responsible, entry.scopes.join(" "), entry.state, entry.agentProfile ? JSON.stringify(entry.agentProfile) : null, entry.id, expectedVersion).changes) return false;
      nameServiceUser.run(entry.name, entry.id);
      nameClient.run(entry.name, entry.id);
      scopeGrant.run(entry.scopes.join(" "), entry.grantId);
      return true;
    },
    serviceAccount: (id) => { const row = serviceAccount.get(id) as ServiceAccountRow | undefined; return row && serviceAccountOf(row); },
    serviceAccountsIn: (workspace) => (serviceAccountsIn.all(workspace) as ServiceAccountRow[]).map(serviceAccountOf),
    putServiceCredential: (entry) => void putServiceCredential.run(...serviceCredentialColumns(entry)),
    serviceCredentials: (accountId) => (serviceCredentials.all(accountId) as ServiceCredentialRow[]).map(serviceCredentialOf),
    expireServiceCredentials(accountId, except, at) {
      expireCredentialTokens.run(at, accountId, except);
      expireCredentials.run(at, accountId, except);
    },
    revokeServiceCredentials(accountId, credentialId, now) {
      const ids = (standingCredentials.all(accountId, credentialId ?? null) as { id: string }[]).map((row) => row.id);
      for (const id of ids) {
        revokeCredential.run(now, id);
        revokeCredentialTokens.run(now, id);
      }
      return ids;
    },
    touchServiceCredential: (id, now) => void touchCredential.run(now, id, now - 60_000),
    revokeTokensOf: (grantId, now) => void revokeTokensOf.run(now, grantId),
    expireTokensOf: (grantId, now) => Number(expireTokensOf.run(now, grantId).changes),
    noteSignIn: (grantId, at) => void noteSignIn.run(at, grantId),
    lastSignInOf(grantId) { const row = lastSignInOf.get(grantId) as { latest: number | null } | undefined; return row?.latest === null || row === undefined ? undefined : Number(row.latest); },
    credentialAttempts: (key) => { const row = attempts.get(key) as AttemptsRow | undefined; return row && attemptsOf(row); },
    failCredentialAttempt: (key, now, resetBefore) => Number((failAttempt.get(key, now, resetBefore) as { failures: number }).failures),
    blockCredentialAttempts: (key, until) => void blockAttempts.run(until, key),
    clearCredentialAttempts: (key) => void clearAttempts.run(key),
    useAssertion: (id, expiresAt) => useAssertion.run(id, expiresAt).changes > 0,
    createSsoApp(entry) {
      putClient.run(entry.id, entry.name, JSON.stringify(entry.redirectUris), entry.uri ?? null, entry.createdAt);
      putSsoApp.run(...ssoAppColumns(entry));
    },
    updateSsoApp(entry, expectedVersion) {
      if (!updateSsoApp.run(JSON.stringify(entry.logoutUris), entry.claims.join(" "), entry.secretHash ?? null, entry.secretSetAt ?? null, entry.state, entry.id, expectedVersion).changes) return false;
      reclient.run(entry.name, entry.uri ?? null, JSON.stringify(entry.redirectUris), entry.id);
      return true;
    },
    ssoApp: (id) => { const row = ssoApp.get(id) as SsoAppRow | undefined; return row && ssoAppOf(row); },
    ssoAppsIn: (workspace) => (ssoAppsIn.all(workspace) as SsoAppRow[]).map(ssoAppOf),
    removeSsoApp(id) {
      // Only a sign-in app is removed here: a client of another kind keeps its grants.
      if (!ssoApp.get(id)) return false;
      dropAppTokens.run(id);
      dropAppCodes.run(id);
      dropAppGrants.run(id);
      dropAppPolicies.run(id);
      dropSsoApp.run(id);
      dropClient.run(id);
      return true;
    },
    signingKeys: () => (signingKeys.all() as SigningKeyRow[]).map(signingKeyOf),
    putSigningKey: (key) => void putSigningKey.run(...signingKeyColumns(key)),
    retireSigningKeys: (except, at) => void retireKeys.run(at, except),
    withdrawSigningKeys(except, at) {
      const ids = (withdrawable.all(except) as { kid: string }[]).map((row) => row.kid);
      for (const kid of ids) withdrawKey.run(at, kid);
      return ids;
    },
    dropSigningKeys(retiredBefore) {
      const rows = droppable.all(retiredBefore) as { kid: string; private_key: string }[];
      for (const row of rows) dropKey.run(row.kid);
      return rows.map((row) => row.private_key);
    },
    pruneUnusedClients: (olderThan) => Number(pruneUnusedClientsStmt.run(olderThan).changes),
    countUnusedClients: () => Number((countUnusedClientsStmt.get() as { count: number }).count),
    sweep(now) {
      oldCodes.run(now);
      // An ended token is kept a day, so that one used again after it ended is still told apart from one never made.
      oldTokens.run(now - 24 * 60 * 60 * 1000);
      oldTrusts.run(now - 24 * 60 * 60 * 1000);
      // A count of failed attempts is kept a day past its last failure and its block.
      oldAttempts.run(now, now - 24 * 60 * 60 * 1000);
      oldAssertions.run(now);
      pruneUnusedClientsStmt.run(now - 24 * 60 * 60 * 1000);
    },
  }, { joinMethods: [...platformAppMethods, "endTrustsIn", "serviceAccountsIn", "updateServiceAccount", "createServiceAccount", "revokeTokensOf"], readJoins: ["serviceAccount", "grantItemsOf", "grantReceipts", "trust"] });
}
