import type { MeetingSummaryRecord, MeetingSummaryRepository, MeetingSummaryStore } from "@open-workspace/minutes-server/repository";
import { repositoryOf, withTransactionReads, type PostgresDatabase, type Queryable } from "./database.ts";

export function postgresMeetingSummaries(database: PostgresDatabase): MeetingSummaryRepository {
  const store = summaries(database, []), guarded = summaries(database, ["access", "config", "drive", "identity", "organization", "recording", "transcription"]);
  return { ...store, editAtomically: work => guarded.atomically(inside => withTransactionReads(database, () => work(inside))) };
}

function summaries(database: PostgresDatabase, reads: string[]) {
  const read = async (on: Queryable, sql: string, values: (string | number)[]) => {
    const row = (await on.query<{ body: string }>(sql, values)).rows[0];
    return row && JSON.parse(row.body) as MeetingSummaryRecord;
  };
  return repositoryOf<MeetingSummaryStore>(database, {
    get(on, workspace, id) { return read(on, "SELECT body FROM minutes_summaries WHERE workspace_id=$1 AND id=$2", [workspace, id]); },
    forSource(on, workspace, owner, transcript, revision) {
      return read(on, "SELECT body FROM minutes_summaries WHERE workspace_id=$1 AND owner_id=$2 AND transcript_id=$3 AND source_revision=$4", [workspace, owner, transcript, revision]);
    },
    previousSource(on, workspace, owner, transcript, revision) {
      return read(on, "SELECT body FROM minutes_summaries WHERE workspace_id=$1 AND owner_id=$2 AND transcript_id=$3 AND source_revision<$4 AND body::jsonb->>'state'='ready' ORDER BY source_revision DESC LIMIT 1", [workspace, owner, transcript, revision]);
    },
    async add(on, record) {
      return (await on.query("INSERT INTO minutes_summaries (workspace_id,id,owner_id,transcript_id,source_revision,revision,body) VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT DO NOTHING",
        [record.workspace, record.id, record.owner, record.transcriptRef.id, record.sourceRevision, record.revision, JSON.stringify(record)])).rowCount === 1;
    },
    async put(on, record, expected) {
      return (await on.query("UPDATE minutes_summaries SET revision=$1, body=$2 WHERE workspace_id=$3 AND id=$4 AND revision=$5",
        [record.revision, JSON.stringify(record), record.workspace, record.id, expected])).rowCount === 1;
    },
  }, { lock: "minutes", reads, readJoins: ["get"] });
}
