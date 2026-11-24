import type { CalendarRepository } from "@open-workspace/calendar-server/repository";
import {
  businessCalendarRow, businessCalendarValues, businessCalendarVersionRow, businessCalendarVersionValues, type BusinessCalendarRow, type BusinessCalendarVersionRow,
} from "../schema/calendar.ts";
import { repositoryOf, type SqliteDatabase } from "./database.ts";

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
  return repositoryOf<CalendarRepository>(database, {
    businessCalendars: (workspace) => (calendars.all(workspace) as BusinessCalendarRow[]).map(businessCalendarRow),
    businessCalendar: (workspace, id) => { const row = calendar.get(workspace, id) as BusinessCalendarRow | undefined; return row && businessCalendarRow(row); },
    putBusinessCalendar: (entry) => void putCalendar.run(...businessCalendarValues(entry)),
    addBusinessCalendarVersion: (entry) => addVersion.run(...businessCalendarVersionValues(entry)).changes > 0,
    businessCalendarVersion: (workspace, id, number) => { const row = version.get(workspace, id, number) as BusinessCalendarVersionRow | undefined; return row && businessCalendarVersionRow(row); },
    businessCalendarVersions: (workspace, id) => (versions.all(workspace, id) as BusinessCalendarVersionRow[]).map(businessCalendarVersionRow),
  });
}
