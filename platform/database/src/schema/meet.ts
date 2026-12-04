import type { AgentActRecord, AgentAppointmentRecord, MeetingRecord, MessageRecord } from "@open-workspace/meet-server/repository";
import type { Migration } from "./migration.ts";

/*
 * Meet's tables (modules/meet, R2): meetings, whose code is unique across the deployment because a link carries the
 * code alone, and the messages written in the chat of each of their calls. Lists of people are JSON text.
 */

const tables = (big: string) => `
  CREATE TABLE meet_meetings (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL REFERENCES workspaces (id),
    code TEXT NOT NULL UNIQUE,
    title TEXT,
    host TEXT NOT NULL,
    cohosts TEXT NOT NULL,
    invitees TEXT NOT NULL,
    start_at ${big},
    end_at ${big},
    time_zone TEXT NOT NULL,
    recurrence TEXT,
    access TEXT NOT NULL,
    guests INTEGER NOT NULL,
    created_by TEXT NOT NULL,
    created_at ${big} NOT NULL,
    revision INTEGER NOT NULL
  );
  CREATE INDEX meet_meetings_workspace ON meet_meetings (workspace_id, created_at);
  CREATE TABLE meet_messages (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL REFERENCES workspaces (id),
    meeting_id TEXT NOT NULL,
    call_id TEXT NOT NULL,
    author TEXT NOT NULL,
    author_name TEXT NOT NULL,
    body TEXT NOT NULL,
    at ${big} NOT NULL
  );
  CREATE INDEX meet_messages_call ON meet_messages (workspace_id, call_id, at);
`;

// G7 (GLB-050): the languages of a meeting's captions and transcript, each its own, as JSON text; none chosen is NULL.
const languages = "ALTER TABLE meet_meetings ADD COLUMN languages TEXT;";
/*
 * A host's appointment of their agent to a meeting (MA1): one per meeting, waiting for the meeting's next call or in
 * force for one. The appointment itself is a delegation, kept beside the grants; what the host chose is JSON text.
 */
const appointments = (big: string) => `
  CREATE TABLE meet_agent_appointments (
    workspace_id TEXT NOT NULL,
    meeting_id TEXT NOT NULL REFERENCES meet_meetings (id) ON DELETE CASCADE,
    host TEXT NOT NULL,
    state TEXT NOT NULL,
    call_id TEXT,
    delegation_id TEXT,
    series INTEGER NOT NULL,
    settings TEXT NOT NULL,
    revision INTEGER NOT NULL,
    updated_at ${big} NOT NULL,
    PRIMARY KEY (workspace_id, meeting_id)
  );
  CREATE INDEX meet_agent_appointments_call ON meet_agent_appointments (workspace_id, call_id) WHERE call_id IS NOT NULL;
`;

/*
 * Host controls by the agent (MA8; migration 395): agent-attributed host acts in a call (with private notices)
 * and agent attribution on recordings started by an appointed agent.
 */
const hostControls = (big: string) => `
  ALTER TABLE recording_recordings ADD COLUMN started_by_agent TEXT;
  CREATE TABLE meet_agent_acts (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    call_id TEXT NOT NULL,
    delegation_id TEXT NOT NULL,
    action TEXT NOT NULL,
    capability TEXT NOT NULL,
    agent_json TEXT NOT NULL,
    target_json TEXT,
    reason TEXT,
    is_private INTEGER NOT NULL,
    recipient TEXT,
    at ${big} NOT NULL
  );
  CREATE INDEX meet_agent_acts_call ON meet_agent_acts (workspace_id, call_id, at);
`;

export const meetMigrations: Migration[] = [
  { id: 331, name: "a host's appointment of their agent to a meeting", sqlite: appointments("INTEGER"), postgres: appointments("BIGINT") },
  { id: 121, name: "meetings and the messages of their calls", sqlite: tables("INTEGER"), postgres: tables("BIGINT") },
  { id: 215, name: "the languages of a meeting's captions and transcript", sqlite: languages, postgres: languages },
  { id: 395, name: "host controls by the agent: call host-act notices and recording attribution", sqlite: hostControls("INTEGER"), postgres: hostControls("BIGINT") },
];
export const meetTables = ["meet_meetings", "meet_messages", "meet_agent_appointments", "meet_agent_acts"] as const;

export interface AgentActRow {
  id: string; workspace_id: string; call_id: string; delegation_id: string; action: string; capability: string;
  agent_json: string; target_json: string | null; reason: string | null; is_private: number | boolean; recipient: string | null; at: number | string;
}
export const agentActColumns = "id, workspace_id, call_id, delegation_id, action, capability, agent_json, target_json, reason, is_private, recipient, at";
export const agentActValues = (entry: AgentActRecord) => [
  entry.id, entry.workspace, entry.call, entry.delegation, entry.action, entry.capability, JSON.stringify(entry.agent),
  entry.target ? JSON.stringify(entry.target) : null, entry.reason ?? null, entry.private ? 1 : 0, entry.recipient ?? null, entry.at,
];
export const agentActRow = (row: AgentActRow): AgentActRecord => ({
  id: row.id, workspace: row.workspace_id, call: row.call_id, delegation: row.delegation_id,
  action: row.action as AgentActRecord["action"], capability: row.capability,
  agent: JSON.parse(row.agent_json) as AgentActRecord["agent"],
  ...(row.target_json ? { target: JSON.parse(row.target_json) as AgentActRecord["target"] } : {}),
  ...(row.reason !== null ? { reason: row.reason } : {}),
  ...(Boolean(row.is_private) ? { private: true } : {}),
  ...(row.recipient !== null ? { recipient: row.recipient } : {}),
  at: Number(row.at),
});

