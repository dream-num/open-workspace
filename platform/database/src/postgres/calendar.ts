import type { CalendarRepository } from "@open-workspace/calendar-server/repository";
import {
  businessRow, businessValues, calendarRow, calendarValues, eventColumns, eventRow, eventValues, listRow, listValues,
  type BusinessRow, type CalendarRow, type EventRow, type ListRow,
} from "../schema/calendar.ts";
import { repositoryOf, type PostgresDatabase, type Queryable } from "./database.ts";

const PUT_EVENT = `INSERT INTO calendar_events (${eventColumns}) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)
  ON CONFLICT (id) DO UPDATE SET calendar_id = excluded.calendar_id, series_id = excluded.series_id, recurrence_id = excluded.recurrence_id, repeats = excluded.repeats,
    source_uid = excluded.source_uid, range_start = excluded.range_start, range_end = excluded.range_end, rules = excluded.rules, all_day = excluded.all_day,
    version = excluded.version, updated_at = excluded.updated_at, data = excluded.data`;

/** The events a condition finds, with the changed occurrences of the series among them; `$1` onwards are the condition's. */
async function withOverrides(on: Queryable, where: string, values: unknown[]) {
  return (await on.query<EventRow>(`SELECT * FROM calendar_events WHERE id IN (SELECT id FROM calendar_events WHERE ${where})
    OR series_id IN (SELECT id FROM calendar_events WHERE repeats = 1 AND ${where}) ORDER BY range_start, id`, values)).rows.map(eventRow);
}

async function removeEvents(on: Queryable, ids: string[]) {
  if (!ids.length) return;
  await on.query("DELETE FROM calendar_attendees WHERE event_id = ANY($1)", [ids]);
  await on.query("DELETE FROM calendar_events WHERE id = ANY($1)", [ids]);
}

