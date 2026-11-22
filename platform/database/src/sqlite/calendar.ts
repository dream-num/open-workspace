import type { CalendarRepository, StoredEvent } from "@open-workspace/calendar-server/repository";
import {
  businessRow, businessValues, calendarRow, calendarValues, eventColumns, eventRow, eventValues, listRow, listValues,
  type BusinessRow, type CalendarRow, type EventRow, type ListRow,
} from "../schema/calendar.ts";
import { repositoryOf, type SqliteDatabase } from "./database.ts";

export function sqliteCalendar(database: SqliteDatabase): CalendarRepository {
  const sql = (text: string) => database.prepare(text);
  const marks = (count: number) => Array.from({ length: count }, () => "?").join(", ");
  const putCalendar = sql(`INSERT INTO calendars (id, workspace_id, owner_id, owner_name, name, description, color, time_zone, is_primary, organization_access, version, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (id) DO UPDATE SET owner_name = excluded.owner_name, name = excluded.name, description = excluded.description,
      color = excluded.color, time_zone = excluded.time_zone, organization_access = excluded.organization_access, version = excluded.version`);
  const putEvent = sql(`INSERT INTO calendar_events (${eventColumns}) VALUES (${marks(14)})
    ON CONFLICT (id) DO UPDATE SET calendar_id = excluded.calendar_id, series_id = excluded.series_id, recurrence_id = excluded.recurrence_id, repeats = excluded.repeats,
      source_uid = excluded.source_uid, range_start = excluded.range_start, range_end = excluded.range_end, rules = excluded.rules, all_day = excluded.all_day,
      version = excluded.version, updated_at = excluded.updated_at, data = excluded.data`);
  const version = sql("SELECT version FROM calendar_events WHERE id = ?");
  const calendarVersion = sql("SELECT version FROM calendars WHERE id = ?");
  const removeAttendees = sql("DELETE FROM calendar_attendees WHERE event_id = ?");
  const addAttendee = sql("INSERT INTO calendar_attendees (event_id, workspace_id, user_id) VALUES (?, ?, ?) ON CONFLICT DO NOTHING");
  const removeEvent = (workspace: string, id: string) => {
    const gone = (sql("SELECT id FROM calendar_events WHERE workspace_id = ? AND (id = ? OR series_id = ?)").all(workspace, id, id) as { id: string }[]).map((row) => row.id);
    for (const event of gone) {
      removeAttendees.run(event);
      sql("DELETE FROM calendar_events WHERE id = ?").run(event);
    }
  };
  // The events found, with the changed occurrences of the series among them.
  const withOverrides = (where: string, values: unknown[]) => (sql(`
    SELECT * FROM calendar_events WHERE id IN (SELECT id FROM calendar_events WHERE ${where})
      OR series_id IN (SELECT id FROM calendar_events WHERE repeats = 1 AND ${where})
    ORDER BY range_start, id`).all(...values, ...values) as EventRow[]).map(eventRow);
  return repositoryOf<CalendarRepository>(database, {
    calendar: (workspace, id) => { const row = sql("SELECT * FROM calendars WHERE workspace_id = ? AND id = ?").get(workspace, id) as CalendarRow | undefined; return row && calendarRow(row); },
    calendars: (workspace, ids) => {
      if (!ids.length) return [];
      const rows = (sql(`SELECT * FROM calendars WHERE workspace_id = ? AND id IN (${marks(ids.length)})`).all(workspace, ...ids) as CalendarRow[]).map(calendarRow);
      return ids.map((id) => rows.find((row) => row.id === id)).filter((row) => row !== undefined);
    },
    owned: (workspace, owner) => (sql("SELECT * FROM calendars WHERE workspace_id = ? AND owner_id = ? ORDER BY is_primary DESC, name, id").all(workspace, owner) as CalendarRow[]).map(calendarRow),
    putCalendar: (calendar, expected) => {
      if (expected !== undefined && ((calendarVersion.get(calendar.id) as { version: number } | undefined)?.version ?? 0) !== expected) return false;
      putCalendar.run(...calendarValues(calendar));
      return true;
    },
    removeCalendar: (workspace, id) => {
      for (const row of sql("SELECT id FROM calendar_events WHERE workspace_id = ? AND calendar_id = ?").all(workspace, id) as { id: string }[]) removeAttendees.run(row.id);
      sql("DELETE FROM calendar_events WHERE workspace_id = ? AND calendar_id = ?").run(workspace, id);
      sql("DELETE FROM calendar_lists WHERE workspace_id = ? AND calendar_id = ?").run(workspace, id);
      sql("DELETE FROM calendars WHERE workspace_id = ? AND id = ?").run(workspace, id);
    },
    list: (workspace, user) => (sql("SELECT * FROM calendar_lists WHERE workspace_id = ? AND user_id = ? ORDER BY added_at, calendar_id").all(workspace, user) as ListRow[]).map(listRow),
    putListEntry: (entry) => void sql(`INSERT INTO calendar_lists (workspace_id, user_id, calendar_id, shown, color, added_at) VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT (workspace_id, user_id, calendar_id) DO UPDATE SET shown = excluded.shown, color = excluded.color, added_at = excluded.added_at`).run(...listValues(entry)),
    removeListEntry: (workspace, user, calendar) => void sql("DELETE FROM calendar_lists WHERE workspace_id = ? AND user_id = ? AND calendar_id = ?").run(workspace, user, calendar),
    event: (workspace, id) => { const row = sql("SELECT * FROM calendar_events WHERE workspace_id = ? AND id = ?").get(workspace, id) as EventRow | undefined; return row && eventRow(row); },
    events: (workspace, calendars, from, to) => calendars.length
      ? withOverrides(`workspace_id = ? AND series_id IS NULL AND calendar_id IN (${marks(calendars.length)}) AND range_start < ? AND range_end > ?`, [workspace, ...calendars, to, from]) : [],
    invited: (workspace, user, from, to) => withOverrides(
      "workspace_id = ? AND series_id IS NULL AND range_start < ? AND range_end > ? AND id IN (SELECT event_id FROM calendar_attendees WHERE workspace_id = ? AND user_id = ?)",
      [workspace, to, from, workspace, user]),
    overrides: (workspace, series) => (sql("SELECT * FROM calendar_events WHERE workspace_id = ? AND series_id = ? ORDER BY recurrence_id").all(workspace, series) as EventRow[]).map(eventRow),
    bySource: (workspace, calendar, uid) => {
      const row = sql("SELECT * FROM calendar_events WHERE workspace_id = ? AND calendar_id = ? AND source_uid = ? AND series_id IS NULL ORDER BY id LIMIT 1").get(workspace, calendar, uid) as EventRow | undefined;
      return row && eventRow(row);
    },
    putEvent: (event: StoredEvent, expected?: number) => {
      if (expected !== undefined && ((version.get(event.id) as { version: number } | undefined)?.version ?? 0) !== expected) return false;
      putEvent.run(...eventValues(event));
      removeAttendees.run(event.id);
      for (const attendee of event.attendees) addAttendee.run(event.id, event.workspace, attendee.id);
      return true;
    },
    removeEvent: (workspace, id) => removeEvent(workspace, id),
    resolvedWithOtherRules: (rules, after, limit) => (sql("SELECT * FROM calendar_events WHERE all_day = 0 AND rules IS NOT NULL AND rules <> ? AND range_end > ? ORDER BY id LIMIT ?")
      .all(rules, after, limit) as EventRow[]).map(eventRow),
    businessCalendars: (workspace) => (sql(`SELECT b.* FROM calendar_business b WHERE b.workspace_id = ?
      AND b.version = (SELECT MAX(version) FROM calendar_business l WHERE l.workspace_id = b.workspace_id AND l.id = b.id) ORDER BY b.name, b.id`).all(workspace) as BusinessRow[]).map(businessRow),
    businessCalendar: (workspace, id, at) => {
      const row = (at === undefined
        ? sql("SELECT * FROM calendar_business WHERE workspace_id = ? AND id = ? ORDER BY version DESC LIMIT 1").get(workspace, id)
        : sql("SELECT * FROM calendar_business WHERE workspace_id = ? AND id = ? AND version = ?").get(workspace, id, at)) as BusinessRow | undefined;
      return row && businessRow(row);
    },
    putBusinessCalendar: (workspace, calendar) => {
      const latest = (sql("SELECT COALESCE(MAX(version), 0) AS version FROM calendar_business WHERE workspace_id = ? AND id = ?").get(workspace, calendar.id) as { version: number }).version;
      if (calendar.version !== latest + 1) return false;
      sql("INSERT INTO calendar_business (workspace_id, id, version, name, data) VALUES (?, ?, ?, ?, ?)").run(...businessValues(workspace, calendar));
      return true;
    },
  });
}
