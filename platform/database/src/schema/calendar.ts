import type {
  AppointmentScheduleRecord, BuildingRecord, BusinessCalendarRecord, BusinessCalendarVersion, CalendarRecord, CalendarSubscriptionRecord,
  EventRecord, GuestAppointmentRecord, MailImportRecord, ResourceRecord, WorkLocationRecord,
} from "@open-workspace/calendar-server/repository";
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
/*
 * Calendars and their events (L1). An event's row holds its series and details as JSON text, beside the columns it is
 * found by: its calendar, its uid, and the instants its occurrences can fall between. Who it invites is a table of its
 * own, so that a person's invitations are found without reading every event.
 */
const events = (big: string) => `
  CREATE TABLE calendar_calendars (
    workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    id TEXT NOT NULL,
    owner_id TEXT NOT NULL,
    is_primary INTEGER NOT NULL,
    data TEXT NOT NULL,
    version INTEGER NOT NULL,
    created_at ${big} NOT NULL,
    updated_at ${big} NOT NULL,
    PRIMARY KEY (workspace_id, id)
  );
  CREATE INDEX calendar_calendars_owner ON calendar_calendars (workspace_id, owner_id);
  CREATE TABLE calendar_events (
    workspace_id TEXT NOT NULL,
    id TEXT NOT NULL,
    calendar_id TEXT NOT NULL,
    uid TEXT NOT NULL,
    data TEXT NOT NULL,
    first_at ${big} NOT NULL,
    last_at ${big},
    version INTEGER NOT NULL,
    created_by TEXT NOT NULL,
    created_at ${big} NOT NULL,
    updated_at ${big} NOT NULL,
    PRIMARY KEY (workspace_id, id),
    UNIQUE (workspace_id, calendar_id, uid),
    FOREIGN KEY (workspace_id, calendar_id) REFERENCES calendar_calendars (workspace_id, id) ON DELETE CASCADE
  );
  CREATE INDEX calendar_events_range ON calendar_events (workspace_id, calendar_id, first_at);
  CREATE TABLE calendar_event_attendees (
    workspace_id TEXT NOT NULL,
    event_id TEXT NOT NULL,
    person_id TEXT NOT NULL,
    PRIMARY KEY (workspace_id, event_id, person_id),
    FOREIGN KEY (workspace_id, event_id) REFERENCES calendar_events (workspace_id, id) ON DELETE CASCADE
  );
  CREATE INDEX calendar_event_attendees_person ON calendar_event_attendees (workspace_id, person_id);
`;

/** L1's one step: calendars, events and whom they invite. */
export const eventsMigration: Migration = { id: 173, name: "calendars, their events kept as series, and whom each invites", sqlite: events("INTEGER"), postgres: events("BIGINT") };

const appointmentTables = (big: string) => `
  CREATE TABLE calendar_appointment_schedules (
    workspace_id TEXT NOT NULL,
    id TEXT NOT NULL,
    calendar_id TEXT NOT NULL,
    public_id TEXT UNIQUE,
    version INTEGER NOT NULL,
    data TEXT NOT NULL,
    PRIMARY KEY (workspace_id, id),
    FOREIGN KEY (workspace_id, calendar_id) REFERENCES calendar_calendars (workspace_id, id) ON DELETE CASCADE
  );
  CREATE INDEX appointment_calendars ON calendar_appointment_schedules (workspace_id, calendar_id);
  CREATE TABLE calendar_guest_bookings (
    workspace_id TEXT NOT NULL,
    id TEXT NOT NULL,
    calendar_id TEXT NOT NULL,
    schedule_id TEXT NOT NULL,
    public_id TEXT NOT NULL,
    request_id TEXT NOT NULL,
    manage_hash TEXT NOT NULL UNIQUE,
    start_at ${big} NOT NULL,
    end_at ${big} NOT NULL,
    cancelled INTEGER NOT NULL,
    data TEXT NOT NULL,
    PRIMARY KEY (workspace_id, id),
    UNIQUE (public_id, request_id),
    FOREIGN KEY (workspace_id, schedule_id) REFERENCES calendar_appointment_schedules (workspace_id, id) ON DELETE CASCADE,
    FOREIGN KEY (workspace_id, calendar_id) REFERENCES calendar_calendars (workspace_id, id) ON DELETE CASCADE
  );
  CREATE INDEX guest_booking_range ON calendar_guest_bookings (workspace_id, calendar_id, start_at);
`;
export const appointmentMigration: Migration = { id: 286, name: "published Calendar appointment schedules and private guest bookings",
  sqlite: appointmentTables("INTEGER"), postgres: appointmentTables("BIGINT") };

export function scheduleValues(s: AppointmentScheduleRecord) { return [s.workspace, s.id, s.calendar, s.publicId ?? null, s.version, JSON.stringify(s)]; }
export function bookingValues(b: GuestAppointmentRecord) {
  return [b.workspace, b.id, b.calendar, b.schedule, b.publicId, b.requestId, b.manageHash, Date.parse(b.start), Date.parse(b.end), Number(b.cancelled), JSON.stringify(b)];
}

