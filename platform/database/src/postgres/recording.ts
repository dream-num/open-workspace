import type { RecordingRepository } from "@open-workspace/recording-server/repository";
import { recordingColumns, recordingRow, recordingUpdate, recordingValues, type RecordingRow } from "../schema/recording.ts";
import { repositoryOf, type PostgresDatabase } from "./database.ts";

export function postgresRecording(database: PostgresDatabase): RecordingRepository {
  return repositoryOf<RecordingRepository>(database, {
    recording: async (on, workspace, id) => { const row = (await on.query<RecordingRow>("SELECT * FROM recording_recordings WHERE workspace_id = $1 AND id = $2", [workspace, id])).rows[0]; return row && recordingRow(row); },
    recordingsOf: async (on, workspace, call) => (await on.query<RecordingRow>("SELECT * FROM recording_recordings WHERE workspace_id = $1 AND call_id = $2 ORDER BY requested_at, id", [workspace, call])).rows.map(recordingRow),
    async putRecording(on, entry) {
      await on.query(`INSERT INTO recording_recordings (${recordingColumns}) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13) ON CONFLICT (id) DO UPDATE SET ${recordingUpdate}`, recordingValues(entry));
    },
  });
}
