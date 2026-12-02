import type { MeetingSummaryRecord, MeetingSummaryRepository, MeetingSummaryStore } from "@open-workspace/minutes-server/repository";
import { repositoryOf, withTransactionReads, type SqliteDatabase } from "./database.ts";

export function sqliteMeetingSummaries(database: SqliteDatabase): MeetingSummaryRepository {
  const read = (sql: string, ...values: (string | number)[]) => {
    const row = database.prepare(sql).get(...values) as { body: string } | undefined;
    return row && JSON.parse(row.body) as MeetingSummaryRecord;
  };
  const store = repositoryOf<MeetingSummaryStore>(database, {
    get(workspace, id) { return read("SELECT body FROM minutes_summaries WHERE workspace_id=? AND id=?", workspace, id); },
    listForIndex(workspace, after, limit, transcript, call) {
      const filter = (transcript ? " AND transcript_id=?" : "") + (call ? " AND json_extract(body,'$.call')=?" : "");
      const rows = database.prepare("SELECT id FROM minutes_summaries WHERE workspace_id=? AND id>? AND json_extract(body,'$.state')='ready'" + filter + " ORDER BY id LIMIT ?")
        .all(workspace, after ?? "", ...(transcript ? [transcript] : []), ...(call ? [call] : []), limit) as { id: string }[];
      return rows.map(row => row.id);
    },
    forSource(workspace, owner, transcript, revision) {
      return read("SELECT body FROM minutes_summaries WHERE workspace_id=? AND owner_id=? AND transcript_id=? AND source_revision=?", workspace, owner, transcript, revision);
    },
    previousSource(workspace, owner, transcript, revision) {
      return read("SELECT body FROM minutes_summaries WHERE workspace_id=? AND owner_id=? AND transcript_id=? AND source_revision<? AND json_extract(body,'$.state')='ready' ORDER BY source_revision DESC LIMIT 1", workspace, owner, transcript, revision);
    },
    add(record) {
      return database.prepare("INSERT INTO minutes_summaries (workspace_id,id,owner_id,transcript_id,source_revision,revision,body) VALUES (?,?,?,?,?,?,?) ON CONFLICT DO NOTHING")
        .run(record.workspace, record.id, record.owner, record.transcriptRef.id, record.sourceRevision, record.revision, JSON.stringify(record)).changes === 1;
    },
    put(record, expected) {
      return database.prepare("UPDATE minutes_summaries SET revision=?, body=? WHERE workspace_id=? AND id=? AND revision=?")
        .run(record.revision, JSON.stringify(record), record.workspace, record.id, expected).changes === 1;
    },
  }, { readJoins: ["get"] });
  return { ...store, editAtomically: work => store.atomically(inside => withTransactionReads(database, () => work(inside))) };
}
