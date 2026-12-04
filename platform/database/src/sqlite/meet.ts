import type { MeetRepository } from "@open-workspace/meet-server/repository";
import {
  agendaColumns, agendaRow, agendaUpdate, agendaValues, agentAppointmentColumns, agentAppointmentRow, agentAppointmentUpdate, agentAppointmentValues,
  attendeeAgentColumns, attendeeAgentRow, attendeeAgentUpdate, attendeeAgentValues, attendeeNotesColumns, attendeeNotesRow, attendeeNotesUpdate, attendeeNotesValues,
  callAnswerColumns, callAnswerRow, callAnswerValues, callOpenQuestionColumns, callOpenQuestionRow, callOpenQuestionValues,
  meetingColumns, meetingRow, meetingUpdate, meetingValues, messageColumns, messageRow, messageValues,
  type AgendaRow, type AgentAppointmentRow, type AttendeeAgentRow, type AttendeeNotesRow, type CallAnswerRow, type CallOpenQuestionRow, type MeetingRow, type MessageRow,
} from "../schema/meet.ts";
import { repositoryOf, type SqliteDatabase } from "./database.ts";

const insert = `INSERT INTO meet_meetings (${meetingColumns}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`;

export function sqliteMeet(database: SqliteDatabase): MeetRepository {
  const sql = (text: string) => database.prepare(text);
  const meeting = sql("SELECT * FROM meet_meetings WHERE workspace_id = ? AND id = ?");
  const byCode = sql("SELECT * FROM meet_meetings WHERE code = ?");
  const reserve = sql(`${insert} ON CONFLICT DO NOTHING`);
  const putMeeting = sql(`${insert} ON CONFLICT (id) DO UPDATE SET ${meetingUpdate}`);
  const meetingsOf = sql(`SELECT * FROM meet_meetings WHERE workspace_id = ? AND (host = ? OR EXISTS (SELECT 1 FROM json_each(cohosts) WHERE value = ?)
    OR EXISTS (SELECT 1 FROM json_each(invitees) WHERE value = ?)) ORDER BY created_at DESC, id DESC LIMIT ?`);
  const messages = sql("SELECT * FROM (SELECT * FROM meet_messages WHERE workspace_id = ? AND call_id = ? ORDER BY at DESC, id DESC LIMIT ?) ORDER BY at, id");
  const putMessage = sql(`INSERT INTO meet_messages (${messageColumns}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  const appointment = sql("SELECT * FROM meet_agent_appointments WHERE workspace_id = ? AND meeting_id = ?");
  const appointmentOfCall = sql("SELECT * FROM meet_agent_appointments WHERE workspace_id = ? AND call_id = ? AND state = 'appointed'");
  const putAppointment = sql(`INSERT INTO meet_agent_appointments (${agentAppointmentColumns}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (workspace_id, meeting_id) DO UPDATE SET ${agentAppointmentUpdate}`);
  const removeAppointment = sql("DELETE FROM meet_agent_appointments WHERE workspace_id = ? AND meeting_id = ?");
  const agenda = sql("SELECT * FROM meet_agendas WHERE workspace_id = ? AND scope_key = ?");
  const agendaByCall = sql("SELECT * FROM meet_agendas WHERE workspace_id = ? AND call_id = ?");
  const prevAgenda = sql("SELECT * FROM meet_agendas WHERE workspace_id = ? AND meeting_id = ? AND call_id IS NOT NULL ORDER BY updated_at DESC, revision DESC LIMIT 1");
  const prevAgendaExcl = sql("SELECT * FROM meet_agendas WHERE workspace_id = ? AND meeting_id = ? AND call_id IS NOT NULL AND call_id <> ? ORDER BY updated_at DESC, revision DESC LIMIT 1");
  const putAgenda = sql(`INSERT INTO meet_agendas (${agendaColumns}) VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (workspace_id, scope_key) DO UPDATE SET ${agendaUpdate}`);
  const putCallAnswer = sql(`INSERT INTO meet_call_answers (${callAnswerColumns}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  const getCallAnswer = sql("SELECT * FROM meet_call_answers WHERE workspace_id = ? AND call_id = ? AND id = ?");
  const publicAnswers = sql("SELECT * FROM (SELECT * FROM meet_call_answers WHERE workspace_id = ? AND call_id = ? AND visibility = 'public' ORDER BY at DESC, id DESC LIMIT ?) ORDER BY at, id");
  const privateAnswers = sql("SELECT * FROM (SELECT * FROM meet_call_answers WHERE workspace_id = ? AND call_id = ? AND visibility = 'private' AND recipient = ? ORDER BY at DESC, id DESC LIMIT ?) ORDER BY at, id");
  const setAnswerOpenQuestion = sql("UPDATE meet_call_answers SET open_question_id = ? WHERE workspace_id = ? AND call_id = ? AND id = ?");
  const putOpenQuestion = sql(`INSERT INTO meet_open_questions (${callOpenQuestionColumns}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  const listOpenQuestions = sql("SELECT * FROM (SELECT * FROM meet_open_questions WHERE workspace_id = ? AND call_id = ? ORDER BY at DESC, id DESC LIMIT ?) ORDER BY at, id");
  const getAttendeeAgent = sql("SELECT * FROM meet_attendee_agents WHERE workspace_id = ? AND meeting_id = ? AND person_id = ?");
  const listAttendeeAgents = sql("SELECT * FROM meet_attendee_agents WHERE workspace_id = ? AND meeting_id = ? ORDER BY updated_at, person_id");
  const getAttendeeAgentByCall = sql("SELECT * FROM meet_attendee_agents WHERE workspace_id = ? AND call_id = ? AND person_id = ?");
  const putAttendeeAgent = sql(`INSERT INTO meet_attendee_agents (${attendeeAgentColumns}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (workspace_id, meeting_id, person_id) DO UPDATE SET ${attendeeAgentUpdate}`);
  const removeAttendeeAgent = sql("DELETE FROM meet_attendee_agents WHERE workspace_id = ? AND meeting_id = ? AND person_id = ?");
  const getAttendeeNotes = sql("SELECT * FROM meet_attendee_notes WHERE workspace_id = ? AND call_id = ? AND person_id = ?");
  const getAttendeeNotesByMeeting = sql("SELECT * FROM meet_attendee_notes WHERE workspace_id = ? AND meeting_id = ? AND person_id = ? ORDER BY updated_at DESC, id DESC LIMIT 1");
  const listAttendeeNotesOfPerson = sql("SELECT * FROM meet_attendee_notes WHERE workspace_id = ? AND person_id = ? ORDER BY updated_at DESC, id DESC LIMIT ?");
  const putAttendeeNotes = sql(`INSERT INTO meet_attendee_notes (${attendeeNotesColumns}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (workspace_id, call_id, person_id) DO UPDATE SET ${attendeeNotesUpdate}`);
  return repositoryOf<MeetRepository>(database, {
    agentAppointment: (workspace, id) => { const row = appointment.get(workspace, id) as AgentAppointmentRow | undefined; return row && agentAppointmentRow(row); },
    agentAppointmentOfCall: (workspace, call) => { const row = appointmentOfCall.get(workspace, call) as AgentAppointmentRow | undefined; return row && agentAppointmentRow(row); },
    putAgentAppointment: (entry) => void putAppointment.run(...agentAppointmentValues(entry)),
    removeAgentAppointment: (workspace, id) => void removeAppointment.run(workspace, id),
    agenda: (workspace, scopeKey) => { const row = agenda.get(workspace, scopeKey) as AgendaRow | undefined; return row && agendaRow(row); },
    agendaByCall: (workspace, call) => { const row = agendaByCall.get(workspace, call) as AgendaRow | undefined; return row && agendaRow(row); },
    previousCallAgenda: (workspace, meetingId, excludeCall) => {
      const row = (excludeCall !== undefined ? prevAgendaExcl.get(workspace, meetingId, excludeCall) : prevAgenda.get(workspace, meetingId)) as AgendaRow | undefined;
      return row && agendaRow(row);
    },
    putAgenda: (scopeKey, entry) => void putAgenda.run(...agendaValues(scopeKey, entry)),
    meeting: (workspace, id) => { const row = meeting.get(workspace, id) as MeetingRow | undefined; return row && meetingRow(row); },
    meetingByCode: (code) => { const row = byCode.get(code) as MeetingRow | undefined; return row && meetingRow(row); },
    insertMeeting: entry => reserve.run(...meetingValues(entry)).changes > 0,
    putMeeting: (entry) => void putMeeting.run(...meetingValues(entry)),
    meetingsOf: (workspace, user, limit) => (meetingsOf.all(workspace, user, user, user, limit) as MeetingRow[]).map(meetingRow),
    messages: (workspace, call, limit) => (messages.all(workspace, call, limit) as MessageRow[]).map(messageRow),
    putMessage: (entry) => void putMessage.run(...messageValues(entry)),
    putCallAnswer: (entry) => void putCallAnswer.run(...callAnswerValues(entry)),
    callAnswer: (workspace, call, id) => { const row = getCallAnswer.get(workspace, call, id) as CallAnswerRow | undefined; return row && callAnswerRow(row); },
    callAnswers: (workspace, call, options) => {
      const limit = options?.limit ?? 200;
      if (options?.visibility === "private") {
        if (!options.privateFor) return [];
        return (privateAnswers.all(workspace, call, options.privateFor, limit) as CallAnswerRow[]).map(callAnswerRow);
      }
      return (publicAnswers.all(workspace, call, limit) as CallAnswerRow[]).map(callAnswerRow);
    },
    setAnswerOpenQuestion: (workspace, call, answerId, openQuestionId) => void setAnswerOpenQuestion.run(openQuestionId, workspace, call, answerId),
    putOpenQuestion: (entry) => void putOpenQuestion.run(...callOpenQuestionValues(entry)),
    openQuestions: (workspace, call, limit = 200) => (listOpenQuestions.all(workspace, call, limit) as CallOpenQuestionRow[]).map(callOpenQuestionRow),
    attendeeAgent: (workspace, meetingId, person) => { const row = getAttendeeAgent.get(workspace, meetingId, person) as AttendeeAgentRow | undefined; return row && attendeeAgentRow(row); },
    attendeeAgents: (workspace, meetingId) => (listAttendeeAgents.all(workspace, meetingId) as AttendeeAgentRow[]).map(attendeeAgentRow),
    attendeeAgentByCall: (workspace, call, person) => { const row = getAttendeeAgentByCall.get(workspace, call, person) as AttendeeAgentRow | undefined; return row && attendeeAgentRow(row); },
    putAttendeeAgent: (entry) => void putAttendeeAgent.run(...attendeeAgentValues(entry)),
    removeAttendeeAgent: (workspace, meetingId, person) => void removeAttendeeAgent.run(workspace, meetingId, person),
    attendeeNotes: (workspace, call, person) => { const row = getAttendeeNotes.get(workspace, call, person) as AttendeeNotesRow | undefined; return row && attendeeNotesRow(row); },
    attendeeNotesByMeeting: (workspace, meetingId, person) => { const row = getAttendeeNotesByMeeting.get(workspace, meetingId, person) as AttendeeNotesRow | undefined; return row && attendeeNotesRow(row); },
    attendeeNotesOfPerson: (workspace, person, limit = 20) => (listAttendeeNotesOfPerson.all(workspace, person, limit) as AttendeeNotesRow[]).map(attendeeNotesRow),
    putAttendeeNotes: (entry) => void putAttendeeNotes.run(...attendeeNotesValues(entry)),
  }, { readJoins: ["meeting", "meetingByCode"], joinMethods: ["insertMeeting"] });
}
