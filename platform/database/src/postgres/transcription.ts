import type { TranscriptRecord, TranscriptRepository } from "@open-workspace/transcription-server/repository";
import { repositoryOf, type PostgresDatabase, type Queryable } from "./database.ts";

export function postgresTranscripts(database: PostgresDatabase) {
  const read = async (on: Queryable, sql: string, values: (string | number)[]) => {
    const row = (await on.query<{ body: string }>(sql, values)).rows[0];
    return row && JSON.parse(row.body) as TranscriptRecord;
  };
  return repositoryOf<TranscriptRepository>(database, {
    get(on, workspace, id) { return read(on, "SELECT body FROM transcription_transcripts WHERE workspace_id=$1 AND id=$2", [workspace, id]); },
    forSource(on, workspace, owner, recording, revision) {
      return read(on, "SELECT body FROM transcription_transcripts WHERE workspace_id=$1 AND owner_id=$2 AND recording_id=$3 AND source_revision=$4", [workspace, owner, recording, revision]);
    },
    async add(on, record) {
      return (await on.query("INSERT INTO transcription_transcripts (workspace_id,id,owner_id,recording_id,source_revision,revision,body) VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT DO NOTHING",
        [record.workspace, record.id, record.owner, record.recordingRef.id, record.sourceRevision, record.revision, JSON.stringify(record)])).rowCount === 1;
    },
    async put(on, record, expected) {
      return (await on.query("UPDATE transcription_transcripts SET revision=$1, body=$2 WHERE workspace_id=$3 AND id=$4 AND revision=$5",
        [record.revision, JSON.stringify(record), record.workspace, record.id, expected])).rowCount === 1;
    },
  }, { lock: "transcription", readJoins: ["get"] });
}
