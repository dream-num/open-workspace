import type { RecordingRepository } from "@open-workspace/recording-server/repository";
import { inProgressSql, recordingColumns, recordingOf, recordingUpdated, recordingValues, type RecordingRow } from "../schema/recording.ts";
import { repositoryOf, withTransactionReads, type SqliteDatabase } from "./database.ts";

export function sqliteRecordings(database: SqliteDatabase): RecordingRepository {
  const placeholders = recordingColumns.split(", ").map(() => "?").join(",");
  const one = (sql: string, ...values: unknown[]) => {
    const row = database.prepare(sql).get(...values) as RecordingRow | undefined;
    return row ? recordingOf(row) : undefined;
  };
  const many = (sql: string, ...values: unknown[]) => (database.prepare(sql).all(...values) as unknown as RecordingRow[]).map(recordingOf);
  const regular = repositoryOf<RecordingRepository>(database, {
    get(workspace, id) { return one("SELECT * FROM recording_recordings WHERE workspace_id=? AND id=?", workspace, id); },
    add(recording, oncePerCall) {
      if (oncePerCall) {
        const prior = one("SELECT * FROM recording_recordings WHERE workspace_id=? AND call_id=? LIMIT 1", recording.workspace, recording.call);
        if (prior) return prior;
      }
      // A call's recording in progress is the partial unique index's: a second one is not added, and the first is answered.
      database.prepare(`INSERT INTO recording_recordings (${recordingColumns}) VALUES (${placeholders}) ON CONFLICT DO NOTHING`).run(...recordingValues(recording) as never[]);
      return one("SELECT * FROM recording_recordings WHERE workspace_id=? AND id=?", recording.workspace, recording.id)
        ?? one(`SELECT * FROM recording_recordings WHERE workspace_id=? AND call_id=? AND ${inProgressSql}`, recording.workspace, recording.call)!;
    },
    put(recording, expected) {
      const values = recordingValues(recording);
      const clearWindows = recording.deletedAt === undefined ? "" : ", speech_windows='[]'";
      try {
        const result = database.prepare(`UPDATE recording_recordings SET ${recordingUpdated.map((column) => `${column}=?`).join(", ")}${clearWindows} WHERE workspace_id=? AND id=? AND revision=?`)
          .run(...values.slice(2) as never[], recording.workspace, recording.id, expected);
        return Number(result.changes) === 1;
      } catch (error) {
        // Another recording of the call is in progress: this one may not be put back in progress beside it.
        if (String((error as Error).message).includes("UNIQUE")) return false;
        throw error;
      }
    },
    publishSpeechWindows(workspace, id, revision, expected, next) {
      const result = database.prepare("UPDATE recording_recordings SET speech_windows=? WHERE workspace_id=? AND id=? AND revision=? AND deleted_at IS NULL AND speech_windows=?")
        .run(JSON.stringify(next), workspace, id, revision, JSON.stringify(expected));
      return Number(result.changes) === 1;
    },
    current(workspace, call) { return one(`SELECT * FROM recording_recordings WHERE workspace_id=? AND call_id=? AND ${inProgressSql}`, workspace, call); },
    ofCalls(workspace, calls, limit) {
      if (!calls.length) return [];
      return many(`SELECT * FROM recording_recordings WHERE workspace_id=? AND call_id IN (${calls.map(() => "?").join(",")}) AND deleted_at IS NULL
        ORDER BY requested_at DESC, id DESC LIMIT ?`, workspace, ...calls, limit);
    },
    inStates(states, limit, after) {
      if (!states.length) return [];
      const cursor = after ? "AND (updated_at, workspace_id, id) > (?, ?, ?)" : "";
      return many(`SELECT * FROM recording_recordings WHERE state IN (${states.map(() => "?").join(",")}) AND deleted_at IS NULL
        ${cursor} ORDER BY updated_at, workspace_id, id LIMIT ?`, ...states, ...(after ? [after.updatedAt, after.workspace, after.id] : []), limit);
    },
    endedBefore(workspace, before, limit) {
      return many("SELECT * FROM recording_recordings WHERE workspace_id=? AND ended_at < ? AND deleted_at IS NULL ORDER BY ended_at LIMIT ?", workspace, before, limit);
    },
    workspaces() {
      return (database.prepare("SELECT DISTINCT workspace_id FROM recording_recordings WHERE deleted_at IS NULL").all() as { workspace_id: string }[]).map((row) => row.workspace_id);
    },
    inWorkspace(workspace) {
      return many("SELECT * FROM recording_recordings WHERE workspace_id=? AND deleted_at IS NULL", workspace);
    },
  }, { readJoins: ["get"] });
  return { ...regular, withSpeechChecks: work => regular.atomically(store => withTransactionReads(database, () => work(store))) };
}
