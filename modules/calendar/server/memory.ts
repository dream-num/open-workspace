import { inviteesOf, type BusinessCalendarRecord, type BusinessCalendarVersion, type CalendarRecord, type CalendarRepository, type EventRecord } from "./repository.ts";

/* Calendars, events and business calendars in memory: the repository's second implementation, for tests. */
export function memoryCalendar(): CalendarRepository {
  let state = {
    calendars: new Map<string, BusinessCalendarRecord>(), versions: new Map<string, BusinessCalendarVersion>(),
    owned: new Map<string, CalendarRecord>(), events: new Map<string, EventRecord>(),
  };
  const copy = <T>(value: T): T => structuredClone(value);
  const key = (workspace: string, id: string, version?: number) => `${workspace}\n${id}${version === undefined ? "" : `\n${version}`}`;
  const overlaps = (event: EventRecord, from: number, to: number) => event.firstAt < to && (event.lastAt === null || event.lastAt > from);
  const store: CalendarRepository = {
    async calendars(workspace, owner) {
      return [...state.owned.values()].filter((calendar) => calendar.workspace === workspace && calendar.owner === owner)
        .sort((left, right) => Number(right.primary) - Number(left.primary) || left.createdAt - right.createdAt || left.id.localeCompare(right.id)).map(copy);
    },
    async calendar(workspace, id) { const found = state.owned.get(key(workspace, id)); return found && copy(found); },
    async putCalendar(calendar) { state.owned.set(key(calendar.workspace, calendar.id), copy(calendar)); },
    async removeCalendar(workspace, id) {
      state.owned.delete(key(workspace, id));
      for (const [at, event] of state.events) if (event.workspace === workspace && event.calendar === id) state.events.delete(at);
    },
    async events(workspace, calendars, from, to) {
      return [...state.events.values()].filter((event) => event.workspace === workspace && calendars.includes(event.calendar) && overlaps(event, from, to)).map(copy);
    },
    async invitations(workspace, person, from, to) {
      return [...state.events.values()].filter((event) => event.workspace === workspace && inviteesOf(event).includes(person) && overlaps(event, from, to)).map(copy);
    },
    async event(workspace, id) { const found = state.events.get(key(workspace, id)); return found && copy(found); },
    async eventByUid(workspace, calendar, uid) {
      const found = [...state.events.values()].find((event) => event.workspace === workspace && event.calendar === calendar && event.series.uid === uid);
      return found && copy(found);
    },
    async putEvent(event) { state.events.set(key(event.workspace, event.id), copy(event)); },
    async removeEvent(workspace, id) { state.events.delete(key(workspace, id)); },

    async businessCalendars(workspace) {
      return [...state.calendars.values()].filter((calendar) => calendar.workspace === workspace).sort((left, right) => left.createdAt - right.createdAt || left.id.localeCompare(right.id)).map(copy);
    },
    async businessCalendar(workspace, id) { const found = state.calendars.get(key(workspace, id)); return found && copy(found); },
    async putBusinessCalendar(calendar) { state.calendars.set(key(calendar.workspace, calendar.id), copy(calendar)); },
    async addBusinessCalendarVersion(version) {
      const at = key(version.workspace, version.calendar, version.version);
      if (state.versions.has(at)) return false;
      state.versions.set(at, copy(version));
      return true;
    },
    async businessCalendarVersion(workspace, calendar, version) { const found = state.versions.get(key(workspace, calendar, version)); return found && copy(found); },
    async businessCalendarVersions(workspace, calendar) {
      return [...state.versions.values()].filter((version) => version.workspace === workspace && version.calendar === calendar).sort((left, right) => right.version - left.version).map(copy);
    },
    async atomically(change) {
      const before = { calendars: new Map(state.calendars), versions: new Map(state.versions), owned: new Map(state.owned), events: new Map(state.events) };
      try { return await change(store); } catch (problem) { state = before; throw problem; }
    },
  };
  return store;
}
