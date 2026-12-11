import type { MeetRepository } from "@open-workspace/meet-server/repository";
import {
  actionFollowupColumns, actionFollowupRow, actionFollowupUpdate, actionFollowupValues,
  agendaColumns, agendaRow, agendaUpdate, agendaValues, agentActColumns, agentActRow, agentActValues, agentAppointmentColumns, agentAppointmentRow, agentAppointmentUpdate, agentAppointmentValues,
  attendeeAgentColumns, attendeeAgentRow, attendeeAgentUpdate, attendeeAgentValues, attendeeNotesColumns, attendeeNotesRow, attendeeNotesUpdate, attendeeNotesValues,
  breakoutColumns, breakoutRow, breakoutUpdate, breakoutValues,
  callAnswerColumns, callAnswerRow, callAnswerValues,
  callInteractionSettingsColumns, callInteractionSettingsRow, callInteractionSettingsUpdate, callInteractionSettingsValues,
  callOpenQuestionColumns, callOpenQuestionRow, callOpenQuestionValues,
  externalInviteColumns, externalInviteRow, externalInviteUpdate, externalInviteValues,
  meetingColumns, meetingRow, meetingUpdate, meetingValues, messageColumns, messageRow, messageValues,
  minutesPostColumns, minutesPostRow, minutesPostUpdate, minutesPostValues,
  pollColumns, pollRow, pollUpdate, pollValues, pollVoteColumns, pollVoteRow, pollVoteValues,
  questionColumns, questionRow, questionUpdate, questionValues,
  userPreferencesColumns, userPreferencesRow, userPreferencesUpdate, userPreferencesValues,
  type ActionFollowupRow, type AgendaRow, type AgentActRow, type AgentAppointmentRow, type AttendeeAgentRow, type AttendeeNotesRow, type BreakoutRow, type CallAnswerRow, type CallInteractionSettingsRow,
  type CallOpenQuestionRow, type ExternalInviteRow, type MeetingRow, type MessageRow, type MinutesPostRow, type PollRow, type PollVoteRow, type QuestionRow, type UserPreferencesRow,
} from "../schema/meet.ts";
import { repositoryOf, type SqliteDatabase } from "./database.ts";

const insert = `INSERT INTO meet_meetings (${meetingColumns}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`;

