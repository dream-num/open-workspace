import type { AgentActRecord, AgentAppointmentRecord, MeetRepository, MeetingRecord, MessageRecord } from "./repository.ts";

/* Meetings and their messages in memory: the repository's second implementation, for tests. */
export function memoryMeet(): MeetRepository {
  let state = { meetings: new Map<string, MeetingRecord>(), messages: [] as MessageRecord[], appointments: new Map<string, AgentAppointmentRecord>(), acts: [] as AgentActRecord[] };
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
