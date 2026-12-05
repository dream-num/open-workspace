import type { RecordingRecord } from "@open-workspace/recording-server/repository";
import type { Migration } from "./migration.ts";

/*
 * Recordings of calls (R5; RTC-037 to RTC-042). One row per recording, with its tracks, marks, delivered objects and
 * gaps as JSON beside its state: the manifest lives here and nowhere else (requirements, section 2). A call has at
 * most one recording in progress, which the partial unique index holds against two processes starting at once
 * (RAT-19). A deleted recording keeps its row, with no objects, so that a retried task finds it gone.
 */
const table = (time: string) => `
  CREATE TABLE recording_recordings (
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    id TEXT NOT NULL,
    call_id TEXT NOT NULL,
    origin_type TEXT NOT NULL,
    origin_id TEXT NOT NULL,
    title TEXT,
    mode TEXT NOT NULL,
    state TEXT NOT NULL,
    started_by TEXT NOT NULL,
    started_by_name TEXT NOT NULL,
    operation_id TEXT NOT NULL,
    requested_at ${time} NOT NULL,
    started_at ${time},
    stopped_at ${time},
    ended_at ${time},
    duration_ms ${time},
    reason TEXT,
    revision INTEGER NOT NULL,
    updated_at ${time} NOT NULL,
    recorder_boot TEXT,
    tracks TEXT NOT NULL,
    marks TEXT NOT NULL,
    objects TEXT NOT NULL,
    gaps TEXT NOT NULL,
    task_id TEXT,
    transcription TEXT,
    deleted_at ${time},
    PRIMARY KEY (workspace_id, id)
  );
  CREATE UNIQUE INDEX recording_recordings_in_progress ON recording_recordings (workspace_id, call_id) WHERE state IN ('requested', 'starting', 'recording');
  CREATE INDEX recording_recordings_call ON recording_recordings (workspace_id, call_id, requested_at);
  CREATE INDEX recording_recordings_state ON recording_recordings (state, updated_at);
`;
export const recordingMigration: Migration = { id: 220, name: "recordings of calls", sqlite: table("INTEGER"), postgres: table("BIGINT") };
/**
 * Where a recording was filed in Drive (R5, migration 222), as JSON: its file, folder and owner, and whom it was shared
 * with. Rows from before have none, and keep the recording module's own access.
 */
const filed = "ALTER TABLE recording_recordings ADD COLUMN drive TEXT;";
export const recordingDriveMigration: Migration = { id: 222, name: "recordings filed in Drive", sqlite: filed, postgres: filed };
const originZone = "ALTER TABLE recording_recordings ADD COLUMN origin_time_zone TEXT;";
export const recordingZoneMigration: Migration = { id: 292, name: "business time zone at recording admission", sqlite: originZone, postgres: originZone };
const speechWindows = "ALTER TABLE recording_recordings ADD COLUMN speech_windows TEXT NOT NULL DEFAULT '[]';";
export const recordingSpeechMigration: Migration = { id: 320, name: "private historical microphone windows", sqlite: speechWindows, postgres: speechWindows };
export const recordingTables = ["recording_recordings"] as const;

export interface RecordingRow {
  workspace_id: string; id: string; call_id: string; origin_type: string; origin_id: string; title: string | null; mode: string; state: string;
  started_by: string; started_by_name: string; operation_id: string; requested_at: number | string; started_at: number | string | null;
  stopped_at: number | string | null; ended_at: number | string | null; duration_ms: number | string | null; reason: string | null; revision: number | string;
  updated_at: number | string; recorder_boot: string | null; tracks: string; marks: string; objects: string; gaps: string; task_id: string | null;
  speech_windows: string; transcription: string | null; deleted_at: number | string | null; drive: string | null; origin_time_zone: string | null; started_by_agent: string | null; quality?: string | null;
}
const optional = <T>(value: T | null, as: (value: T) => unknown) => value === null || value === undefined ? undefined : as(value);
export function recordingOf(row: RecordingRow): RecordingRecord {
  const record = {
    workspace: row.workspace_id, id: row.id, call: row.call_id, origin: { type: row.origin_type, id: row.origin_id }, title: optional(row.title, String),
    mode: row.mode, state: row.state, startedBy: { id: row.started_by, name: row.started_by_name }, operationId: row.operation_id,
    requestedAt: Number(row.requested_at), startedAt: optional(row.started_at, Number), stoppedAt: optional(row.stopped_at, Number), endedAt: optional(row.ended_at, Number),
    durationMs: optional(row.duration_ms, Number), reason: optional(row.reason, String), revision: Number(row.revision), updatedAt: Number(row.updated_at),
    recorderBoot: optional(row.recorder_boot, String), tracks: JSON.parse(row.tracks), marks: JSON.parse(row.marks), objects: [...JSON.parse(row.objects), ...JSON.parse(row.speech_windows)], gaps: JSON.parse(row.gaps),
    task: optional(row.task_id, String), transcription: optional(row.transcription, String), deletedAt: optional(row.deleted_at, Number),
    originTimeZone: optional(row.origin_time_zone, String), drive: optional(row.drive, (text) => JSON.parse(text)),
    startedByAgent: optional(row.started_by_agent, (text) => JSON.parse(text)),
    quality: optional(row.quality ?? null, String),
  } as Record<string, unknown>;
  for (const key of Object.keys(record)) if (record[key] === undefined) delete record[key];
  return record as unknown as RecordingRecord;
}
export const recordingColumns = "workspace_id, id, call_id, origin_type, origin_id, title, mode, state, started_by, started_by_name, operation_id, requested_at, started_at, stopped_at, ended_at, duration_ms, reason, revision, updated_at, recorder_boot, tracks, marks, objects, gaps, task_id, transcription, deleted_at, drive, origin_time_zone, started_by_agent, quality";
export const recordingValues = (r: RecordingRecord) => [r.workspace, r.id, r.call, r.origin.type, r.origin.id, r.title ?? null, r.mode, r.state, r.startedBy.id, r.startedBy.name,
  r.operationId, r.requestedAt, r.startedAt ?? null, r.stoppedAt ?? null, r.endedAt ?? null, r.durationMs ?? null, r.reason ?? null, r.revision, r.updatedAt,
  r.recorderBoot ?? null, JSON.stringify(r.tracks), JSON.stringify(r.marks), JSON.stringify(r.objects.filter(o => !o.speech?.historical)), JSON.stringify(r.gaps), r.task ?? null, r.transcription ?? null, r.deletedAt ?? null, r.drive ? JSON.stringify(r.drive) : null, r.originTimeZone ?? null, r.startedByAgent ? JSON.stringify(r.startedByAgent) : null, r.quality ?? "standard"];
/** The columns a change replaces: every one but the keys. */
export const recordingUpdated = recordingColumns.split(", ").slice(2);
export const inProgressSql = "state IN ('requested', 'starting', 'recording')";