export function sqliteMeet(database: SqliteDatabase): MeetRepository {
  const sql = (text: string) => database.prepare(text);
  const meeting = sql("SELECT * FROM meet_meetings WHERE workspace_id = ? AND id = ?");
  const byCode = sql("SELECT * FROM meet_meetings WHERE code = ?");
  const reserve = sql(`${insert} ON CONFLICT DO NOTHING`);
  const putMeeting = sql(`${insert} ON CONFLICT (id) DO UPDATE SET ${meetingUpdate}`);
  const meetingsOf = sql(`SELECT * FROM meet_meetings WHERE workspace_id = ? AND COALESCE(json_extract(calendar_schedule, '$.cancelled'), 0) = 0 AND (host = ? OR EXISTS (SELECT 1 FROM json_each(cohosts) WHERE value = ?)
    OR EXISTS (SELECT 1 FROM json_each(invitees) WHERE value = ?)) ORDER BY created_at DESC, id DESC LIMIT ?`);
  const messages = sql("SELECT * FROM (SELECT * FROM meet_messages WHERE workspace_id = ? AND call_id = ? ORDER BY at DESC, id DESC LIMIT ?) ORDER BY at, id");
  const putMessage = sql(`INSERT INTO meet_messages (${messageColumns}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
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
  const polls = sql("SELECT * FROM meet_polls WHERE workspace_id = ? AND call_id = ? ORDER BY created_at, id");
  const poll = sql("SELECT * FROM meet_polls WHERE workspace_id = ? AND id = ?");
  const putPoll = sql(`INSERT INTO meet_polls (${pollColumns}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (id) DO UPDATE SET ${pollUpdate}`);
  const recordVoter = sql("INSERT INTO meet_poll_voters (workspace_id, poll_id, user_id, voted_at) VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING");
  const pollVoters = sql("SELECT user_id FROM meet_poll_voters WHERE workspace_id = ? AND poll_id = ?");
  const putPollVote = sql(`INSERT INTO meet_poll_votes (${pollVoteColumns}) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);
  const pollVotes = sql("SELECT * FROM meet_poll_votes WHERE workspace_id = ? AND poll_id = ? ORDER BY voted_at, id");

  const questions = sql("SELECT * FROM meet_questions WHERE workspace_id = ? AND call_id = ? ORDER BY created_at, id");
  const question = sql("SELECT * FROM meet_questions WHERE workspace_id = ? AND id = ?");
  const putQuestion = sql(`INSERT INTO meet_questions (${questionColumns}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (id) DO UPDATE SET ${questionUpdate}`);
  const questionVotes = sql(`SELECT qv.question_id, qv.user_id FROM meet_question_votes qv
    JOIN meet_questions q ON q.id = qv.question_id AND q.workspace_id = qv.workspace_id
    WHERE qv.workspace_id = ? AND q.call_id = ?`);
  const addQuestionVote = sql("INSERT INTO meet_question_votes (workspace_id, question_id, user_id, voted_at) VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING");
  const delQuestionVote = sql("DELETE FROM meet_question_votes WHERE workspace_id = ? AND question_id = ? AND user_id = ?");

  const breakout = sql("SELECT * FROM meet_breakouts WHERE workspace_id = ? AND call_id = ?");
  const workspaceBreakouts = sql("SELECT * FROM meet_breakouts WHERE workspace_id = ?");
  const putBreakout = sql(`INSERT INTO meet_breakouts (${breakoutColumns}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (workspace_id, call_id) DO UPDATE SET ${breakoutUpdate}`);
  const expiredBreakouts = sql("SELECT * FROM meet_breakouts WHERE state IN ('open', 'closing') AND ends_at IS NOT NULL AND ends_at <= ?");

  const interactionSettings = sql("SELECT * FROM meet_call_interactions WHERE workspace_id = ? AND call_id = ?");
  const putInteractionSettings = sql(`INSERT INTO meet_call_interactions (${callInteractionSettingsColumns}) VALUES (?, ?, ?, ?) ON CONFLICT (workspace_id, call_id) DO UPDATE SET ${callInteractionSettingsUpdate}`);
  const putAct = sql(`INSERT INTO meet_agent_acts (${agentActColumns}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (id) DO NOTHING`);
  const acts = sql("SELECT * FROM (SELECT * FROM meet_agent_acts WHERE workspace_id = ? AND call_id = ? ORDER BY at DESC, id DESC LIMIT ?) ORDER BY at, id");
  const getMinutesPost = sql("SELECT * FROM meet_minutes_posts WHERE workspace_id = ? AND summary_id = ?");
  const putMinutesPost = sql(`INSERT INTO meet_minutes_posts (${minutesPostColumns}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (workspace_id, summary_id) DO UPDATE SET ${minutesPostUpdate}`);
  const getFollowup = sql("SELECT * FROM meet_action_followups WHERE workspace_id = ? AND id = ?");
  const getFollowupByTodo = sql("SELECT * FROM meet_action_followups WHERE workspace_id = ? AND todo_id = ?");
  const putFollowup = sql(`INSERT INTO meet_action_followups (${actionFollowupColumns}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (id) DO UPDATE SET ${actionFollowupUpdate}`);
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
  const listExternalInvites = sql("SELECT * FROM meet_external_invites WHERE workspace_id = ? AND meeting_id = ? AND revoked_at IS NULL ORDER BY invited_at ASC, email ASC");
  const getExternalInvite = sql("SELECT * FROM meet_external_invites WHERE workspace_id = ? AND meeting_id = ? AND email = ? AND revoked_at IS NULL");
  const putExternalInvite = sql(`INSERT INTO meet_external_invites (${externalInviteColumns}) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (workspace_id, meeting_id, email) DO UPDATE SET ${externalInviteUpdate}`);
  const revokeExternalInvite = sql("UPDATE meet_external_invites SET revoked_at = ? WHERE workspace_id = ? AND meeting_id = ? AND email = ? AND revoked_at IS NULL");
  const getUserPreferences = sql("SELECT * FROM meet_user_preferences WHERE workspace_id = ? AND user_id = ?");
  const putUserPreferences = sql(`INSERT INTO meet_user_preferences (${userPreferencesColumns}) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (workspace_id, user_id) DO UPDATE SET ${userPreferencesUpdate}`);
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
    putAgentAct: (entry) => void putAct.run(...agentActValues(entry)),
    agentActs: (workspace, call, limit) => (acts.all(workspace, call, limit) as AgentActRow[]).map(agentActRow),
    meeting: (workspace, id) => { const row = meeting.get(workspace, id) as MeetingRow | undefined; return row && meetingRow(row); },
    meetingByCode: (code) => { const row = byCode.get(code) as MeetingRow | undefined; return row && meetingRow(row); },
    projectSchedule(workspace, id, change) {
      const row = meeting.get(workspace, id) as MeetingRow | undefined;
      const next = row && change(meetingRow(row));
      if (next) putMeeting.run(...meetingValues(next));
      return next;
    },
    insertMeeting: entry => reserve.run(...meetingValues(entry)).changes > 0,
    putMeeting: (entry) => void putMeeting.run(...meetingValues(entry)),
    meetingsOf: (workspace, user, limit) => (meetingsOf.all(workspace, user, user, user, limit) as MeetingRow[]).map(meetingRow),
    callFiles: (workspace, call) => (sql("SELECT DISTINCT j.value AS id FROM meet_messages AS m, json_each(m.files_json) AS j WHERE m.workspace_id = ? AND m.call_id = ? ORDER BY id").all(workspace, call) as { id: string }[]).map(({ id }) => id),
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
    polls: (workspace, call) => (polls.all(workspace, call) as PollRow[]).map(pollRow),
    poll: (workspace, id) => { const row = poll.get(workspace, id) as PollRow | undefined; return row && pollRow(row); },
    putPoll: (entry) => void putPoll.run(...pollValues(entry)),
    recordPollVoter: (workspace, id, userId, at) => recordVoter.run(workspace, id, userId, at).changes > 0,
    pollVoters: (workspace, id) => (pollVoters.all(workspace, id) as { user_id: string }[]).map((r) => r.user_id),
    putPollVote: (entry) => void putPollVote.run(...pollVoteValues(entry)),
    pollVotes: (workspace, id) => (pollVotes.all(workspace, id) as PollVoteRow[]).map(pollVoteRow),
    questions: (workspace, call) => (questions.all(workspace, call) as QuestionRow[]).map(questionRow),
    question: (workspace, id) => { const row = question.get(workspace, id) as QuestionRow | undefined; return row && questionRow(row); },
    putQuestion: (entry) => void putQuestion.run(...questionValues(entry)),
    questionVotes: (workspace, call) => (questionVotes.all(workspace, call) as { question_id: string; user_id: string }[]).map((r) => ({ question: r.question_id, userId: r.user_id })),
    setQuestionVote: (workspace, id, userId, upvote, at) => {
      if (upvote) addQuestionVote.run(workspace, id, userId, at);
      else delQuestionVote.run(workspace, id, userId);
    },
    breakout: (workspace, call) => { const row = breakout.get(workspace, call) as BreakoutRow | undefined; return row && breakoutRow(row); },
    breakoutByRoom: (workspace, roomId) => {
      for (const row of workspaceBreakouts.all(workspace) as BreakoutRow[]) {
        const parsed = breakoutRow(row);
        if (parsed.rooms.some((r) => r.id === roomId)) return parsed;
      }
      return undefined;
    },
    putBreakout: (entry) => void putBreakout.run(...breakoutValues(entry)),
    expiredBreakouts: (at) => (expiredBreakouts.all(at) as BreakoutRow[]).map(breakoutRow),
    callInteractionSettings: (workspace, call) => {
      const row = interactionSettings.get(workspace, call) as CallInteractionSettingsRow | undefined;
      return row && callInteractionSettingsRow(row);
    },
    putCallInteractionSettings: (entry) => void putInteractionSettings.run(...callInteractionSettingsValues(entry)),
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
    attendeeAgent: (workspace, meetingId, person) => { const row = getAttendeeAgent.get(workspace, meetingId, person) as AttendeeAgentRow | undefined; return row && attendeeAgentRow(row); },
    attendeeAgents: (workspace, meetingId) => (listAttendeeAgents.all(workspace, meetingId) as AttendeeAgentRow[]).map(attendeeAgentRow),
    attendeeAgentByCall: (workspace, call, person) => { const row = getAttendeeAgentByCall.get(workspace, call, person) as AttendeeAgentRow | undefined; return row && attendeeAgentRow(row); },
    putAttendeeAgent: (entry) => void putAttendeeAgent.run(...attendeeAgentValues(entry)),
    removeAttendeeAgent: (workspace, meetingId, person) => void removeAttendeeAgent.run(workspace, meetingId, person),
    attendeeNotes: (workspace, call, person) => { const row = getAttendeeNotes.get(workspace, call, person) as AttendeeNotesRow | undefined; return row && attendeeNotesRow(row); },
    attendeeNotesByMeeting: (workspace, meetingId, person) => { const row = getAttendeeNotesByMeeting.get(workspace, meetingId, person) as AttendeeNotesRow | undefined; return row && attendeeNotesRow(row); },
    attendeeNotesOfPerson: (workspace, person, limit = 20) => (listAttendeeNotesOfPerson.all(workspace, person, limit) as AttendeeNotesRow[]).map(attendeeNotesRow),
    putAttendeeNotes: (entry) => void putAttendeeNotes.run(...attendeeNotesValues(entry)),
    externalInvites: (workspace, meetingId) => (listExternalInvites.all(workspace, meetingId) as ExternalInviteRow[]).map(externalInviteRow),
    externalInviteByEmail: (workspace, meetingId, email) => {
      const row = getExternalInvite.get(workspace, meetingId, email.trim().toLowerCase()) as ExternalInviteRow | undefined;
      return row && externalInviteRow(row);
    },
    putExternalInvite: (entry) => void putExternalInvite.run(...externalInviteValues(entry)),
    revokeExternalInvite: (workspace, meetingId, email, at) => revokeExternalInvite.run(at, workspace, meetingId, email.trim().toLowerCase()).changes > 0,
    userPreferences: (workspace, user) => {
      const row = getUserPreferences.get(workspace, user) as UserPreferencesRow | undefined;
      return row && userPreferencesRow(row);
    },
    putUserPreferences: (entry) => void putUserPreferences.run(...userPreferencesValues(entry)),
  }, { readJoins: ["meeting", "meetingByCode", "breakoutByRoom", "externalInviteByEmail"], joinMethods: ["insertMeeting", "projectSchedule"] });
}
