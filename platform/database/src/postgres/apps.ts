import type { AppsRepository } from "@open-workspace/identity-server/apps-repository";
import {
  itemColumns, itemValues, itemOf, type ItemRow, attemptsOf, clientOf, codeColumns, countUnusedClientsQuery, pruneUnusedClientsQuery, signingKeyColumns, signingKeyOf, ssoAppColumns, ssoAppOf, ssoAppQuery, type SigningKeyRow, type SsoAppRow, clientsInQuery, grantsInQuery, grantsOfEntry, grantsOfQuery, organizationGrantOf, type OrganizationGrantRow, codeOf, grantOf, holderOf, joinedClient,
  parsePolicy, parsePolicyRules,
  serviceAccountOf, serviceAccountQuery, serviceCredentialColumns, serviceCredentialOf, taskReferenceQuery, tokenQuery, trustOf, trustQuery, standingTrustsQuery, standingTrustsInQuery, endTrustsInStatement, type TrustRow,
  type AttemptsRow, type ClientsInRow, type GrantsOfRow, type ServiceAccountRow, type ServiceCredentialRow, type TokenRow,
} from "../sqlite/apps.ts";
import { platformAppMethods } from "../chat-platform-grants.ts";
import { repositoryOf, type PostgresDatabase } from "./database.ts";

const grantColumns = "id, workspace_id, user_id, client_id, scopes, created_at, used_at, revoked_at";

