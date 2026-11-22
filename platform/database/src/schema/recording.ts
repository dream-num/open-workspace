import type { RecordingRecord } from "@open-workspace/recording-server/repository";
import type { Migration } from "./migration.ts";

/*
 * The recording module's table (modules/recording, R1): each recording of a call with its state and who may reach it,
 * its owner and grants kept as JSON text in both databases. The tracks, segments and manifest come with R5.
 */

const tables = (big: string) => `
  CREATE TABLE recording_recordings (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL REFERENCES workspaces (id),
    call_id TEXT NOT NULL,
    mode TEXT NOT NULL,
    state TEXT NOT NULL,
    started_by TEXT NOT NULL,
    access TEXT NOT NULL,
    operation_id TEXT,
    requested_at ${big} NOT NULL,
    started_at ${big},
    stopped_at ${big},
    reason TEXT,
    revision INTEGER NOT NULL
  );
  CREATE INDEX recording_recordings_call ON recording_recordings (workspace_id, call_id, requested_at);
`;

export const recordingMigrations: Migration[] = [{ id: 122, name: "recordings of calls and who may reach them", sqlite: tables("INTEGER"), postgres: tables("BIGINT") }];
export const recordingTables = ["recording_recordings"] as const;

export interface RecordingRow {
  id: string; workspace_id: string; call_id: string; mode: string; state: string; started_by: string; access: string; operation_id: string | null;
  requested_at: number | string; started_at: number | string | null; stopped_at: number | string | null; reason: string | null; revision: number;
}
export const recordingColumns = "id, workspace_id, call_id, mode, state, started_by, access, operation_id, requested_at, started_at, stopped_at, reason, revision";
export const recordingUpdate = "mode = excluded.mode, state = excluded.state, access = excluded.access, operation_id = excluded.operation_id, started_at = excluded.started_at, stopped_at = excluded.stopped_at, reason = excluded.reason, revision = excluded.revision";
export const recordingValues = (entry: RecordingRecord) => [
  entry.id, entry.workspace, entry.call, entry.mode, entry.state, entry.startedBy, JSON.stringify(entry.access), entry.operationId ?? null, entry.requestedAt,
  entry.startedAt ?? null, entry.stoppedAt ?? null, entry.reason ?? null, entry.revision,
];
export const recordingRow = (row: RecordingRow): RecordingRecord => ({
  id: row.id, workspace: row.workspace_id, call: row.call_id, mode: row.mode as RecordingRecord["mode"], state: row.state as RecordingRecord["state"], startedBy: row.started_by,
  access: JSON.parse(row.access) as RecordingRecord["access"], ...(row.operation_id !== null ? { operationId: row.operation_id } : {}), requestedAt: Number(row.requested_at),
  ...(row.started_at !== null ? { startedAt: Number(row.started_at) } : {}), ...(row.stopped_at !== null ? { stoppedAt: Number(row.stopped_at) } : {}),
  ...(row.reason !== null ? { reason: row.reason } : {}), revision: Number(row.revision),
});
