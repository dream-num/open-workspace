import type { CalendarRepository } from "@open-workspace/calendar-server/repository";
import {
  businessCalendarRow, businessCalendarValues, businessCalendarVersionRow, businessCalendarVersionValues, type BusinessCalendarRow, type BusinessCalendarVersionRow,
} from "../schema/calendar.ts";
import { repositoryOf, type PostgresDatabase } from "./database.ts";

export function postgresCalendar(database: PostgresDatabase): CalendarRepository {
  return repositoryOf<CalendarRepository>(database, {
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
  });
}
