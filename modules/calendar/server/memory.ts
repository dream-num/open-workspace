import type { BusinessCalendarRecord, BusinessCalendarVersion, CalendarRepository } from "./repository.ts";

/* Business calendars in memory: the repository's second implementation, for tests. */
export function memoryCalendar(): CalendarRepository {
  let state = { calendars: new Map<string, BusinessCalendarRecord>(), versions: new Map<string, BusinessCalendarVersion>() };
  const copy = <T>(value: T): T => structuredClone(value);
  const key = (workspace: string, id: string, version?: number) => `${workspace}\n${id}${version === undefined ? "" : `\n${version}`}`;
  const store: CalendarRepository = {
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
      const before = { calendars: new Map(state.calendars), versions: new Map(state.versions) };
      try { return await change(store); } catch (problem) { state = before; throw problem; }
    },
  };
  return store;
}
