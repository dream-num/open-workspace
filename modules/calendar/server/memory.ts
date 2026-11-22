import type { BusinessCalendar } from "@open-workspace/core/time";
import type { CalendarListEntry, CalendarRepository, StoredCalendar, StoredEvent } from "./repository.ts";

/* Calendars and events in memory: the repository's second implementation, for tests. */
export function memoryCalendar(): CalendarRepository {
  let state = {
    calendars: new Map<string, StoredCalendar>(), lists: [] as CalendarListEntry[], events: new Map<string, StoredEvent>(),
    business: [] as (BusinessCalendar & { workspace: string })[],
  };
  const copy = <T>(value: T): T => structuredClone(value);
  const meets = (event: StoredEvent, from: number, to: number) => event.rangeStart < to && event.rangeEnd > from;
  const withOverrides = (found: StoredEvent[]) => {
    const series = new Set(found.filter((event) => event.recurrence).map((event) => event.id));
    const extra = [...state.events.values()].filter((event) => event.seriesId && series.has(event.seriesId) && !found.includes(event));
    return [...found, ...extra].sort((left, right) => left.rangeStart - right.rangeStart || left.id.localeCompare(right.id)).map(copy);
  };
  const store: CalendarRepository = {
    async calendar(workspace, id) { const found = state.calendars.get(id); return found?.workspace === workspace ? copy(found) : undefined; },
    async calendars(workspace, ids) { return ids.map((id) => state.calendars.get(id)).filter((found): found is StoredCalendar => found?.workspace === workspace).map(copy); },
    async owned(workspace, owner) {
      return [...state.calendars.values()].filter((found) => found.workspace === workspace && found.owner.id === owner)
        .sort((left, right) => Number(right.primary) - Number(left.primary) || left.name.localeCompare(right.name) || left.id.localeCompare(right.id)).map(copy);
    },
    async putCalendar(calendar, expectedVersion) {
      const there = state.calendars.get(calendar.id);
      if (expectedVersion !== undefined && (there?.version ?? 0) !== expectedVersion) return false;
      if (calendar.primary && [...state.calendars.values()].some((found) => found.id !== calendar.id && found.primary && found.workspace === calendar.workspace && found.owner.id === calendar.owner.id)) {
        throw new Error("A person has one first calendar.");
      }
      state.calendars.set(calendar.id, copy(calendar));
      return true;
    },
    async removeCalendar(workspace, id) {
      if (state.calendars.get(id)?.workspace !== workspace) return;
      state.calendars.delete(id);
      state.lists = state.lists.filter((entry) => entry.calendar !== id);
      for (const [key, event] of state.events) if (event.calendar === id) state.events.delete(key);
    },
    async list(workspace, user) {
      return state.lists.filter((entry) => entry.workspace === workspace && entry.user === user).sort((left, right) => left.addedAt - right.addedAt || left.calendar.localeCompare(right.calendar)).map(copy);
    },
    async putListEntry(entry) {
      state.lists = [...state.lists.filter((found) => !(found.workspace === entry.workspace && found.user === entry.user && found.calendar === entry.calendar)), copy(entry)];
    },
    async removeListEntry(workspace, user, calendar) {
      state.lists = state.lists.filter((found) => !(found.workspace === workspace && found.user === user && found.calendar === calendar));
    },
    async event(workspace, id) { const found = state.events.get(id); return found?.workspace === workspace ? copy(found) : undefined; },
    async events(workspace, calendars, from, to) {
      return withOverrides([...state.events.values()].filter((event) => event.workspace === workspace && calendars.includes(event.calendar) && !event.seriesId && meets(event, from, to)));
    },
    async invited(workspace, user, from, to) {
      return withOverrides([...state.events.values()].filter((event) => event.workspace === workspace && !event.seriesId && meets(event, from, to) && event.attendees.some((attendee) => attendee.id === user)));
    },
    async overrides(workspace, series) {
      return [...state.events.values()].filter((event) => event.workspace === workspace && event.seriesId === series).sort((left, right) => left.recurrenceId!.localeCompare(right.recurrenceId!)).map(copy);
    },
    async bySource(workspace, calendar, uid) {
      const found = [...state.events.values()].find((event) => event.workspace === workspace && event.calendar === calendar && !event.seriesId && event.source?.uid === uid);
      return found && copy(found);
    },
    async putEvent(event, expectedVersion) {
      const there = state.events.get(event.id);
      if (expectedVersion !== undefined && (there?.version ?? 0) !== expectedVersion) return false;
      state.events.set(event.id, copy(event));
      return true;
    },
    async removeEvent(workspace, id) {
      if (state.events.get(id)?.workspace !== workspace) return;
      state.events.delete(id);
      for (const [key, event] of state.events) if (event.seriesId === id) state.events.delete(key);
    },
    async resolvedWithOtherRules(rules, after, limit) {
      return [...state.events.values()].filter((event) => !event.allDay && event.timeZoneRules !== undefined && event.timeZoneRules !== rules && event.rangeEnd > after)
        .sort((left, right) => left.id.localeCompare(right.id)).slice(0, limit).map(copy);
    },
    async businessCalendars(workspace) {
      const latest = new Map<string, BusinessCalendar & { workspace: string }>();
      for (const entry of state.business) {
        if (entry.workspace !== workspace) continue;
        if ((latest.get(entry.id)?.version ?? 0) < entry.version) latest.set(entry.id, entry);
      }
      return [...latest.values()].sort((left, right) => left.name.localeCompare(right.name) || left.id.localeCompare(right.id)).map(({ workspace: _workspace, ...entry }) => copy(entry as BusinessCalendar));
    },
    async businessCalendar(workspace, id, version) {
      const versions = state.business.filter((entry) => entry.workspace === workspace && entry.id === id).sort((left, right) => right.version - left.version);
      const found = version === undefined ? versions[0] : versions.find((entry) => entry.version === version);
      if (!found) return undefined;
      const { workspace: _workspace, ...entry } = found;
      return copy(entry as BusinessCalendar);
    },
    async putBusinessCalendar(workspace, calendar) {
      const latest = Math.max(0, ...state.business.filter((entry) => entry.workspace === workspace && entry.id === calendar.id).map((entry) => entry.version));
      if (calendar.version !== latest + 1) return false;
      state.business.push({ ...copy(calendar), workspace });
      return true;
    },
    async atomically(change) {
      const before = structuredClone(state);
      try { return await change(store); } catch (error) { state = before; throw error; }
    },
  };
  return store;
}
