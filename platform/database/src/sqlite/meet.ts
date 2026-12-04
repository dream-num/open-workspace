import type { MeetRepository } from "@open-workspace/meet-server/repository";
import {
  actionFollowupColumns, actionFollowupRow, actionFollowupUpdate, actionFollowupValues,
  agendaColumns, agendaRow, agendaUpdate, agendaValues, agentAppointmentColumns, agentAppointmentRow, agentAppointmentUpdate, agentAppointmentValues,
  callAnswerColumns, callAnswerRow, callAnswerValues, callOpenQuestionColumns, callOpenQuestionRow, callOpenQuestionValues,
  meetingColumns, meetingRow, meetingUpdate, meetingValues, messageColumns, messageRow, messageValues,
  minutesPostColumns, minutesPostRow, minutesPostUpdate, minutesPostValues,
  type ActionFollowupRow, type AgendaRow, type AgentAppointmentRow, type CallAnswerRow, type CallOpenQuestionRow, type MeetingRow, type MessageRow, type MinutesPostRow,
} from "../schema/meet.ts";
import { repositoryOf, type SqliteDatabase } from "./database.ts";

const insert = `INSERT INTO meet_meetings (${meetingColumns}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`;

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
  const getMinutesPost = sql("SELECT * FROM meet_minutes_posts WHERE workspace_id = ? AND summary_id = ?");
  const putMinutesPost = sql(`INSERT INTO meet_minutes_posts (${minutesPostColumns}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (workspace_id, summary_id) DO UPDATE SET ${minutesPostUpdate}`);
  const getFollowup = sql("SELECT * FROM meet_action_followups WHERE workspace_id = ? AND id = ?");
  const getFollowupByTodo = sql("SELECT * FROM meet_action_followups WHERE workspace_id = ? AND todo_id = ?");
  const putFollowup = sql(`INSERT INTO meet_action_followups (${actionFollowupColumns}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (id) DO UPDATE SET ${actionFollowupUpdate}`);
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
    minutesPost: (workspace, summary) => { const row = getMinutesPost.get(workspace, summary) as MinutesPostRow | undefined; return row && minutesPostRow(row); },
    minutesPosts: (workspace, filter) => {
      const clauses = ["workspace_id = ?"];
      const params: unknown[] = [workspace];
      if (filter?.meeting) { clauses.push("meeting_id = ?"); params.push(filter.meeting); }
      if (filter?.call) { clauses.push("call_id = ?"); params.push(filter.call); }
      params.push(filter?.limit ?? 100);
      return (sql(`SELECT * FROM meet_minutes_posts WHERE ${clauses.join(" AND ")} ORDER BY updated_at DESC, summary_id DESC LIMIT ?`).all(...params) as MinutesPostRow[]).map(minutesPostRow);
    },
    putMinutesPost: (entry) => void putMinutesPost.run(...minutesPostValues(entry)),
    actionFollowup: (workspace, id) => { const row = getFollowup.get(workspace, id) as ActionFollowupRow | undefined; return row && actionFollowupRow(row); },
    actionFollowupByTodo: (workspace, todoId) => { const row = getFollowupByTodo.get(workspace, todoId) as ActionFollowupRow | undefined; return row && actionFollowupRow(row); },
    actionFollowups: (workspace, filter) => {
      const clauses = ["workspace_id = ?"];
      const params: unknown[] = [workspace];
      if (filter?.meeting) { clauses.push("meeting_id = ?"); params.push(filter.meeting); }
      if (filter?.call) { clauses.push("call_id = ?"); params.push(filter.call); }
      if (filter?.owner) { clauses.push("owner = ?"); params.push(filter.owner); }
      if (filter?.host) { clauses.push("host = ?"); params.push(filter.host); }
      if (filter?.state) { clauses.push("state = ?"); params.push(filter.state); }
      params.push(filter?.limit ?? 200);
      return (sql(`SELECT * FROM meet_action_followups WHERE ${clauses.join(" AND ")} ORDER BY created_at ASC, id ASC LIMIT ?`).all(...params) as ActionFollowupRow[]).map(actionFollowupRow);
    },
    putActionFollowup: (entry) => void putFollowup.run(...actionFollowupValues(entry)),
  }, { readJoins: ["meeting", "meetingByCode"], joinMethods: ["insertMeeting"] });
}
