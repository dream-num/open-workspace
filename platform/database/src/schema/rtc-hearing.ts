import type { CaptionPreferenceRecord, CaptionReaderRecord, CaptionRecord, CaptionTranslationRecord, ListeningRecord, VoiceUtteranceRecord } from "@open-workspace/rtc-server/repository";
import type { Migration } from "./migration.ts";

/*
 * A call's hearing (MA2; docs/design/agent-host.md, section 7): who reads captions and which agents hear the room
 * (332), and the final captions while the call runs (333). Audio has no table: it is kept nowhere. Every row goes
 * when the call ends, with the call's rows besides.
 */
const hearers = (big: string) => `
  CREATE TABLE rtc_caption_readers (
    workspace_id TEXT NOT NULL,
    call_id TEXT NOT NULL,
    participant_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    since ${big} NOT NULL,
    PRIMARY KEY (workspace_id, call_id, participant_id),
    FOREIGN KEY (workspace_id, call_id) REFERENCES rtc_calls (workspace_id, id) ON DELETE CASCADE
  );
  CREATE TABLE rtc_listening (
    workspace_id TEXT NOT NULL,
    call_id TEXT NOT NULL,
    participant_id TEXT NOT NULL,
    delegation_id TEXT NOT NULL,
    turned_on_by TEXT NOT NULL,
    since ${big} NOT NULL,
    notes INTEGER NOT NULL,
    PRIMARY KEY (workspace_id, call_id, participant_id),
    FOREIGN KEY (workspace_id, call_id) REFERENCES rtc_calls (workspace_id, id) ON DELETE CASCADE
  );
`;
const captions = (big: string) => `
  CREATE TABLE rtc_captions (
    workspace_id TEXT NOT NULL,
    call_id TEXT NOT NULL,
    position ${big} NOT NULL,
    id TEXT NOT NULL,
    participant_id TEXT NOT NULL,
    by_agent INTEGER NOT NULL,
    text TEXT NOT NULL,
    language TEXT,
    start_at ${big} NOT NULL,
    end_at ${big},
    PRIMARY KEY (workspace_id, call_id, position),
    UNIQUE (workspace_id, call_id, id),
    FOREIGN KEY (workspace_id, call_id) REFERENCES rtc_calls (workspace_id, id) ON DELETE CASCADE
  );
`;

const utterances = (big: string) => `
  CREATE TABLE rtc_voice_utterances (
    workspace_id TEXT NOT NULL,
    call_id TEXT NOT NULL,
    id TEXT NOT NULL,
    delegation_id TEXT NOT NULL,
    participant_id TEXT NOT NULL,
    text TEXT,
    language TEXT,
    format TEXT NOT NULL,
    sample_rate INTEGER,
    audio_base64 TEXT,
    interrupt INTEGER NOT NULL,
    state TEXT NOT NULL,
    interrupted TEXT,
    played_ms INTEGER NOT NULL,
    created_at ${big} NOT NULL,
    updated_at ${big} NOT NULL,
    PRIMARY KEY (workspace_id, call_id, id),
    FOREIGN KEY (workspace_id, call_id) REFERENCES rtc_calls (workspace_id, id) ON DELETE CASCADE
  );
  CREATE INDEX idx_rtc_voice_utterances_queued ON rtc_voice_utterances (workspace_id, call_id, state, created_at);
`;

const liveTranslation = (big: string) => `
  CREATE TABLE rtc_caption_preferences (
    workspace_id TEXT NOT NULL,
    call_id TEXT NOT NULL,
    participant_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    language TEXT,
    interpretation INTEGER NOT NULL DEFAULT 0,
    updated_at ${big} NOT NULL,
    PRIMARY KEY (workspace_id, call_id, participant_id),
    FOREIGN KEY (workspace_id, call_id) REFERENCES rtc_calls (workspace_id, id) ON DELETE CASCADE
  );
  CREATE TABLE rtc_caption_translations (
    workspace_id TEXT NOT NULL,
    call_id TEXT NOT NULL,
    caption_id TEXT NOT NULL,
    target_language TEXT NOT NULL,
    source_language TEXT,
    text TEXT NOT NULL,
    created_at ${big} NOT NULL,
    PRIMARY KEY (workspace_id, call_id, caption_id, target_language),
    FOREIGN KEY (workspace_id, call_id) REFERENCES rtc_calls (workspace_id, id) ON DELETE CASCADE
  );
`;

