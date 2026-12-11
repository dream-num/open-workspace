import type { MeetingAgenda } from "@open-workspace/core/call-agenda";
import type { AttendeeLeaveReason, AttendeeNoteItem, CallSourceCitation } from "@open-workspace/core/call-agent";
import type { ActionFollowupState, MeetingConversationLink, MeetingMinutesPostPreview, MeetingMinutesPostState, MeetingPostMinutesSettings, MinutesShareRole } from "@open-workspace/core/call-after-meeting";
import type { AppearanceTouchUp, MeetingAutoCapture } from "@open-workspace/core/call-management";
import type { RecordingQuality } from "@open-workspace/core/call-artifacts";
import type {
  ActionFollowupRecord, AgentActRecord, AgentAppointmentRecord, AttendeeAgentRecord, AttendeeNotesRecord, BreakoutSessionRecord, CallAnswerRecord, CallInteractionSettingsRecord,
  CallOpenQuestionRecord, ExternalInviteRecord, MeetingRecord, MessageRecord, MinutesPostRecord, PollRecord, PollVoteRecord, QuestionRecord, UserPreferencesRecord,
} from "@open-workspace/meet-server/repository";
import { linkedScheduleTime } from "@open-workspace/meet-server/repository";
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

const interaction = (big: string) => `
  CREATE TABLE meet_polls (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL REFERENCES workspaces (id),
    call_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    question TEXT NOT NULL,
    options TEXT NOT NULL,
    correct_options TEXT,
    explanation TEXT,
    multiple_choice INTEGER NOT NULL,
    anonymous INTEGER NOT NULL,
    show_results INTEGER NOT NULL,
    state TEXT NOT NULL,
    created_by TEXT NOT NULL,
    created_by_name TEXT NOT NULL,
    created_at ${big} NOT NULL,
    closed_at ${big},
    closed_by TEXT
  );
  CREATE INDEX meet_polls_call ON meet_polls (workspace_id, call_id, created_at);
  CREATE TABLE meet_poll_voters (
    workspace_id TEXT NOT NULL REFERENCES workspaces (id),
    poll_id TEXT NOT NULL REFERENCES meet_polls (id) ON DELETE CASCADE,
    user_id TEXT NOT NULL,
    voted_at ${big} NOT NULL,
    PRIMARY KEY (workspace_id, poll_id, user_id)
  );
  CREATE TABLE meet_poll_votes (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL REFERENCES workspaces (id),
    poll_id TEXT NOT NULL REFERENCES meet_polls (id) ON DELETE CASCADE,
    voter_id TEXT,
    voter_name TEXT,
    option_ids TEXT NOT NULL,
    is_correct INTEGER,
    voted_at ${big} NOT NULL
  );
  CREATE INDEX meet_poll_votes_poll ON meet_poll_votes (workspace_id, poll_id);
  CREATE TABLE meet_questions (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL REFERENCES workspaces (id),
    call_id TEXT NOT NULL,
    author_id TEXT,
    author_name TEXT,
    anonymous INTEGER NOT NULL,
    body TEXT NOT NULL,
    state TEXT NOT NULL,
    answer_text TEXT,
    answered_by TEXT,
    answered_by_name TEXT,
    assigned_to TEXT,
    assigned_to_name TEXT,
    answered_at ${big},
    created_at ${big} NOT NULL
  );
  CREATE INDEX meet_questions_call ON meet_questions (workspace_id, call_id, created_at);
  CREATE TABLE meet_question_votes (
    workspace_id TEXT NOT NULL REFERENCES workspaces (id),
    question_id TEXT NOT NULL REFERENCES meet_questions (id) ON DELETE CASCADE,
    user_id TEXT NOT NULL,
    voted_at ${big} NOT NULL,
    PRIMARY KEY (workspace_id, question_id, user_id)
  );
  CREATE TABLE meet_breakouts (
    workspace_id TEXT NOT NULL REFERENCES workspaces (id),
    call_id TEXT NOT NULL,
    state TEXT NOT NULL,
    rooms TEXT NOT NULL,
    broadcasts TEXT NOT NULL,
    opened_at ${big},
    ends_at ${big},
    countdown_seconds INTEGER NOT NULL,
    closed_at ${big},
    updated_at ${big} NOT NULL,
    PRIMARY KEY (workspace_id, call_id)
  );
  CREATE INDEX meet_breakouts_active ON meet_breakouts (state, ends_at);
  CREATE TABLE meet_call_interactions (
    workspace_id TEXT NOT NULL REFERENCES workspaces (id),
    call_id TEXT NOT NULL,
    reactions_enabled INTEGER NOT NULL,
    updated_at ${big} NOT NULL,
    PRIMARY KEY (workspace_id, call_id)
  );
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

/*
 * MA10: host allowance for attending agents on a meeting, invitees' attending-agent configurations with prepared
 * updates, and private attending-agent meeting notes scoped strictly to each invitee.
 */
const attendForMe = (big: string) => `
  ALTER TABLE meet_meetings ADD COLUMN allow_attending_agents INTEGER NOT NULL DEFAULT 1;
  CREATE TABLE meet_attendee_agents (
    workspace_id TEXT NOT NULL REFERENCES workspaces (id),
    meeting_id TEXT NOT NULL REFERENCES meet_meetings (id) ON DELETE CASCADE,
    person_id TEXT NOT NULL,
    person_name TEXT,
    agent_id TEXT,
    agent_name TEXT,
    enabled INTEGER NOT NULL,
    prepared_update TEXT,
    call_id TEXT,
    delegation_id TEXT,
    updated_at ${big} NOT NULL,
    PRIMARY KEY (workspace_id, meeting_id, person_id)
  );
  CREATE INDEX meet_attendee_agents_call ON meet_attendee_agents (workspace_id, call_id, person_id) WHERE call_id IS NOT NULL;
  CREATE TABLE meet_attendee_notes (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL REFERENCES workspaces (id),
    call_id TEXT NOT NULL,
    meeting_id TEXT,
    meeting_title TEXT,
    person_id TEXT NOT NULL,
    agent_id TEXT NOT NULL,
    agent_name TEXT NOT NULL,
    prepared_update TEXT,
    spoke_update INTEGER NOT NULL DEFAULT 0,
    spoken_text TEXT,
    left_reason TEXT,
    items TEXT NOT NULL,
    summary TEXT NOT NULL,
    created_at ${big} NOT NULL,
    updated_at ${big} NOT NULL,
    delivered_at ${big},
    UNIQUE (workspace_id, call_id, person_id)
  );
  CREATE INDEX meet_attendee_notes_person ON meet_attendee_notes (workspace_id, person_id, updated_at);
  CREATE INDEX meet_attendee_notes_meeting ON meet_attendee_notes (workspace_id, meeting_id, person_id) WHERE meeting_id IS NOT NULL;
