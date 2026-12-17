import type { CalendarRepository, EventReminder } from "@open-workspace/calendar-server/repository";
import {
  bookingValues, buildingRow, buildingValues, businessCalendarRow, businessCalendarValues, businessCalendarVersionRow, businessCalendarVersionValues,
  calendarRow, calendarValues, eventRow, eventValues, mailImportRow, mailImportValues, resourceRow, resourceValues, scheduleValues,
  subscriptionRow, subscriptionValues, workLocationRow, workLocationValues,
  type BuildingRow, type BusinessCalendarRow, type BusinessCalendarVersionRow, type CalendarRow, type EventRow, type MailImportRow,
  type ResourceRow, type SubscriptionRow, type WorkLocationRow,
} from "../schema/calendar.ts";
import { repositoryOf, withTransactionReads, type PostgresDatabase } from "./database.ts";

export function postgresCalendar(database: PostgresDatabase): CalendarRepository {
  const store = calendar(database, []);
  const guarded = calendar(database, ["access", "config", "identity", "organization"]);
  return { ...store, deliverAtomically: change => guarded.atomically(inside => withTransactionReads(database, () => change(inside))) };
}

function calendar(database: PostgresDatabase, reads: string[]) {
  return repositoryOf<Omit<CalendarRepository, "deliverAtomically"> & Required<Pick<CalendarRepository, "eventsForIndex">>>(database, {
    async eventsForIndex(on, workspace, ids) {
      const result = await on.query<{ item: EventRow; parent: CalendarRow | null }>(`
        SELECT row_to_json(e) AS item, row_to_json(c) AS parent FROM calendar_events e
        LEFT JOIN calendar_calendars c ON c.workspace_id=e.workspace_id AND c.id=e.calendar_id
        WHERE e.workspace_id=$1 AND e.id=ANY($2::text[])`, [workspace, ids]);
      return result.rows.map(({ item, parent }) => ({ event: eventRow(item), ...(parent && { calendar: calendarRow(parent) }) }));
    },
    async listForIndex(on, workspace, after, limit) {
      const { rows } = await on.query<{ id: string }>("SELECT id FROM calendar_events WHERE workspace_id=$1 AND id>$2 ORDER BY id LIMIT $3", [workspace, after, limit]);
      return rows.map(row => row.id);
    },
    reminder: async (on, workspace, event, person) => (await on.query<EventReminder>("SELECT person_id AS person, minutes, selection FROM calendar_event_reminders WHERE workspace_id=$1 AND event_id=$2 AND person_id=$3", [workspace, event, person])).rows[0],
    reminders: async (on, workspace, event) => (await on.query<EventReminder>("SELECT person_id AS person, minutes, selection FROM calendar_event_reminders WHERE workspace_id=$1 AND event_id=$2", [workspace, event])).rows,
    async reminderEvents(on, workspace, person) {
      const result = await on.query<{ event_id: string }>(`SELECT DISTINCT event_id FROM calendar_event_reminders WHERE workspace_id=$1${person === undefined ? "" : " AND person_id=$2"}`, person === undefined ? [workspace] : [workspace, person]);
      return result.rows.map(row => row.event_id);
    },
    async saveReminder(on, workspace, event, reminder) {
      await on.query(`INSERT INTO calendar_event_reminders(workspace_id,event_id,person_id,minutes,selection) VALUES($1,$2,$3,$4,$5)
        ON CONFLICT(workspace_id,event_id,person_id) DO UPDATE SET minutes=excluded.minutes, selection=excluded.selection`, [workspace, event, reminder.person, reminder.minutes, reminder.selection]);
    },
    async removeReminder(on, workspace, event, person) { await on.query("DELETE FROM calendar_event_reminders WHERE workspace_id=$1 AND event_id=$2 AND person_id=$3", [workspace, event, person]); },
    publishedSchedules: async (on, workspace) =>
      (await on.query<{data: string}>("SELECT data FROM calendar_appointment_schedules WHERE workspace_id=$1 AND public_id IS NOT NULL ORDER BY id", [workspace])).rows.map(r => JSON.parse(r.data)),
    appointmentSchedules: async (on, workspace, calendar) =>
      (await on.query<{data: string}>("SELECT data FROM calendar_appointment_schedules WHERE workspace_id=$1 AND calendar_id=$2 ORDER BY id", [workspace, calendar])).rows.map(r => JSON.parse(r.data)),
    async appointmentSchedule(on, workspace, id) {
      const row = (await on.query<{data: string}>("SELECT data FROM calendar_appointment_schedules WHERE workspace_id=$1 AND id=$2", [workspace, id])).rows[0];
      return row && JSON.parse(row.data);
    },
    async publishedSchedule(on, id) {
      const row = (await on.query<{data: string}>("SELECT data FROM calendar_appointment_schedules WHERE public_id=$1", [id])).rows[0];
      return row && JSON.parse(row.data);
    },
    async putSchedule(on, s, expected) {
      if (expected === null) return (await on.query("INSERT INTO calendar_appointment_schedules (workspace_id,id,calendar_id,public_id,version,data) VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT(workspace_id,id) DO NOTHING",
        scheduleValues(s))).rowCount === 1;
      return (await on.query("UPDATE calendar_appointment_schedules SET public_id=$1,version=$2,data=$3 WHERE workspace_id=$4 AND id=$5 AND calendar_id=$6 AND version=$7",
        [s.publicId ?? null, s.version, JSON.stringify(s), s.workspace, s.id, s.calendar, expected])).rowCount === 1;
    },
    async guestRequest(on, publicId, request) {
      const row = (await on.query<{data: string}>("SELECT data FROM calendar_guest_bookings WHERE public_id=$1 AND request_id=$2", [publicId, request])).rows[0];
      return row && JSON.parse(row.data);
    },
    async booking(on, workspace, id) {
      const row = (await on.query<{data: string}>("SELECT data FROM calendar_guest_bookings WHERE workspace_id=$1 AND id=$2", [workspace, id])).rows[0];
      return row && JSON.parse(row.data);
    },
    async managedBooking(on, hash) {
      const row = (await on.query<{data: string}>("SELECT data FROM calendar_guest_bookings WHERE manage_hash=$1", [hash])).rows[0];
      return row && JSON.parse(row.data);
    },
    bookingsIn: async (on, workspace, calendar, from, to) =>
      (await on.query<{data: string}>("SELECT data FROM calendar_guest_bookings WHERE workspace_id=$1 AND calendar_id=$2 AND cancelled=0 AND start_at<$3 AND end_at>$4", [workspace, calendar, to, from])).rows.map(r => JSON.parse(r.data)),
    async putBooking(on, b) {
      await on.query(`INSERT INTO calendar_guest_bookings (workspace_id,id,calendar_id,schedule_id,public_id,request_id,manage_hash,start_at,end_at,cancelled,data)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) ON CONFLICT(workspace_id,id) DO UPDATE SET cancelled=excluded.cancelled,data=excluded.data`, bookingValues(b));
    },
    calendars: async (on, workspace, owner) =>
      (await on.query<CalendarRow>("SELECT * FROM calendar_calendars WHERE workspace_id = $1 AND owner_id = $2 ORDER BY is_primary DESC, created_at, id", [workspace, owner])).rows.map(calendarRow),
    workspaceCalendars: async (on, workspace) =>
      (await on.query<CalendarRow>("SELECT * FROM calendar_calendars WHERE workspace_id = $1 ORDER BY is_primary DESC, created_at, id", [workspace])).rows.map(calendarRow),
    async calendar(on, workspace, id) {
      const row = (await on.query<CalendarRow>("SELECT * FROM calendar_calendars WHERE workspace_id = $1 AND id = $2", [workspace, id])).rows[0];
      return row && calendarRow(row);
    },
    async putCalendar(on, entry) {
      await on.query(`INSERT INTO calendar_calendars (workspace_id, id, owner_id, is_primary, data, version, created_at, updated_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
        ON CONFLICT (workspace_id, id) DO UPDATE SET owner_id = excluded.owner_id, is_primary = excluded.is_primary, data = excluded.data, version = excluded.version, updated_at = excluded.updated_at`, calendarValues(entry));
    },
    async removeCalendar(on, workspace, id) {
      await on.query("DELETE FROM calendar_event_resources WHERE workspace_id = $1 AND event_id IN (SELECT id FROM calendar_events WHERE workspace_id = $1 AND calendar_id = $2)", [workspace, id]);
      await on.query("DELETE FROM calendar_event_attendees WHERE workspace_id = $1 AND event_id IN (SELECT id FROM calendar_events WHERE workspace_id = $1 AND calendar_id = $2)", [workspace, id]);
      await on.query("DELETE FROM calendar_events WHERE workspace_id = $1 AND calendar_id = $2", [workspace, id]);
      await on.query("DELETE FROM calendar_calendars WHERE workspace_id = $1 AND id = $2", [workspace, id]);
    },
    events: async (on, workspace, calendars, from, to) => calendars.length === 0 ? [] : (await on.query<EventRow>(
      "SELECT * FROM calendar_events WHERE workspace_id = $1 AND calendar_id = ANY($2::text[]) AND first_at < $3 AND (last_at IS NULL OR last_at > $4)", [workspace, calendars, to, from])).rows.map(eventRow),
    invitations: async (on, workspace, person, from, to) => (await on.query<EventRow>(`SELECT e.* FROM calendar_events e JOIN calendar_event_attendees a ON a.workspace_id = e.workspace_id AND a.event_id = e.id
      WHERE e.workspace_id = $1 AND a.person_id = $2 AND e.first_at < $3 AND (e.last_at IS NULL OR e.last_at > $4)`, [workspace, person, to, from])).rows.map(eventRow),
    async event(on, workspace, id, lock) {
      const row = (await on.query<EventRow>("SELECT * FROM calendar_events WHERE workspace_id = $1 AND id = $2" + (lock === "update" ? " FOR UPDATE" : ""), [workspace, id])).rows[0];
      return row && eventRow(row);
    },
    async eventByUid(on, workspace, calendar, uid) {
      const row = (await on.query<EventRow>("SELECT * FROM calendar_events WHERE workspace_id = $1 AND calendar_id = $2 AND uid = $3", [workspace, calendar, uid])).rows[0];
      return row && eventRow(row);
    },
    async putEvent(on, entry) {
      await on.query(`INSERT INTO calendar_events (workspace_id, id, calendar_id, uid, data, first_at, last_at, version, created_by, created_at, updated_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
        ON CONFLICT (workspace_id, id) DO UPDATE SET calendar_id = excluded.calendar_id, uid = excluded.uid, data = excluded.data, first_at = excluded.first_at, last_at = excluded.last_at,
          version = excluded.version, updated_at = excluded.updated_at`, eventValues(entry));
      await on.query("DELETE FROM calendar_event_attendees WHERE workspace_id = $1 AND event_id = $2", [entry.workspace, entry.id]);
      // Invited to all of it or to one occurrence (G7): either way their invitations are found by the person.
      for (const person of [...new Set([...entry.attendees, ...(entry.occurrences ?? []).flatMap((one) => one.attendees)])]) {
        await on.query("INSERT INTO calendar_event_attendees (workspace_id, event_id, person_id) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING", [entry.workspace, entry.id, person]);
      }
      await on.query("DELETE FROM calendar_event_resources WHERE workspace_id = $1 AND event_id = $2", [entry.workspace, entry.id]);
      for (const booking of entry.resources ?? []) {
        await on.query("INSERT INTO calendar_event_resources (workspace_id, event_id, resource_id, status) VALUES ($1, $2, $3, $4) ON CONFLICT (workspace_id, event_id, resource_id) DO UPDATE SET status = excluded.status",
          [entry.workspace, entry.id, booking.resourceId, booking.status]);
      }
    },
    async removeEvent(on, workspace, id) {
      await on.query("DELETE FROM calendar_event_resources WHERE workspace_id = $1 AND event_id = $2", [workspace, id]);
      await on.query("DELETE FROM calendar_event_attendees WHERE workspace_id = $1 AND event_id = $2", [workspace, id]);
      await on.query("DELETE FROM calendar_events WHERE workspace_id = $1 AND id = $2", [workspace, id]);
    },
    businessCalendars: async (on, workspace) =>
      (await on.query<BusinessCalendarRow>("SELECT * FROM calendar_business_calendars WHERE workspace_id = $1 ORDER BY created_at, id", [workspace])).rows.map(businessCalendarRow),
    async businessCalendar(on, workspace, id) {
      const row = (await on.query<BusinessCalendarRow>("SELECT * FROM calendar_business_calendars WHERE workspace_id = $1 AND id = $2", [workspace, id])).rows[0];
      return row && businessCalendarRow(row);
    },
    async putBusinessCalendar(on, entry) {
      await on.query(`INSERT INTO calendar_business_calendars (workspace_id, id, name, owner, version, created_at) VALUES ($1, $2, $3, $4, $5, $6)
        ON CONFLICT (workspace_id, id) DO UPDATE SET name = excluded.name, owner = excluded.owner, version = excluded.version`, businessCalendarValues(entry));
    },
    async addBusinessCalendarVersion(on, entry) {
      const result = await on.query(`INSERT INTO calendar_business_calendar_versions (workspace_id, calendar_id, version, rules, saved_at, saved_by, note) VALUES ($1, $2, $3, $4, $5, $6, $7)
        ON CONFLICT (workspace_id, calendar_id, version) DO NOTHING`, businessCalendarVersionValues(entry));
      return (result.rowCount ?? 0) > 0;
    },
    async businessCalendarVersion(on, workspace, id, number) {
      const row = (await on.query<BusinessCalendarVersionRow>("SELECT * FROM calendar_business_calendar_versions WHERE workspace_id = $1 AND calendar_id = $2 AND version = $3", [workspace, id, number])).rows[0];
      return row && businessCalendarVersionRow(row);
    },
    businessCalendarVersions: async (on, workspace, id) =>
      (await on.query<BusinessCalendarVersionRow>("SELECT * FROM calendar_business_calendar_versions WHERE workspace_id = $1 AND calendar_id = $2 ORDER BY version DESC", [workspace, id])).rows.map(businessCalendarVersionRow),
    buildings: async (on, workspace, ids) =>
      (await on.query<BuildingRow>("SELECT * FROM calendar_buildings WHERE workspace_id = $1" + (ids ? " AND id = ANY($2::text[])" : "") + " ORDER BY name, id",
        ids ? [workspace, ids] : [workspace])).rows.map(buildingRow),
    async building(on, workspace, id) {
      const row = (await on.query<BuildingRow>("SELECT * FROM calendar_buildings WHERE workspace_id = $1 AND id = $2", [workspace, id])).rows[0];
      return row && buildingRow(row);
    },
    async putBuilding(on, entry) {
      await on.query(`INSERT INTO calendar_buildings (workspace_id, id, name, description, floors, address, version, created_at, updated_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
        ON CONFLICT (workspace_id, id) DO UPDATE SET name = excluded.name, description = excluded.description, floors = excluded.floors, address = excluded.address, version = excluded.version, updated_at = excluded.updated_at`,
        buildingValues(entry));
    },
    async removeBuilding(on, workspace, id) {
      await on.query("UPDATE calendar_work_locations SET kind = 'office', building_id = NULL WHERE workspace_id = $1 AND building_id = $2", [workspace, id]);
      await on.query("UPDATE calendar_resources SET building_id = NULL WHERE workspace_id = $1 AND building_id = $2", [workspace, id]);
      await on.query("DELETE FROM calendar_buildings WHERE workspace_id = $1 AND id = $2", [workspace, id]);
    },
    resources: async (on, workspace, ids) =>
      (await on.query<ResourceRow>("SELECT * FROM calendar_resources WHERE workspace_id = $1" + (ids ? " AND id = ANY($2::text[])" : "") + " ORDER BY kind, name, id",
        ids ? [workspace, ids] : [workspace])).rows.map(resourceRow),
    async resource(on, workspace, id) {
      const row = (await on.query<ResourceRow>("SELECT * FROM calendar_resources WHERE workspace_id = $1 AND id = $2", [workspace, id])).rows[0];
      return row && resourceRow(row);
    },
    async putResource(on, entry) {
      await on.query(`INSERT INTO calendar_resources (workspace_id, id, kind, name, building_id, floor, capacity, features, description, active, version, created_at, updated_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
        ON CONFLICT (workspace_id, id) DO UPDATE SET kind = excluded.kind, name = excluded.name, building_id = excluded.building_id, floor = excluded.floor, capacity = excluded.capacity, features = excluded.features, description = excluded.description, active = excluded.active, version = excluded.version, updated_at = excluded.updated_at`,
        resourceValues(entry));
    },
    async removeResource(on, workspace, id) {
      const booked = await on.query<EventRow>(
        `SELECT DISTINCT e.* FROM calendar_events e
         JOIN calendar_event_resources r ON r.workspace_id = e.workspace_id AND r.event_id = e.id
         WHERE e.workspace_id = $1 AND r.resource_id = $2`, [workspace, id]);
      for (const row of booked.rows) {
        const record = eventRow(row);
        const remaining = (record.resources ?? []).filter((r) => r.resourceId !== id);
        const { resources: _removed, ...rest } = record;
        const cleaned = remaining.length > 0 ? { ...rest, resources: remaining } : rest;
        await on.query("UPDATE calendar_events SET data = $1 WHERE workspace_id = $2 AND id = $3", [eventValues(cleaned)[4], workspace, record.id]);
      }
      await on.query("DELETE FROM calendar_event_resources WHERE workspace_id = $1 AND resource_id = $2", [workspace, id]);
      await on.query("DELETE FROM calendar_resources WHERE workspace_id = $1 AND id = $2", [workspace, id]);
    },
    resourceEvents: async (on, workspace, resourceIds, from, to) => resourceIds.length === 0 ? [] : (await on.query<EventRow>(
      `SELECT DISTINCT e.* FROM calendar_events e
       JOIN calendar_event_resources r ON r.workspace_id = e.workspace_id AND r.event_id = e.id
       WHERE e.workspace_id = $1 AND r.status = 'accepted' AND r.resource_id = ANY($2::text[])
       AND e.first_at < $3 AND (e.last_at IS NULL OR e.last_at > $4)`, [workspace, resourceIds, to, from])).rows.map(eventRow),
    async workLocations(on, workspace, people, dates) {
      if (people.length === 0) return [];
      if (!dates || dates.length === 0) {
        return (await on.query<WorkLocationRow>("SELECT * FROM calendar_work_locations WHERE workspace_id = $1 AND person_id = ANY($2::text[]) ORDER BY person_id, date", [workspace, people])).rows.map(workLocationRow);
      }
      return (await on.query<WorkLocationRow>("SELECT * FROM calendar_work_locations WHERE workspace_id = $1 AND person_id = ANY($2::text[]) AND (date LIKE 'weekly:%' OR date = ANY($3::text[])) ORDER BY person_id, date", [workspace, people, dates])).rows.map(workLocationRow);
    },
    async putWorkLocation(on, entry) {
      await on.query(`INSERT INTO calendar_work_locations (workspace_id, person_id, date, kind, building_id, label, updated_at) VALUES ($1, $2, $3, $4, $5, $6, $7)
        ON CONFLICT (workspace_id, person_id, date) DO UPDATE SET kind = excluded.kind, building_id = excluded.building_id, label = excluded.label, updated_at = excluded.updated_at`,
        workLocationValues(entry));
    },
    async removeWorkLocation(on, workspace, person, date) {
      await on.query("DELETE FROM calendar_work_locations WHERE workspace_id = $1 AND person_id = $2 AND date = $3", [workspace, person, date]);
    },
    subscriptions: async (on, workspace, person) =>
      (await on.query<SubscriptionRow>("SELECT * FROM calendar_subscriptions WHERE workspace_id = $1 AND person_id = $2 ORDER BY subscribed_at, calendar_id", [workspace, person])).rows.map(subscriptionRow),
    async putSubscription(on, entry) {
      await on.query(`INSERT INTO calendar_subscriptions (workspace_id, person_id, calendar_id, subscribed_at) VALUES ($1, $2, $3, $4)
        ON CONFLICT (workspace_id, person_id, calendar_id) DO UPDATE SET subscribed_at = excluded.subscribed_at`, subscriptionValues(entry));
    },
    async removeSubscription(on, workspace, person, cal) {
      await on.query("DELETE FROM calendar_subscriptions WHERE workspace_id = $1 AND person_id = $2 AND calendar_id = $3", [workspace, person, cal]);
    },
    async mailImport(on, workspace, person, sourceKey) {
      const row = (await on.query<MailImportRow>("SELECT * FROM calendar_mail_imports WHERE workspace_id = $1 AND person_id = $2 AND source_key = $3", [workspace, person, sourceKey])).rows[0];
      return row && mailImportRow(row);
    },
    mailImports: async (on, workspace, person) =>
      (await on.query<MailImportRow>("SELECT * FROM calendar_mail_imports WHERE workspace_id = $1 AND person_id = $2 ORDER BY imported_at DESC", [workspace, person])).rows.map(mailImportRow),
    async putMailImport(on, entry) {
      await on.query(`INSERT INTO calendar_mail_imports (workspace_id, person_id, source_key, mailbox, message_id, event_id, category, imported_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
        ON CONFLICT (workspace_id, person_id, source_key) DO UPDATE SET event_id = excluded.event_id, imported_at = excluded.imported_at`, mailImportValues(entry));
    },
  }, { lock: "calendar", reads, readJoins: ["calendar", "event", "events", "invitations", "businessCalendar", "businessCalendarVersion", "buildings", "building", "resources", "resource", "resourceEvents", "workLocations", "workspaceCalendars", "subscriptions", "mailImport", "mailImports"] });
}
