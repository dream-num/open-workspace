import type { MeetingAgenda } from "@open-workspace/core/call-agenda";
import type { ActionFollowupRecord, AgentAppointmentRecord, CallAnswerRecord, CallOpenQuestionRecord, MeetRepository, MeetingRecord, MessageRecord, MinutesPostRecord } from "./repository.ts";

/* Meetings and their messages in memory: the repository's second implementation, for tests. */
export function memoryMeet(): MeetRepository {
  let state = {
    meetings: new Map<string, MeetingRecord>(),
    messages: [] as MessageRecord[],
    appointments: new Map<string, AgentAppointmentRecord>(),
    agendas: new Map<string, { scopeKey: string; agenda: MeetingAgenda }>(),
    answers: [] as CallAnswerRecord[],
    openQuestions: [] as CallOpenQuestionRecord[],
    minutesPosts: new Map<string, MinutesPostRecord>(),
    actionFollowups: new Map<string, ActionFollowupRecord>(),
  };
  const key = (workspace: string, meeting: string) => JSON.stringify([workspace, meeting]);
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
    async minutesPost(workspace, summary) {
      const found = state.minutesPosts.get(key(workspace, summary));
      return found && copy(found);
    },
    async minutesPosts(workspace, filter) {
      const limit = filter?.limit ?? 100;
      return [...state.minutesPosts.values()]
        .filter((entry) => entry.workspace === workspace
          && (!filter?.meeting || entry.meeting === filter.meeting)
          && (!filter?.call || entry.call === filter.call))
        .sort((left, right) => right.updatedAt - left.updatedAt || right.summary.localeCompare(left.summary))
        .slice(0, limit)
        .map(copy);
    },
    async putMinutesPost(record) {
      state.minutesPosts.set(key(record.workspace, record.summary), copy(record));
    },
    async actionFollowup(workspace, id) {
      const found = state.actionFollowups.get(key(workspace, id));
      return found && copy(found);
    },
    async actionFollowupByTodo(workspace, todoId) {
      const found = [...state.actionFollowups.values()].find((entry) => entry.workspace === workspace && entry.todoId === todoId);
      return found && copy(found);
    },
    async actionFollowups(workspace, filter) {
      const limit = filter?.limit ?? 200;
      return [...state.actionFollowups.values()]
        .filter((entry) => entry.workspace === workspace
          && (!filter?.meeting || entry.meeting === filter.meeting)
          && (!filter?.call || entry.call === filter.call)
          && (!filter?.owner || entry.owner === filter.owner)
          && (!filter?.host || entry.host === filter.host)
          && (!filter?.state || entry.state === filter.state))
        .sort((left, right) => left.createdAt - right.createdAt || left.id.localeCompare(right.id))
        .slice(0, limit)
        .map(copy);
    },
    async putActionFollowup(record) {
      state.actionFollowups.set(key(record.workspace, record.id), copy(record));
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