`;

/*
 * BP27: per-meeting auto-capture preferences, shared-screen recording quality, external guest invitations, and
 * per-user Meet audio/video enhancement and recording quality preferences (migration 460).
 */
const meetManagement = (big: string) => `
  ALTER TABLE meet_meetings ADD COLUMN auto_capture TEXT;
  ALTER TABLE recording_recordings ADD COLUMN quality TEXT NOT NULL DEFAULT 'standard';
  CREATE TABLE meet_external_invites (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    meeting_id TEXT NOT NULL REFERENCES meet_meetings (id) ON DELETE CASCADE,
    email TEXT NOT NULL,
    name TEXT,
    invited_by TEXT NOT NULL,
    invited_at ${big} NOT NULL,
    revoked_at ${big},
    UNIQUE (workspace_id, meeting_id, email)
  );
  CREATE INDEX meet_external_invites_meeting ON meet_external_invites (workspace_id, meeting_id, invited_at);
  CREATE TABLE meet_user_preferences (
    workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    user_id TEXT NOT NULL,
    noise_suppression INTEGER NOT NULL DEFAULT 1,
    studio_sound INTEGER NOT NULL DEFAULT 0,
    appearance_touch_up TEXT NOT NULL DEFAULT 'off',
    lighting_adjustment INTEGER NOT NULL DEFAULT 0,
    recording_quality TEXT NOT NULL DEFAULT 'standard',
    updated_at ${big} NOT NULL,
    PRIMARY KEY (workspace_id, user_id)
  );