export interface AgentAppointmentRow {
  workspace_id: string; meeting_id: string; host: string; state: string; call_id: string | null; delegation_id: string | null; series: number; settings: string;
  revision: number; updated_at: number | string;
}
export const agentAppointmentColumns = "workspace_id, meeting_id, host, state, call_id, delegation_id, series, settings, revision, updated_at";
export const agentAppointmentUpdate = "host = excluded.host, state = excluded.state, call_id = excluded.call_id, delegation_id = excluded.delegation_id, series = excluded.series, settings = excluded.settings, revision = excluded.revision, updated_at = excluded.updated_at";
export const agentAppointmentValues = (entry: AgentAppointmentRecord) => [
  entry.workspace, entry.meeting, entry.host, entry.state, entry.call ?? null, entry.delegation ?? null, entry.series ? 1 : 0, JSON.stringify(entry.settings), entry.revision, entry.updatedAt,
];
export const agentAppointmentRow = (row: AgentAppointmentRow): AgentAppointmentRecord => ({
  workspace: row.workspace_id, meeting: row.meeting_id, host: row.host, state: row.state as AgentAppointmentRecord["state"],
  ...(row.call_id === null ? {} : { call: row.call_id }), ...(row.delegation_id === null ? {} : { delegation: row.delegation_id }),
  series: Number(row.series) === 1, settings: JSON.parse(row.settings) as AgentAppointmentRecord["settings"], revision: Number(row.revision), updatedAt: Number(row.updated_at),
});

const number = (value: number | string | null) => value === null ? undefined : Number(value);

export interface MeetingRow {
  id: string; workspace_id: string; code: string; title: string | null; host: string; cohosts: string; invitees: string; start_at: number | string | null;
  end_at: number | string | null; time_zone: string; recurrence: string | null; languages: string | null; access: string; guests: number | boolean; created_by: string; created_at: number | string; revision: number;
}
export const meetingColumns = "id, workspace_id, code, title, host, cohosts, invitees, start_at, end_at, time_zone, recurrence, access, guests, created_by, created_at, revision, languages";
export const meetingUpdate = "code = excluded.code, title = excluded.title, host = excluded.host, cohosts = excluded.cohosts, invitees = excluded.invitees, start_at = excluded.start_at, end_at = excluded.end_at, time_zone = excluded.time_zone, recurrence = excluded.recurrence, access = excluded.access, guests = excluded.guests, revision = excluded.revision, languages = excluded.languages";
export const meetingValues = (entry: MeetingRecord) => [
  entry.id, entry.workspace, entry.code, entry.title ?? null, entry.host, JSON.stringify(entry.cohosts), JSON.stringify(entry.invitees), entry.start ?? null, entry.end ?? null,
  entry.timeZone, entry.recurrence ?? null, entry.access, entry.guests ? 1 : 0, entry.createdBy, entry.createdAt, entry.revision,
  entry.languages ? JSON.stringify(entry.languages) : null,
];
export const meetingRow = (row: MeetingRow): MeetingRecord => ({
  id: row.id, workspace: row.workspace_id, code: row.code, ...(row.title !== null ? { title: row.title } : {}), host: row.host, cohosts: JSON.parse(row.cohosts) as string[],
  invitees: JSON.parse(row.invitees) as string[], ...(row.start_at !== null ? { start: number(row.start_at) } : {}), ...(row.end_at !== null ? { end: number(row.end_at) } : {}),
  timeZone: row.time_zone, ...(row.recurrence !== null ? { recurrence: row.recurrence } : {}),
  ...(row.languages ? { languages: JSON.parse(row.languages) as MeetingRecord["languages"] } : {}), access: row.access as MeetingRecord["access"], guests: Boolean(row.guests),
  createdBy: row.created_by, createdAt: Number(row.created_at), revision: Number(row.revision),
});

export interface MessageRow { id: string; workspace_id: string; meeting_id: string; call_id: string; author: string; author_name: string; body: string; at: number | string }
export const messageValues = (entry: MessageRecord) => [entry.id, entry.workspace, entry.meeting, entry.call, entry.author, entry.authorName, entry.text, entry.at];
export const messageRow = (row: MessageRow): MessageRecord => ({
  id: row.id, workspace: row.workspace_id, meeting: row.meeting_id, call: row.call_id, author: row.author, authorName: row.author_name, text: row.body, at: Number(row.at),
});