export function postgresApps(database: PostgresDatabase): AppsRepository {
  return repositoryOf<AppsRepository>(database, {
    async ensureTaskClient(on, id, now) {
      await on.query("INSERT INTO oauth_clients (id, name, redirect_uris, created_at, task_only) VALUES ($1, $1, '[]', $2, 1) ON CONFLICT (id) DO NOTHING", [id, now]);
    },
    async putClient(on, entry) {
      await on.query("INSERT INTO oauth_clients (id, name, redirect_uris, uri, created_at) VALUES ($1, $2, $3, $4, $5)",
        [entry.id, entry.name, JSON.stringify(entry.redirectUris), entry.uri ?? null, entry.createdAt]);
    },
    async client(on, id) {
      const [row] = (await on.query("SELECT id, name, redirect_uris, uri, created_at, task_only FROM oauth_clients WHERE id = $1", [id])).rows;
      return row && clientOf(row);
    },
    clientsIn: async (on, workspace) => ((await on.query(clientsInQuery("$1"), [workspace])).rows as ClientsInRow[]).map((row) => {
      const p = parsePolicy(row.policy);
      const r = parsePolicyRules(row.rules);
      return { client: joinedClient(row), ...(p ? { policy: p } : {}), ...(r ? { rules: r } : {}), people: Number(row.people) };
    }),
    policy: async (on, workspace, clientId) => parsePolicy((await on.query<{ policy: string }>(
      "SELECT policy FROM oauth_client_policies WHERE workspace_id = $1 AND client_id = $2", [workspace, clientId])).rows[0]?.policy),
    policyRules: async (on, workspace, clientId) => parsePolicyRules((await on.query<{ rules: string | null }>(
      "SELECT rules FROM oauth_client_policies WHERE workspace_id = $1 AND client_id = $2", [workspace, clientId])).rows[0]?.rules),
    async setPolicy(on, workspace, clientId, value, by, now, rules) {
      const serialized = rules && Object.keys(rules).length > 0 ? JSON.stringify(rules) : null;
      if (value || serialized) {
        await on.query(`INSERT INTO oauth_client_policies (workspace_id, client_id, policy, changed_by, changed_at, rules) VALUES ($1, $2, $3, $4, $5, $6)
          ON CONFLICT (workspace_id, client_id) DO UPDATE SET policy = excluded.policy, changed_by = excluded.changed_by, changed_at = excluded.changed_at, rules = excluded.rules`,
        [workspace, clientId, value ?? "default", by, now, serialized]);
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
    putGrantItem: async (on, item, once) => void await on.query(`INSERT INTO oauth_grant_items (${itemColumns}) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)`, itemValues(item, once)),
    grantItems: async (on, id) => (await on.query<ItemRow>(`SELECT * FROM oauth_grant_items WHERE grant_id = $1 ORDER BY created_at,id`, [id])).rows.map(itemOf),
    grantItemsOf: async (on, user, workspace, app) => (await on.query<ItemRow>(`SELECT i.* FROM oauth_grant_items i JOIN oauth_grants g ON i.grant_id = g.id
    WHERE g.user_id = $1 AND g.workspace_id = COALESCE($2,g.workspace_id) AND g.client_id = COALESCE($3,g.client_id) ORDER BY i.created_at,i.id`, [user, workspace ?? null, app ?? null])).rows.map(itemOf),
    revokeGrantItem: async (on, id, now) => (await on.query(`UPDATE oauth_grant_items SET revoked_at = $1, use_operation = NULL, use_task = NULL, use_acts = NULL WHERE id = $2 AND (revoked_at IS NULL OR use_operation IS NOT NULL)`, [now, id])).rowCount === 1,
    recordGrantReceipt: async (on, id, acts, operation, task) => void await on.query("UPDATE oauth_grant_items SET use_operation = $1, use_task = $2, use_acts = $4 WHERE id = $3 AND single_use = 1", [operation, task ?? null, id, JSON.stringify(acts)]),
    bindGrantReceipts: async (on, grant, operation, task) => void await on.query("UPDATE oauth_grant_items SET use_task = $1 WHERE grant_id = $2 AND use_operation = $3 AND use_task IS NULL", [task, grant, operation]),
    grantReceipts: async (on, grant, operation, root, inherited) => {
      const { rows } = await on.query<{ id: string; spent: string }>(`SELECT id, COALESCE(use_acts, CASE WHEN use_operation = $2 THEN acts ELSE '[]' END) AS spent
        FROM oauth_grant_items WHERE grant_id = $1 AND use_operation IN ($2, $4) AND use_task IS NOT DISTINCT FROM $3 ORDER BY id FOR SHARE`,
        [grant, operation, root ?? null, inherited ?? null]);
      return new Map(rows.map(row => [row.id, JSON.parse(row.spent) as string[]]));
    },
    touchGrantItem: async (on, id, now) => (await on.query(`UPDATE oauth_grant_items SET used_at = $1, revoked_at = CASE WHEN single_use = 1 THEN $1::bigint ELSE revoked_at END
    WHERE id = $2 AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > $1)`, [now, id])).rowCount === 1,
    narrowGrantItem: async (on, id, acts, expiresAt, confirm) => void await on.query(`UPDATE oauth_grant_items SET acts = $1, expires_at = $2, confirm = $3 WHERE id = $4 AND revoked_at IS NULL`, [JSON.stringify(acts), expiresAt ?? null, Number(confirm), id]),
    async putGrant(on, entry) {
      await on.query(`INSERT INTO oauth_grants (${grantColumns}) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
        ON CONFLICT (id) DO UPDATE SET scopes = excluded.scopes, created_at = excluded.created_at, used_at = excluded.used_at, revoked_at = excluded.revoked_at`,
      [entry.id, entry.workspace, entry.userId, entry.clientId, entry.scopes.join(" "), entry.createdAt, entry.usedAt ?? null, entry.revokedAt ?? null]);
    },
    grantsOf: async (on, userId) => (await on.query<GrantsOfRow>(grantsOfQuery("$1"), [userId])).rows.map(grantsOfEntry),
    grantsIn: async (on, workspace, app, after, limit) => (await on.query<OrganizationGrantRow>(grantsInQuery("postgres"), [workspace, app, after, limit])).rows.map(organizationGrantOf),
    putTrust: async (on, trust, code) => void await on.query("INSERT INTO oauth_trusts (id, grant_id, code_id, started_at, chosen_until) VALUES ($1, $2, $3, $4, $5)",
      [trust.id, trust.grant, code, trust.startedAt, trust.until]),
    trustOfCode: async (on, code) => trustOf((await on.query<TrustRow>(trustQuery("code_id = $1"), [code])).rows[0] ?? { tr_id: null } as TrustRow),
    trust: async (on, id) => trustOf((await on.query<TrustRow>(trustQuery("id = $1"), [id])).rows[0] ?? { tr_id: null } as TrustRow),
    async endTrusts(on, grantId, now) {
      const standing = (await on.query<TrustRow>(`${standingTrustsQuery("$1")} FOR UPDATE`, [grantId])).rows.map((row) => trustOf(row)!);
      await on.query("UPDATE oauth_trusts SET ended_at = $1 WHERE grant_id = $2 AND ended_at IS NULL", [now, grantId]);
      return standing;
    },
    async endTrustsIn(on, workspace, now) {
      const standing = (await on.query<TrustRow & { tr_app: string }>(standingTrustsInQuery("$1"), [workspace])).rows.map((row) => ({ ...trustOf(row)!, app: row.tr_app }));
      await on.query(endTrustsInStatement("$1", "$2"), [now, workspace]);
      return standing;
    },
    async revokeGrant(on, id, now) {
      await on.query(`UPDATE oauth_grant_items SET revoked_at = $1, use_operation = NULL, use_task = NULL, use_acts = NULL WHERE grant_id = $2 AND (revoked_at IS NULL OR use_operation IS NOT NULL)`, [now, id]);
      await on.query("UPDATE oauth_grants SET revoked_at = $1 WHERE id = $2 AND revoked_at IS NULL", [now, id]);
      await on.query("UPDATE oauth_trusts SET ended_at = $1 WHERE grant_id = $2 AND ended_at IS NULL", [now, id]);
      await on.query("UPDATE oauth_tokens SET revoked_at = $1 WHERE grant_id = $2 AND revoked_at IS NULL", [now, id]);
    },
    async putCode(on, entry) {
      await on.query(`INSERT INTO oauth_codes (id, kind, client_id, scopes, user_code, redirect_uri, challenge, state, grant_id, created_at, expires_at, polled_at, nonce, auth_time, authorization_details)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)`, codeColumns(entry));
    },
    async code(on, id) { const [row] = (await on.query("SELECT * FROM oauth_codes WHERE id = $1", [id])).rows; return row && codeOf(row); },
    async codeByUserCode(on, userCode) { const [row] = (await on.query("SELECT * FROM oauth_codes WHERE user_code = $1", [userCode])).rows; return row && codeOf(row); },
    moveCode: async (on, id, from, to, grantId, approvedAt) => (await on.query("UPDATE oauth_codes SET state = $1, grant_id = COALESCE($2, grant_id), approved_at = COALESCE($5, approved_at) WHERE id = $3 AND state = $4",
      [to, grantId ?? null, id, from, approvedAt ?? null])).rowCount! > 0,
    async pollCode(on, id, now) { await on.query("UPDATE oauth_codes SET polled_at = $1 WHERE id = $2", [now, id]); },
    async putToken(on, id, grantId, kind, now, expiresAt, credentialId, trust, signedInAt) {
      await on.query("INSERT INTO oauth_tokens (id, grant_id, kind, created_at, expires_at, credential_id, trust_id, signed_in_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)",
        [id, grantId, kind, now, expiresAt, credentialId ?? null, trust ?? null, signedInAt ?? null]);
    },
    async token(on, id) { const [row] = (await on.query(tokenQuery("$1"), [id])).rows as TokenRow[]; return row && holderOf(row); },
    async taskDecision(on, workspace, task) {
      const result = await on.query<{ decision: "approved" | "ended" }>("SELECT decision FROM oauth_task_decisions WHERE workspace_id = $1 AND task_id = $2", [workspace, task]);
      return result.rows[0]?.decision;
    },
    approveTaskOnce: async (on, workspace, task) => (await on.query("INSERT INTO oauth_task_decisions VALUES ($1, $2, 'approved') ON CONFLICT DO NOTHING", [workspace, task])).rowCount === 1,
    async putTaskReference(on, id, grant, task, now, expiresAt, nonce, recipient) {
      await on.query(taskReferenceQuery("$1, $2, $3, $4, $5, $6, $7"), [id, grant, task, now, expiresAt, nonce, recipient]);
      const result = await on.query<{ task_nonce: string }>("SELECT task_nonce FROM oauth_tokens WHERE grant_id = $1 AND task_id = $2 AND task_recipient = $3 AND revoked_at IS NULL", [grant, task, recipient]);
      return result.rows[0]?.task_nonce;
    },
    exchangeTaskReference: async (on, reference, token, now, expiresAt, scopes) => (await on.query(`UPDATE oauth_tokens SET id = $1, kind = 'task-access', created_at = $2, expires_at = $3, task_scopes = $5
      WHERE id = $4 AND kind = 'task-reference' AND revoked_at IS NULL AND expires_at > $2`, [token, now, expiresAt, reference, scopes.join(" ")])).rowCount === 1,
    async revokeTaskCredentials(on, workspace, task, now) {
      await on.query("INSERT INTO oauth_task_decisions VALUES ($1, $2, 'ended') ON CONFLICT (workspace_id, task_id) DO UPDATE SET decision = 'ended'", [workspace, task]);
      await on.query(`UPDATE oauth_tokens SET revoked_at = $1 WHERE task_id = $2 AND revoked_at IS NULL
        AND grant_id IN (SELECT id FROM oauth_grants WHERE workspace_id = $3)`, [now, task, workspace]);
    },
    async revokeToken(on, id, now) { await on.query("UPDATE oauth_tokens SET revoked_at = $1 WHERE id = $2 AND revoked_at IS NULL", [now, id]); },
    async touchGrant(on, id, now) { await on.query("UPDATE oauth_grants SET used_at = $1 WHERE id = $2 AND (used_at IS NULL OR used_at < $3)", [now, id, now - 60_000]); },
    // A service account (K6): a user for its name, a client and a grant for its tokens, and its own row.
    async createServiceAccount(on, entry) {
      await on.query("INSERT INTO users (id, name, created_at) VALUES ($1, $2, $3)", [entry.id, entry.name, entry.createdAt]);
      await on.query("INSERT INTO oauth_clients (id, name, redirect_uris, uri, created_at) VALUES ($1, $2, '[]', NULL, $3)", [entry.id, entry.name, entry.createdAt]);
      await on.query(`INSERT INTO oauth_grants (${grantColumns}) VALUES ($1, $2, $3, $3, $4, $5, NULL, NULL)`,
        [entry.grantId, entry.workspace, entry.id, entry.scopes.join(" "), entry.createdAt]);
      await on.query(`INSERT INTO service_accounts (id, workspace_id, name, purpose, responsible, scopes, grant_id, state, version, created_by, created_at, agent_profile, department_id)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)`,
      [entry.id, entry.workspace, entry.name, entry.purpose, entry.responsible, entry.scopes.join(" "), entry.grantId, entry.state, entry.version, entry.createdBy, entry.createdAt,
        entry.agentProfile ? JSON.stringify(entry.agentProfile) : null, entry.departmentId ?? null]);
    },
    async updateServiceAccount(on, entry, expectedVersion) {
      const changed = await on.query(`UPDATE service_accounts SET name = $1, purpose = $2, responsible = $3, scopes = $4, state = $5, agent_profile = $6, version = version + 1
        WHERE id = $7 AND version = $8`, [entry.name, entry.purpose, entry.responsible, entry.scopes.join(" "), entry.state, entry.agentProfile ? JSON.stringify(entry.agentProfile) : null, entry.id, expectedVersion]);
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
    async noteSignIn(on, grantId, at) { await on.query("UPDATE oauth_grants SET signed_in_at = $1 WHERE id = $2 AND (signed_in_at IS NULL OR signed_in_at < $1)", [at, grantId]); },
    async lastSignInOf(on, grantId) {
      const [row] = (await on.query<{ latest: string | null }>("SELECT signed_in_at AS latest FROM oauth_grants WHERE id = $1", [grantId])).rows;
      return row?.latest === null || row === undefined ? undefined : Number(row.latest);
    },
    expireTokensOf: async (on, grantId, now) => (await on.query("UPDATE oauth_tokens SET expires_at = $1 WHERE grant_id = $2 AND revoked_at IS NULL AND expires_at > $1", [now, grantId])).rowCount ?? 0,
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
    async createSsoApp(on, entry) {
      await on.query("INSERT INTO oauth_clients (id, name, redirect_uris, uri, created_at) VALUES ($1, $2, $3, $4, $5)",
        [entry.id, entry.name, JSON.stringify(entry.redirectUris), entry.uri ?? null, entry.createdAt]);
      await on.query(`INSERT INTO sso_apps (id, workspace_id, logout_uris, claims, secret_hash, secret_set_at, state, version, created_by, created_at)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`, ssoAppColumns(entry));
    },
    async updateSsoApp(on, entry, expectedVersion) {
      const changed = await on.query(`UPDATE sso_apps SET logout_uris = $1, claims = $2, secret_hash = $3, secret_set_at = $4, state = $5, version = version + 1
        WHERE id = $6 AND version = $7`, [JSON.stringify(entry.logoutUris), entry.claims.join(" "), entry.secretHash ?? null, entry.secretSetAt ?? null, entry.state, entry.id, expectedVersion]);
      if (!changed.rowCount) return false;
      await on.query("UPDATE oauth_clients SET name = $1, uri = $2, redirect_uris = $3 WHERE id = $4", [entry.name, entry.uri ?? null, JSON.stringify(entry.redirectUris), entry.id]);
      return true;
    },
    async ssoApp(on, id) { const [row] = (await on.query<SsoAppRow>(ssoAppQuery("sso_apps.id = $1"), [id])).rows; return row && ssoAppOf(row); },
    ssoAppsIn: async (on, workspace) => (await on.query<SsoAppRow>(ssoAppQuery("sso_apps.workspace_id = $1"), [workspace])).rows.map(ssoAppOf),
    async removeSsoApp(on, id) {
      // Only a sign-in app is removed here: a client of another kind keeps its grants.
      if (!(await on.query("SELECT 1 FROM sso_apps WHERE id = $1", [id])).rowCount) return false;
      await on.query("DELETE FROM oauth_tokens WHERE grant_id IN (SELECT id FROM oauth_grants WHERE client_id = $1)", [id]);
      await on.query("DELETE FROM oauth_codes WHERE client_id = $1", [id]);
      await on.query("DELETE FROM oauth_grants WHERE client_id = $1", [id]);
      await on.query("DELETE FROM oauth_client_policies WHERE client_id = $1", [id]);
      await on.query("DELETE FROM sso_apps WHERE id = $1", [id]);
      await on.query("DELETE FROM oauth_clients WHERE id = $1", [id]);
      return true;
    },
    signingKeys: async (on) => (await on.query<SigningKeyRow>("SELECT * FROM signing_keys WHERE withdrawn_at IS NULL ORDER BY signs_from, kid")).rows.map(signingKeyOf),
    async putSigningKey(on, key) {
      await on.query("INSERT INTO signing_keys (kid, algorithm, public_key, private_key, created_at, signs_from, retired_at, withdrawn_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)",
        signingKeyColumns(key));
    },
    async retireSigningKeys(on, except, at) {
      await on.query("UPDATE signing_keys SET retired_at = $1 WHERE kid <> $2 AND retired_at IS NULL AND signs_from <= $1", [at, except]);
    },
    withdrawSigningKeys: async (on, except, at) => (await on.query<{ kid: string }>(
      "UPDATE signing_keys SET withdrawn_at = $1 WHERE kid <> $2 AND withdrawn_at IS NULL RETURNING kid", [at, except])).rows.map((row) => row.kid).sort(),
    dropSigningKeys: async (on, retiredBefore) => (await on.query<{ private_key: string }>(
      "DELETE FROM signing_keys WHERE withdrawn_at IS NOT NULL OR retired_at <= $1 RETURNING private_key", [retiredBefore])).rows.map((row) => row.private_key),
    pruneUnusedClients: async (on, olderThan) => (await on.query(pruneUnusedClientsQuery("$1"), [olderThan])).rowCount ?? 0,
    countUnusedClients: async (on) => Number((await on.query<{ count: string | number }>(countUnusedClientsQuery)).rows[0]?.count ?? 0),
    async sweep(on, now) {
      await on.query("DELETE FROM oauth_codes WHERE expires_at <= $1", [now]);
      await on.query("DELETE FROM oauth_tokens WHERE expires_at <= $1", [now - 24 * 60 * 60 * 1000]);
      await on.query("DELETE FROM oauth_trusts WHERE ended_at <= $1 OR chosen_until <= $1", [now - 24 * 60 * 60 * 1000]);
      await on.query("DELETE FROM credential_attempts WHERE blocked_until <= $1 AND last_at <= $2", [now, now - 24 * 60 * 60 * 1000]);
      await on.query("DELETE FROM service_account_assertions WHERE expires_at <= $1", [now]);
      await on.query(pruneUnusedClientsQuery("$1"), [now - 24 * 60 * 60 * 1000]);
    },
  }, { lock: "identity", reads: ["access"], joinMethods: [...platformAppMethods, "endTrustsIn", "serviceAccountsIn", "updateServiceAccount", "createServiceAccount", "revokeTokensOf"], readJoins: ["serviceAccount", "grantItemsOf", "grantReceipts", "trust"] });
}
