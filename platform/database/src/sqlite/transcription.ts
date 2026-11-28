import type { TranscriptRecord, TranscriptRepository } from "@open-workspace/transcription-server/repository";
import { repositoryOf, type SqliteDatabase } from "./database.ts";

export function sqliteTranscripts(database: SqliteDatabase) {
  const read = (sql: string, ...values: (string | number)[]) => {
    const row = database.prepare(sql).get(...values) as { body: string } | undefined;
    return row && JSON.parse(row.body) as TranscriptRecord;
  };
  return repositoryOf<TranscriptRepository>(database, {
    get(workspace, id) { return read("SELECT body FROM transcription_transcripts WHERE workspace_id=? AND id=?", workspace, id); },
    forSource(workspace, owner, recording, revision) {
      return read("SELECT body FROM transcription_transcripts WHERE workspace_id=? AND owner_id=? AND recording_id=? AND source_revision=?", workspace, owner, recording, revision);
    },
    add(record) {
      return database.prepare("INSERT INTO transcription_transcripts (workspace_id,id,owner_id,recording_id,source_revision,revision,body) VALUES (?,?,?,?,?,?,?) ON CONFLICT DO NOTHING")
        .run(record.workspace, record.id, record.owner, record.recordingRef.id, record.sourceRevision, record.revision, JSON.stringify(record)).changes === 1;
    },
    put(record, expected) {
      return database.prepare("UPDATE transcription_transcripts SET revision=?, body=? WHERE workspace_id=? AND id=? AND revision=?")
        .run(record.revision, JSON.stringify(record), record.workspace, record.id, expected).changes === 1;
    },
  }, { readJoins: ["get"] });
}
