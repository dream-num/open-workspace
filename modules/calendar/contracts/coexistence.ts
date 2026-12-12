import type { Instant } from "@open-workspace/core/localization";

/*
 * Calendar coexistence contracts (BP81; Part CL — CL.1, CL.2; COX-BP-001 to COX-BP-004).
 *
 * Mirrors Mail's provider contract: four providers (workspace, google, microsoft, caldav) with
 * declared abilities, optional write-back gated by both organization and user consent, and strict
 * data minimization (no full copies of outside events are ever stored — only time spans and busy
 * classification needed for Part K attention pacing and two-way free/busy).
 */

export const calendarProviderKinds = ["workspace", "google", "microsoft", "caldav"] as const;
export type CalendarProviderKind = (typeof calendarProviderKinds)[number];

export const externalCalendarProviderKinds = ["google", "microsoft", "caldav"] as const;
export type ExternalCalendarProviderKind = (typeof externalCalendarProviderKinds)[number];

export const externalBusyKinds = ["meeting", "focus_time", "out_of_office", "busy"] as const;
export type ExternalBusyKind = (typeof externalBusyKinds)[number];

export const externalAccountStatuses = ["connected", "reconnect_required", "disabled"] as const;
export type ExternalAccountStatus = (typeof externalAccountStatuses)[number];

export interface CalendarProviderAbilities {
  readEvents: boolean;
  writeEvents: boolean;
  freeBusy: boolean;
  invitations: boolean;
  rooms: boolean;
  changeNotifications: boolean;
}

export interface CalendarProviderCatalogEntry {
  kind: CalendarProviderKind;
  name: string;
  builtIn: boolean;
  abilities: CalendarProviderAbilities;
}

/** Safe public/admin view of a configured external calendar provider connection. Never carries raw secrets. */
export interface CalendarProviderConnectionView {
  id: string;
  kind: ExternalCalendarProviderKind;
  displayName: string;
  endpointUrl?: string;
  clientId?: string;
  hasSecret?: boolean;
  googleOAuth?: boolean;
  redirectUri?: string;
  abilities: CalendarProviderAbilities;
  orgWriteAllowed: boolean;
  enabled: boolean;
  createdBy?: string;
  createdAt: Instant;
  updatedAt: Instant;
}

/** Safe personal view of a member's connected external calendar account. Never carries raw credentials. */
export interface CalendarExternalAccountView {
  id: string;
  userId: string;
  connectionId: string;
  providerKind: ExternalCalendarProviderKind;
  connectionName: string;
  externalAccountLabel: string;
  userWriteEnabled: boolean;
  orgWriteAllowed: boolean;
  canWrite: boolean;
  autoRefresh?: boolean;
  renewedAt?: Instant;
  meetingSyncEnabled?: boolean;
  pendingMeetings?: number;
  meetingCalendarId?: string;
  meetingCalendarName?: string;
  status: ExternalAccountStatus;
  lastSyncedAt?: Instant;
  cachedBusyCount?: number;
  createdAt: Instant;
  updatedAt: Instant;
}

export type ExternalWriteSkipReason =
  | "org_write_disabled"
  | "user_write_disabled"
  | "provider_unsupported"
  | "no_connected_account"
  | "account_inactive"
  | "provider_error";

export interface ExternalWriteOutcome {
  written: boolean;
  accountId?: string;
  connectionId?: string;
  provider?: ExternalCalendarProviderKind;
  externalEventId?: string;
  uid?: string;
  reason?: ExternalWriteSkipReason;
}

export function isExternalCalendarProviderKind(value: string): value is ExternalCalendarProviderKind {
  return (externalCalendarProviderKinds as readonly string[]).includes(value);
}

export function isExternalBusyKind(value: string): value is ExternalBusyKind {
  return (externalBusyKinds as readonly string[]).includes(value);
}

/** The two revisions of one recurring occurrence that the owner can choose between. */
export interface OccurrenceTimeChoice {
  event: string;
  recurrenceId: string;
  revision: string;
  keep: "ows" | "google";
}

export interface OccurrenceTimeConflict {
  pending?: boolean;
  accountId: string;
  revision: string;
  owsStart: string;
  owsEnd: string;
  googleStart: string;
  googleEnd: string;
}
