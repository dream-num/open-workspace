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
import { repositoryOf, type PostgresDatabase } from "./database.ts";

const insert = `INSERT INTO meet_meetings (${meetingColumns}) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22, $23)`;

export function postgresMeet(database: PostgresDatabase): MeetRepository {
  return repositoryOf<MeetRepository>(database, {
    meeting: async (on, workspace, id) => { const row = (await on.query<MeetingRow>("SELECT * FROM meet_meetings WHERE workspace_id = $1 AND id = $2", [workspace, id])).rows[0]; return row && meetingRow(row); },
    meetingByCode: async (on, code) => { const row = (await on.query<MeetingRow>("SELECT * FROM meet_meetings WHERE code = $1", [code])).rows[0]; return row && meetingRow(row); },
    async projectSchedule(on, workspace, id, change) {
      const row = (await on.query<MeetingRow>("SELECT * FROM meet_meetings WHERE workspace_id = $1 AND id = $2 FOR UPDATE", [workspace, id])).rows[0];
      const next = row && change(meetingRow(row));
      if (next) await on.query(`${insert} ON CONFLICT (id) DO UPDATE SET ${meetingUpdate}`, meetingValues(next));
      return next;
    },
    insertMeeting: async (on, entry) => Boolean((await on.query(`${insert} ON CONFLICT DO NOTHING`, meetingValues(entry))).rowCount),
    async putMeeting(on, entry) {
      await on.query(`${insert} ON CONFLICT (id) DO UPDATE SET ${meetingUpdate}`, meetingValues(entry));
    },
    meetingsOf: async (on, workspace, user, limit) => (await on.query<MeetingRow>(`SELECT * FROM meet_meetings WHERE workspace_id = $1
      AND COALESCE((calendar_schedule::jsonb->>'cancelled')::boolean, false) = false AND (host = $2 OR cohosts::jsonb ? $2 OR invitees::jsonb ? $2) ORDER BY created_at DESC, id DESC LIMIT $3`, [workspace, user, limit])).rows.map(meetingRow),
    callFiles: async (on, workspace, call) => (await on.query<{ id: string }>("SELECT DISTINCT jsonb_array_elements_text(files_json::jsonb) AS id FROM meet_messages WHERE workspace_id = $1 AND call_id = $2 AND files_json IS NOT NULL ORDER BY id", [workspace, call])).rows.map(({ id }) => id),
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
    async putAgentAct(on, entry) {
      await on.query(`INSERT INTO meet_agent_acts (${agentActColumns}) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12) ON CONFLICT (id) DO NOTHING`, agentActValues(entry));
    },
    agentActs: async (on, workspace, call, limit) => (await on.query<AgentActRow>(`SELECT * FROM (SELECT * FROM meet_agent_acts WHERE workspace_id = $1 AND call_id = $2
      ORDER BY at DESC, id DESC LIMIT $3) latest ORDER BY at, id`, [workspace, call, limit])).rows.map(agentActRow),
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
      await on.query(`INSERT INTO meet_messages (${messageColumns}) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`, messageValues(entry));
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
    polls: async (on, workspace, call) =>
      (await on.query<PollRow>("SELECT * FROM meet_polls WHERE workspace_id = $1 AND call_id = $2 ORDER BY created_at, id", [workspace, call])).rows.map(pollRow),
    poll: async (on, workspace, id) => {
      const row = (await on.query<PollRow>("SELECT * FROM meet_polls WHERE workspace_id = $1 AND id = $2", [workspace, id])).rows[0];
      return row && pollRow(row);
    },
    async putPoll(on, entry) {
      await on.query(`INSERT INTO meet_polls (${pollColumns}) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17) ON CONFLICT (id) DO UPDATE SET ${pollUpdate}`, pollValues(entry));
    },
    recordPollVoter: async (on, workspace, id, userId, at) =>
      Boolean((await on.query("INSERT INTO meet_poll_voters (workspace_id, poll_id, user_id, voted_at) VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING", [workspace, id, userId, at])).rowCount),
    pollVoters: async (on, workspace, id) =>
      (await on.query<{ user_id: string }>("SELECT user_id FROM meet_poll_voters WHERE workspace_id = $1 AND poll_id = $2", [workspace, id])).rows.map((r) => r.user_id),
    async putPollVote(on, entry) {
      await on.query(`INSERT INTO meet_poll_votes (${pollVoteColumns}) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`, pollVoteValues(entry));
    },
    pollVotes: async (on, workspace, id) =>
      (await on.query<PollVoteRow>("SELECT * FROM meet_poll_votes WHERE workspace_id = $1 AND poll_id = $2 ORDER BY voted_at, id", [workspace, id])).rows.map(pollVoteRow),
    questions: async (on, workspace, call) =>
      (await on.query<QuestionRow>("SELECT * FROM meet_questions WHERE workspace_id = $1 AND call_id = $2 ORDER BY created_at, id", [workspace, call])).rows.map(questionRow),
    question: async (on, workspace, id) => {
      const row = (await on.query<QuestionRow>("SELECT * FROM meet_questions WHERE workspace_id = $1 AND id = $2", [workspace, id])).rows[0];
      return row && questionRow(row);
    },
    async putQuestion(on, entry) {
      await on.query(`INSERT INTO meet_questions (${questionColumns}) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15) ON CONFLICT (id) DO UPDATE SET ${questionUpdate}`, questionValues(entry));
    },
    questionVotes: async (on, workspace, call) =>
      (await on.query<{ question_id: string; user_id: string }>(`SELECT qv.question_id, qv.user_id FROM meet_question_votes qv
        JOIN meet_questions q ON q.id = qv.question_id AND q.workspace_id = qv.workspace_id
        WHERE qv.workspace_id = $1 AND q.call_id = $2`, [workspace, call])).rows.map((r) => ({ question: r.question_id, userId: r.user_id })),
    async setQuestionVote(on, workspace, id, userId, upvote, at) {
      if (upvote) await on.query("INSERT INTO meet_question_votes (workspace_id, question_id, user_id, voted_at) VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING", [workspace, id, userId, at]);
      else await on.query("DELETE FROM meet_question_votes WHERE workspace_id = $1 AND question_id = $2 AND user_id = $3", [workspace, id, userId]);
    },
    breakout: async (on, workspace, call) => {
      const row = (await on.query<BreakoutRow>("SELECT * FROM meet_breakouts WHERE workspace_id = $1 AND call_id = $2", [workspace, call])).rows[0];
      return row && breakoutRow(row);
    },
    breakoutByRoom: async (on, workspace, roomId) => {
      const rows = (await on.query<BreakoutRow>("SELECT * FROM meet_breakouts WHERE workspace_id = $1", [workspace])).rows;
      for (const row of rows) {
        const parsed = breakoutRow(row);
        if (parsed.rooms.some((r) => r.id === roomId)) return parsed;
      }
      return undefined;
    },
    async putBreakout(on, entry) {
      await on.query(`INSERT INTO meet_breakouts (${breakoutColumns}) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) ON CONFLICT (workspace_id, call_id) DO UPDATE SET ${breakoutUpdate}`, breakoutValues(entry));
    },
    expiredBreakouts: async (on, at) =>
      (await on.query<BreakoutRow>("SELECT * FROM meet_breakouts WHERE state IN ('open', 'closing') AND ends_at IS NOT NULL AND ends_at <= $1", [at])).rows.map(breakoutRow),
    callInteractionSettings: async (on, workspace, call) => {
      const row = (await on.query<CallInteractionSettingsRow>("SELECT * FROM meet_call_interactions WHERE workspace_id = $1 AND call_id = $2", [workspace, call])).rows[0];
      return row && callInteractionSettingsRow(row);
    },
    async putCallInteractionSettings(on, entry) {
      await on.query(`INSERT INTO meet_call_interactions (${callInteractionSettingsColumns}) VALUES ($1, $2, $3, $4) ON CONFLICT (workspace_id, call_id) DO UPDATE SET ${callInteractionSettingsUpdate}`, callInteractionSettingsValues(entry));
    },
    minutesPost: async (on, workspace, summary) => {
      const row = (await on.query<MinutesPostRow>("SELECT * FROM meet_minutes_posts WHERE workspace_id = $1 AND summary_id = $2", [workspace, summary])).rows[0];
      return row && minutesPostRow(row);
    },
    minutesPosts: async (on, workspace, filter) => {
      const clauses = ["workspace_id = $1"];
      const params: unknown[] = [workspace];
      if (filter?.meeting) { params.push(filter.meeting); clauses.push(`meeting_id = $${params.length}`); }
      if (filter?.call) { params.push(filter.call); clauses.push(`call_id = $${params.length}`); }
      params.push(filter?.limit ?? 100);
      return (await on.query<MinutesPostRow>(`SELECT * FROM meet_minutes_posts WHERE ${clauses.join(" AND ")} ORDER BY updated_at DESC, summary_id DESC LIMIT $${params.length}`, params)).rows.map(minutesPostRow);
    },
    async putMinutesPost(on, entry) {
      await on.query(`INSERT INTO meet_minutes_posts (${minutesPostColumns}) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18)
        ON CONFLICT (workspace_id, summary_id) DO UPDATE SET ${minutesPostUpdate}`, minutesPostValues(entry));
    },
    actionFollowup: async (on, workspace, id) => {
      const row = (await on.query<ActionFollowupRow>("SELECT * FROM meet_action_followups WHERE workspace_id = $1 AND id = $2", [workspace, id])).rows[0];
      return row && actionFollowupRow(row);
    },
    actionFollowupByTodo: async (on, workspace, todoId) => {
      const row = (await on.query<ActionFollowupRow>("SELECT * FROM meet_action_followups WHERE workspace_id = $1 AND todo_id = $2", [workspace, todoId])).rows[0];
      return row && actionFollowupRow(row);
    },
    actionFollowups: async (on, workspace, filter) => {
      const clauses = ["workspace_id = $1"];
      const params: unknown[] = [workspace];
      if (filter?.meeting) { params.push(filter.meeting); clauses.push(`meeting_id = $${params.length}`); }
      if (filter?.call) { params.push(filter.call); clauses.push(`call_id = $${params.length}`); }
      if (filter?.owner) { params.push(filter.owner); clauses.push(`owner = $${params.length}`); }
      if (filter?.host) { params.push(filter.host); clauses.push(`host = $${params.length}`); }
      if (filter?.state) { params.push(filter.state); clauses.push(`state = $${params.length}`); }
      params.push(filter?.limit ?? 200);
      return (await on.query<ActionFollowupRow>(`SELECT * FROM meet_action_followups WHERE ${clauses.join(" AND ")} ORDER BY created_at ASC, id ASC LIMIT $${params.length}`, params)).rows.map(actionFollowupRow);
    },
    async putActionFollowup(on, entry) {
      await on.query(`INSERT INTO meet_action_followups (${actionFollowupColumns}) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16)
        ON CONFLICT (id) DO UPDATE SET ${actionFollowupUpdate}`, actionFollowupValues(entry));
    },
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
    externalInvites: async (on, workspace, meetingId) =>
      (await on.query<ExternalInviteRow>("SELECT * FROM meet_external_invites WHERE workspace_id = $1 AND meeting_id = $2 AND revoked_at IS NULL ORDER BY invited_at ASC, email ASC", [workspace, meetingId])).rows.map(externalInviteRow),
    externalInviteByEmail: async (on, workspace, meetingId, email) => {
      const row = (await on.query<ExternalInviteRow>("SELECT * FROM meet_external_invites WHERE workspace_id = $1 AND meeting_id = $2 AND email = $3 AND revoked_at IS NULL", [workspace, meetingId, email.trim().toLowerCase()])).rows[0];
      return row && externalInviteRow(row);
    },
    async putExternalInvite(on, entry) {
      await on.query(`INSERT INTO meet_external_invites (${externalInviteColumns}) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
        ON CONFLICT (workspace_id, meeting_id, email) DO UPDATE SET ${externalInviteUpdate}`, externalInviteValues(entry));
    },
    revokeExternalInvite: async (on, workspace, meetingId, email, at) =>
      Boolean((await on.query("UPDATE meet_external_invites SET revoked_at = $1 WHERE workspace_id = $2 AND meeting_id = $3 AND email = $4 AND revoked_at IS NULL", [at, workspace, meetingId, email.trim().toLowerCase()])).rowCount),
    userPreferences: async (on, workspace, user) => {
      const row = (await on.query<UserPreferencesRow>("SELECT * FROM meet_user_preferences WHERE workspace_id = $1 AND user_id = $2", [workspace, user])).rows[0];
      return row && userPreferencesRow(row);
    },
    async putUserPreferences(on, entry) {
      await on.query(`INSERT INTO meet_user_preferences (${userPreferencesColumns}) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
        ON CONFLICT (workspace_id, user_id) DO UPDATE SET ${userPreferencesUpdate}`, userPreferencesValues(entry));
    },
  }, { lock: "meet", readJoins: ["meeting", "meetingByCode", "breakoutByRoom", "externalInviteByEmail"], joinMethods: ["insertMeeting", "projectSchedule"] });
}
