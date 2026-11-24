import type { BrowsersRepository } from "@open-workspace/identity-server/browsers-repository";
import { approvalRow, authenticatorRow, browserKeyRow, type ApprovalDbRow, type AuthenticatorDbRow, type BrowserKeyDbRow } from "../schema/accounts.ts";
import { repositoryOf, type PostgresDatabase } from "./database.ts";

/* Approved browsers (EN2): the identity module's keys, authenticators, approvals and once-only values, in PostgreSQL. */
export function postgresBrowsers(database: PostgresDatabase): BrowsersRepository {
  return repositoryOf<BrowsersRepository>(database, {
    async key(on, id) {
      const row = (await on.query<BrowserKeyDbRow>("SELECT * FROM browser_keys WHERE id = $1", [id])).rows[0];
      return row && browserKeyRow(row);
    },
    keysOf: async (on, user) => (await on.query<BrowserKeyDbRow>("SELECT * FROM browser_keys WHERE user_id = $1 ORDER BY created_at, id", [user])).rows.map(browserKeyRow),
    async putKey(on, entry) {
      const done = await on.query(`INSERT INTO browser_keys (id, user_id, jwk, hardware, name, system, created_at, verified_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
        ON CONFLICT (id) DO UPDATE SET name = excluded.name, system = excluded.system, verified_at = excluded.verified_at
        WHERE browser_keys.user_id = excluded.user_id AND browser_keys.revoked_at IS NULL`,
      [entry.id, entry.user, entry.jwk, entry.hardware ? 1 : 0, entry.name, entry.system, entry.createdAt, entry.verifiedAt]);
      return (done.rowCount ?? 0) > 0;
    },
    async verified(on, id, at) { await on.query("UPDATE browser_keys SET verified_at = $1 WHERE id = $2 AND revoked_at IS NULL", [at, id]); },
    // A proof is written at most once a few seconds, so that a document's every request does not write.
    async proved(on, id, at) {
      await on.query("UPDATE browser_keys SET proved_at = $1 WHERE id = $2 AND revoked_at IS NULL AND (proved_at IS NULL OR proved_at < $3)", [at, id, at - 5_000]);
    },
    async revokeKey(on, id, by, at) {
      const done = await on.query("UPDATE browser_keys SET revoked_at = $1, revoked_by = $2 WHERE id = $3 AND revoked_at IS NULL", [at, by, id]);
      await on.query("UPDATE browser_approvals SET state = 'revoked', decided_by = $1, decided_at = $2 WHERE key_id = $3 AND state IN ('pending', 'approved')", [by, at, id]);
      await on.query("DELETE FROM browser_once WHERE key_id = $1", [id]);
      return (done.rowCount ?? 0) > 0;
    },
    authenticators: async (on, user) => (await on.query<AuthenticatorDbRow>("SELECT * FROM browser_authenticators WHERE user_id = $1 ORDER BY created_at, id", [user])).rows.map(authenticatorRow),
    async putAuthenticator(on, entry) {
      await on.query("INSERT INTO browser_authenticators (id, user_id, public_key, algorithm, sign_count, created_at, used_at) VALUES ($1, $2, $3, $4, $5, $6, $7)",
        [entry.id, entry.user, entry.publicKey, entry.algorithm, entry.signCount, entry.createdAt, entry.usedAt ?? null]);
    },
    async useAuthenticator(on, id, signCount, at) { await on.query("UPDATE browser_authenticators SET sign_count = $1, used_at = $2 WHERE id = $3", [signCount, at, id]); },
    async approvals(on, { key, user, workspace }) {
      const clauses: string[] = [];
      const values: string[] = [];
      if (key) { values.push(key); clauses.push(`key_id = $${values.length}`); }
      if (user) { values.push(user); clauses.push(`user_id = $${values.length}`); }
      if (workspace) { values.push(workspace); clauses.push(`workspace_id = $${values.length}`); }
      if (!clauses.length) return [];
      return (await on.query<ApprovalDbRow>(`SELECT * FROM browser_approvals WHERE ${clauses.join(" AND ")} ORDER BY requested_at, id`, values)).rows.map(approvalRow);
    },
    async putApproval(on, entry) {
      await on.query(`INSERT INTO browser_approvals (id, workspace_id, user_id, key_id, place_type, place_id, state, requested_at, decided_by, decided_at, expires_at)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
        ON CONFLICT (workspace_id, key_id, place_type, place_id) DO UPDATE SET state = excluded.state, requested_at = excluded.requested_at,
          decided_by = excluded.decided_by, decided_at = excluded.decided_at, expires_at = excluded.expires_at`,
      [entry.id, entry.workspace, entry.user, entry.key, entry.place.type, entry.place.id, entry.state, entry.requestedAt, entry.decidedBy ?? null, entry.decidedAt ?? null, entry.expiresAt ?? null]);
    },
    async forgetPlace(on, workspace, type, id, by, at) {
      await on.query(`UPDATE browser_approvals SET state = 'revoked', decided_by = $1, decided_at = $2
        WHERE workspace_id = $3 AND place_type = $4 AND place_id = $5 AND state IN ('pending', 'approved')`, [by, at, workspace, type, id]);
    },
    async claim(on, id, kind, expiresAt, now, key) {
      const done = await on.query(`INSERT INTO browser_once (id, kind, key_id, expires_at) VALUES ($1, $2, $3, $4)
        ON CONFLICT (id) DO UPDATE SET kind = excluded.kind, key_id = excluded.key_id, expires_at = excluded.expires_at WHERE browser_once.expires_at <= $5`,
      [id, kind, key ?? null, expiresAt, now]);
      return (done.rowCount ?? 0) > 0;
    },
    async find(on, id, kind, now) {
      const row = (await on.query<{ key_id: string | null; expires_at: string }>("SELECT key_id, expires_at FROM browser_once WHERE id = $1 AND kind = $2 AND expires_at > $3", [id, kind, now])).rows[0];
      return row && { ...(row.key_id ? { key: row.key_id } : {}), expiresAt: Number(row.expires_at) };
    },
    async take(on, id, kind, now) {
      const row = (await on.query<{ key_id: string | null }>("DELETE FROM browser_once WHERE id = $1 AND kind = $2 AND expires_at > $3 RETURNING key_id", [id, kind, now])).rows[0];
      return row && (row.key_id ? { key: row.key_id } : {});
    },
    async endFor(on, key) { await on.query("DELETE FROM browser_once WHERE key_id = $1", [key]); },
    async sweep(on, now) { await on.query("DELETE FROM browser_once WHERE expires_at <= $1", [now]); },
  }, { lock: "identity" });
}