export const rtcHearingMigrations: Migration[] = [
  { id: 332, name: "who reads a call's captions and which agents hear it", sqlite: hearers("INTEGER"), postgres: hearers("BIGINT") },
  { id: 333, name: "a call's final captions while it runs", sqlite: captions("INTEGER"), postgres: captions("BIGINT") },
  { id: 334, name: "utterances handed to a call's voice holder", sqlite: utterances("INTEGER"), postgres: utterances("BIGINT") },
  { id: 400, name: "per-listener live caption translation preferences and per-call translation cache", sqlite: liveTranslation("INTEGER"), postgres: liveTranslation("BIGINT") },
];
export const rtcHearingTables = ["rtc_caption_readers", "rtc_caption_preferences", "rtc_caption_translations", "rtc_listening", "rtc_captions", "rtc_voice_utterances"] as const;

const number = (value: number | string | null) => value === null ? undefined : Number(value);

export interface CaptionReaderRow { workspace_id: string; call_id: string; participant_id: string; user_id: string; since: number | string }
export const captionReaderColumns = "workspace_id, call_id, participant_id, user_id, since";
export const captionReaderValues = (entry: CaptionReaderRecord) => [entry.workspace, entry.call, entry.participant, entry.user, entry.since];
export const captionReaderRow = (row: CaptionReaderRow): CaptionReaderRecord =>
  ({ workspace: row.workspace_id, call: row.call_id, participant: row.participant_id, user: row.user_id, since: Number(row.since) });

export interface ListeningRow { workspace_id: string; call_id: string; participant_id: string; delegation_id: string; turned_on_by: string; since: number | string; notes: number }
export const listeningColumns = "workspace_id, call_id, participant_id, delegation_id, turned_on_by, since, notes";
export const listeningUpdate = "delegation_id = excluded.delegation_id, turned_on_by = excluded.turned_on_by, since = excluded.since, notes = excluded.notes";
export const listeningValues = (entry: ListeningRecord) => [entry.workspace, entry.call, entry.participant, entry.delegation, entry.by, entry.since, entry.notes ? 1 : 0];
export const listeningRow = (row: ListeningRow): ListeningRecord => ({
  workspace: row.workspace_id, call: row.call_id, participant: row.participant_id, delegation: row.delegation_id, by: row.turned_on_by, since: Number(row.since), notes: Number(row.notes) === 1,
});

export interface CaptionRow {
  workspace_id: string; call_id: string; position: number | string; id: string; participant_id: string; by_agent: number; text: string; language: string | null;
  start_at: number | string; end_at: number | string | null;
}
export const captionColumns = "workspace_id, call_id, position, id, participant_id, by_agent, text, language, start_at, end_at";
export const captionValues = (entry: CaptionRecord) => [
  entry.workspace, entry.call, entry.position, entry.id, entry.participant, entry.byAgent ? 1 : 0, entry.text, entry.language ?? null, entry.startAt, entry.endAt ?? null,
];
export const captionRow = (row: CaptionRow): CaptionRecord => {
  const end = number(row.end_at);
  return {
    workspace: row.workspace_id, call: row.call_id, position: Number(row.position), id: row.id, participant: row.participant_id, text: row.text, final: true, startAt: Number(row.start_at),
    ...(Number(row.by_agent) === 1 ? { byAgent: true as const } : {}), ...(row.language !== null ? { language: row.language } : {}), ...(end !== undefined ? { endAt: end } : {}),
  };
};

