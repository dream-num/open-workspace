import type { RecordingRepository } from "@open-workspace/recording-server/repository";
import { inProgressSql, recordingColumns, recordingOf, recordingUpdated, recordingValues, type RecordingRow } from "../schema/recording.ts";
import { repositoryOf, withTransactionReads, type PostgresDatabase, type Queryable } from "./database.ts";

export function postgresRecordings(database: PostgresDatabase): RecordingRepository {
  const regular = recordings(database, []), guarded = recordings(database, ["access", "apps", "config", "drive", "identity", "organization", "region", "tasks", "transcription"]);
  return { ...regular, withSpeechChecks: work => guarded.atomically(store => withTransactionReads(database, () => work(store))) };
}

function recordings(database: PostgresDatabase, reads: string[]): RecordingRepository {
  const placeholders = recordingColumns.split(", ").map((_, index) => `$${index + 1}`).join(",");
  type On = Queryable;
  const one = async (on: On, sql: string, values: unknown[]) => {
    const row = (await on.query<RecordingRow>(sql, values)).rows[0];
    return row ? recordingOf(row) : undefined;
  };
  const many = async (on: On, sql: string, values: unknown[]) => (await on.query<RecordingRow>(sql, values)).rows.map(recordingOf);
  return repositoryOf<RecordingRepository>(database, {
    get(on, workspace, id) { return one(on, "SELECT * FROM recording_recordings WHERE workspace_id=$1 AND id=$2", [workspace, id]); },
    async add(on, recording, oncePerCall) {
      if (oncePerCall) {
        const prior = await one(on, "SELECT * FROM recording_recordings WHERE workspace_id=$1 AND call_id=$2 LIMIT 1", [recording.workspace, recording.call]);
        if (prior) return prior;
      }
      await on.query(`INSERT INTO recording_recordings (${recordingColumns}) VALUES (${placeholders}) ON CONFLICT DO NOTHING`, recordingValues(recording));
      return (await one(on, "SELECT * FROM recording_recordings WHERE workspace_id=$1 AND id=$2", [recording.workspace, recording.id]))
        ?? (await one(on, `SELECT * FROM recording_recordings WHERE workspace_id=$1 AND call_id=$2 AND ${inProgressSql}`, [recording.workspace, recording.call]))!;
    },
    async put(on, recording, expected) {
      const values = recordingValues(recording).slice(2);
      const set = recordingUpdated.map((column, index) => `${column}=$${index + 1}`).join(", ");
      const n = values.length;
      const clearWindows = recording.deletedAt === undefined ? "" : ", speech_windows='[]'";
      // A clash with the call's recording in progress is answered as a stale revision, inside a savepoint so that the
      // surrounding transaction goes on.
      await on.query("SAVEPOINT recording_put");
      try {
        const result = await on.query(`UPDATE recording_recordings SET ${set}${clearWindows} WHERE workspace_id=$${n + 1} AND id=$${n + 2} AND revision=$${n + 3}`,
          [...values, recording.workspace, recording.id, expected]);
        await on.query("RELEASE SAVEPOINT recording_put");
        return (result.rowCount ?? 0) === 1;
      } catch (error) {
        await on.query("ROLLBACK TO SAVEPOINT recording_put");
        if ((error as { code?: string }).code === "23505") return false;
        throw error;
      }
    },
    async publishSpeechWindows(on, workspace, id, revision, expected, next) {
      const result = await on.query("UPDATE recording_recordings SET speech_windows=$1 WHERE workspace_id=$2 AND id=$3 AND revision=$4 AND deleted_at IS NULL AND speech_windows=$5",
        [JSON.stringify(next), workspace, id, revision, JSON.stringify(expected)]);
      return result.rowCount === 1;
    },
    current(on, workspace, call) { return one(on, `SELECT * FROM recording_recordings WHERE workspace_id=$1 AND call_id=$2 AND ${inProgressSql}`, [workspace, call]); },
    async ofCalls(on, workspace, calls, limit) {
      if (!calls.length) return [];
      return many(on, `SELECT * FROM recording_recordings WHERE workspace_id=$1 AND call_id = ANY($2::text[]) AND deleted_at IS NULL
        ORDER BY requested_at DESC, id DESC LIMIT $3`, [workspace, calls, limit]);
    },
    async inStates(on, states, limit, after) {
      if (!states.length) return [];
      const cursor = after ? "AND (updated_at, workspace_id, id) > ($3, $4, $5)" : "";
      return many(on, `SELECT * FROM recording_recordings WHERE state = ANY($1::text[]) AND deleted_at IS NULL
        ${cursor} ORDER BY updated_at, workspace_id, id LIMIT $2`, [[...states], limit, ...(after ? [after.updatedAt, after.workspace, after.id] : [])]);
    },
    endedBefore(on, workspace, before, limit) {
      return many(on, "SELECT * FROM recording_recordings WHERE workspace_id=$1 AND ended_at < $2 AND deleted_at IS NULL ORDER BY ended_at LIMIT $3", [workspace, before, limit]);
    },
    async workspaces(on) {
      return (await on.query<{ workspace_id: string }>("SELECT DISTINCT workspace_id FROM recording_recordings WHERE deleted_at IS NULL")).rows.map((row) => row.workspace_id);
    },
    inWorkspace(on, workspace) {
      return many(on, "SELECT * FROM recording_recordings WHERE workspace_id=$1 AND deleted_at IS NULL", [workspace]);
    },
  }, { lock: "recording", reads, readJoins: ["get"] });
}
