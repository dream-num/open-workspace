import type { MeetingAgenda } from "@open-workspace/core/call-agenda";
import type { CallSourceCitation } from "@open-workspace/core/call-agent";
import type { ActionFollowupState, MeetingConversationLink, MeetingMinutesPostPreview, MeetingMinutesPostState, MeetingPostMinutesSettings, MinutesShareRole } from "@open-workspace/core/call-after-meeting";
import type { ActionFollowupRecord, AgentAppointmentRecord, CallAnswerRecord, CallOpenQuestionRecord, MeetingRecord, MessageRecord, MinutesPostRecord } from "@open-workspace/meet-server/repository";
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
 * Meeting and call agendas (MA5; AGH-140 to AGH-147): planned agendas keyed by `meeting:<id>` and per-call live/historical
 * agendas keyed by `call:<id>`, keeping items, decisions, action items and parked points across occurrences.
 */
const agendas = (big: string) => `
  CREATE TABLE meet_agendas (
    workspace_id TEXT NOT NULL,
    scope_key TEXT NOT NULL,
    meeting_id TEXT NOT NULL REFERENCES meet_meetings (id) ON DELETE CASCADE,
    call_id TEXT,
    data TEXT NOT NULL,
    revision INTEGER NOT NULL,
    updated_at ${big} NOT NULL,
    PRIMARY KEY (workspace_id, scope_key)
  );
  CREATE INDEX meet_agendas_meeting ON meet_agendas (workspace_id, meeting_id, updated_at);
  CREATE INDEX meet_agendas_call ON meet_agendas (workspace_id, call_id) WHERE call_id IS NOT NULL;
`;

/*
 * MA6: grounded answers with citations in the Sources panel, private answers scoped to their requester, public open
 * questions noted for meeting minutes, meeting attached files, and agent-authored in-call message markers.
 */
const meetingAnswers = (big: string) => `
  ALTER TABLE meet_meetings ADD COLUMN files TEXT;
  ALTER TABLE meet_messages ADD COLUMN by_agent INTEGER NOT NULL DEFAULT 0;
  CREATE TABLE meet_call_answers (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL REFERENCES workspaces (id),
    call_id TEXT NOT NULL,
    visibility TEXT NOT NULL,
    recipient TEXT,
    channel TEXT NOT NULL,
    status TEXT NOT NULL,
    asked_by TEXT NOT NULL,
    asked_by_name TEXT NOT NULL,
    agent_id TEXT NOT NULL,
    agent_name TEXT NOT NULL,
    question TEXT NOT NULL,
    answer TEXT NOT NULL,
    citations TEXT NOT NULL,
    offered_open INTEGER NOT NULL DEFAULT 0,
    open_question_id TEXT,
    message_id TEXT,
    utterance_id TEXT,
    at ${big} NOT NULL
  );
  CREATE INDEX meet_call_answers_call ON meet_call_answers (workspace_id, call_id, at);
  CREATE TABLE meet_open_questions (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL REFERENCES workspaces (id),
    call_id TEXT NOT NULL,
    question TEXT NOT NULL,
    asked_by TEXT NOT NULL,
    asked_by_name TEXT NOT NULL,
    noted_by TEXT NOT NULL,
    noted_by_name TEXT NOT NULL,
    at ${big} NOT NULL
  );
  CREATE INDEX meet_open_questions_call ON meet_open_questions (workspace_id, call_id, at);
`;

/*
 * MA9: linked Chat conversation & post-minutes preferences on meetings, minutes post-back state (idempotent per
 * summary, supporting 'show me first' review), and action-item follow-up tracking (pre-due reminders, overdue notes
 * to host, follow-up window expiry, and owner opt-out).
 */