export interface VoiceUtteranceRow {
  workspace_id: string; call_id: string; id: string; delegation_id: string; participant_id: string; text: string | null; language: string | null;
  format: string; sample_rate: number | null; audio_base64: string | null; interrupt: number; state: string; interrupted: string | null;
  played_ms: number | string; created_at: number | string; updated_at: number | string;
}
export const voiceUtteranceColumns = "workspace_id, call_id, id, delegation_id, participant_id, text, language, format, sample_rate, audio_base64, interrupt, state, interrupted, played_ms, created_at, updated_at";
export const voiceUtteranceUpdate = "audio_base64 = excluded.audio_base64, state = excluded.state, interrupted = excluded.interrupted, played_ms = excluded.played_ms, updated_at = excluded.updated_at";
export const voiceUtteranceValues = (entry: VoiceUtteranceRecord) => [
  entry.workspace, entry.call, entry.id, entry.delegation, entry.participant, entry.text ?? null, entry.language ?? null, entry.format, entry.sampleRate ?? null,
  entry.audioBase64 ?? null, entry.interrupt ? 1 : 0, entry.state, entry.interrupted ?? null, entry.playedMs, entry.createdAt, entry.updatedAt,
];
export const voiceUtteranceRow = (row: VoiceUtteranceRow): VoiceUtteranceRecord => ({
  workspace: row.workspace_id, call: row.call_id, id: row.id, delegation: row.delegation_id, participant: row.participant_id,
  ...(row.text !== null ? { text: row.text } : {}), ...(row.language !== null ? { language: row.language } : {}),
  format: row.format as VoiceUtteranceRecord["format"], ...(row.sample_rate !== null ? { sampleRate: Number(row.sample_rate) } : {}),
  ...(row.audio_base64 !== null ? { audioBase64: row.audio_base64 } : {}), interrupt: Number(row.interrupt) === 1,
  state: row.state as VoiceUtteranceRecord["state"], ...(row.interrupted !== null ? { interrupted: row.interrupted as VoiceUtteranceRecord["interrupted"] } : {}),
  playedMs: Number(row.played_ms), createdAt: Number(row.created_at), updatedAt: Number(row.updated_at),
});

export interface CaptionPreferenceRow {
  workspace_id: string; call_id: string; participant_id: string; user_id: string; language: string | null; interpretation: number; updated_at: number | string;
}
export const captionPreferenceColumns = "workspace_id, call_id, participant_id, user_id, language, interpretation, updated_at";
export const captionPreferenceUpdate = "user_id = excluded.user_id, language = excluded.language, interpretation = excluded.interpretation, updated_at = excluded.updated_at";
export const captionPreferenceValues = (entry: CaptionPreferenceRecord) => [
  entry.workspace, entry.call, entry.participant, entry.user, entry.language ?? null, entry.interpretation ? 1 : 0, entry.updatedAt,
];
export const captionPreferenceRow = (row: CaptionPreferenceRow): CaptionPreferenceRecord => ({
  workspace: row.workspace_id, call: row.call_id, participant: row.participant_id, user: row.user_id,
  ...(row.language !== null ? { language: row.language } : {}),
  interpretation: Number(row.interpretation) === 1, updatedAt: Number(row.updated_at),
});

export interface CaptionTranslationRow {
  workspace_id: string; call_id: string; caption_id: string; target_language: string; source_language: string | null; text: string; created_at: number | string;
}
export const captionTranslationColumns = "workspace_id, call_id, caption_id, target_language, source_language, text, created_at";
export const captionTranslationUpdate = "source_language = excluded.source_language, text = excluded.text, created_at = excluded.created_at";
export const captionTranslationValues = (entry: CaptionTranslationRecord) => [
  entry.workspace, entry.call, entry.captionId, entry.targetLanguage, entry.sourceLanguage ?? null, entry.text, entry.createdAt,
];
export const captionTranslationRow = (row: CaptionTranslationRow): CaptionTranslationRecord => ({
  workspace: row.workspace_id, call: row.call_id, captionId: row.caption_id, targetLanguage: row.target_language,
  ...(row.source_language !== null ? { sourceLanguage: row.source_language } : {}),
  text: row.text, createdAt: Number(row.created_at),
});
