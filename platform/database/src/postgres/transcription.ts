import type { PreviousPassage, TranscriptRecord, TranscriptRepository, TranscriptStore } from "@open-workspace/transcription-server/repository";
import { repositoryOf, withTransactionReads, type PostgresDatabase, type Queryable } from "./database.ts";

export function postgresTranscripts(database: PostgresDatabase): TranscriptRepository {
  const store = transcripts(database, []), guarded = transcripts(database, ["access", "config", "drive", "identity", "organization", "recording"]);
  return { ...store, editAtomically: work => guarded.atomically(inside => withTransactionReads(database, () => work(inside))) };
}

function transcripts(database: PostgresDatabase, reads: string[]) {
  const read = async (on: Queryable, sql: string, values: (string | number)[]) => {
    const row = (await on.query<{ body: string }>(sql, values)).rows[0];
    return row && JSON.parse(row.body) as TranscriptRecord;
  };
  return repositoryOf<TranscriptStore>(database, {
    async listForIndex(on, workspace, after, limit) {
      const { rows } = await on.query<{ id: string }>("SELECT id FROM transcription_transcripts WHERE workspace_id=$1 AND id>$2 ORDER BY id LIMIT $3", [workspace, after, limit]);
      return rows.map(row => row.id);
    },
    async ownedIds(on, workspace, owner) {
      const { rows } = await on.query<{ id: string }>("SELECT id FROM transcription_transcripts WHERE workspace_id=$1 AND owner_id=$2 ORDER BY id", [workspace, owner]);
      return rows.map(row => row.id);
    },
    get(on, workspace, id) { return read(on, "SELECT body FROM transcription_transcripts WHERE workspace_id=$1 AND id=$2", [workspace, id]); },
    forSource(on, workspace, owner, recording, revision) {
      return read(on, "SELECT body FROM transcription_transcripts WHERE workspace_id=$1 AND owner_id=$2 AND recording_id=$3 AND source_revision=$4", [workspace, owner, recording, revision]);
    },
    forLive(on, workspace, call, delegation) {
      return read(on, "SELECT body FROM transcription_transcripts WHERE workspace_id=$1 AND source='live' AND call_id=$2 AND delegation_id=$3", [workspace, call, delegation]);
    },
    async forCall(on, workspace, call) {
      const { rows } = await on.query<{ body: string }>("SELECT body FROM transcription_transcripts WHERE workspace_id=$1 AND source='live' AND call_id=$2 ORDER BY revision DESC, id", [workspace, call]);
      return rows.map(row => JSON.parse(row.body) as TranscriptRecord);
    },
    async add(on, record) {
      const source = record.source ?? (record.liveSource ? "live" : "recording");
      const recording = record.recordingRef?.id ?? null;
      const call = record.liveSource?.call ?? record.call ?? null;
      const delegation = record.liveSource?.delegation ?? null;
      return (await on.query("INSERT INTO transcription_transcripts (workspace_id,id,owner_id,source,recording_id,call_id,delegation_id,source_revision,revision,body) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) ON CONFLICT DO NOTHING",
        [record.workspace, record.id, record.owner, source, recording, call, delegation, record.sourceRevision, record.revision, JSON.stringify(record)])).rowCount === 1;
    },
    async put(on, record, expected) {
      return (await on.query("UPDATE transcription_transcripts SET revision=$1, body=$2 WHERE workspace_id=$3 AND id=$4 AND revision=$5",
        [record.revision, JSON.stringify(record), record.workspace, record.id, expected])).rowCount === 1;
    },
    async remember(on, workspace, id, revision, previous) {
      await on.query("INSERT INTO transcription_corrections (workspace_id,transcript_id,revision,previous) VALUES ($1,$2,$3,$4)", [workspace, id, revision, JSON.stringify(previous)]);
    },
    async changesAfter(on, workspace, id, revision, latest) {
      const { rows } = await on.query<{ revision: number; previous: string }>("SELECT revision,previous FROM transcription_corrections WHERE workspace_id=$1 AND transcript_id=$2 AND revision>$3 AND revision<=$4 ORDER BY revision DESC", [workspace, id, revision, latest]);
      return rows.map(row => ({ revision: row.revision, previous: JSON.parse(row.previous) as PreviousPassage }));
    },
  }, { lock: "transcription", reads, readJoins: ["get", "changesAfter"] });
}
