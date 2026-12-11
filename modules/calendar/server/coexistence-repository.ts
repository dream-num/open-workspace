import type {
  CalendarExternalAccountView,
  CalendarProviderAbilities,
  CalendarProviderCatalogEntry,
  CalendarProviderConnectionView,
  ExternalAccountStatus,
  ExternalBusyKind,
  ExternalCalendarProviderKind,
} from "@open-workspace/calendar-contracts/coexistence";
import { token } from "@open-workspace/server-core/module";

export type {
  CalendarExternalAccountView,
  CalendarProviderAbilities,
  CalendarProviderCatalogEntry,
  CalendarProviderConnectionView,
  ExternalAccountStatus,
  ExternalBusyKind,
  ExternalCalendarProviderKind,
};

/*
 * Storage contract for calendar coexistence (BP81; Part CL; migrations 710–711).
 *
 * CL.1 data minimization invariant:
 * `ExternalBusyCacheRecord` stores ONLY minimal time spans (`startAt`, `endAt`, `busyKind`) and
 * freshness timestamps (`fetchedAt`, `expiresAt`). External event titles, descriptions, attendees,
 * locations, and private bodies are NEVER persisted in the workspace database.
 */

export interface CalendarProviderConnectionRecord {
  id: string;
  workspace: string;
  kind: ExternalCalendarProviderKind;
  displayName: string;
  endpointUrl?: string;
  clientId?: string;
  /** Reference into `SECRETS` (`secret:<uuid>`), never raw secret material. */
  secretSealed?: string;
  abilities: CalendarProviderAbilities;
  orgWriteAllowed: boolean;
  enabled: boolean;
  createdBy: string;
  createdAt: number;
  updatedAt: number;
}

export interface CalendarExternalAccountRecord {
  id: string;
  workspace: string;
  userId: string;
  connectionId: string;
  externalAccountLabel: string;
  /** Reference into `SECRETS` (`secret:<uuid>`), never raw credentials. */
  credentialSealed?: string;
  userWriteEnabled: boolean;
  status: ExternalAccountStatus;
  lastSyncedAt?: number;
  createdAt: number;
  updatedAt: number;
}

export interface CalendarExternalBusySpanRecord {
  workspace: string;
  accountId: string;
  userId: string;
  startAt: number;
  endAt: number;
  busyKind: ExternalBusyKind;
  fetchedAt: number;
  expiresAt: number;
}

/** Last version observed on both sides. The row survives native event deletion until Google acknowledges it. */
export interface GoogleEventLink {
  workspace: string;
  accountId: string;
  eventId: string;
  googleId: string;
  etag: string;
  version: number;
  cancelRequested?: boolean;
}

export interface CalendarCoexistenceRepository {
  googleEventLinks(workspace: string, accountId: string): Promise<GoogleEventLink[]>;
  putGoogleEventLink(link: GoogleEventLink): Promise<void>;
  removeGoogleEventLink(workspace: string, accountId: string, googleId: string): Promise<void>;
  /** Provider connections configured for an organization (Migration 710). */
  providerConnections(workspace: string): Promise<CalendarProviderConnectionRecord[]>;
  providerConnection(workspace: string, id: string): Promise<CalendarProviderConnectionRecord | undefined>;
  putProviderConnection(record: CalendarProviderConnectionRecord): Promise<void>;
  removeProviderConnection(workspace: string, id: string): Promise<boolean>;

  /** Personal external calendar accounts linked by workspace members (Migration 711). */
  externalAccounts(workspace: string, userId?: string): Promise<CalendarExternalAccountRecord[]>;
  externalAccountsByConnection(workspace: string, connectionId: string): Promise<CalendarExternalAccountRecord[]>;
  externalAccount(workspace: string, id: string): Promise<CalendarExternalAccountRecord | undefined>;
  putExternalAccount(record: CalendarExternalAccountRecord): Promise<void>;
  removeExternalAccount(workspace: string, id: string): Promise<boolean>;

  /** Minimal TTL-bounded external busy spans (Migration 711 — strictly zero titles/bodies). */
  externalBusySpans(
    workspace: string,
    userId: string,
    from: number,
    to: number,
    now: number,
  ): Promise<CalendarExternalBusySpanRecord[]>;
  externalBusyCountForAccount(workspace: string, accountId: string, now: number): Promise<number>;
  replaceExternalBusySpans(
    workspace: string,
    accountId: string,
    userId: string,
    range: { from: number; to: number },
    spans: Omit<CalendarExternalBusySpanRecord, "workspace" | "accountId" | "userId">[],
  ): Promise<void>;
  clearExternalBusyForAccount(workspace: string, accountId: string): Promise<void>;
  pruneExpiredBusySpans(workspace: string, now: number): Promise<number>;

  atomically<T>(change: (store: CalendarCoexistenceRepository) => Promise<T>): Promise<T>;
}

export const CALENDAR_COEXISTENCE_REPOSITORY = token<CalendarCoexistenceRepository>(
  "calendar.coexistence.repository",
  "storage for external calendar provider connections, member external calendar links, and minimal busy-span caches",
);