const afterMeeting = (big: string) => `
  ALTER TABLE meet_meetings ADD COLUMN conversation TEXT;
  ALTER TABLE meet_meetings ADD COLUMN post_minutes TEXT;
  CREATE TABLE meet_minutes_posts (
    workspace_id TEXT NOT NULL REFERENCES workspaces (id),
    summary_id TEXT NOT NULL,
    meeting_id TEXT NOT NULL REFERENCES meet_meetings (id) ON DELETE CASCADE,
    call_id TEXT NOT NULL,
    conversation_id TEXT NOT NULL,
    thread_id TEXT,
    host TEXT NOT NULL,
    state TEXT NOT NULL,
    share TEXT NOT NULL,
    review_before_post INTEGER NOT NULL DEFAULT 0,
    file_id TEXT,
    message_id TEXT,
    summary_revision INTEGER NOT NULL,
    preview_json TEXT,
    error TEXT,
    created_at ${big} NOT NULL,
    updated_at ${big} NOT NULL,
    posted_at ${big},
    PRIMARY KEY (workspace_id, summary_id)
  );
  CREATE INDEX meet_minutes_posts_meeting ON meet_minutes_posts (workspace_id, meeting_id, updated_at);
  CREATE INDEX meet_minutes_posts_call ON meet_minutes_posts (workspace_id, call_id);
  CREATE TABLE meet_action_followups (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL REFERENCES workspaces (id),
    meeting_id TEXT NOT NULL REFERENCES meet_meetings (id) ON DELETE CASCADE,
    call_id TEXT NOT NULL,
    summary_id TEXT NOT NULL,
    todo_id TEXT NOT NULL,
    host TEXT NOT NULL,
    owner TEXT NOT NULL,
    title TEXT NOT NULL,
    due_date TEXT,
    state TEXT NOT NULL,
    reminded_before_at ${big},
    overdue_notified_at ${big},
    follow_until ${big},
    created_at ${big} NOT NULL,
    updated_at ${big} NOT NULL
  );
  CREATE UNIQUE INDEX meet_action_followups_todo ON meet_action_followups (workspace_id, todo_id);
  CREATE INDEX meet_action_followups_meeting ON meet_action_followups (workspace_id, meeting_id, state);
  CREATE INDEX meet_action_followups_owner ON meet_action_followups (workspace_id, owner, state);
`;

export const meetMigrations: Migration[] = [
  { id: 331, name: "a host's appointment of their agent to a meeting", sqlite: appointments("INTEGER"), postgres: appointments("BIGINT") },
  { id: 370, name: "meeting and call agendas for agenda-driven hosting", sqlite: agendas("INTEGER"), postgres: agendas("BIGINT") },
  { id: 121, name: "meetings and the messages of their calls", sqlite: tables("INTEGER"), postgres: tables("BIGINT") },
  { id: 215, name: "the languages of a meeting's captions and transcript", sqlite: languages, postgres: languages },
  { id: 375, name: "meeting grounded answers, sources, open questions and attached files", sqlite: meetingAnswers("INTEGER"), postgres: meetingAnswers("BIGINT") },
  { id: 410, name: "meeting conversation links, minutes post-back and action follow-ups", sqlite: afterMeeting("INTEGER"), postgres: afterMeeting("BIGINT") },
];
export const meetTables = ["meet_meetings", "meet_messages", "meet_agent_appointments", "meet_agendas", "meet_call_answers", "meet_open_questions", "meet_minutes_posts", "meet_action_followups"] as const;

