import type { BrowsersRepository } from "@open-workspace/identity-server/browsers-repository";
import { approvalRow, authenticatorRow, browserKeyRow, type ApprovalDbRow, type AuthenticatorDbRow, type BrowserKeyDbRow } from "../schema/accounts.ts";
import { repositoryOf, type SqliteDatabase } from "./database.ts";

/* Approved browsers (EN2): the identity module's keys, authenticators, approvals and once-only values, in SQLite. */
export function sqliteBrowsers(database: SqliteDatabase): BrowsersRepository {
  const sql = (text: string) => database.prepare(text);
  const key = sql("SELECT * FROM browser_keys WHERE id = ?");
  const keysOf = sql("SELECT * FROM browser_keys WHERE user_id = ? ORDER BY created_at, id");
  const insertKey = sql(`INSERT INTO browser_keys (id, user_id, jwk, hardware, name, system, created_at, verified_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (id) DO UPDATE SET name = excluded.name, system = excluded.system, verified_at = excluded.verified_at
    WHERE browser_keys.user_id = excluded.user_id AND browser_keys.revoked_at IS NULL`);
  const verified = sql("UPDATE browser_keys SET verified_at = ? WHERE id = ? AND revoked_at IS NULL");
  const proved = sql("UPDATE browser_keys SET proved_at = ? WHERE id = ? AND revoked_at IS NULL AND (proved_at IS NULL OR proved_at < ?)");
  const revoke = sql("UPDATE browser_keys SET revoked_at = ?, revoked_by = ? WHERE id = ? AND revoked_at IS NULL");
  const revokeApprovals = sql("UPDATE browser_approvals SET state = 'revoked', decided_by = ?, decided_at = ? WHERE key_id = ? AND state IN ('pending', 'approved')");
  const authenticators = sql("SELECT * FROM browser_authenticators WHERE user_id = ? ORDER BY created_at, id");
  const putAuthenticator = sql("INSERT INTO browser_authenticators (id, user_id, public_key, algorithm, sign_count, created_at, used_at) VALUES (?, ?, ?, ?, ?, ?, ?)");
  const useAuthenticator = sql("UPDATE browser_authenticators SET sign_count = ?, used_at = ? WHERE id = ?");
  const putApproval = sql(`INSERT INTO browser_approvals (id, workspace_id, user_id, key_id, place_type, place_id, state, requested_at, decided_by, decided_at, expires_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (workspace_id, key_id, place_type, place_id) DO UPDATE SET state = excluded.state, requested_at = excluded.requested_at,
      decided_by = excluded.decided_by, decided_at = excluded.decided_at, expires_at = excluded.expires_at`);
  const forgetPlace = sql(`UPDATE browser_approvals SET state = 'revoked', decided_by = ?, decided_at = ?
    WHERE workspace_id = ? AND place_type = ? AND place_id = ? AND state IN ('pending', 'approved')`);
  const claim = sql(`INSERT INTO browser_once (id, kind, key_id, expires_at) VALUES (?, ?, ?, ?)
    ON CONFLICT (id) DO UPDATE SET kind = excluded.kind, key_id = excluded.key_id, expires_at = excluded.expires_at WHERE browser_once.expires_at <= ?`);
  const find = sql("SELECT key_id, expires_at FROM browser_once WHERE id = ? AND kind = ? AND expires_at > ?");
  const take = sql("DELETE FROM browser_once WHERE id = ? AND kind = ? AND expires_at > ? RETURNING key_id");
  const endFor = sql("DELETE FROM browser_once WHERE key_id = ?");
  const sweep = sql("DELETE FROM browser_once WHERE expires_at <= ?");
  return repositoryOf<BrowsersRepository>(database, {
    key: (id) => { const row = key.get(id) as BrowserKeyDbRow | undefined; return row && browserKeyRow(row); },
    keysOf: (user) => (keysOf.all(user) as unknown as BrowserKeyDbRow[]).map(browserKeyRow),
    putKey: (entry) => Number(insertKey.run(entry.id, entry.user, entry.jwk, entry.hardware ? 1 : 0, entry.name, entry.system, entry.createdAt, entry.verifiedAt).changes) > 0,
    verified: (id, at) => void verified.run(at, id),
    // A proof is written at most once a few seconds, so that a document's every request does not write.
    proved: (id, at) => void proved.run(at, id, at - 5_000),
    revokeKey: (id, by, at) => {
      const done = Number(revoke.run(at, by, id).changes) > 0;
      revokeApprovals.run(by, at, id);
      endFor.run(id);
      return done;
    },
    authenticators: (user) => (authenticators.all(user) as unknown as AuthenticatorDbRow[]).map(authenticatorRow),
    putAuthenticator: (entry) => void putAuthenticator.run(entry.id, entry.user, entry.publicKey, entry.algorithm, entry.signCount, entry.createdAt, entry.usedAt ?? null),
    useAuthenticator: (id, signCount, at) => void useAuthenticator.run(signCount, at, id),
    approvals: ({ key: keyId, user, workspace }) => {
      const clauses: string[] = [];
      const values: string[] = [];
      if (keyId) { clauses.push("key_id = ?"); values.push(keyId); }
      if (user) { clauses.push("user_id = ?"); values.push(user); }
      if (workspace) { clauses.push("workspace_id = ?"); values.push(workspace); }
      if (!clauses.length) return [];
      return (sql(`SELECT * FROM browser_approvals WHERE ${clauses.join(" AND ")} ORDER BY requested_at, id`).all(...values) as unknown as ApprovalDbRow[]).map(approvalRow);
    },
    putApproval: (entry) => void putApproval.run(entry.id, entry.workspace, entry.user, entry.key, entry.place.type, entry.place.id, entry.state, entry.requestedAt,
      entry.decidedBy ?? null, entry.decidedAt ?? null, entry.expiresAt ?? null),
    forgetPlace: (workspace, type, id, by, at) => void forgetPlace.run(by, at, workspace, type, id),
    claim: (id, kind, expiresAt, now, keyId) => Number(claim.run(id, kind, keyId ?? null, expiresAt, now).changes) > 0,
    find: (id, kind, now) => {
      const row = find.get(id, kind, now) as { key_id: string | null; expires_at: number } | undefined;
      return row && { ...(row.key_id ? { key: row.key_id } : {}), expiresAt: Number(row.expires_at) };
    },
    take: (id, kind, now) => {
      const row = take.get(id, kind, now) as { key_id: string | null } | undefined;
      return row && (row.key_id ? { key: row.key_id } : {});
    },
    endFor: (keyId) => void endFor.run(keyId),
    sweep: (now) => void sweep.run(now),
  });
}
