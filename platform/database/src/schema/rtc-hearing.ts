import type { CaptionReaderRecord, CaptionRecord, ListeningRecord } from "@open-workspace/rtc-server/repository";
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

export const rtcHearingMigrations: Migration[] = [
  { id: 332, name: "who reads a call's captions and which agents hear it", sqlite: hearers("INTEGER"), postgres: hearers("BIGINT") },
  { id: 333, name: "a call's final captions while it runs", sqlite: captions("INTEGER"), postgres: captions("BIGINT") },
];
export const rtcHearingTables = ["rtc_caption_readers", "rtc_listening", "rtc_captions"] as const;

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
