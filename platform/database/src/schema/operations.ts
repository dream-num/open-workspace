import type { RestoreReport } from "@open-workspace/core/operations";
import type { RestoreRepository } from "@open-workspace/server-core/operations/restore";
import type { Migration } from "./migration.ts";

/*
 * Restores of the deployment (EN3; ENT-043, ENT-044, decision 0045). A restore writes its report here before the server
 * starts on the restored data, and the server reads the last one to know whether it is held. The state and the time
 * are columns, what was applied and passed over is the report as JSON text. The rows name no organization: a restore
 * is the whole deployment's.
 */
const table = (big: string) => `
  CREATE TABLE operations_restores (
    id TEXT PRIMARY KEY,
    state TEXT NOT NULL,
    restored_at ${big} NOT NULL,
    report TEXT NOT NULL
  );
  CREATE INDEX operations_restores_at ON operations_restores (restored_at);
`;

export const operationsMigration: Migration = { id: 194, name: "restores", sqlite: table("INTEGER"), postgres: table("BIGINT") };
export const operationsTables = ["operations_restores"] as const;

export interface RestoreRow { id: string; state: string; restored_at: number | string; report: string }
export const restoreOf = (row: RestoreRow): RestoreReport => ({ ...JSON.parse(row.report) as RestoreReport, state: row.state as RestoreReport["state"] });
export const restoreValues = (report: RestoreReport) => [report.id, report.state, report.restoredAt, JSON.stringify(report)] as const;

/**
 * What a restore takes away from everyone (ENT-043): sessions, sign-ins under way, apps' codes and tokens, the
 * sessions of embedded editors, every browser's approval for protected files and every credential bound to a browser's
 * key with the nonces and proofs it was given (decision 0044). Apps keep their grants and ask for a token again; people
 * sign in again; a browser keeps its key and asks for approval again, with WebAuthn, and an approver approves it anew,
 * so that an approval revoked after the backup does not come back with it. `{now}` is the time of the restore.
 */
export const invalidations: readonly (readonly [string, string])[] = [
  ["sessions", "DELETE FROM sessions"],
  ["signInAttempts", "DELETE FROM sign_in_attempts"],
  ["appCodes", "DELETE FROM oauth_codes"],
  ["appTokens", "UPDATE oauth_tokens SET revoked_at = {now} WHERE revoked_at IS NULL"],
  ["embeddedSessions", "DELETE FROM embed_sessions"],
  ["browserApprovals", "UPDATE browser_approvals SET state = 'revoked', decided_by = 'restore', decided_at = {now} WHERE state IN ('pending', 'approved')"],
  ["browserCredentials", "DELETE FROM browser_once"],
];
/** A restore apart pauses every outside subscription, as a person pausing it would, so that a drill calls nothing outside. */
export const pauseSubscriptions = "UPDATE subscriptions SET state = 'paused', paused = 'asked', updated_at = {now} WHERE state = 'active' AND kind = 'subscription'";

/** The deployment's own operations on its database: its restores, and what a restore does to everyone at once. */
export interface OperationsStore {
  restores: RestoreRepository;
  /** Invalidates every session and token; answers how many of each. */
  invalidate(now: number): Promise<Record<string, number>>;
  /** Pauses every active outside subscription; answers how many. */
  pauseSubscriptions(now: number): Promise<number>;
}
