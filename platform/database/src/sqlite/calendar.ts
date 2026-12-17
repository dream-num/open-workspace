import type { CalendarRepository, EventReminder } from "@open-workspace/calendar-server/repository";
import {
  bookingValues, buildingRow, buildingValues, businessCalendarRow, businessCalendarValues, businessCalendarVersionRow, businessCalendarVersionValues,
  calendarRow, calendarValues, eventRow, eventValues, mailImportRow, mailImportValues, resourceRow, resourceValues, scheduleValues,
  subscriptionRow, subscriptionValues, workLocationRow, workLocationValues,
  type BuildingRow, type BusinessCalendarRow, type BusinessCalendarVersionRow, type CalendarRow, type EventRow, type MailImportRow,
  type ResourceRow, type SubscriptionRow, type WorkLocationRow,
} from "../schema/calendar.ts";
import { repositoryOf, withTransactionReads, type SqliteDatabase } from "./database.ts";

export function sqliteCalendar(database: SqliteDatabase): CalendarRepository {
  const sql = (text: string) => database.prepare(text);
  const calendars = sql("SELECT * FROM calendar_business_calendars WHERE workspace_id = ? ORDER BY created_at, id");
  const calendar = sql("SELECT * FROM calendar_business_calendars WHERE workspace_id = ? AND id = ?");
  const putCalendar = sql(`INSERT INTO calendar_business_calendars (workspace_id, id, name, owner, version, created_at) VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT (workspace_id, id) DO UPDATE SET name = excluded.name, owner = excluded.owner, version = excluded.version`);
  const addVersion = sql(`INSERT INTO calendar_business_calendar_versions (workspace_id, calendar_id, version, rules, saved_at, saved_by, note) VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (workspace_id, calendar_id, version) DO NOTHING`);
  const version = sql("SELECT * FROM calendar_business_calendar_versions WHERE workspace_id = ? AND calendar_id = ? AND version = ?");
  const versions = sql("SELECT * FROM calendar_business_calendar_versions WHERE workspace_id = ? AND calendar_id = ? ORDER BY version DESC");
  const owned = sql("SELECT * FROM calendar_calendars WHERE workspace_id = ? AND owner_id = ? ORDER BY is_primary DESC, created_at, id");
  const allWorkspaceCalendars = sql("SELECT * FROM calendar_calendars WHERE workspace_id = ? ORDER BY is_primary DESC, created_at, id");
  const one = sql("SELECT * FROM calendar_calendars WHERE workspace_id = ? AND id = ?");
  const putOne = sql(`INSERT INTO calendar_calendars (workspace_id, id, owner_id, is_primary, data, version, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (workspace_id, id) DO UPDATE SET owner_id = excluded.owner_id, is_primary = excluded.is_primary, data = excluded.data, version = excluded.version, updated_at = excluded.updated_at`);
  const removeOne = sql("DELETE FROM calendar_calendars WHERE workspace_id = ? AND id = ?");
  const removeAttendeesOf = sql("DELETE FROM calendar_event_attendees WHERE workspace_id = ? AND event_id IN (SELECT id FROM calendar_events WHERE workspace_id = ? AND calendar_id = ?)");
  const removeEventResourcesOf = sql("DELETE FROM calendar_event_resources WHERE workspace_id = ? AND event_id IN (SELECT id FROM calendar_events WHERE workspace_id = ? AND calendar_id = ?)");
  const removeEventsOf = sql("DELETE FROM calendar_events WHERE workspace_id = ? AND calendar_id = ?");
  const invited = sql(`SELECT e.* FROM calendar_events e JOIN calendar_event_attendees a ON a.workspace_id = e.workspace_id AND a.event_id = e.id
    WHERE e.workspace_id = ? AND a.person_id = ? AND e.first_at < ? AND (e.last_at IS NULL OR e.last_at > ?)`);
  const event = sql("SELECT * FROM calendar_events WHERE workspace_id = ? AND id = ?");
  const byUid = sql("SELECT * FROM calendar_events WHERE workspace_id = ? AND calendar_id = ? AND uid = ?");
  const putEvent = sql(`INSERT INTO calendar_events (workspace_id, id, calendar_id, uid, data, first_at, last_at, version, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (workspace_id, id) DO UPDATE SET calendar_id = excluded.calendar_id, uid = excluded.uid, data = excluded.data, first_at = excluded.first_at, last_at = excluded.last_at,
      version = excluded.version, updated_at = excluded.updated_at`);
  const removeAttendees = sql("DELETE FROM calendar_event_attendees WHERE workspace_id = ? AND event_id = ?");
  const addAttendee = sql("INSERT INTO calendar_event_attendees (workspace_id, event_id, person_id) VALUES (?, ?, ?) ON CONFLICT DO NOTHING");
  const removeEventResources = sql("DELETE FROM calendar_event_resources WHERE workspace_id = ? AND event_id = ?");
  const addEventResource = sql("INSERT INTO calendar_event_resources (workspace_id, event_id, resource_id, status) VALUES (?, ?, ?, ?) ON CONFLICT (workspace_id, event_id, resource_id) DO UPDATE SET status = excluded.status");
  const removeEvent = sql("DELETE FROM calendar_events WHERE workspace_id = ? AND id = ?");
  const selectedBuildings = sql("SELECT * FROM calendar_buildings WHERE workspace_id = ? AND id IN (SELECT value FROM json_each(?)) ORDER BY name, id");
  const listBuildings = sql("SELECT * FROM calendar_buildings WHERE workspace_id = ? ORDER BY name, id");
  const oneBuilding = sql("SELECT * FROM calendar_buildings WHERE workspace_id = ? AND id = ?");
  const putBuildingSql = sql(`INSERT INTO calendar_buildings (workspace_id, id, name, description, floors, address, version, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (workspace_id, id) DO UPDATE SET name = excluded.name, description = excluded.description, floors = excluded.floors, address = excluded.address, version = excluded.version, updated_at = excluded.updated_at`);
  const clearBuildingResources = sql("UPDATE calendar_resources SET building_id = NULL WHERE workspace_id = ? AND building_id = ?");
  const clearBuildingWorkLocations = sql("UPDATE calendar_work_locations SET kind = 'office', building_id = NULL WHERE workspace_id = ? AND building_id = ?");
  const removeBuildingSql = sql("DELETE FROM calendar_buildings WHERE workspace_id = ? AND id = ?");
  const selectedResources = sql("SELECT * FROM calendar_resources WHERE workspace_id = ? AND id IN (SELECT value FROM json_each(?)) ORDER BY kind, name, id");
  const listResources = sql("SELECT * FROM calendar_resources WHERE workspace_id = ? ORDER BY kind, name, id");
  const oneResource = sql("SELECT * FROM calendar_resources WHERE workspace_id = ? AND id = ?");
  const putResourceSql = sql(`INSERT INTO calendar_resources (workspace_id, id, kind, name, building_id, floor, capacity, features, description, active, version, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (workspace_id, id) DO UPDATE SET kind = excluded.kind, name = excluded.name, building_id = excluded.building_id, floor = excluded.floor, capacity = excluded.capacity, features = excluded.features, description = excluded.description, active = excluded.active, version = excluded.version, updated_at = excluded.updated_at`);
  const eventsByResource = sql(`SELECT DISTINCT e.* FROM calendar_events e
    JOIN calendar_event_resources r ON r.workspace_id = e.workspace_id AND r.event_id = e.id
    WHERE e.workspace_id = ? AND r.resource_id = ?`);
  const updateEventData = sql("UPDATE calendar_events SET data = ? WHERE workspace_id = ? AND id = ?");
  const removeEventResourceById = sql("DELETE FROM calendar_event_resources WHERE workspace_id = ? AND resource_id = ?");
  const removeResourceSql = sql("DELETE FROM calendar_resources WHERE workspace_id = ? AND id = ?");
  const putWorkLocationSql = sql(`INSERT INTO calendar_work_locations (workspace_id, person_id, date, kind, building_id, label, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (workspace_id, person_id, date) DO UPDATE SET kind = excluded.kind, building_id = excluded.building_id, label = excluded.label, updated_at = excluded.updated_at`);
  const removeWorkLocationSql = sql("DELETE FROM calendar_work_locations WHERE workspace_id = ? AND person_id = ? AND date = ?");
  const listSubscriptions = sql("SELECT * FROM calendar_subscriptions WHERE workspace_id = ? AND person_id = ? ORDER BY subscribed_at, calendar_id");
  const putSubscriptionSql = sql(`INSERT INTO calendar_subscriptions (workspace_id, person_id, calendar_id, subscribed_at) VALUES (?, ?, ?, ?)
    ON CONFLICT (workspace_id, person_id, calendar_id) DO UPDATE SET subscribed_at = excluded.subscribed_at`);
  const removeSubscriptionSql = sql("DELETE FROM calendar_subscriptions WHERE workspace_id = ? AND person_id = ? AND calendar_id = ?");
  const oneMailImport = sql("SELECT * FROM calendar_mail_imports WHERE workspace_id = ? AND person_id = ? AND source_key = ?");
  const listMailImports = sql("SELECT * FROM calendar_mail_imports WHERE workspace_id = ? AND person_id = ? ORDER BY imported_at DESC");
  const putMailImportSql = sql(`INSERT INTO calendar_mail_imports (workspace_id, person_id, source_key, mailbox, message_id, event_id, category, imported_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (workspace_id, person_id, source_key) DO UPDATE SET event_id = excluded.event_id, imported_at = excluded.imported_at`);
  const store = repositoryOf<Omit<CalendarRepository, "deliverAtomically">>(database, {
    listForIndex(workspace, after, limit) {
      const rows = database.prepare("SELECT id FROM calendar_events WHERE workspace_id=? AND id>? ORDER BY id LIMIT ?").all(workspace, after, limit) as { id: string }[];
      return rows.map(row => row.id);
    },
    reminder: (workspace, event, person) => sql("SELECT person_id AS person, minutes, selection FROM calendar_event_reminders WHERE workspace_id=? AND event_id=? AND person_id=?").get(workspace, event, person) as EventReminder | undefined,
    reminders: (workspace, event) => sql("SELECT person_id AS person, minutes, selection FROM calendar_event_reminders WHERE workspace_id=? AND event_id=?").all(workspace, event) as EventReminder[],
    reminderEvents(workspace, person) {
      const rows = sql(`SELECT DISTINCT event_id FROM calendar_event_reminders WHERE workspace_id=?${person === undefined ? "" : " AND person_id=?"}`).all(...(person === undefined ? [workspace] : [workspace, person])) as { event_id: string }[];
      return rows.map(row => row.event_id);
    },
    saveReminder: (workspace, event, reminder) => void sql(`INSERT INTO calendar_event_reminders(workspace_id,event_id,person_id,minutes,selection) VALUES(?,?,?,?,?)
      ON CONFLICT(workspace_id,event_id,person_id) DO UPDATE SET minutes=excluded.minutes, selection=excluded.selection`).run(workspace, event, reminder.person, reminder.minutes, reminder.selection),
    removeReminder: (workspace, event, person) => void sql("DELETE FROM calendar_event_reminders WHERE workspace_id=? AND event_id=? AND person_id=?").run(workspace, event, person),
    publishedSchedules: workspace => sql("SELECT data FROM calendar_appointment_schedules WHERE workspace_id=? AND public_id IS NOT NULL ORDER BY id")
      .all(workspace).map(r => JSON.parse((r as { data: string }).data)),
    appointmentSchedules: (workspace, calendar) => sql("SELECT data FROM calendar_appointment_schedules WHERE workspace_id=? AND calendar_id=? ORDER BY id")
      .all(workspace, calendar).map(r => JSON.parse((r as { data: string }).data)),
    appointmentSchedule: (workspace, id) => {
      const row = sql("SELECT data FROM calendar_appointment_schedules WHERE workspace_id=? AND id=?").get(workspace, id);
      return row && JSON.parse((row as { data: string }).data);
    },
    publishedSchedule: id => {
      const row = sql("SELECT data FROM calendar_appointment_schedules WHERE public_id=?").get(id);
      return row && JSON.parse((row as { data: string }).data);
    },
    putSchedule: (s, expected) => {
      if (expected === null) return sql("INSERT INTO calendar_appointment_schedules (workspace_id,id,calendar_id,public_id,version,data) VALUES (?,?,?,?,?,?) ON CONFLICT(workspace_id,id) DO NOTHING")
        .run(...scheduleValues(s)).changes === 1;
      return sql("UPDATE calendar_appointment_schedules SET public_id=?,version=?,data=? WHERE workspace_id=? AND id=? AND calendar_id=? AND version=?")
        .run(s.publicId ?? null, s.version, JSON.stringify(s), s.workspace, s.id, s.calendar, expected).changes === 1;
    },
    guestRequest: (publicId, request) => {
      const row = sql("SELECT data FROM calendar_guest_bookings WHERE public_id=? AND request_id=?").get(publicId, request);
      return row && JSON.parse((row as { data: string }).data);
    },
    booking: (workspace, id) => {
      const row = sql("SELECT data FROM calendar_guest_bookings WHERE workspace_id=? AND id=?").get(workspace, id);
      return row && JSON.parse((row as { data: string }).data);
    },
    managedBooking: hash => {
      const row = sql("SELECT data FROM calendar_guest_bookings WHERE manage_hash=?").get(hash);
      return row && JSON.parse((row as { data: string }).data);
    },
    bookingsIn: (workspace, calendar, from, to) =>
      sql("SELECT data FROM calendar_guest_bookings WHERE workspace_id=? AND calendar_id=? AND cancelled=0 AND start_at<? AND end_at>?")
        .all(workspace, calendar, to, from).map(r => JSON.parse((r as { data: string }).data)),
    putBooking: b => void sql(`INSERT INTO calendar_guest_bookings (workspace_id,id,calendar_id,schedule_id,public_id,request_id,manage_hash,start_at,end_at,cancelled,data)
      VALUES (?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(workspace_id,id) DO UPDATE SET cancelled=excluded.cancelled,data=excluded.data`).run(...bookingValues(b)),
    calendars: (workspace, owner) => (owned.all(workspace, owner) as CalendarRow[]).map(calendarRow),
    workspaceCalendars: (workspace) => (allWorkspaceCalendars.all(workspace) as CalendarRow[]).map(calendarRow),
    calendar: (workspace, id) => { const row = one.get(workspace, id) as CalendarRow | undefined; return row && calendarRow(row); },
    putCalendar: (entry) => void putOne.run(...calendarValues(entry)),
    removeCalendar: (workspace, id) => { removeEventResourcesOf.run(workspace, workspace, id); removeAttendeesOf.run(workspace, workspace, id); removeEventsOf.run(workspace, id); removeOne.run(workspace, id); },
    events: (workspace, calendars, from, to) => calendars.length === 0 ? [] : (database.prepare(`SELECT * FROM calendar_events WHERE workspace_id = ? AND calendar_id IN (${calendars.map(() => "?").join(", ")})
      AND first_at < ? AND (last_at IS NULL OR last_at > ?)`).all(workspace, ...calendars, to, from) as EventRow[]).map(eventRow),
    invitations: (workspace, person, from, to) => (invited.all(workspace, person, to, from) as EventRow[]).map(eventRow),
    event: (workspace, id) => { const row = event.get(workspace, id) as EventRow | undefined; return row && eventRow(row); },
    eventByUid: (workspace, calendar, uid) => { const row = byUid.get(workspace, calendar, uid) as EventRow | undefined; return row && eventRow(row); },
    putEvent: (entry) => {
      putEvent.run(...eventValues(entry));
      removeAttendees.run(entry.workspace, entry.id);
      // Invited to all of it or to one occurrence (G7): either way their invitations are found by the person.
      for (const person of [...new Set([...entry.attendees, ...(entry.occurrences ?? []).flatMap((one) => one.attendees)])]) addAttendee.run(entry.workspace, entry.id, person);
      removeEventResources.run(entry.workspace, entry.id);
      for (const booking of entry.resources ?? []) addEventResource.run(entry.workspace, entry.id, booking.resourceId, booking.status);
    },
    removeEvent: (workspace, id) => { removeEventResources.run(workspace, id); removeAttendees.run(workspace, id); removeEvent.run(workspace, id); },
    businessCalendars: (workspace) => (calendars.all(workspace) as BusinessCalendarRow[]).map(businessCalendarRow),
    businessCalendar: (workspace, id) => { const row = calendar.get(workspace, id) as BusinessCalendarRow | undefined; return row && businessCalendarRow(row); },
    putBusinessCalendar: (entry) => void putCalendar.run(...businessCalendarValues(entry)),
    addBusinessCalendarVersion: (entry) => addVersion.run(...businessCalendarVersionValues(entry)).changes > 0,
    businessCalendarVersion: (workspace, id, number) => { const row = version.get(workspace, id, number) as BusinessCalendarVersionRow | undefined; return row && businessCalendarVersionRow(row); },
    businessCalendarVersions: (workspace, id) => (versions.all(workspace, id) as BusinessCalendarVersionRow[]).map(businessCalendarVersionRow),
    buildings: (workspace, ids) => ((ids ? selectedBuildings.all(workspace, JSON.stringify(ids)) : listBuildings.all(workspace)) as BuildingRow[]).map(buildingRow),
    building: (workspace, id) => { const row = oneBuilding.get(workspace, id) as BuildingRow | undefined; return row && buildingRow(row); },
    putBuilding: (entry) => void putBuildingSql.run(...buildingValues(entry)),
    removeBuilding: (workspace, id) => {
      clearBuildingWorkLocations.run(workspace, id);
      clearBuildingResources.run(workspace, id);
      removeBuildingSql.run(workspace, id);
    },
    resources: (workspace, ids) => ((ids ? selectedResources.all(workspace, JSON.stringify(ids)) : listResources.all(workspace)) as ResourceRow[]).map(resourceRow),
    resource: (workspace, id) => { const row = oneResource.get(workspace, id) as ResourceRow | undefined; return row && resourceRow(row); },
    putResource: (entry) => void putResourceSql.run(...resourceValues(entry)),
    removeResource: (workspace, id) => {
      for (const row of eventsByResource.all(workspace, id) as EventRow[]) {
        const record = eventRow(row);
        const remaining = (record.resources ?? []).filter((r) => r.resourceId !== id);
        const { resources: _removed, ...rest } = record;
        const cleaned = remaining.length > 0 ? { ...rest, resources: remaining } : rest;
        updateEventData.run(eventValues(cleaned)[4], workspace, record.id);
      }
      removeEventResourceById.run(workspace, id);
      removeResourceSql.run(workspace, id);
    },
    resourceEvents: (workspace, resourceIds, from, to) => resourceIds.length === 0 ? [] : (database.prepare(`SELECT DISTINCT e.* FROM calendar_events e
      JOIN calendar_event_resources r ON r.workspace_id = e.workspace_id AND r.event_id = e.id
      WHERE e.workspace_id = ? AND r.status = 'accepted' AND r.resource_id IN (${resourceIds.map(() => "?").join(", ")})
      AND e.first_at < ? AND (e.last_at IS NULL OR e.last_at > ?)`).all(workspace, ...resourceIds, to, from) as EventRow[]).map(eventRow),
    workLocations: (workspace, people, dates) => {
      if (people.length === 0) return [];
      const pPlace = people.map(() => "?").join(", ");
      if (!dates || dates.length === 0) {
        return (database.prepare(`SELECT * FROM calendar_work_locations WHERE workspace_id = ? AND person_id IN (${pPlace}) ORDER BY person_id, date`).all(workspace, ...people) as WorkLocationRow[]).map(workLocationRow);
      }
      const dPlace = dates.map(() => "?").join(", ");
      return (database.prepare(`SELECT * FROM calendar_work_locations WHERE workspace_id = ? AND person_id IN (${pPlace}) AND (date LIKE 'weekly:%' OR date IN (${dPlace})) ORDER BY person_id, date`).all(workspace, ...people, ...dates) as WorkLocationRow[]).map(workLocationRow);
    },
    putWorkLocation: (entry) => void putWorkLocationSql.run(...workLocationValues(entry)),
    removeWorkLocation: (workspace, person, date) => void removeWorkLocationSql.run(workspace, person, date),
    subscriptions: (workspace, person) => (listSubscriptions.all(workspace, person) as SubscriptionRow[]).map(subscriptionRow),
    putSubscription: (entry) => void putSubscriptionSql.run(...subscriptionValues(entry)),
    removeSubscription: (workspace, person, cal) => void removeSubscriptionSql.run(workspace, person, cal),
    mailImport: (workspace, person, sourceKey) => { const row = oneMailImport.get(workspace, person, sourceKey) as MailImportRow | undefined; return row && mailImportRow(row); },
    mailImports: (workspace, person) => (listMailImports.all(workspace, person) as MailImportRow[]).map(mailImportRow),
    putMailImport: (entry) => void putMailImportSql.run(...mailImportValues(entry)),
  }, { readJoins: ["calendar", "event", "events", "invitations", "businessCalendar", "businessCalendarVersion", "buildings", "building", "resources", "resource", "resourceEvents", "workLocations", "workspaceCalendars", "subscriptions", "mailImport", "mailImports"] });
  return { ...store, deliverAtomically: change => store.atomically(inside => withTransactionReads(database, () => change(inside))) };
}