export interface AgendaRow {
  workspace_id: string; scope_key: string; meeting_id: string; call_id: string | null; data: string; revision: number; updated_at: number | string;
}
export const agendaColumns = "workspace_id, scope_key, meeting_id, call_id, data, revision, updated_at";
export const agendaUpdate = "meeting_id = excluded.meeting_id, call_id = excluded.call_id, data = excluded.data, revision = excluded.revision, updated_at = excluded.updated_at";
export const agendaValues = (scopeKey: string, entry: MeetingAgenda) => [
  entry.workspace, scopeKey, entry.meeting, entry.call ?? null, JSON.stringify(entry), entry.revision, entry.updatedAt,
];
export const agendaRow = (row: AgendaRow): MeetingAgenda => JSON.parse(row.data) as MeetingAgenda;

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
  end_at: number | string | null; time_zone: string; recurrence: string | null; languages: string | null; files: string | null;
  conversation: string | null; post_minutes: string | null; access: string; guests: number | boolean; created_by: string; created_at: number | string; revision: number;
}
export const meetingColumns = "id, workspace_id, code, title, host, cohosts, invitees, start_at, end_at, time_zone, recurrence, access, guests, created_by, created_at, revision, languages, files, conversation, post_minutes";
export const meetingUpdate = "code = excluded.code, title = excluded.title, host = excluded.host, cohosts = excluded.cohosts, invitees = excluded.invitees, start_at = excluded.start_at, end_at = excluded.end_at, time_zone = excluded.time_zone, recurrence = excluded.recurrence, access = excluded.access, guests = excluded.guests, revision = excluded.revision, languages = excluded.languages, files = excluded.files, conversation = excluded.conversation, post_minutes = excluded.post_minutes";
export const meetingValues = (entry: MeetingRecord) => [
  entry.id, entry.workspace, entry.code, entry.title ?? null, entry.host, JSON.stringify(entry.cohosts), JSON.stringify(entry.invitees), entry.start ?? null, entry.end ?? null,
  entry.timeZone, entry.recurrence ?? null, entry.access, entry.guests ? 1 : 0, entry.createdBy, entry.createdAt, entry.revision,
  entry.languages ? JSON.stringify(entry.languages) : null, entry.files?.length ? JSON.stringify(entry.files) : null,
  entry.conversation ? JSON.stringify(entry.conversation) : null, entry.postMinutes ? JSON.stringify(entry.postMinutes) : null,
];
export const meetingRow = (row: MeetingRow): MeetingRecord => ({
  id: row.id, workspace: row.workspace_id, code: row.code, ...(row.title !== null ? { title: row.title } : {}), host: row.host, cohosts: JSON.parse(row.cohosts) as string[],
  invitees: JSON.parse(row.invitees) as string[], ...(row.start_at !== null ? { start: number(row.start_at) } : {}), ...(row.end_at !== null ? { end: number(row.end_at) } : {}),
  timeZone: row.time_zone, ...(row.recurrence !== null ? { recurrence: row.recurrence } : {}),
  ...(row.languages ? { languages: JSON.parse(row.languages) as MeetingRecord["languages"] } : {}),
  ...(row.files ? { files: JSON.parse(row.files) as string[] } : {}),
  ...(row.conversation ? { conversation: JSON.parse(row.conversation) as MeetingConversationLink } : {}),
  ...(row.post_minutes ? { postMinutes: JSON.parse(row.post_minutes) as MeetingPostMinutesSettings } : {}),
  access: row.access as MeetingRecord["access"], guests: Boolean(row.guests),
  createdBy: row.created_by, createdAt: Number(row.created_at), revision: Number(row.revision),
});

export interface MessageRow { id: string; workspace_id: string; meeting_id: string; call_id: string; author: string; author_name: string; body: string; at: number | string; by_agent?: number | boolean }
export const messageColumns = "id, workspace_id, meeting_id, call_id, author, author_name, body, at, by_agent";
export const messageValues = (entry: MessageRecord) => [entry.id, entry.workspace, entry.meeting, entry.call, entry.author, entry.authorName, entry.text, entry.at, entry.byAgent ? 1 : 0];
export const messageRow = (row: MessageRow): MessageRecord => ({
  id: row.id, workspace: row.workspace_id, meeting: row.meeting_id, call: row.call_id, author: row.author, authorName: row.author_name,
  ...(Number(row.by_agent) === 1 ? { byAgent: true } : {}), text: row.body, at: Number(row.at),
});

