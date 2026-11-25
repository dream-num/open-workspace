import type { CalendarRepository } from "@open-workspace/calendar-server/repository";
import {
  businessCalendarRow, businessCalendarValues, businessCalendarVersionRow, businessCalendarVersionValues, calendarRow, calendarValues, eventRow, eventValues,
  type BusinessCalendarRow, type BusinessCalendarVersionRow, type CalendarRow, type EventRow,
} from "../schema/calendar.ts";
import { repositoryOf, type PostgresDatabase } from "./database.ts";

export function postgresCalendar(database: PostgresDatabase): CalendarRepository {
  return repositoryOf<CalendarRepository>(database, {
    calendars: async (on, workspace, owner) =>
      (await on.query<CalendarRow>("SELECT * FROM calendar_calendars WHERE workspace_id = $1 AND owner_id = $2 ORDER BY is_primary DESC, created_at, id", [workspace, owner])).rows.map(calendarRow),
    async calendar(on, workspace, id) {
      const row = (await on.query<CalendarRow>("SELECT * FROM calendar_calendars WHERE workspace_id = $1 AND id = $2", [workspace, id])).rows[0];
      return row && calendarRow(row);
    },
    async putCalendar(on, entry) {
      await on.query(`INSERT INTO calendar_calendars (workspace_id, id, owner_id, is_primary, data, version, created_at, updated_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
        ON CONFLICT (workspace_id, id) DO UPDATE SET owner_id = excluded.owner_id, is_primary = excluded.is_primary, data = excluded.data, version = excluded.version, updated_at = excluded.updated_at`, calendarValues(entry));
    },
    async removeCalendar(on, workspace, id) {
      await on.query("DELETE FROM calendar_event_attendees WHERE workspace_id = $1 AND event_id IN (SELECT id FROM calendar_events WHERE workspace_id = $1 AND calendar_id = $2)", [workspace, id]);
      await on.query("DELETE FROM calendar_events WHERE workspace_id = $1 AND calendar_id = $2", [workspace, id]);
      await on.query("DELETE FROM calendar_calendars WHERE workspace_id = $1 AND id = $2", [workspace, id]);
    },
    events: async (on, workspace, calendars, from, to) => calendars.length === 0 ? [] : (await on.query<EventRow>(
      "SELECT * FROM calendar_events WHERE workspace_id = $1 AND calendar_id = ANY($2::text[]) AND first_at < $3 AND (last_at IS NULL OR last_at > $4)", [workspace, calendars, to, from])).rows.map(eventRow),
    invitations: async (on, workspace, person, from, to) => (await on.query<EventRow>(`SELECT e.* FROM calendar_events e JOIN calendar_event_attendees a ON a.workspace_id = e.workspace_id AND a.event_id = e.id
      WHERE e.workspace_id = $1 AND a.person_id = $2 AND e.first_at < $3 AND (e.last_at IS NULL OR e.last_at > $4)`, [workspace, person, to, from])).rows.map(eventRow),
    async event(on, workspace, id) {
      const row = (await on.query<EventRow>("SELECT * FROM calendar_events WHERE workspace_id = $1 AND id = $2", [workspace, id])).rows[0];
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
    },
    async removeEvent(on, workspace, id) {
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
  }, { lock: "calendar" });
}