const reminderTable = `CREATE TABLE calendar_event_reminders (
  workspace_id TEXT NOT NULL, event_id TEXT NOT NULL, person_id TEXT NOT NULL,
  minutes INTEGER NOT NULL CHECK (minutes BETWEEN 0 AND 10080), selection TEXT NOT NULL,
  PRIMARY KEY (workspace_id, event_id, person_id),
  FOREIGN KEY (workspace_id, event_id) REFERENCES calendar_events (workspace_id, id) ON DELETE CASCADE
);
CREATE INDEX calendar_reminders_person ON calendar_event_reminders (workspace_id, person_id, event_id);`;
export const eventReminderMigration: Migration = { id: 311, name: "each person's lead time for a Calendar event", sqlite: reminderTable, postgres: reminderTable };

const bp34Tables = (big: string) => `
  CREATE TABLE calendar_buildings (
    workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    id TEXT NOT NULL,
    name TEXT NOT NULL,
    description TEXT,
    floors TEXT NOT NULL,
    address TEXT,
    version INTEGER NOT NULL,
    created_at ${big} NOT NULL,
    updated_at ${big} NOT NULL,
    PRIMARY KEY (workspace_id, id)
  );
  CREATE TABLE calendar_resources (
    workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    id TEXT NOT NULL,
    kind TEXT NOT NULL,
    name TEXT NOT NULL,
    building_id TEXT,
    floor TEXT,
    capacity INTEGER,
    features TEXT NOT NULL,
    description TEXT,
    active INTEGER NOT NULL,
    version INTEGER NOT NULL,
    created_at ${big} NOT NULL,
    updated_at ${big} NOT NULL,
    PRIMARY KEY (workspace_id, id)
  );
  CREATE INDEX calendar_resources_kind ON calendar_resources (workspace_id, kind, active);
  CREATE TABLE calendar_event_resources (
    workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    event_id TEXT NOT NULL,
    resource_id TEXT NOT NULL,
    status TEXT NOT NULL,
    PRIMARY KEY (workspace_id, event_id, resource_id),
    FOREIGN KEY (workspace_id, event_id) REFERENCES calendar_events (workspace_id, id) ON DELETE CASCADE,
    FOREIGN KEY (workspace_id, resource_id) REFERENCES calendar_resources (workspace_id, id) ON DELETE CASCADE
  );
  CREATE INDEX calendar_event_resources_resource ON calendar_event_resources (workspace_id, resource_id, status);
  CREATE TABLE calendar_work_locations (
    workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    person_id TEXT NOT NULL,
    date TEXT NOT NULL,
    kind TEXT NOT NULL,
    building_id TEXT,
    label TEXT,
    updated_at ${big} NOT NULL,
    PRIMARY KEY (workspace_id, person_id, date)
  );
  CREATE INDEX calendar_work_locations_person ON calendar_work_locations (workspace_id, person_id);
  CREATE TABLE calendar_subscriptions (
    workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    person_id TEXT NOT NULL,
    calendar_id TEXT NOT NULL,
    subscribed_at ${big} NOT NULL,
    PRIMARY KEY (workspace_id, person_id, calendar_id),
    FOREIGN KEY (workspace_id, calendar_id) REFERENCES calendar_calendars (workspace_id, id) ON DELETE CASCADE
  );
  CREATE TABLE calendar_mail_imports (
    workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    person_id TEXT NOT NULL,
    source_key TEXT NOT NULL,
    mailbox TEXT NOT NULL,
    message_id TEXT NOT NULL,
    event_id TEXT,
    category TEXT NOT NULL,
    imported_at ${big} NOT NULL,
    PRIMARY KEY (workspace_id, person_id, source_key)
  );
`;
export const bp34CalendarMigration: Migration = {
  id: 540,
  name: "calendar buildings, bookable resources, working locations, team calendar subscriptions, and mail event imports (BP34)",
  sqlite: bp34Tables("INTEGER"),
  postgres: bp34Tables("BIGINT"),
};

export const calendarTables = [
  "calendar_business_calendars", "calendar_business_calendar_versions", "calendar_calendars", "calendar_events",
  "calendar_event_attendees", "calendar_appointment_schedules", "calendar_guest_bookings", "calendar_event_reminders",
  "calendar_buildings", "calendar_resources", "calendar_event_resources", "calendar_work_locations",
  "calendar_subscriptions", "calendar_mail_imports",
] as const;

export interface CalendarRow { workspace_id: string; id: string; owner_id: string; is_primary: number | boolean; data: string; version: number | string; created_at: number | string; updated_at: number | string }
export const calendarValues = (calendar: CalendarRecord) => {
  const { workspace, id, owner, primary, version, createdAt, updatedAt, ...data } = calendar;
  return [workspace, id, owner, primary ? 1 : 0, JSON.stringify(data), version, createdAt, updatedAt];
};
export const calendarRow = (row: CalendarRow): CalendarRecord => ({
  ...JSON.parse(row.data), id: row.id, workspace: row.workspace_id, owner: row.owner_id, primary: Boolean(Number(row.is_primary)),
  version: Number(row.version), createdAt: Number(row.created_at), updatedAt: Number(row.updated_at),
});

