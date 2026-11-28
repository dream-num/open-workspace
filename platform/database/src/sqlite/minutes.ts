import type { MeetingSummaryRecord, MeetingSummaryRepository } from "@open-workspace/minutes-server/repository";
import { repositoryOf, type SqliteDatabase } from "./database.ts";

export function sqliteMeetingSummaries(database: SqliteDatabase) {
  const read = (sql: string, ...values: (string | number)[]) => {
    const row = database.prepare(sql).get(...values) as { body: string } | undefined;
    return row && JSON.parse(row.body) as MeetingSummaryRecord;
  };
  return repositoryOf<MeetingSummaryRepository>(database, {
    get(workspace, id) { return read("SELECT body FROM minutes_summaries WHERE workspace_id=? AND id=?", workspace, id); },
    forSource(workspace, owner, transcript, revision) {
      return read("SELECT body FROM minutes_summaries WHERE workspace_id=? AND owner_id=? AND transcript_id=? AND source_revision=?", workspace, owner, transcript, revision);
    },
    add(record) {
      return database.prepare("INSERT INTO minutes_summaries (workspace_id,id,owner_id,transcript_id,source_revision,revision,body) VALUES (?,?,?,?,?,?,?) ON CONFLICT DO NOTHING")
        .run(record.workspace, record.id, record.owner, record.transcriptRef.id, record.sourceRevision, record.revision, JSON.stringify(record)).changes === 1;
    },
    put(record, expected) {
      return database.prepare("UPDATE minutes_summaries SET revision=?, body=? WHERE workspace_id=? AND id=? AND revision=?")
        .run(record.revision, JSON.stringify(record), record.workspace, record.id, expected).changes === 1;
    },
  });
}