`;

// An existing organizer event keeps its meeting link after upgrading. Shared copies do not acquire ownership.
function linkedSchedules(postgres: boolean): string {
  const links = postgres ? "jsonb_array_elements(e.data::jsonb->'attachments') AS link" : "json_each(e.data, '$.attachments') AS item";
  const id = postgres ? "link->>'id'" : "json_extract(item.value, '$.id')";
  const kind = postgres ? "link->>'type'" : "json_extract(item.value, '$.type')";
  const payload = postgres ? "jsonb_build_object('event', e.id, 'series', e.data::jsonb->'series', 'backfilled', true)::text"
    : "json_object('event', e.id, 'series', json_extract(e.data, '$.series'), 'backfilled', 1)";
  const field = (name: string) => postgres ? `e.data::jsonb->>'${name}'` : `json_extract(e.data, '$.${name}')`;
  const retainedCohosts = postgres
    ? "(SELECT COALESCE(jsonb_agg(person), '[]'::jsonb)::text FROM jsonb_array_elements_text(meet_meetings.cohosts::jsonb) person WHERE links.attendees::jsonb ? person)"
    : "(SELECT json_group_array(value) FROM json_each(meet_meetings.cohosts) WHERE value IN (SELECT value FROM json_each(links.attendees)))";
  return `ALTER TABLE meet_meetings ADD COLUMN calendar_schedule TEXT;
    WITH links AS (
      SELECT e.workspace_id, e.created_by, ${id} AS meeting, ${payload} AS schedule, ${field("title")} AS title, ${field("attendees")} AS attendees,
        ROW_NUMBER() OVER (PARTITION BY e.workspace_id, e.created_by, ${id} ORDER BY e.created_at, e.id) AS position
      FROM calendar_events e CROSS JOIN ${links} WHERE ${kind} = 'meet.meeting'
    )
    UPDATE meet_meetings SET calendar_schedule = links.schedule, title = links.title, invitees = links.attendees, cohosts = ${retainedCohosts} FROM links
      WHERE links.position = 1 AND links.workspace_id = meet_meetings.workspace_id AND links.created_by = meet_meetings.host AND links.meeting = meet_meetings.id;`;
}

const messageFiles = "ALTER TABLE meet_messages ADD COLUMN files_json TEXT";
export const meetMigrations: Migration[] = [
  { id: 843, name: "meet: Drive files sent in a call", sqlite: messageFiles, postgres: messageFiles },
  { id: 832, name: "meet: link the organizer calendar schedule to its room", sqlite: linkedSchedules(false), postgres: linkedSchedules(true) },
  { id: 331, name: "a host's appointment of their agent to a meeting", sqlite: appointments("INTEGER"), postgres: appointments("BIGINT") },
  { id: 370, name: "meeting and call agendas for agenda-driven hosting", sqlite: agendas("INTEGER"), postgres: agendas("BIGINT") },
  { id: 121, name: "meetings and the messages of their calls", sqlite: tables("INTEGER"), postgres: tables("BIGINT") },
  { id: 215, name: "the languages of a meeting's captions and transcript", sqlite: languages, postgres: languages },
  { id: 375, name: "meeting grounded answers, sources, open questions and attached files", sqlite: meetingAnswers("INTEGER"), postgres: meetingAnswers("BIGINT") },
  { id: 380, name: "meet interaction: polls, quizzes, Q&A queue, breakouts and call settings", sqlite: interaction("INTEGER"), postgres: interaction("BIGINT") },
  { id: 395, name: "host controls by the agent: call host-act notices and recording attribution", sqlite: hostControls("INTEGER"), postgres: hostControls("BIGINT") },
  { id: 410, name: "meeting conversation links, minutes post-back and action follow-ups", sqlite: afterMeeting("INTEGER"), postgres: afterMeeting("BIGINT") },
  { id: 430, name: "meeting attending agent plans, host allowance and private attendee notes", sqlite: attendForMe("INTEGER"), postgres: attendForMe("BIGINT") },
  { id: 460, name: "meet management: auto-capture, recording quality, external invites and device preferences", sqlite: meetManagement("INTEGER"), postgres: meetManagement("BIGINT") },
];
export const meetTables = [
  "meet_meetings", "meet_messages", "meet_agent_appointments", "meet_agendas", "meet_call_answers", "meet_open_questions",
  "meet_polls", "meet_poll_voters", "meet_poll_votes",
  "meet_questions", "meet_question_votes", "meet_breakouts", "meet_call_interactions",
  "meet_agent_acts", "meet_minutes_posts", "meet_action_followups",
  "meet_attendee_agents", "meet_attendee_notes",
  "meet_external_invites", "meet_user_preferences",
] as const;

export interface AgendaRow {
  workspace_id: string; scope_key: string; meeting_id: string; call_id: string | null; data: string; revision: number; updated_at: number | string;
}
export const agendaColumns = "workspace_id, scope_key, meeting_id, call_id, data, revision, updated_at";
export const agendaUpdate = "meeting_id = excluded.meeting_id, call_id = excluded.call_id, data = excluded.data, revision = excluded.revision, updated_at = excluded.updated_at";
export const agendaValues = (scopeKey: string, entry: MeetingAgenda) => [
  entry.workspace, scopeKey, entry.meeting, entry.call ?? null, JSON.stringify(entry), entry.revision, entry.updatedAt,
];
export const agendaRow = (row: AgendaRow): MeetingAgenda => JSON.parse(row.data) as MeetingAgenda;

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
  end_at: number | string | null; time_zone: string; recurrence: string | null; languages: string | null; files: string | null;
  conversation: string | null; post_minutes: string | null; access: string; guests: number | boolean; allow_attending_agents?: number | boolean;
  calendar_schedule?: string | null; auto_capture?: string | null; created_by: string; created_at: number | string; revision: number;
}
export const meetingColumns = "id, workspace_id, code, title, host, cohosts, invitees, start_at, end_at, time_zone, recurrence, access, guests, created_by, created_at, revision, languages, files, conversation, post_minutes, allow_attending_agents, auto_capture, calendar_schedule";
export const meetingUpdate = "code = excluded.code, title = excluded.title, host = excluded.host, cohosts = excluded.cohosts, invitees = excluded.invitees, start_at = excluded.start_at, end_at = excluded.end_at, time_zone = excluded.time_zone, recurrence = excluded.recurrence, access = excluded.access, guests = excluded.guests, revision = excluded.revision, languages = excluded.languages, files = excluded.files, conversation = excluded.conversation, post_minutes = excluded.post_minutes, allow_attending_agents = excluded.allow_attending_agents, auto_capture = excluded.auto_capture, calendar_schedule = excluded.calendar_schedule";
export const meetingValues = (entry: MeetingRecord) => [
  entry.id, entry.workspace, entry.code, entry.title ?? null, entry.host, JSON.stringify(entry.cohosts), JSON.stringify(entry.invitees), entry.start ?? null, entry.end ?? null,
  entry.timeZone, entry.recurrence ?? null, entry.access, entry.guests ? 1 : 0, entry.createdBy, entry.createdAt, entry.revision,
  entry.languages ? JSON.stringify(entry.languages) : null, entry.files?.length ? JSON.stringify(entry.files) : null,
  entry.conversation ? JSON.stringify(entry.conversation) : null, entry.postMinutes ? JSON.stringify(entry.postMinutes) : null,
  entry.allowAttendingAgents === false ? 0 : 1,
  entry.autoCapture ? JSON.stringify(entry.autoCapture) : null, entry.calendarSchedule ? JSON.stringify(entry.calendarSchedule) : null,
];
export function meetingRow(row: MeetingRow): MeetingRecord {
  const schedule = row.calendar_schedule ? JSON.parse(row.calendar_schedule) as NonNullable<MeetingRecord["calendarSchedule"]> & { backfilled?: boolean } : undefined;
  const record: MeetingRecord = {
    id: row.id, workspace: row.workspace_id, code: row.code, ...(row.title !== null ? { title: row.title } : {}), host: row.host, cohosts: JSON.parse(row.cohosts) as string[],
    invitees: JSON.parse(row.invitees) as string[], ...(row.start_at !== null ? { start: number(row.start_at) } : {}), ...(row.end_at !== null ? { end: number(row.end_at) } : {}),
    timeZone: row.time_zone, ...(row.recurrence !== null ? { recurrence: row.recurrence } : {}),
    ...(row.languages ? { languages: JSON.parse(row.languages) as MeetingRecord["languages"] } : {}),
    ...(row.files ? { files: JSON.parse(row.files) as string[] } : {}),
    ...(row.conversation ? { conversation: JSON.parse(row.conversation) as MeetingConversationLink } : {}),
    ...(row.post_minutes ? { postMinutes: JSON.parse(row.post_minutes) as MeetingPostMinutesSettings } : {}),
    access: row.access as MeetingRecord["access"], guests: Boolean(row.guests),
    ...(row.allow_attending_agents === 0 || row.allow_attending_agents === false ? { allowAttendingAgents: false } : {}),
    ...(schedule ? { calendarSchedule: { event: schedule.event, series: schedule.series, cancelled: schedule.cancelled } } : {}),
    ...(row.auto_capture ? { autoCapture: JSON.parse(row.auto_capture) as MeetingAutoCapture } : {}),
    createdBy: row.created_by, createdAt: Number(row.created_at), revision: Number(row.revision),
  };
  if (schedule?.backfilled && schedule.series) {
    Object.assign(record, linkedScheduleTime(schedule.series.time, record.timeZone), { recurrence: schedule.series.recurrence });
  }
  return record;
}

export interface MessageRow { id: string; workspace_id: string; meeting_id: string; call_id: string; author: string; author_name: string; body: string; files_json?: string | null; at: number | string; by_agent?: number | boolean }
export const messageColumns = "id, workspace_id, meeting_id, call_id, author, author_name, body, at, by_agent, files_json";
export const messageValues = (entry: MessageRecord) => [entry.id, entry.workspace, entry.meeting, entry.call, entry.author, entry.authorName, entry.text, entry.at, entry.byAgent ? 1 : 0, entry.files?.length ? JSON.stringify(entry.files) : null];
export const messageRow = (row: MessageRow): MessageRecord => ({
  id: row.id, workspace: row.workspace_id, meeting: row.meeting_id, call: row.call_id, author: row.author, authorName: row.author_name,
  ...(Number(row.by_agent) === 1 ? { byAgent: true } : {}), text: row.body, ...(row.files_json ? { files: JSON.parse(row.files_json) as string[] } : {}), at: Number(row.at),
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

export interface PollRow {
  id: string; workspace_id: string; call_id: string; kind: string; question: string; options: string;
  correct_options: string | null; explanation: string | null; multiple_choice: number; anonymous: number;
  show_results: number; state: string; created_by: string; created_by_name: string;
  created_at: number | string; closed_at: number | string | null; closed_by: string | null;
}
export const pollColumns = "id, workspace_id, call_id, kind, question, options, correct_options, explanation, multiple_choice, anonymous, show_results, state, created_by, created_by_name, created_at, closed_at, closed_by";
export const pollUpdate = "show_results = excluded.show_results, state = excluded.state, closed_at = excluded.closed_at, closed_by = excluded.closed_by";
export const pollValues = (entry: PollRecord) => [
  entry.id, entry.workspace, entry.call, entry.kind, entry.question, JSON.stringify(entry.options),
  entry.correctOptions ? JSON.stringify(entry.correctOptions) : null, entry.explanation ?? null,
  entry.multipleChoice ? 1 : 0, entry.anonymous ? 1 : 0, entry.showResults ? 1 : 0, entry.state,
  entry.createdBy, entry.createdByName, entry.createdAt, entry.closedAt ?? null, entry.closedBy ?? null,
];
export const pollRow = (row: PollRow): PollRecord => ({
  id: row.id, workspace: row.workspace_id, call: row.call_id, kind: row.kind as PollRecord["kind"],
  question: row.question, options: JSON.parse(row.options) as PollRecord["options"],
  ...(row.correct_options !== null ? { correctOptions: JSON.parse(row.correct_options) as string[] } : {}),
  ...(row.explanation !== null ? { explanation: row.explanation } : {}),
  multipleChoice: Number(row.multiple_choice) === 1, anonymous: Number(row.anonymous) === 1,
  showResults: Number(row.show_results) === 1, state: row.state as PollRecord["state"],
  createdBy: row.created_by, createdByName: row.created_by_name, createdAt: Number(row.created_at),
  ...(row.closed_at !== null ? { closedAt: Number(row.closed_at) } : {}),
  ...(row.closed_by !== null ? { closedBy: row.closed_by } : {}),
});

export interface PollVoteRow {
  id: string; workspace_id: string; poll_id: string; voter_id: string | null; voter_name: string | null;
  option_ids: string; is_correct: number | null; voted_at: number | string;
}
export const pollVoteColumns = "id, workspace_id, poll_id, voter_id, voter_name, option_ids, is_correct, voted_at";
export const pollVoteValues = (entry: PollVoteRecord) => [
  entry.id, entry.workspace, entry.poll, entry.voterId ?? null, entry.voterName ?? null,
  JSON.stringify(entry.optionIds), entry.isCorrect === undefined ? null : (entry.isCorrect ? 1 : 0), entry.votedAt,
];
export const pollVoteRow = (row: PollVoteRow): PollVoteRecord => ({
  id: row.id, workspace: row.workspace_id, poll: row.poll_id,
  ...(row.voter_id !== null ? { voterId: row.voter_id } : {}),
  ...(row.voter_name !== null ? { voterName: row.voter_name } : {}),
  optionIds: JSON.parse(row.option_ids) as string[],
  ...(row.is_correct !== null ? { isCorrect: Number(row.is_correct) === 1 } : {}),
  votedAt: Number(row.voted_at),
});

export interface QuestionRow {
  id: string; workspace_id: string; call_id: string; author_id: string | null; author_name: string | null;
  anonymous: number; body: string; state: string; answer_text: string | null; answered_by: string | null;
  answered_by_name: string | null; assigned_to: string | null; assigned_to_name: string | null;
  answered_at: number | string | null; created_at: number | string;
}
export const questionColumns = "id, workspace_id, call_id, author_id, author_name, anonymous, body, state, answer_text, answered_by, answered_by_name, assigned_to, assigned_to_name, answered_at, created_at";
export const questionUpdate = "state = excluded.state, answer_text = excluded.answer_text, answered_by = excluded.answered_by, answered_by_name = excluded.answered_by_name, assigned_to = excluded.assigned_to, assigned_to_name = excluded.assigned_to_name, answered_at = excluded.answered_at";
export const questionValues = (entry: QuestionRecord) => [
  entry.id, entry.workspace, entry.call, entry.authorId ?? null, entry.authorName ?? null,
  entry.anonymous ? 1 : 0, entry.text, entry.state, entry.answerText ?? null,
  entry.answeredBy ?? null, entry.answeredByName ?? null, entry.assignedTo ?? null, entry.assignedToName ?? null,
  entry.answeredAt ?? null, entry.createdAt,
];
export const questionRow = (row: QuestionRow): QuestionRecord => ({
  id: row.id, workspace: row.workspace_id, call: row.call_id,
  ...(row.author_id !== null ? { authorId: row.author_id } : {}),
  ...(row.author_name !== null ? { authorName: row.author_name } : {}),
  anonymous: Number(row.anonymous) === 1, text: row.body, state: row.state as QuestionRecord["state"],
  ...(row.answer_text !== null ? { answerText: row.answer_text } : {}),
  ...(row.answered_by !== null ? { answeredBy: row.answered_by } : {}),
  ...(row.answered_by_name !== null ? { answeredByName: row.answered_by_name } : {}),
  ...(row.assigned_to !== null ? { assignedTo: row.assigned_to } : {}),
  ...(row.assigned_to_name !== null ? { assignedToName: row.assigned_to_name } : {}),
  ...(row.answered_at !== null ? { answeredAt: Number(row.answered_at) } : {}),
  createdAt: Number(row.created_at),
});

export interface BreakoutRow {
  workspace_id: string; call_id: string; state: string; rooms: string; broadcasts: string;
  opened_at: number | string | null; ends_at: number | string | null; countdown_seconds: number;
  closed_at: number | string | null; updated_at: number | string;
}
export const breakoutColumns = "workspace_id, call_id, state, rooms, broadcasts, opened_at, ends_at, countdown_seconds, closed_at, updated_at";
export const breakoutUpdate = "state = excluded.state, rooms = excluded.rooms, broadcasts = excluded.broadcasts, opened_at = excluded.opened_at, ends_at = excluded.ends_at, countdown_seconds = excluded.countdown_seconds, closed_at = excluded.closed_at, updated_at = excluded.updated_at";
export const breakoutValues = (entry: BreakoutSessionRecord) => [
  entry.workspace, entry.call, entry.state, JSON.stringify(entry.rooms), JSON.stringify(entry.broadcasts),
  entry.openedAt ?? null, entry.endsAt ?? null, entry.countdownSeconds, entry.closedAt ?? null, entry.updatedAt,
];
export const breakoutRow = (row: BreakoutRow): BreakoutSessionRecord => ({
  workspace: row.workspace_id, call: row.call_id, state: row.state as BreakoutSessionRecord["state"],
  rooms: JSON.parse(row.rooms) as BreakoutSessionRecord["rooms"],
  broadcasts: JSON.parse(row.broadcasts) as BreakoutSessionRecord["broadcasts"],
  ...(row.opened_at !== null ? { openedAt: Number(row.opened_at) } : {}),
  ...(row.ends_at !== null ? { endsAt: Number(row.ends_at) } : {}),
  countdownSeconds: Number(row.countdown_seconds),
  ...(row.closed_at !== null ? { closedAt: Number(row.closed_at) } : {}),
  updatedAt: Number(row.updated_at),
});

export interface CallInteractionSettingsRow {
  workspace_id: string; call_id: string; reactions_enabled: number; updated_at: number | string;
}
export const callInteractionSettingsColumns = "workspace_id, call_id, reactions_enabled, updated_at";
export const callInteractionSettingsUpdate = "reactions_enabled = excluded.reactions_enabled, updated_at = excluded.updated_at";
export const callInteractionSettingsValues = (entry: CallInteractionSettingsRecord) => [
  entry.workspace, entry.call, entry.reactionsEnabled ? 1 : 0, entry.updatedAt,
];
export const callInteractionSettingsRow = (row: CallInteractionSettingsRow): CallInteractionSettingsRecord => ({
  workspace: row.workspace_id, call: row.call_id, reactionsEnabled: Number(row.reactions_enabled) === 1, updatedAt: Number(row.updated_at),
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

export interface AttendeeAgentRow {
  workspace_id: string; meeting_id: string; person_id: string; person_name: string | null; agent_id: string | null; agent_name: string | null;
  enabled: number | boolean; prepared_update: string | null; call_id: string | null; delegation_id: string | null; updated_at: number | string;
}
export const attendeeAgentColumns = "workspace_id, meeting_id, person_id, person_name, agent_id, agent_name, enabled, prepared_update, call_id, delegation_id, updated_at";
export const attendeeAgentUpdate = "person_name = excluded.person_name, agent_id = excluded.agent_id, agent_name = excluded.agent_name, enabled = excluded.enabled, prepared_update = excluded.prepared_update, call_id = excluded.call_id, delegation_id = excluded.delegation_id, updated_at = excluded.updated_at";
export const attendeeAgentValues = (entry: AttendeeAgentRecord) => [
  entry.workspace, entry.meeting, entry.person, entry.personName ?? null, entry.agentId ?? null, entry.agentName ?? null,
  entry.enabled ? 1 : 0, entry.preparedUpdate ?? null, entry.call ?? null, entry.delegation ?? null, entry.updatedAt,
];
export const attendeeAgentRow = (row: AttendeeAgentRow): AttendeeAgentRecord => ({
  workspace: row.workspace_id, meeting: row.meeting_id, person: row.person_id,
  ...(row.person_name !== null ? { personName: row.person_name } : {}),
  ...(row.agent_id !== null ? { agentId: row.agent_id } : {}),
  ...(row.agent_name !== null ? { agentName: row.agent_name } : {}),
  enabled: Boolean(row.enabled),
  ...(row.prepared_update !== null ? { preparedUpdate: row.prepared_update } : {}),
  ...(row.call_id !== null ? { call: row.call_id } : {}),
  ...(row.delegation_id !== null ? { delegation: row.delegation_id } : {}),
  updatedAt: Number(row.updated_at),
});

export interface AttendeeNotesRow {
  id: string; workspace_id: string; call_id: string; meeting_id: string | null; meeting_title: string | null; person_id: string;
  agent_id: string; agent_name: string; prepared_update: string | null; spoke_update: number | boolean; spoken_text: string | null;
  left_reason: string | null; items: string; summary: string; created_at: number | string; updated_at: number | string; delivered_at: number | string | null;
}
export const attendeeNotesColumns = "id, workspace_id, call_id, meeting_id, meeting_title, person_id, agent_id, agent_name, prepared_update, spoke_update, spoken_text, left_reason, items, summary, created_at, updated_at, delivered_at";
export const attendeeNotesUpdate = "meeting_id = excluded.meeting_id, meeting_title = excluded.meeting_title, agent_id = excluded.agent_id, agent_name = excluded.agent_name, prepared_update = excluded.prepared_update, spoke_update = excluded.spoke_update, spoken_text = excluded.spoken_text, left_reason = excluded.left_reason, items = excluded.items, summary = excluded.summary, updated_at = excluded.updated_at, delivered_at = excluded.delivered_at";
export const attendeeNotesValues = (entry: AttendeeNotesRecord) => [
  entry.id, entry.workspace, entry.call, entry.meeting ?? null, entry.meetingTitle ?? null, entry.person,
  entry.agentId, entry.agentName, entry.preparedUpdate ?? null, entry.spokeUpdate ? 1 : 0, entry.spokenText ?? null,
  entry.leftReason ?? null, JSON.stringify(entry.items), entry.summary, entry.createdAt, entry.updatedAt, entry.deliveredAt ?? null,
];
export const attendeeNotesRow = (row: AttendeeNotesRow): AttendeeNotesRecord => ({
  id: row.id, workspace: row.workspace_id, call: row.call_id,
  ...(row.meeting_id !== null ? { meeting: row.meeting_id } : {}),
  ...(row.meeting_title !== null ? { meetingTitle: row.meeting_title } : {}),
  person: row.person_id, agentId: row.agent_id, agentName: row.agent_name,
  ...(row.prepared_update !== null ? { preparedUpdate: row.prepared_update } : {}),
  spokeUpdate: Boolean(row.spoke_update),
  ...(row.spoken_text !== null ? { spokenText: row.spoken_text } : {}),
  ...(row.left_reason !== null ? { leftReason: row.left_reason as AttendeeLeaveReason } : {}),
  items: JSON.parse(row.items) as AttendeeNoteItem[],
  summary: row.summary,
  createdAt: Number(row.created_at), updatedAt: Number(row.updated_at),
  ...(row.delivered_at !== null ? { deliveredAt: Number(row.delivered_at) } : {}),
});

export interface ExternalInviteRow {
  id: string; workspace_id: string; meeting_id: string; email: string; name: string | null;
  invited_by: string; invited_at: number | string; revoked_at: number | string | null;
}
export const externalInviteColumns = "id, workspace_id, meeting_id, email, name, invited_by, invited_at, revoked_at";
export const externalInviteUpdate = "id = excluded.id, name = excluded.name, invited_by = excluded.invited_by, invited_at = excluded.invited_at, revoked_at = excluded.revoked_at";
export const externalInviteValues = (entry: ExternalInviteRecord) => [
  entry.id, entry.workspace, entry.meeting, entry.email.trim().toLowerCase(), entry.name ?? null,
  entry.invitedBy, entry.invitedAt, entry.revokedAt ?? null,
];
export const externalInviteRow = (row: ExternalInviteRow): ExternalInviteRecord => ({
  id: row.id, workspace: row.workspace_id, meeting: row.meeting_id, email: row.email,
  ...(row.name !== null ? { name: row.name } : {}),
  invitedBy: row.invited_by, invitedAt: Number(row.invited_at),
  ...(row.revoked_at !== null ? { revokedAt: Number(row.revoked_at) } : {}),
});

export interface UserPreferencesRow {
  workspace_id: string; user_id: string; noise_suppression: number | boolean; studio_sound: number | boolean;
  appearance_touch_up: string; lighting_adjustment: number | boolean; recording_quality: string; updated_at: number | string;
}
export const userPreferencesColumns = "workspace_id, user_id, noise_suppression, studio_sound, appearance_touch_up, lighting_adjustment, recording_quality, updated_at";
export const userPreferencesUpdate = "noise_suppression = excluded.noise_suppression, studio_sound = excluded.studio_sound, appearance_touch_up = excluded.appearance_touch_up, lighting_adjustment = excluded.lighting_adjustment, recording_quality = excluded.recording_quality, updated_at = excluded.updated_at";
export const userPreferencesValues = (entry: UserPreferencesRecord) => [
  entry.workspace, entry.user, entry.noiseSuppression ? 1 : 0, entry.studioSound ? 1 : 0,
  entry.appearanceTouchUp, entry.lightingAdjustment ? 1 : 0, entry.recordingQuality, entry.updatedAt,
];
export const userPreferencesRow = (row: UserPreferencesRow): UserPreferencesRecord => ({
  workspace: row.workspace_id, user: row.user_id,
  noiseSuppression: Boolean(row.noise_suppression), studioSound: Boolean(row.studio_sound),
  appearanceTouchUp: row.appearance_touch_up as AppearanceTouchUp, lightingAdjustment: Boolean(row.lighting_adjustment),
  recordingQuality: row.recording_quality as RecordingQuality, updatedAt: Number(row.updated_at),
});
