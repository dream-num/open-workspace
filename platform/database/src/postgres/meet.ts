import type { MeetRepository } from "@open-workspace/meet-server/repository";
import {
  agendaColumns, agendaRow, agendaUpdate, agendaValues, agentAppointmentColumns, agentAppointmentRow, agentAppointmentUpdate, agentAppointmentValues,
  attendeeAgentColumns, attendeeAgentRow, attendeeAgentUpdate, attendeeAgentValues, attendeeNotesColumns, attendeeNotesRow, attendeeNotesUpdate, attendeeNotesValues,
  callAnswerColumns, callAnswerRow, callAnswerValues, callOpenQuestionColumns, callOpenQuestionRow, callOpenQuestionValues,
  meetingColumns, meetingRow, meetingUpdate, meetingValues, messageColumns, messageRow, messageValues,
  type AgendaRow, type AgentAppointmentRow, type AttendeeAgentRow, type AttendeeNotesRow, type CallAnswerRow, type CallOpenQuestionRow, type MeetingRow, type MessageRow,
} from "../schema/meet.ts";
import { repositoryOf, type PostgresDatabase } from "./database.ts";

const insert = `INSERT INTO meet_meetings (${meetingColumns}) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19)`;

export function postgresMeet(database: PostgresDatabase): MeetRepository {
  return repositoryOf<MeetRepository>(database, {
    meeting: async (on, workspace, id) => { const row = (await on.query<MeetingRow>("SELECT * FROM meet_meetings WHERE workspace_id = $1 AND id = $2", [workspace, id])).rows[0]; return row && meetingRow(row); },
    meetingByCode: async (on, code) => { const row = (await on.query<MeetingRow>("SELECT * FROM meet_meetings WHERE code = $1", [code])).rows[0]; return row && meetingRow(row); },
    insertMeeting: async (on, entry) => Boolean((await on.query(`${insert} ON CONFLICT DO NOTHING`, meetingValues(entry))).rowCount),
    async putMeeting(on, entry) {
      await on.query(`${insert} ON CONFLICT (id) DO UPDATE SET ${meetingUpdate}`, meetingValues(entry));
    },
    meetingsOf: async (on, workspace, user, limit) => (await on.query<MeetingRow>(`SELECT * FROM meet_meetings WHERE workspace_id = $1
      AND (host = $2 OR cohosts::jsonb ? $2 OR invitees::jsonb ? $2) ORDER BY created_at DESC, id DESC LIMIT $3`, [workspace, user, limit])).rows.map(meetingRow),
    messages: async (on, workspace, call, limit) => (await on.query<MessageRow>(`SELECT * FROM (SELECT * FROM meet_messages WHERE workspace_id = $1 AND call_id = $2
      ORDER BY at DESC, id DESC LIMIT $3) latest ORDER BY at, id`, [workspace, call, limit])).rows.map(messageRow),
    agentAppointment: async (on, workspace, id) => {
      const row = (await on.query<AgentAppointmentRow>("SELECT * FROM meet_agent_appointments WHERE workspace_id = $1 AND meeting_id = $2", [workspace, id])).rows[0];
      return row && agentAppointmentRow(row);
    },
    agentAppointmentOfCall: async (on, workspace, call) => {
      const row = (await on.query<AgentAppointmentRow>("SELECT * FROM meet_agent_appointments WHERE workspace_id = $1 AND call_id = $2 AND state = 'appointed'", [workspace, call])).rows[0];
      return row && agentAppointmentRow(row);
    },
    async putAgentAppointment(on, entry) {
      await on.query(`INSERT INTO meet_agent_appointments (${agentAppointmentColumns}) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
        ON CONFLICT (workspace_id, meeting_id) DO UPDATE SET ${agentAppointmentUpdate}`, agentAppointmentValues(entry));
    },
    async removeAgentAppointment(on, workspace, id) {
      await on.query("DELETE FROM meet_agent_appointments WHERE workspace_id = $1 AND meeting_id = $2", [workspace, id]);
    },
    agenda: async (on, workspace, scopeKey) => {
      const row = (await on.query<AgendaRow>("SELECT * FROM meet_agendas WHERE workspace_id = $1 AND scope_key = $2", [workspace, scopeKey])).rows[0];
      return row && agendaRow(row);
    },
    agendaByCall: async (on, workspace, call) => {
      const row = (await on.query<AgendaRow>("SELECT * FROM meet_agendas WHERE workspace_id = $1 AND call_id = $2", [workspace, call])).rows[0];
      return row && agendaRow(row);
    },
    previousCallAgenda: async (on, workspace, meetingId, excludeCall) => {
      const row = excludeCall !== undefined
        ? (await on.query<AgendaRow>("SELECT * FROM meet_agendas WHERE workspace_id = $1 AND meeting_id = $2 AND call_id IS NOT NULL AND call_id <> $3 ORDER BY updated_at DESC, revision DESC LIMIT 1", [workspace, meetingId, excludeCall])).rows[0]
        : (await on.query<AgendaRow>("SELECT * FROM meet_agendas WHERE workspace_id = $1 AND meeting_id = $2 AND call_id IS NOT NULL ORDER BY updated_at DESC, revision DESC LIMIT 1", [workspace, meetingId])).rows[0];
      return row && agendaRow(row);
    },
    async putAgenda(on, scopeKey, entry) {
      await on.query(`INSERT INTO meet_agendas (${agendaColumns}) VALUES ($1, $2, $3, $4, $5, $6, $7)
        ON CONFLICT (workspace_id, scope_key) DO UPDATE SET ${agendaUpdate}`, agendaValues(scopeKey, entry));
    },
    async putMessage(on, entry) {
      await on.query(`INSERT INTO meet_messages (${messageColumns}) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`, messageValues(entry));
    },
    async putCallAnswer(on, entry) {
      await on.query(`INSERT INTO meet_call_answers (${callAnswerColumns}) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19)`, callAnswerValues(entry));
    },
    callAnswer: async (on, workspace, call, id) => {
      const row = (await on.query<CallAnswerRow>("SELECT * FROM meet_call_answers WHERE workspace_id = $1 AND call_id = $2 AND id = $3", [workspace, call, id])).rows[0];
      return row && callAnswerRow(row);
    },
    callAnswers: async (on, workspace, call, options) => {
      const limit = options?.limit ?? 200;
      if (options?.visibility === "private") {
        if (!options.privateFor) return [];
        return (await on.query<CallAnswerRow>(`SELECT * FROM (SELECT * FROM meet_call_answers WHERE workspace_id = $1 AND call_id = $2 AND visibility = 'private' AND recipient = $3
          ORDER BY at DESC, id DESC LIMIT $4) latest ORDER BY at, id`, [workspace, call, options.privateFor, limit])).rows.map(callAnswerRow);
      }
      return (await on.query<CallAnswerRow>(`SELECT * FROM (SELECT * FROM meet_call_answers WHERE workspace_id = $1 AND call_id = $2 AND visibility = 'public'
        ORDER BY at DESC, id DESC LIMIT $3) latest ORDER BY at, id`, [workspace, call, limit])).rows.map(callAnswerRow);
    },
    async setAnswerOpenQuestion(on, workspace, call, answerId, openQuestionId) {
      await on.query("UPDATE meet_call_answers SET open_question_id = $1 WHERE workspace_id = $2 AND call_id = $3 AND id = $4", [openQuestionId, workspace, call, answerId]);
    },
    async putOpenQuestion(on, entry) {
      await on.query(`INSERT INTO meet_open_questions (${callOpenQuestionColumns}) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`, callOpenQuestionValues(entry));
    },
    openQuestions: async (on, workspace, call, limit = 200) => (await on.query<CallOpenQuestionRow>(`SELECT * FROM (SELECT * FROM meet_open_questions WHERE workspace_id = $1 AND call_id = $2
      ORDER BY at DESC, id DESC LIMIT $3) latest ORDER BY at, id`, [workspace, call, limit])).rows.map(callOpenQuestionRow),
    attendeeAgent: async (on, workspace, meetingId, person) => {
      const row = (await on.query<AttendeeAgentRow>("SELECT * FROM meet_attendee_agents WHERE workspace_id = $1 AND meeting_id = $2 AND person_id = $3", [workspace, meetingId, person])).rows[0];
      return row && attendeeAgentRow(row);
    },
    attendeeAgents: async (on, workspace, meetingId) =>
      (await on.query<AttendeeAgentRow>("SELECT * FROM meet_attendee_agents WHERE workspace_id = $1 AND meeting_id = $2 ORDER BY updated_at, person_id", [workspace, meetingId])).rows.map(attendeeAgentRow),
    attendeeAgentByCall: async (on, workspace, call, person) => {
      const row = (await on.query<AttendeeAgentRow>("SELECT * FROM meet_attendee_agents WHERE workspace_id = $1 AND call_id = $2 AND person_id = $3", [workspace, call, person])).rows[0];
      return row && attendeeAgentRow(row);
    },
    async putAttendeeAgent(on, entry) {
      await on.query(`INSERT INTO meet_attendee_agents (${attendeeAgentColumns}) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
        ON CONFLICT (workspace_id, meeting_id, person_id) DO UPDATE SET ${attendeeAgentUpdate}`, attendeeAgentValues(entry));
    },
    async removeAttendeeAgent(on, workspace, meetingId, person) {
      await on.query("DELETE FROM meet_attendee_agents WHERE workspace_id = $1 AND meeting_id = $2 AND person_id = $3", [workspace, meetingId, person]);
    },
    attendeeNotes: async (on, workspace, call, person) => {
      const row = (await on.query<AttendeeNotesRow>("SELECT * FROM meet_attendee_notes WHERE workspace_id = $1 AND call_id = $2 AND person_id = $3", [workspace, call, person])).rows[0];
      return row && attendeeNotesRow(row);
    },
    attendeeNotesByMeeting: async (on, workspace, meetingId, person) => {
      const row = (await on.query<AttendeeNotesRow>("SELECT * FROM meet_attendee_notes WHERE workspace_id = $1 AND meeting_id = $2 AND person_id = $3 ORDER BY updated_at DESC, id DESC LIMIT 1", [workspace, meetingId, person])).rows[0];
      return row && attendeeNotesRow(row);
    },
    attendeeNotesOfPerson: async (on, workspace, person, limit = 20) =>
      (await on.query<AttendeeNotesRow>("SELECT * FROM meet_attendee_notes WHERE workspace_id = $1 AND person_id = $2 ORDER BY updated_at DESC, id DESC LIMIT $3", [workspace, person, limit])).rows.map(attendeeNotesRow),
    async putAttendeeNotes(on, entry) {
      await on.query(`INSERT INTO meet_attendee_notes (${attendeeNotesColumns}) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17)
        ON CONFLICT (workspace_id, call_id, person_id) DO UPDATE SET ${attendeeNotesUpdate}`, attendeeNotesValues(entry));
    },
  }, { lock: "meet", readJoins: ["meeting", "meetingByCode"], joinMethods: ["insertMeeting"] });
}
