import type { RecordingRepository } from "@open-workspace/recording-server/repository";
import { recordingColumns, recordingRow, recordingUpdate, recordingValues, type RecordingRow } from "../schema/recording.ts";
import { repositoryOf, type SqliteDatabase } from "./database.ts";

export function sqliteRecording(database: SqliteDatabase): RecordingRepository {
  const recording = database.prepare("SELECT * FROM recording_recordings WHERE workspace_id = ? AND id = ?");
  const recordingsOf = database.prepare("SELECT * FROM recording_recordings WHERE workspace_id = ? AND call_id = ? ORDER BY requested_at, id");
  const put = database.prepare(`INSERT INTO recording_recordings (${recordingColumns}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (id) DO UPDATE SET ${recordingUpdate}`);
  return repositoryOf<RecordingRepository>(database, {
    recording: (workspace, id) => { const row = recording.get(workspace, id) as RecordingRow | undefined; return row && recordingRow(row); },
    recordingsOf: (workspace, call) => (recordingsOf.all(workspace, call) as RecordingRow[]).map(recordingRow),
    putRecording: (entry) => void put.run(...recordingValues(entry)),
  });
}