export interface CallAnswerRow {
  id: string; workspace_id: string; call_id: string; visibility: string; recipient: string | null; channel: string; status: string;
  asked_by: string; asked_by_name: string; agent_id: string; agent_name: string; question: string; answer: string; citations: string;
  offered_open: number | boolean; open_question_id: string | null; message_id: string | null; utterance_id: string | null; at: number | string;
}
export const callAnswerColumns = "id, workspace_id, call_id, visibility, recipient, channel, status, asked_by, asked_by_name, agent_id, agent_name, question, answer, citations, offered_open, open_question_id, message_id, utterance_id, at";
export const callAnswerValues = (entry: CallAnswerRecord) => [
  entry.id, entry.workspace, entry.call, entry.visibility, entry.recipient ?? null, entry.channel, entry.status,
  entry.askedBy, entry.askedByName, entry.agentId, entry.agentName, entry.question, entry.answer, JSON.stringify(entry.citations),
  entry.offeredOpenQuestion ? 1 : 0, entry.openQuestionId ?? null, entry.messageId ?? null, entry.utteranceId ?? null, entry.at,
];
export const callAnswerRow = (row: CallAnswerRow): CallAnswerRecord => ({
  id: row.id, workspace: row.workspace_id, call: row.call_id, visibility: row.visibility as CallAnswerRecord["visibility"],
  ...(row.recipient !== null ? { recipient: row.recipient } : {}),
  channel: row.channel as CallAnswerRecord["channel"], status: row.status as CallAnswerRecord["status"],
  askedBy: row.asked_by, askedByName: row.asked_by_name, agentId: row.agent_id, agentName: row.agent_name,
  question: row.question, answer: row.answer, citations: JSON.parse(row.citations) as CallSourceCitation[],
  ...(Number(row.offered_open) === 1 ? { offeredOpenQuestion: true } : {}),
  ...(row.open_question_id !== null ? { openQuestionId: row.open_question_id } : {}),
  ...(row.message_id !== null ? { messageId: row.message_id } : {}),
  ...(row.utterance_id !== null ? { utteranceId: row.utterance_id } : {}),
  at: Number(row.at),
});

export interface CallOpenQuestionRow {
  id: string; workspace_id: string; call_id: string; question: string; asked_by: string; asked_by_name: string; noted_by: string; noted_by_name: string; at: number | string;
}
export const callOpenQuestionColumns = "id, workspace_id, call_id, question, asked_by, asked_by_name, noted_by, noted_by_name, at";
export const callOpenQuestionValues = (entry: CallOpenQuestionRecord) => [
  entry.id, entry.workspace, entry.call, entry.question, entry.askedBy, entry.askedByName, entry.notedBy, entry.notedByName, entry.at,
];
export const callOpenQuestionRow = (row: CallOpenQuestionRow): CallOpenQuestionRecord => ({
  id: row.id, workspace: row.workspace_id, call: row.call_id, question: row.question,
  askedBy: row.asked_by, askedByName: row.asked_by_name, notedBy: row.noted_by, notedByName: row.noted_by_name, at: Number(row.at),
});