export function postgresCalendar(database: PostgresDatabase): CalendarRepository {
  return repositoryOf<CalendarRepository>(database, {
    calendar: async (on, workspace, id) => { const row = (await on.query<CalendarRow>("SELECT * FROM calendars WHERE workspace_id = $1 AND id = $2", [workspace, id])).rows[0]; return row && calendarRow(row); },
    async calendars(on, workspace, ids) {
      if (!ids.length) return [];
      const rows = (await on.query<CalendarRow>("SELECT * FROM calendars WHERE workspace_id = $1 AND id = ANY($2)", [workspace, ids])).rows.map(calendarRow);
      return ids.map((id) => rows.find((row) => row.id === id)).filter((row) => row !== undefined);
    },
    owned: async (on, workspace, owner) => (await on.query<CalendarRow>("SELECT * FROM calendars WHERE workspace_id = $1 AND owner_id = $2 ORDER BY is_primary DESC, name, id", [workspace, owner])).rows.map(calendarRow),
    async putCalendar(on, calendar, expected) {
      if (expected !== undefined && ((await on.query<{ version: number }>("SELECT version FROM calendars WHERE id = $1", [calendar.id])).rows[0]?.version ?? 0) !== expected) return false;
      await on.query(`INSERT INTO calendars (id, workspace_id, owner_id, owner_name, name, description, color, time_zone, is_primary, organization_access, version, created_at)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12) ON CONFLICT (id) DO UPDATE SET owner_name = excluded.owner_name, name = excluded.name,
          description = excluded.description, color = excluded.color, time_zone = excluded.time_zone, organization_access = excluded.organization_access, version = excluded.version`, calendarValues(calendar));
      return true;
    },
    async removeCalendar(on, workspace, id) {
      await removeEvents(on, (await on.query<{ id: string }>("SELECT id FROM calendar_events WHERE workspace_id = $1 AND calendar_id = $2", [workspace, id])).rows.map((row) => row.id));
      await on.query("DELETE FROM calendar_lists WHERE workspace_id = $1 AND calendar_id = $2", [workspace, id]);
      await on.query("DELETE FROM calendars WHERE workspace_id = $1 AND id = $2", [workspace, id]);
    },
    list: async (on, workspace, user) => (await on.query<ListRow>("SELECT * FROM calendar_lists WHERE workspace_id = $1 AND user_id = $2 ORDER BY added_at, calendar_id", [workspace, user])).rows.map(listRow),
    async putListEntry(on, entry) {
      await on.query(`INSERT INTO calendar_lists (workspace_id, user_id, calendar_id, shown, color, added_at) VALUES ($1, $2, $3, $4, $5, $6)
        ON CONFLICT (workspace_id, user_id, calendar_id) DO UPDATE SET shown = excluded.shown, color = excluded.color, added_at = excluded.added_at`, listValues(entry));
    },
    async removeListEntry(on, workspace, user, calendar) {
      await on.query("DELETE FROM calendar_lists WHERE workspace_id = $1 AND user_id = $2 AND calendar_id = $3", [workspace, user, calendar]);
    },
    event: async (on, workspace, id) => { const row = (await on.query<EventRow>("SELECT * FROM calendar_events WHERE workspace_id = $1 AND id = $2", [workspace, id])).rows[0]; return row && eventRow(row); },
    events: async (on, workspace, calendars, from, to) => calendars.length
      ? withOverrides(on, "workspace_id = $1 AND series_id IS NULL AND calendar_id = ANY($2) AND range_start < $3 AND range_end > $4", [workspace, calendars, to, from]) : [],
    invited: (on, workspace, user, from, to) => withOverrides(on,
      "workspace_id = $1 AND series_id IS NULL AND range_start < $2 AND range_end > $3 AND id IN (SELECT event_id FROM calendar_attendees WHERE workspace_id = $1 AND user_id = $4)",
      [workspace, to, from, user]),
    overrides: async (on, workspace, series) => (await on.query<EventRow>("SELECT * FROM calendar_events WHERE workspace_id = $1 AND series_id = $2 ORDER BY recurrence_id", [workspace, series])).rows.map(eventRow),
    async bySource(on, workspace, calendar, uid) {
      const row = (await on.query<EventRow>("SELECT * FROM calendar_events WHERE workspace_id = $1 AND calendar_id = $2 AND source_uid = $3 AND series_id IS NULL ORDER BY id LIMIT 1", [workspace, calendar, uid])).rows[0];
      return row && eventRow(row);
    },
    async putEvent(on, event, expected) {
      if (expected !== undefined && ((await on.query<{ version: number }>("SELECT version FROM calendar_events WHERE id = $1", [event.id])).rows[0]?.version ?? 0) !== expected) return false;
      await on.query(PUT_EVENT, eventValues(event));
      await on.query("DELETE FROM calendar_attendees WHERE event_id = $1", [event.id]);
      if (event.attendees.length) {
        await on.query("INSERT INTO calendar_attendees (event_id, workspace_id, user_id) SELECT $1, $2, unnest($3::text[]) ON CONFLICT DO NOTHING", [event.id, event.workspace, event.attendees.map((attendee) => attendee.id)]);
      }
      return true;
    },
    async removeEvent(on, workspace, id) {
      await removeEvents(on, (await on.query<{ id: string }>("SELECT id FROM calendar_events WHERE workspace_id = $1 AND (id = $2 OR series_id = $2)", [workspace, id])).rows.map((row) => row.id));
    },
    resolvedWithOtherRules: async (on, rules, after, limit) => (await on.query<EventRow>(
      "SELECT * FROM calendar_events WHERE all_day = 0 AND rules IS NOT NULL AND rules <> $1 AND range_end > $2 ORDER BY id LIMIT $3", [rules, after, limit])).rows.map(eventRow),
    businessCalendars: async (on, workspace) => (await on.query<BusinessRow>(`SELECT b.* FROM calendar_business b WHERE b.workspace_id = $1
      AND b.version = (SELECT MAX(version) FROM calendar_business l WHERE l.workspace_id = b.workspace_id AND l.id = b.id) ORDER BY b.name, b.id`, [workspace])).rows.map(businessRow),
    async businessCalendar(on, workspace, id, at) {
      const row = (at === undefined
        ? await on.query<BusinessRow>("SELECT * FROM calendar_business WHERE workspace_id = $1 AND id = $2 ORDER BY version DESC LIMIT 1", [workspace, id])
        : await on.query<BusinessRow>("SELECT * FROM calendar_business WHERE workspace_id = $1 AND id = $2 AND version = $3", [workspace, id, at])).rows[0];
      return row && businessRow(row);
    },
    async putBusinessCalendar(on, workspace, calendar) {
      const latest = (await on.query<{ version: number }>("SELECT COALESCE(MAX(version), 0)::integer AS version FROM calendar_business WHERE workspace_id = $1 AND id = $2", [workspace, calendar.id])).rows[0].version;
      if (calendar.version !== latest + 1) return false;
      // Two versions kept at once from the same one: the key lets one in.
      const added = await on.query("INSERT INTO calendar_business (workspace_id, id, version, name, data) VALUES ($1, $2, $3, $4, $5) ON CONFLICT DO NOTHING", businessValues(workspace, calendar));
      return (added.rowCount ?? 0) > 0;
    },
  });
}
