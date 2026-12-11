import type { PreviousPassage, TranscriptRecord, TranscriptRepository, TranscriptStore } from "@open-workspace/transcription-server/repository";
import { repositoryOf, withTransactionReads, type SqliteDatabase } from "./database.ts";

export function sqliteTranscripts(database: SqliteDatabase): TranscriptRepository {
  const read = (sql: string, ...values: (string | number)[]) => {
    const row = database.prepare(sql).get(...values) as { body: string } | undefined;
    return row && JSON.parse(row.body) as TranscriptRecord;
  };
  const store = repositoryOf<TranscriptStore>(database, {
    listForIndex(workspace, after, limit) {
      const rows = database.prepare("SELECT id FROM transcription_transcripts WHERE workspace_id=? AND id>? ORDER BY id LIMIT ?").all(workspace, after, limit) as { id: string }[];
      return rows.map(row => row.id);
    },
    ownedIds(workspace, owner) {
      const rows = database.prepare("SELECT id FROM transcription_transcripts WHERE workspace_id=? AND owner_id=? ORDER BY id").all(workspace, owner) as { id: string }[];
      return rows.map(row => row.id);
    },
    get(workspace, id) { return read("SELECT body FROM transcription_transcripts WHERE workspace_id=? AND id=?", workspace, id); },
    forSource(workspace, owner, recording, revision) {
      return read("SELECT body FROM transcription_transcripts WHERE workspace_id=? AND owner_id=? AND recording_id=? AND source_revision=?", workspace, owner, recording, revision);
    },
    forLive(workspace, call, delegation) {
      return read("SELECT body FROM transcription_transcripts WHERE workspace_id=? AND source='live' AND call_id=? AND delegation_id=?", workspace, call, delegation);
    },
    forCall(workspace, call) {
      const rows = database.prepare("SELECT body FROM transcription_transcripts WHERE workspace_id=? AND source='live' AND call_id=? ORDER BY revision DESC, id").all(workspace, call) as { body: string }[];
      return rows.map(row => JSON.parse(row.body) as TranscriptRecord);
    },
    add(record) {
      const source = record.source ?? (record.liveSource ? "live" : "recording");
      const recording = record.recordingRef?.id ?? null;
      const call = record.liveSource?.call ?? record.call ?? null;
      const delegation = record.liveSource?.delegation ?? null;
      return database.prepare("INSERT INTO transcription_transcripts (workspace_id,id,owner_id,source,recording_id,call_id,delegation_id,source_revision,revision,body) VALUES (?,?,?,?,?,?,?,?,?,?) ON CONFLICT DO NOTHING")
        .run(record.workspace, record.id, record.owner, source, recording, call, delegation, record.sourceRevision, record.revision, JSON.stringify(record)).changes === 1;
    },
    put(record, expected) {
      return database.prepare("UPDATE transcription_transcripts SET revision=?, body=? WHERE workspace_id=? AND id=? AND revision=?")
        .run(record.revision, JSON.stringify(record), record.workspace, record.id, expected).changes === 1;
    },
    remember(workspace, id, revision, previous) {
      database.prepare("INSERT INTO transcription_corrections (workspace_id,transcript_id,revision,previous) VALUES (?,?,?,?)").run(workspace, id, revision, JSON.stringify(previous));
    },
    changesAfter(workspace, id, revision, latest) {
      const rows = database.prepare("SELECT revision,previous FROM transcription_corrections WHERE workspace_id=? AND transcript_id=? AND revision>? AND revision<=? ORDER BY revision DESC").all(workspace, id, revision, latest) as { revision: number; previous: string }[];
      return rows.map(row => ({ revision: row.revision, previous: JSON.parse(row.previous) as PreviousPassage }));
    },
  }, { readJoins: ["get", "changesAfter"] });
  return { ...store, editAtomically: work => store.atomically(inside => withTransactionReads(database, () => work(inside))) };
}
