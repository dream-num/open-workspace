import type { MeetRepository } from "@open-workspace/meet-server/repository";
import {
  agentAppointmentColumns, agentAppointmentRow, agentAppointmentUpdate, agentAppointmentValues,
  breakoutColumns, breakoutRow, breakoutUpdate, breakoutValues,
  callInteractionSettingsColumns, callInteractionSettingsRow, callInteractionSettingsUpdate, callInteractionSettingsValues,
  meetingColumns, meetingRow, meetingUpdate, meetingValues, messageRow, messageValues,
  pollColumns, pollRow, pollUpdate, pollValues, pollVoteColumns, pollVoteRow, pollVoteValues,
  questionColumns, questionRow, questionUpdate, questionValues,
  type AgentAppointmentRow, type BreakoutRow, type CallInteractionSettingsRow,
  type MeetingRow, type MessageRow, type PollRow, type PollVoteRow, type QuestionRow,
} from "../schema/meet.ts";
import { repositoryOf, type SqliteDatabase } from "./database.ts";

const insert = `INSERT INTO meet_meetings (${meetingColumns}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`;

export function sqliteMeet(database: SqliteDatabase): MeetRepository {
  const sql = (text: string) => database.prepare(text);
  const meeting = sql("SELECT * FROM meet_meetings WHERE workspace_id = ? AND id = ?");
  const byCode = sql("SELECT * FROM meet_meetings WHERE code = ?");
  const reserve = sql(`${insert} ON CONFLICT DO NOTHING`);
  const putMeeting = sql(`${insert} ON CONFLICT (id) DO UPDATE SET ${meetingUpdate}`);
  const meetingsOf = sql(`SELECT * FROM meet_meetings WHERE workspace_id = ? AND (host = ? OR EXISTS (SELECT 1 FROM json_each(cohosts) WHERE value = ?)
    OR EXISTS (SELECT 1 FROM json_each(invitees) WHERE value = ?)) ORDER BY created_at DESC, id DESC LIMIT ?`);
  const messages = sql("SELECT * FROM (SELECT * FROM meet_messages WHERE workspace_id = ? AND call_id = ? ORDER BY at DESC, id DESC LIMIT ?) ORDER BY at, id");
  const putMessage = sql("INSERT INTO meet_messages (id, workspace_id, meeting_id, call_id, author, author_name, body, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)");
  const appointment = sql("SELECT * FROM meet_agent_appointments WHERE workspace_id = ? AND meeting_id = ?");
  const appointmentOfCall = sql("SELECT * FROM meet_agent_appointments WHERE workspace_id = ? AND call_id = ? AND state = 'appointed'");
  const putAppointment = sql(`INSERT INTO meet_agent_appointments (${agentAppointmentColumns}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (workspace_id, meeting_id) DO UPDATE SET ${agentAppointmentUpdate}`);
  const removeAppointment = sql("DELETE FROM meet_agent_appointments WHERE workspace_id = ? AND meeting_id = ?");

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

  return repositoryOf<MeetRepository>(database, {
    agentAppointment: (workspace, id) => { const row = appointment.get(workspace, id) as AgentAppointmentRow | undefined; return row && agentAppointmentRow(row); },
    agentAppointmentOfCall: (workspace, call) => { const row = appointmentOfCall.get(workspace, call) as AgentAppointmentRow | undefined; return row && agentAppointmentRow(row); },
    putAgentAppointment: (entry) => void putAppointment.run(...agentAppointmentValues(entry)),
    removeAgentAppointment: (workspace, id) => void removeAppointment.run(workspace, id),
    meeting: (workspace, id) => { const row = meeting.get(workspace, id) as MeetingRow | undefined; return row && meetingRow(row); },
    meetingByCode: (code) => { const row = byCode.get(code) as MeetingRow | undefined; return row && meetingRow(row); },
    insertMeeting: entry => reserve.run(...meetingValues(entry)).changes > 0,
    putMeeting: (entry) => void putMeeting.run(...meetingValues(entry)),
    meetingsOf: (workspace, user, limit) => (meetingsOf.all(workspace, user, user, user, limit) as MeetingRow[]).map(meetingRow),
    messages: (workspace, call, limit) => (messages.all(workspace, call, limit) as MessageRow[]).map(messageRow),
    putMessage: (entry) => void putMessage.run(...messageValues(entry)),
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
  }, { readJoins: ["meeting", "meetingByCode", "breakoutByRoom"], joinMethods: ["insertMeeting"] });
}