export interface EventRow {
  workspace_id: string; id: string; calendar_id: string; uid: string; data: string; first_at: number | string; last_at: number | string | null;
  version: number | string; created_by: string; created_at: number | string; updated_at: number | string;
}
export const eventValues = (event: EventRecord) => {
  const { workspace, id, calendar, firstAt, lastAt, version, createdBy, createdAt, updatedAt, ...data } = event;
  return [workspace, id, calendar, event.series.uid, JSON.stringify(data), firstAt, lastAt, version, createdBy, createdAt, updatedAt];
};
export const eventRow = (row: EventRow): EventRecord => ({
  ...JSON.parse(row.data), id: row.id, workspace: row.workspace_id, calendar: row.calendar_id, firstAt: Number(row.first_at), lastAt: row.last_at === null ? null : Number(row.last_at),
  version: Number(row.version), createdBy: row.created_by, createdAt: Number(row.created_at), updatedAt: Number(row.updated_at),
});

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

export interface BuildingRow {
  workspace_id: string; id: string; name: string; description: string | null; floors: string; address: string | null;
  version: number | string; created_at: number | string; updated_at: number | string;
}
export const buildingValues = (building: BuildingRecord) => [
  building.workspace, building.id, building.name, building.description ?? null, JSON.stringify(building.floors),
  building.address ?? null, building.version, building.createdAt, building.updatedAt,
];
export const buildingRow = (row: BuildingRow): BuildingRecord => ({
  workspace: row.workspace_id, id: row.id, name: row.name, floors: JSON.parse(row.floors),
  ...(row.description !== null ? { description: row.description } : {}),
  ...(row.address !== null ? { address: row.address } : {}),
  version: Number(row.version), createdAt: Number(row.created_at), updatedAt: Number(row.updated_at),
});

export interface ResourceRow {
  workspace_id: string; id: string; kind: string; name: string; building_id: string | null; floor: string | null;
  capacity: number | string | null; features: string; description: string | null; active: number | boolean;
  version: number | string; created_at: number | string; updated_at: number | string;
}
export const resourceValues = (resource: ResourceRecord) => [
  resource.workspace, resource.id, resource.kind, resource.name, resource.buildingId ?? null, resource.floor ?? null,
  resource.capacity ?? null, JSON.stringify(resource.features), resource.description ?? null, resource.active ? 1 : 0,
  resource.version, resource.createdAt, resource.updatedAt,
];
export const resourceRow = (row: ResourceRow): ResourceRecord => ({
  workspace: row.workspace_id, id: row.id, kind: row.kind as ResourceRecord["kind"], name: row.name,
  ...(row.building_id !== null ? { buildingId: row.building_id } : {}),
  ...(row.floor !== null ? { floor: row.floor } : {}),
  ...(row.capacity !== null ? { capacity: Number(row.capacity) } : {}),
  features: JSON.parse(row.features),
  ...(row.description !== null ? { description: row.description } : {}),
  active: Boolean(Number(row.active)), version: Number(row.version), createdAt: Number(row.created_at), updatedAt: Number(row.updated_at),
});

export interface WorkLocationRow {
  workspace_id: string; person_id: string; date: string; kind: string; building_id: string | null; label: string | null; updated_at: number | string;
}
export const workLocationValues = (record: WorkLocationRecord) => [
  record.workspace, record.person, record.date, record.kind, record.buildingId ?? null, record.label ?? null, record.updatedAt,
];
export const workLocationRow = (row: WorkLocationRow): WorkLocationRecord => ({
  workspace: row.workspace_id, person: row.person_id, date: row.date, kind: row.kind as WorkLocationRecord["kind"],
  ...(row.building_id !== null ? { buildingId: row.building_id } : {}),
  ...(row.label !== null ? { label: row.label } : {}),
  updatedAt: Number(row.updated_at),
});

export interface SubscriptionRow { workspace_id: string; person_id: string; calendar_id: string; subscribed_at: number | string }
export const subscriptionValues = (record: CalendarSubscriptionRecord) => [record.workspace, record.person, record.calendar, record.subscribedAt];
export const subscriptionRow = (row: SubscriptionRow): CalendarSubscriptionRecord => ({
  workspace: row.workspace_id, person: row.person_id, calendar: row.calendar_id, subscribedAt: Number(row.subscribed_at),
});

export interface MailImportRow {
  workspace_id: string; person_id: string; source_key: string; mailbox: string; message_id: string;
  event_id: string | null; category: string; imported_at: number | string;
}
export const mailImportValues = (record: MailImportRecord) => [
  record.workspace, record.person, record.sourceKey, record.mailbox, record.messageId, record.eventId ?? null, record.category, record.importedAt,
];
export const mailImportRow = (row: MailImportRow): MailImportRecord => ({
  workspace: row.workspace_id, person: row.person_id, sourceKey: row.source_key, mailbox: row.mailbox, messageId: row.message_id,
  ...(row.event_id !== null ? { eventId: row.event_id } : {}),
  category: row.category as MailImportRecord["category"], importedAt: Number(row.imported_at),
});
