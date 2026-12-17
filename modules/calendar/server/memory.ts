import {
  inviteesOf, type AppointmentScheduleRecord, type BuildingRecord, type BusinessCalendarRecord, type BusinessCalendarVersion,
  type CalendarRecord, type CalendarRepository, type CalendarSubscriptionRecord, type EventRecord, type EventReminder,
  type GuestAppointmentRecord, type MailImportRecord, type ResourceRecord, type WorkLocationRecord,
} from "./repository.ts";

/* Calendars, events and business calendars in memory: the repository's second implementation, for tests. */
export function memoryCalendar(): CalendarRepository {
  let state = {
    calendars: new Map<string, BusinessCalendarRecord>(), versions: new Map<string, BusinessCalendarVersion>(),
    schedules: new Map<string, AppointmentScheduleRecord>(), bookings: new Map<string, GuestAppointmentRecord>(),
    owned: new Map<string, CalendarRecord>(), events: new Map<string, EventRecord>(), reminders: new Map<string, Map<string, EventReminder>>(),
    buildings: new Map<string, BuildingRecord>(), resources: new Map<string, ResourceRecord>(),
    workLocations: new Map<string, WorkLocationRecord>(), subscriptions: new Map<string, CalendarSubscriptionRecord>(),
    mailImports: new Map<string, MailImportRecord>(),
  };
  const copy = <T>(value: T): T => structuredClone(value);
  const key = (workspace: string, id: string, version?: number) => `${workspace}\n${id}${version === undefined ? "" : `\n${version}`}`;
  const overlaps = (event: EventRecord, from: number, to: number) => event.firstAt < to && (event.lastAt === null || event.lastAt > from);
  const store: Omit<CalendarRepository, "atomically"> = {
    async listForIndex(workspace, after, limit) {
      return [...state.events.values()].filter(row => row.workspace === workspace && row.id > after).map(row => row.id).sort().slice(0, limit);
    },
    async reminder(workspace, event, person) { return copy(state.reminders.get(key(workspace, event))?.get(person)); },
    async reminders(workspace, event) { return [...state.reminders.get(key(workspace, event))?.values() ?? []].map(copy); },
    async reminderEvents(workspace, person) {
      return [...state.events.values()].filter(event => {
        const reminders = state.reminders.get(key(workspace, event.id));
        return event.workspace === workspace && (person === undefined ? reminders?.size : reminders?.has(person));
      }).map(event => event.id);
    },
    async saveReminder(workspace, event, reminder) {
      const at = key(workspace, event), rows = state.reminders.get(at) ?? new Map<string, EventReminder>();
      rows.set(reminder.person, copy(reminder)); state.reminders.set(at, rows);
    },
    async removeReminder(workspace, event, person) { state.reminders.get(key(workspace, event))?.delete(person); },
    async calendars(workspace, owner) {
      return [...state.owned.values()].filter((calendar) => calendar.workspace === workspace && calendar.owner === owner)
        .sort((left, right) => Number(right.primary) - Number(left.primary) || left.createdAt - right.createdAt || left.id.localeCompare(right.id)).map(copy);
    },
    async workspaceCalendars(workspace) {
      return [...state.owned.values()].filter((calendar) => calendar.workspace === workspace)
        .sort((left, right) => Number(right.primary) - Number(left.primary) || left.createdAt - right.createdAt || left.id.localeCompare(right.id)).map(copy);
    },
    async calendar(workspace, id) { const found = state.owned.get(key(workspace, id)); return found && copy(found); },
    async putCalendar(calendar) { state.owned.set(key(calendar.workspace, calendar.id), copy(calendar)); },
    async removeCalendar(workspace, id) {
      state.owned.delete(key(workspace, id));
      for (const [at, s] of state.schedules) if (s.workspace === workspace && s.calendar === id) state.schedules.delete(at);
      for (const [at, b] of state.bookings) if (b.workspace === workspace && b.calendar === id) state.bookings.delete(at);
      for (const [at, s] of state.subscriptions) if (s.workspace === workspace && s.calendar === id) state.subscriptions.delete(at);
      for (const [at, event] of state.events) if (event.workspace === workspace && event.calendar === id) { state.events.delete(at); state.reminders.delete(at); }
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
    async removeEvent(workspace, id) { state.events.delete(key(workspace, id)); state.reminders.delete(key(workspace, id)); },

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
    async publishedSchedules(workspace) {
      return [...state.schedules.values()].filter(s => s.workspace === workspace && s.publicId).map(copy);
    },
    async appointmentSchedules(workspace, calendar) {
      return [...state.schedules.values()].filter(s => s.workspace === workspace && s.calendar === calendar).sort((a,b) => a.id.localeCompare(b.id)).map(copy);
    },
    async appointmentSchedule(workspace, id) { const s = state.schedules.get(key(workspace, id)); return s && copy(s); },
    async publishedSchedule(id) { const s = [...state.schedules.values()].find(s => s.publicId === id); return s && copy(s); },
    async putSchedule(s, expected) {
      const id = key(s.workspace, s.id);
      if ((state.schedules.get(id)?.version ?? null) !== expected) return false;
      state.schedules.set(id, copy(s));
      return true;
    },
    async guestRequest(publicId, request) {
      const b = [...state.bookings.values()].find(b => b.publicId === publicId && b.requestId === request);
      return b && copy(b);
    },
    async booking(workspace, id) { const b = state.bookings.get(key(workspace, id)); return b && copy(b); },
    async managedBooking(hash) { const b = [...state.bookings.values()].find(b => b.manageHash === hash); return b && copy(b); },
    async bookingsIn(workspace, calendar, from, to) {
      return [...state.bookings.values()].filter(b => b.workspace === workspace && b.calendar === calendar && !b.cancelled && Date.parse(b.start) < to && Date.parse(b.end) > from).map(copy);
    },
    async putBooking(b) { state.bookings.set(key(b.workspace, b.id), copy(b)); },
    async buildings(workspace) {
      return [...state.buildings.values()].filter((b) => b.workspace === workspace).sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id)).map(copy);
    },
    async building(workspace, id) { const found = state.buildings.get(key(workspace, id)); return found && copy(found); },
    async putBuilding(entry) { state.buildings.set(key(entry.workspace, entry.id), copy(entry)); },
    async removeBuilding(workspace, id) {
      state.buildings.delete(key(workspace, id));
      for (const res of state.resources.values()) if (res.workspace === workspace && res.buildingId === id) delete res.buildingId;
      for (const wl of state.workLocations.values()) {
        if (wl.workspace === workspace && wl.buildingId === id) { wl.kind = "office"; delete wl.buildingId; }
      }
    },
    async resources(workspace) {
      return [...state.resources.values()].filter((r) => r.workspace === workspace).sort((a, b) => a.kind.localeCompare(b.kind) || a.name.localeCompare(b.name) || a.id.localeCompare(b.id)).map(copy);
    },
    async resource(workspace, id) { const found = state.resources.get(key(workspace, id)); return found && copy(found); },
    async putResource(entry) { state.resources.set(key(entry.workspace, entry.id), copy(entry)); },
    async removeResource(workspace, id) {
      state.resources.delete(key(workspace, id));
      for (const ev of state.events.values()) {
        if (ev.workspace === workspace && ev.resources?.length) {
          const remaining = ev.resources.filter((r) => r.resourceId !== id);
          if (remaining.length > 0) ev.resources = remaining;
          else delete ev.resources;
        }
      }
    },
    async resourceEvents(workspace, resourceIds, from, to) {
      const wanted = new Set(resourceIds);
      return [...state.events.values()].filter((ev) => ev.workspace === workspace && overlaps(ev, from, to)
        && (ev.resources ?? []).some((r) => r.status === "accepted" && wanted.has(r.resourceId))).map(copy);
    },
    async workLocations(workspace, people, dates) {
      const peopleSet = new Set(people);
      const dateSet = dates ? new Set(dates) : undefined;
      return [...state.workLocations.values()].filter((row) => row.workspace === workspace && peopleSet.has(row.person)
        && (!dateSet || row.date.startsWith("weekly:") || dateSet.has(row.date))).sort((a, b) => a.person.localeCompare(b.person) || a.date.localeCompare(b.date)).map(copy);
    },
    async putWorkLocation(entry) { state.workLocations.set(`${entry.workspace}\n${entry.person}\n${entry.date}`, copy(entry)); },
    async removeWorkLocation(workspace, person, date) { state.workLocations.delete(`${workspace}\n${person}\n${date}`); },
    async subscriptions(workspace, person) {
      return [...state.subscriptions.values()].filter((s) => s.workspace === workspace && s.person === person)
        .sort((a, b) => a.subscribedAt - b.subscribedAt || a.calendar.localeCompare(b.calendar)).map(copy);
    },
    async putSubscription(entry) { state.subscriptions.set(`${entry.workspace}\n${entry.person}\n${entry.calendar}`, copy(entry)); },
    async removeSubscription(workspace, person, calendar) { state.subscriptions.delete(`${workspace}\n${person}\n${calendar}`); },
    async mailImport(workspace, person, sourceKey) { const found = state.mailImports.get(`${workspace}\n${person}\n${sourceKey}`); return found && copy(found); },
    async mailImports(workspace, person) {
      return [...state.mailImports.values()].filter((m) => m.workspace === workspace && m.person === person).sort((a, b) => b.importedAt - a.importedAt).map(copy);
    },
    async putMailImport(entry) { state.mailImports.set(`${entry.workspace}\n${entry.person}\n${entry.sourceKey}`, copy(entry)); },
  };
  let turn: Promise<unknown> = Promise.resolve();
  const inside: CalendarRepository = { ...store, atomically: change => change(inside) };
  return {
    ...store,
    atomically<T>(change: (store: CalendarRepository) => Promise<T>): Promise<T> {
      const run = turn.then(async () => {
        const before = structuredClone(state);
        try { return await change(inside); } catch (error) { state = before; throw error; }
      });
      turn = run.catch(() => undefined);
      return run;
    },
  };
}
