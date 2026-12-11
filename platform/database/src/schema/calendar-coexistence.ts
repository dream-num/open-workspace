import type {
  GoogleEventLink,
  CalendarExternalAccountRecord,
  CalendarExternalBusySpanRecord,
  CalendarProviderAbilities,
  CalendarProviderConnectionRecord,
  ExternalAccountStatus,
  ExternalBusyKind,
  ExternalCalendarProviderKind,
} from "@open-workspace/calendar-server/coexistence-repository";
import type { Migration } from "./migration.ts";

/*
 * BP81: Part CL — Calendar Coexistence (Google Calendar, Microsoft 365, CalDAV).
 * Strictly additive paired SQLite & PostgreSQL migrations 710–711 ONLY.
 * Every table carries `workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE`.
 *
 * CL.1 data minimization invariant:
 * `calendar_external_busy_cache` holds ONLY time spans, `busy_kind`, and freshness timestamps.
 * No external event titles, descriptions, attendees, or private bodies are ever stored.
 */

const migration710 = (big: string) => `
  CREATE TABLE calendar_provider_connections (
    id TEXT NOT NULL,
    workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    kind TEXT NOT NULL CHECK (kind IN ('google', 'microsoft', 'caldav')),
    display_name TEXT NOT NULL,
    endpoint_url TEXT,
    client_id TEXT,
    secret_sealed TEXT,
    abilities_json TEXT NOT NULL,
    org_write_allowed INTEGER NOT NULL DEFAULT 0,
    enabled INTEGER NOT NULL DEFAULT 1,
    created_by TEXT NOT NULL,
    created_at ${big} NOT NULL,
    updated_at ${big} NOT NULL,
    PRIMARY KEY (workspace_id, id)
  );
  CREATE INDEX calendar_provider_connections_kind ON calendar_provider_connections (workspace_id, kind, enabled);
`;

const migration711 = (big: string) => `
  CREATE TABLE calendar_external_accounts (
    id TEXT NOT NULL,
    workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    user_id TEXT NOT NULL,
    connection_id TEXT NOT NULL,
    external_account_label TEXT NOT NULL,
    credential_sealed TEXT,
    user_write_enabled INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL CHECK (status IN ('connected', 'reconnect_required', 'disabled')),
    last_synced_at ${big},
    created_at ${big} NOT NULL,
    updated_at ${big} NOT NULL,
    PRIMARY KEY (workspace_id, id),
    FOREIGN KEY (workspace_id, connection_id) REFERENCES calendar_provider_connections (workspace_id, id) ON DELETE CASCADE
  );
  CREATE INDEX calendar_external_accounts_user ON calendar_external_accounts (workspace_id, user_id, status);
  CREATE INDEX calendar_external_accounts_conn ON calendar_external_accounts (workspace_id, connection_id);

  CREATE TABLE calendar_external_busy_cache (
    workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    account_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    start_at ${big} NOT NULL,
    end_at ${big} NOT NULL,
    busy_kind TEXT NOT NULL CHECK (busy_kind IN ('meeting', 'focus_time', 'out_of_office', 'busy')),
    fetched_at ${big} NOT NULL,
    expires_at ${big} NOT NULL,
    PRIMARY KEY (workspace_id, account_id, start_at, end_at, busy_kind),
    FOREIGN KEY (workspace_id, account_id) REFERENCES calendar_external_accounts (workspace_id, id) ON DELETE CASCADE
  );
  CREATE INDEX calendar_external_busy_user_range ON calendar_external_busy_cache (workspace_id, user_id, end_at, start_at);
  CREATE INDEX calendar_external_busy_expires ON calendar_external_busy_cache (workspace_id, expires_at);
`;

const googleEventLinks = `
  CREATE TABLE calendar_google_event_links (
    workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    account_id TEXT NOT NULL,
    event_id TEXT NOT NULL,
    google_id TEXT NOT NULL,
    etag TEXT NOT NULL,
    event_version INTEGER NOT NULL,
    cancel_requested INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (workspace_id, account_id, google_id),
    UNIQUE (workspace_id, account_id, event_id),
    FOREIGN KEY (workspace_id, account_id) REFERENCES calendar_external_accounts (workspace_id, id) ON DELETE CASCADE
  );
`;

export const calendarCoexistenceMigrations: readonly Migration[] = [
  {
    id: 710,
    name: "calendar provider connections for Google, Microsoft 365 and CalDAV coexistence (BP81)",
    sqlite: migration710("INTEGER"),
    postgres: migration710("BIGINT"),
  },
  {
    id: 711,
    name: "member external calendar accounts and minimal busy-span cache (BP81)",
    sqlite: migration711("INTEGER"),
    postgres: migration711("BIGINT"),
  },
  { id: 836, name: "calendar: member-opted-in Google meeting synchronization identities", sqlite: googleEventLinks, postgres: googleEventLinks },
];

