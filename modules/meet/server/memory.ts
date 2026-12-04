import type { MeetingAgenda } from "@open-workspace/core/call-agenda";
import type {
  AgentActRecord, AgentAppointmentRecord, BreakoutSessionRecord, CallAnswerRecord, CallInteractionSettingsRecord,
  CallOpenQuestionRecord, MeetRepository, MeetingRecord, MessageRecord, PollRecord, PollVoteRecord, QuestionRecord,
} from "./repository.ts";

/* Meetings and their messages/interactions in memory: the repository's second implementation, for tests. */
export function memoryMeet(): MeetRepository {
  let state = {
    meetings: new Map<string, MeetingRecord>(),
    messages: [] as MessageRecord[],
    appointments: new Map<string, AgentAppointmentRecord>(),
    acts: [] as AgentActRecord[],
    agendas: new Map<string, { scopeKey: string; agenda: MeetingAgenda }>(),
    answers: [] as CallAnswerRecord[],
    openQuestions: [] as CallOpenQuestionRecord[],
    polls: new Map<string, PollRecord>(),
    pollVoters: new Map<string, Set<string>>(),
    pollVotes: [] as PollVoteRecord[],
    questions: new Map<string, QuestionRecord>(),
    questionVotes: new Set<string>(),
    breakouts: new Map<string, BreakoutSessionRecord>(),
    interactionSettings: new Map<string, CallInteractionSettingsRecord>(),
  };
  const key = (workspace: string, id: string) => JSON.stringify([workspace, id]);
  const voteKey = (workspace: string, question: string, userId: string) => JSON.stringify([workspace, question, userId]);
  const copy = <T>(value: T): T => structuredClone(value);
  const store: Omit<MeetRepository, "atomically"> = {
    async meeting(workspace, id) { const found = state.meetings.get(id); return found && found.workspace === workspace ? copy(found) : undefined; },
    async meetingByCode(code) { const found = [...state.meetings.values()].find((meeting) => meeting.code === code); return found && copy(found); },
    async insertMeeting(meeting) {
      if (state.meetings.has(meeting.id) || [...state.meetings.values()].some(row => row.code === meeting.code)) return false;
      state.meetings.set(meeting.id, copy(meeting));
      return true;
    },
    async putMeeting(meeting) {
      if ([...state.meetings.values()].some((entry) => entry.code === meeting.code && entry.id !== meeting.id)) throw new Error(`The code ${meeting.code} is taken.`);
      state.meetings.set(meeting.id, copy(meeting));
    },
    async meetingsOf(workspace, user, limit) {
      return [...state.meetings.values()]
        .filter((meeting) => meeting.workspace === workspace && (meeting.host === user || meeting.cohosts.includes(user) || meeting.invitees.includes(user)))
        .sort((left, right) => right.createdAt - left.createdAt || right.id.localeCompare(left.id)).slice(0, limit).map(copy);
    },
    async messages(workspace, call, limit) {
      return state.messages.filter((message) => message.workspace === workspace && message.call === call)
        .sort((left, right) => left.at - right.at || left.id.localeCompare(right.id)).slice(-limit).map(copy);
    },
    async putMessage(message) { state.messages.push(copy(message)); },
    async agentAppointment(workspace, meeting) { const found = state.appointments.get(key(workspace, meeting)); return found && copy(found); },
    async agentAppointmentOfCall(workspace, call) {
      const found = [...state.appointments.values()].find((entry) => entry.workspace === workspace && entry.call === call && entry.state === "appointed");
      return found && copy(found);
    },
    async putAgentAppointment(appointment) { state.appointments.set(key(appointment.workspace, appointment.meeting), copy(appointment)); },
    async removeAgentAppointment(workspace, meeting) { state.appointments.delete(key(workspace, meeting)); },
    async agenda(workspace, scopeKey) {
      const found = state.agendas.get(key(workspace, scopeKey));
      return found && copy(found.agenda);
    },
    async agendaByCall(workspace, call) {
      const found = [...state.agendas.values()].find((entry) => entry.agenda.workspace === workspace && entry.agenda.call === call);
      return found && copy(found.agenda);
    },
    async previousCallAgenda(workspace, meeting, excludeCall) {
      const matches = [...state.agendas.values()]
        .map((entry) => entry.agenda)
        .filter((agenda) => agenda.workspace === workspace && agenda.meeting === meeting && agenda.call !== undefined && agenda.call !== excludeCall)
        .sort((left, right) => right.updatedAt - left.updatedAt || right.revision - left.revision);
      return matches[0] && copy(matches[0]);
    },
    async putAgenda(scopeKey, agenda) {
      state.agendas.set(key(agenda.workspace, scopeKey), { scopeKey, agenda: copy(agenda) });
    },
    async putCallAnswer(answer) { state.answers.push(copy(answer)); },
    async callAnswer(workspace, call, id) {
      const found = state.answers.find((entry) => entry.workspace === workspace && entry.call === call && entry.id === id);
      return found && copy(found);
    },
    async callAnswers(workspace, call, options) {
      const visibility = options?.visibility ?? "public";
      const limit = options?.limit ?? 200;
      return state.answers
        .filter((entry) => entry.workspace === workspace && entry.call === call && entry.visibility === visibility && (visibility === "public" || entry.recipient === options?.privateFor))
        .sort((left, right) => left.at - right.at || left.id.localeCompare(right.id))
        .slice(-limit)
        .map(copy);
    },
    async setAnswerOpenQuestion(workspace, call, answerId, openQuestionId) {
      const found = state.answers.find((entry) => entry.workspace === workspace && entry.call === call && entry.id === answerId);
      if (found) found.openQuestionId = openQuestionId;
    },
    async putOpenQuestion(entry) { state.openQuestions.push(copy(entry)); },
    async openQuestions(workspace, call, limit = 200) {
      return state.openQuestions
        .filter((entry) => entry.workspace === workspace && entry.call === call)
        .sort((left, right) => left.at - right.at || left.id.localeCompare(right.id))
        .slice(-limit)
        .map(copy);
    },
    async polls(workspace, call) {
      return [...state.polls.values()]
        .filter((p) => p.workspace === workspace && p.call === call)
        .sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id))
        .map(copy);
    },
    async poll(workspace, id) {
      const found = state.polls.get(id);
      return found && found.workspace === workspace ? copy(found) : undefined;
    },
    async putPoll(poll) { state.polls.set(poll.id, copy(poll)); },
    async recordPollVoter(workspace, poll, userId) {
      const k = key(workspace, poll);
      let voters = state.pollVoters.get(k);
      if (!voters) { voters = new Set(); state.pollVoters.set(k, voters); }
      if (voters.has(userId)) return false;
      voters.add(userId);
      return true;
    },
    async pollVoters(workspace, poll) {
      return [...(state.pollVoters.get(key(workspace, poll)) ?? [])];
    },
    async putPollVote(vote) { state.pollVotes.push(copy(vote)); },
    async pollVotes(workspace, poll) {
      return state.pollVotes.filter((v) => v.workspace === workspace && v.poll === poll).map(copy);
    },
    async questions(workspace, call) {
      return [...state.questions.values()]
        .filter((q) => q.workspace === workspace && q.call === call)
        .sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id))
        .map(copy);
    },
    async question(workspace, id) {
      const found = state.questions.get(id);
      return found && found.workspace === workspace ? copy(found) : undefined;
    },
    async putQuestion(question) { state.questions.set(question.id, copy(question)); },
    async questionVotes(workspace, call) {
      const ids = new Set([...state.questions.values()].filter((q) => q.workspace === workspace && q.call === call).map((q) => q.id));
      const result: { question: string; userId: string }[] = [];
      for (const entry of state.questionVotes) {
        const [ws, q, userId] = JSON.parse(entry) as [string, string, string];
        if (ws === workspace && ids.has(q)) result.push({ question: q, userId });
      }
      return result;
    },
    async setQuestionVote(workspace, question, userId, upvote) {
      const k = voteKey(workspace, question, userId);
      if (upvote) state.questionVotes.add(k);
      else state.questionVotes.delete(k);
    },
    async breakout(workspace, call) {
      const found = state.breakouts.get(key(workspace, call));
      return found && copy(found);
    },
    async breakoutByRoom(workspace, roomId) {
      const found = [...state.breakouts.values()].find((b) => b.workspace === workspace && b.rooms.some((r) => r.id === roomId));
      return found && copy(found);
    },
    async putBreakout(session) { state.breakouts.set(key(session.workspace, session.call), copy(session)); },
    async expiredBreakouts(at) {
      return [...state.breakouts.values()]
        .filter((b) => (b.state === "open" || b.state === "closing") && b.endsAt !== undefined && b.endsAt <= at)
        .map(copy);
    },
    async callInteractionSettings(workspace, call) {
      const found = state.interactionSettings.get(key(workspace, call));
      return found && copy(found);
    },
    async putCallInteractionSettings(settings) {
      state.interactionSettings.set(key(settings.workspace, settings.call), copy(settings));
    },
    async putAgentAct(entry) {
      if (!state.acts.some((each) => each.id === entry.id)) state.acts.push(copy(entry));
    },
    async agentActs(workspace, call, limit) {
      return state.acts.filter((each) => each.workspace === workspace && each.call === call)
        .sort((left, right) => left.at - right.at || left.id.localeCompare(right.id)).slice(-limit).map(copy);
    },
  };
  let turn: Promise<unknown> = Promise.resolve();
  const inside: MeetRepository = { ...store, atomically: (change) => change(inside) };
  return {
    ...store,
    atomically<T>(change: (store: MeetRepository) => Promise<T>): Promise<T> {
      const run = turn.then(async () => {
        const before = structuredClone(state);
        try { return await change(inside); } catch (error) { state = before; throw error; }
      });
      turn = run.catch(() => undefined);
      return run;
    },
  };
}
