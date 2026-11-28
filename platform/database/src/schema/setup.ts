import type { StoredSetupStep } from "@open-workspace/server-core/setup";
import type { Migration } from "./migration.ts";

/*
 * The states of each organization's steps of the first set-up (FR1), kept by the admin module. A step without a row is
 * to do; a module's own data may say it is done whatever its row says, except dismissed (platform/server-core setup.ts).
 */
const table = (time: string) => `
  CREATE TABLE setup_steps (
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    step TEXT NOT NULL,
    state TEXT NOT NULL,
    changed_at ${time} NOT NULL,
    changed_by TEXT NOT NULL,
    changed_by_name TEXT NOT NULL,
    PRIMARY KEY (workspace_id, step)
  );
`;
export const setupMigration: Migration = { id: 280, name: "the states of the first set-up's steps", sqlite: table("INTEGER"), postgres: table("BIGINT") };
export const setupTables = ["setup_steps"] as const;

export interface SetupRow { workspace_id: string; step: string; state: string; changed_at: number | string; changed_by: string; changed_by_name: string }
export const setupStepOf = (row: SetupRow): StoredSetupStep => ({
  workspace: row.workspace_id, step: row.step, state: row.state as StoredSetupStep["state"], changedAt: Number(row.changed_at),
  changedBy: { id: row.changed_by, name: row.changed_by_name },
});
export const putSetupStep = `INSERT INTO setup_steps (workspace_id, step, state, changed_at, changed_by, changed_by_name) VALUES (?, ?, ?, ?, ?, ?)
  ON CONFLICT (workspace_id, step) DO UPDATE SET state = excluded.state, changed_at = excluded.changed_at, changed_by = excluded.changed_by, changed_by_name = excluded.changed_by_name`;
export const setupValues = (entry: StoredSetupStep) => [entry.workspace, entry.step, entry.state, entry.changedAt, entry.changedBy.id, entry.changedBy.name];
