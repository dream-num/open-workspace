import type { CalendarListEntry, StoredCalendar, StoredEvent } from "@open-workspace/calendar-server/repository";
import type { BusinessCalendar } from "@open-workspace/core/time";
import type { Migration } from "./migration.ts";

/*
 * Calendars, their events and the organization's business calendars (modules/calendar, L1 and G4). An event's
 * fields are JSON text in both databases; what the stores search by has columns of its own: the calendar, the
 * series and the start it replaces, the iCalendar UID it came from, the span, and the time zone rules its instants
 * were worked out with. Guests are an index beside the events, so a guest finds the events they are invited to.
 */

const tables = (big: string) => `
  CREATE TABLE calendars (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL REFERENCES workspaces (id),
    owner_id TEXT NOT NULL,
    owner_name TEXT NOT NULL,
    name TEXT NOT NULL,
    description TEXT,
    color TEXT NOT NULL,
    time_zone TEXT NOT NULL,
    is_primary INTEGER NOT NULL,
    organization_access TEXT NOT NULL,
    version INTEGER NOT NULL,
    created_at ${big} NOT NULL
  );
  CREATE INDEX calendars_owner ON calendars (workspace_id, owner_id);
  CREATE UNIQUE INDEX calendars_primary ON calendars (workspace_id, owner_id) WHERE is_primary = 1;
  CREATE TABLE calendar_lists (
    workspace_id TEXT NOT NULL REFERENCES workspaces (id),
    user_id TEXT NOT NULL,
    calendar_id TEXT NOT NULL REFERENCES calendars (id),
    shown INTEGER NOT NULL,
    color TEXT,
    added_at ${big} NOT NULL,
    PRIMARY KEY (workspace_id, user_id, calendar_id)
  );
  CREATE TABLE calendar_events (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL REFERENCES workspaces (id),
    calendar_id TEXT NOT NULL REFERENCES calendars (id),
    series_id TEXT,
    recurrence_id TEXT,
    repeats INTEGER NOT NULL,
    source_uid TEXT,
    range_start ${big} NOT NULL,
    range_end ${big} NOT NULL,
    rules TEXT,
    all_day INTEGER NOT NULL,
    version INTEGER NOT NULL,
    updated_at ${big} NOT NULL,
    data TEXT NOT NULL
  );
  CREATE INDEX calendar_events_span ON calendar_events (workspace_id, calendar_id, range_start, range_end);
  CREATE INDEX calendar_events_series ON calendar_events (series_id);
  CREATE INDEX calendar_events_source ON calendar_events (workspace_id, calendar_id, source_uid);
  CREATE INDEX calendar_events_rules ON calendar_events (rules, range_end);
  CREATE TABLE calendar_attendees (
    event_id TEXT NOT NULL REFERENCES calendar_events (id),
    workspace_id TEXT NOT NULL REFERENCES workspaces (id),
    user_id TEXT NOT NULL,
    PRIMARY KEY (event_id, user_id)
  );
  CREATE INDEX calendar_attendees_user ON calendar_attendees (workspace_id, user_id);
  CREATE TABLE calendar_business (
    workspace_id TEXT NOT NULL REFERENCES workspaces (id),
    id TEXT NOT NULL,
    version INTEGER NOT NULL,
    name TEXT NOT NULL,
    data TEXT NOT NULL,
    PRIMARY KEY (workspace_id, id, version)
  );
`;

export const calendarMigrations: Migration[] = [{ id: 60, name: "calendars, events and business calendars", sqlite: tables("INTEGER"), postgres: tables("BIGINT") }];

export interface CalendarRow {
  id: string; workspace_id: string; owner_id: string; owner_name: string; name: string; description: string | null; color: string; time_zone: string;
  is_primary: number; organization_access: string; version: number; created_at: number | string;
}
export const calendarValues = (calendar: StoredCalendar) => [
  calendar.id, calendar.workspace, calendar.owner.id, calendar.owner.name, calendar.name, calendar.description ?? null, calendar.color, calendar.timeZone,
  calendar.primary ? 1 : 0, calendar.organizationAccess, calendar.version, calendar.createdAt,
];
export const calendarRow = (row: CalendarRow): StoredCalendar => ({
  id: row.id, workspace: row.workspace_id, owner: { id: row.owner_id, name: row.owner_name }, name: row.name, ...(row.description !== null ? { description: row.description } : {}),
  color: row.color, timeZone: row.time_zone, primary: Boolean(row.is_primary), organizationAccess: row.organization_access as StoredCalendar["organizationAccess"],
  version: row.version, createdAt: Number(row.created_at),
});

export interface ListRow { workspace_id: string; user_id: string; calendar_id: string; shown: number; color: string | null; added_at: number | string }
export const listValues = (entry: CalendarListEntry) => [entry.workspace, entry.user, entry.calendar, entry.shown ? 1 : 0, entry.color ?? null, entry.addedAt];
export const listRow = (row: ListRow): CalendarListEntry => ({
  workspace: row.workspace_id, user: row.user_id, calendar: row.calendar_id, shown: Boolean(row.shown), ...(row.color !== null ? { color: row.color } : {}), addedAt: Number(row.added_at),
});

export interface EventRow {
  id: string; workspace_id: string; calendar_id: string; series_id: string | null; recurrence_id: string | null; repeats: number; source_uid: string | null;
  range_start: number | string; range_end: number | string; rules: string | null; all_day: number; version: number; updated_at: number | string; data: string;
}
/** The columns of `calendar_events`, in the order `eventValues` gives them. */
export const eventColumns = "id, workspace_id, calendar_id, series_id, recurrence_id, repeats, source_uid, range_start, range_end, rules, all_day, version, updated_at, data";
export const eventValues = (event: StoredEvent) => {
  const { id, workspace, calendar, seriesId, recurrenceId, rangeStart, rangeEnd, version, updatedAt, ...data } = event;
  return [id, workspace, calendar, seriesId ?? null, recurrenceId ?? null, event.recurrence ? 1 : 0, event.source?.uid ?? null, rangeStart, rangeEnd,
    event.timeZoneRules ?? null, event.allDay ? 1 : 0, version, updatedAt, JSON.stringify(data)];
};
export const eventRow = (row: EventRow): StoredEvent => ({
  id: row.id, workspace: row.workspace_id, calendar: row.calendar_id, ...(row.series_id !== null ? { seriesId: row.series_id } : {}),
  ...(row.recurrence_id !== null ? { recurrenceId: row.recurrence_id } : {}), ...JSON.parse(row.data),
  rangeStart: Number(row.range_start), rangeEnd: Number(row.range_end), version: row.version, updatedAt: Number(row.updated_at),
});

export interface BusinessRow { workspace_id: string; id: string; version: number; name: string; data: string }
export const businessValues = (workspace: string, calendar: BusinessCalendar) => {
  const { id, version, name, ...data } = calendar;
  return [workspace, id, version, name, JSON.stringify(data)];
};
export const businessRow = (row: BusinessRow): BusinessCalendar => ({ id: row.id, name: row.name, version: row.version, ...JSON.parse(row.data) });