export const calendarCoexistenceTables = [
  "calendar_provider_connections",
  "calendar_external_accounts",
  "calendar_external_busy_cache",
  "calendar_google_event_links",
] as const;

export interface CalendarProviderConnectionRow {
  id: string;
  workspace_id: string;
  kind: string;
  display_name: string;
  endpoint_url: string | null;
  client_id: string | null;
  secret_sealed: string | null;
  abilities_json: string;
  org_write_allowed: number | boolean;
  enabled: number | boolean;
  created_by: string;
  created_at: number | string;
  updated_at: number | string;
}

export function calendarProviderConnectionValues(record: CalendarProviderConnectionRecord): unknown[] {
  return [
    record.id,
    record.workspace,
    record.kind,
    record.displayName,
    record.endpointUrl ?? null,
    record.clientId ?? null,
    record.secretSealed ?? null,
    JSON.stringify(record.abilities),
    record.orgWriteAllowed ? 1 : 0,
    record.enabled ? 1 : 0,
    record.createdBy,
    record.createdAt,
    record.updatedAt,
  ];
}

export function calendarProviderConnectionFromRow(row: CalendarProviderConnectionRow): CalendarProviderConnectionRecord {
  return {
    id: row.id,
    workspace: row.workspace_id,
    kind: row.kind as ExternalCalendarProviderKind,
    displayName: row.display_name,
    ...(row.endpoint_url !== null ? { endpointUrl: row.endpoint_url } : {}),
    ...(row.client_id !== null ? { clientId: row.client_id } : {}),
    ...(row.secret_sealed !== null ? { secretSealed: row.secret_sealed } : {}),
    abilities: JSON.parse(row.abilities_json) as CalendarProviderAbilities,
    orgWriteAllowed: Boolean(Number(row.org_write_allowed)),
    enabled: Boolean(Number(row.enabled)),
    createdBy: row.created_by,
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

export interface CalendarExternalAccountRow {
  id: string;
  workspace_id: string;
  user_id: string;
  connection_id: string;
  external_account_label: string;
  credential_sealed: string | null;
  user_write_enabled: number | boolean;
  status: string;
  last_synced_at: number | string | null;
  created_at: number | string;
  updated_at: number | string;
}

export function calendarExternalAccountValues(record: CalendarExternalAccountRecord): unknown[] {
  return [
    record.id,
    record.workspace,
    record.userId,
    record.connectionId,
    record.externalAccountLabel,
    record.credentialSealed ?? null,
    record.userWriteEnabled ? 1 : 0,
    record.status,
    record.lastSyncedAt ?? null,
    record.createdAt,
    record.updatedAt,
  ];
}

export function calendarExternalAccountFromRow(row: CalendarExternalAccountRow): CalendarExternalAccountRecord {
  return {
    id: row.id,
    workspace: row.workspace_id,
    userId: row.user_id,
    connectionId: row.connection_id,
    externalAccountLabel: row.external_account_label,
    ...(row.credential_sealed !== null ? { credentialSealed: row.credential_sealed } : {}),
    userWriteEnabled: Boolean(Number(row.user_write_enabled)),
    status: row.status as ExternalAccountStatus,
    ...(row.last_synced_at !== null ? { lastSyncedAt: Number(row.last_synced_at) } : {}),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

export interface CalendarExternalBusyRow {
  workspace_id: string;
  account_id: string;
  user_id: string;
  start_at: number | string;
  end_at: number | string;
  busy_kind: string;
  fetched_at: number | string;
  expires_at: number | string;
}

export function calendarExternalBusyValues(record: CalendarExternalBusySpanRecord): unknown[] {
  return [
    record.workspace,
    record.accountId,
    record.userId,
    record.startAt,
    record.endAt,
    record.busyKind,
    record.fetchedAt,
    record.expiresAt,
  ];
}

export function calendarExternalBusyFromRow(row: CalendarExternalBusyRow): CalendarExternalBusySpanRecord {
  return {
    workspace: row.workspace_id,
    accountId: row.account_id,
    userId: row.user_id,
    startAt: Number(row.start_at),
    endAt: Number(row.end_at),
    busyKind: row.busy_kind as ExternalBusyKind,
    fetchedAt: Number(row.fetched_at),
    expiresAt: Number(row.expires_at),
  };
}

export interface GoogleEventLinkRow {
  workspace_id: string;
  account_id: string;
  event_id: string;
  google_id: string;
  etag: string;
  event_version: number;
  cancel_requested: number;
}

export function googleEventLinkFromRow(row: GoogleEventLinkRow): GoogleEventLink {
  return { workspace: row.workspace_id, accountId: row.account_id, eventId: row.event_id, googleId: row.google_id,
    etag: row.etag, version: row.event_version, cancelRequested: Boolean(row.cancel_requested) };
}

export function googleEventLinkValues(link: GoogleEventLink) {
  return [link.workspace, link.accountId, link.eventId, link.googleId, link.etag, link.version, link.cancelRequested ? 1 : 0];
}
