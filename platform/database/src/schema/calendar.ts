import type { BusinessCalendarRecord, BusinessCalendarVersion } from "@open-workspace/calendar-server/repository";
import type { Migration } from "./migration.ts";

/*
 * Business calendars (modules/calendar, G4; GLB-033). A calendar's row says whose it is and which version is its
 * newest; each version is a row of its own that is added and never changed, with the rules as JSON text.
 */
const tables = (big: string) => `
  CREATE TABLE calendar_business_calendars (
    workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    id TEXT NOT NULL,
    name TEXT NOT NULL,
    owner TEXT NOT NULL,
    version INTEGER NOT NULL,
    created_at ${big} NOT NULL,
    PRIMARY KEY (workspace_id, id)
  );
  CREATE TABLE calendar_business_calendar_versions (
    workspace_id TEXT NOT NULL,
    calendar_id TEXT NOT NULL,
    version INTEGER NOT NULL,
    rules TEXT NOT NULL,
    saved_at ${big} NOT NULL,
    saved_by TEXT NOT NULL,
    note TEXT,
    PRIMARY KEY (workspace_id, calendar_id, version),
    FOREIGN KEY (workspace_id, calendar_id) REFERENCES calendar_business_calendars (workspace_id, id) ON DELETE CASCADE
  );
`;

/** The schedule a flow that is on runs by (modules/automation): its zone, policy, calendar reference and next planned occurrence, as JSON text. */
const flowScheduleColumn = "ALTER TABLE automation_documents ADD COLUMN schedule TEXT;";

/** G4's one step: the calendar module's first tables, and the schedule a flow of the automation module runs by. */
export const timeMigration: Migration = {
  id: 166, name: "business calendars with their versions, and the schedule a flow runs by",
  sqlite: `${tables("INTEGER")}\n  ${flowScheduleColumn}`, postgres: `${tables("BIGINT")}\n  ${flowScheduleColumn}`,
};
export const calendarTables = ["calendar_business_calendars", "calendar_business_calendar_versions"] as const;

export interface BusinessCalendarRow { workspace_id: string; id: string; name: string; owner: string; version: number | string; created_at: number | string }
export const businessCalendarValues = (calendar: BusinessCalendarRecord) => [calendar.workspace, calendar.id, calendar.name, JSON.stringify(calendar.owner), calendar.version, calendar.createdAt];
export const businessCalendarRow = (row: BusinessCalendarRow): BusinessCalendarRecord =>
  ({ id: row.id, workspace: row.workspace_id, name: row.name, owner: JSON.parse(row.owner), version: Number(row.version), createdAt: Number(row.created_at) });

export interface BusinessCalendarVersionRow { workspace_id: string; calendar_id: string; version: number | string; rules: string; saved_at: number | string; saved_by: string; note: string | null }
export const businessCalendarVersionValues = (version: BusinessCalendarVersion) =>
  [version.workspace, version.calendar, version.version, JSON.stringify(version.rules), version.savedAt, JSON.stringify(version.savedBy), version.note ?? null];
export const businessCalendarVersionRow = (row: BusinessCalendarVersionRow): BusinessCalendarVersion => ({
  calendar: row.calendar_id, workspace: row.workspace_id, version: Number(row.version), rules: JSON.parse(row.rules), savedAt: Number(row.saved_at), savedBy: JSON.parse(row.saved_by),
  ...(row.note !== null ? { note: row.note } : {}),
});