export interface MinutesPostRow {
  workspace_id: string; summary_id: string; meeting_id: string; call_id: string; conversation_id: string; thread_id: string | null;
  host: string; state: string; share: string; review_before_post: number | boolean; file_id: string | null; message_id: string | null;
  summary_revision: number; preview_json: string | null; error: string | null; created_at: number | string; updated_at: number | string; posted_at: number | string | null;
}
export const minutesPostColumns = "workspace_id, summary_id, meeting_id, call_id, conversation_id, thread_id, host, state, share, review_before_post, file_id, message_id, summary_revision, preview_json, error, created_at, updated_at, posted_at";
export const minutesPostUpdate = "meeting_id = excluded.meeting_id, call_id = excluded.call_id, conversation_id = excluded.conversation_id, thread_id = excluded.thread_id, host = excluded.host, state = excluded.state, share = excluded.share, review_before_post = excluded.review_before_post, file_id = excluded.file_id, message_id = excluded.message_id, summary_revision = excluded.summary_revision, preview_json = excluded.preview_json, error = excluded.error, updated_at = excluded.updated_at, posted_at = excluded.posted_at";
export const minutesPostValues = (entry: MinutesPostRecord) => [
  entry.workspace, entry.summary, entry.meeting, entry.call, entry.conversation, entry.thread ?? null, entry.host, entry.state, entry.share,
  entry.reviewBeforePost ? 1 : 0, entry.file ?? null, entry.message ?? null, entry.summaryRevision,
  entry.preview ? JSON.stringify(entry.preview) : null, entry.error ?? null, entry.createdAt, entry.updatedAt, entry.postedAt ?? null,
];
export const minutesPostRow = (row: MinutesPostRow): MinutesPostRecord => ({
  workspace: row.workspace_id, summary: row.summary_id, meeting: row.meeting_id, call: row.call_id, conversation: row.conversation_id,
  ...(row.thread_id !== null ? { thread: row.thread_id } : {}), host: row.host, state: row.state as MeetingMinutesPostState,
  share: row.share as MinutesShareRole, reviewBeforePost: Number(row.review_before_post) === 1 || row.review_before_post === true,
  ...(row.file_id !== null ? { file: row.file_id } : {}), ...(row.message_id !== null ? { message: row.message_id } : {}),
  summaryRevision: Number(row.summary_revision), ...(row.preview_json !== null ? { preview: JSON.parse(row.preview_json) as MeetingMinutesPostPreview } : {}),
  ...(row.error !== null ? { error: row.error } : {}), createdAt: Number(row.created_at), updatedAt: Number(row.updated_at),
  ...(row.posted_at !== null ? { postedAt: Number(row.posted_at) } : {}),
});

export interface ActionFollowupRow {
  id: string; workspace_id: string; meeting_id: string; call_id: string; summary_id: string; todo_id: string; host: string; owner: string;
  title: string; due_date: string | null; state: string; reminded_before_at: number | string | null; overdue_notified_at: number | string | null;
  follow_until: number | string | null; created_at: number | string; updated_at: number | string;
}
export const actionFollowupColumns = "id, workspace_id, meeting_id, call_id, summary_id, todo_id, host, owner, title, due_date, state, reminded_before_at, overdue_notified_at, follow_until, created_at, updated_at";
export const actionFollowupUpdate = "meeting_id = excluded.meeting_id, call_id = excluded.call_id, summary_id = excluded.summary_id, todo_id = excluded.todo_id, host = excluded.host, owner = excluded.owner, title = excluded.title, due_date = excluded.due_date, state = excluded.state, reminded_before_at = excluded.reminded_before_at, overdue_notified_at = excluded.overdue_notified_at, follow_until = excluded.follow_until, updated_at = excluded.updated_at";
export const actionFollowupValues = (entry: ActionFollowupRecord) => [
  entry.id, entry.workspace, entry.meeting, entry.call, entry.summary, entry.todoId, entry.host, entry.owner, entry.title,
  entry.dueDate ?? null, entry.state, entry.remindedBeforeAt ?? null, entry.overdueNotifiedAt ?? null, entry.followUntil ?? null,
  entry.createdAt, entry.updatedAt,
];
export const actionFollowupRow = (row: ActionFollowupRow): ActionFollowupRecord => ({
  id: row.id, workspace: row.workspace_id, meeting: row.meeting_id, call: row.call_id, summary: row.summary_id, todoId: row.todo_id,
  host: row.host, owner: row.owner, title: row.title, ...(row.due_date !== null ? { dueDate: row.due_date } : {}),
  state: row.state as ActionFollowupState, ...(row.reminded_before_at !== null ? { remindedBeforeAt: Number(row.reminded_before_at) } : {}),
  ...(row.overdue_notified_at !== null ? { overdueNotifiedAt: Number(row.overdue_notified_at) } : {}),
  ...(row.follow_until !== null ? { followUntil: Number(row.follow_until) } : {}),
  createdAt: Number(row.created_at), updatedAt: Number(row.updated_at),
});
