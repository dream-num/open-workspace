import type { ExecutionContext } from "@open-workspace/core/context";
import { token } from "../module.ts";

/*
 * Cross-module import ports for BP53 file-based export importers.
 *
 * Modules NEVER import each other directly (`scripts/boundaries.mjs`). Drive, Calendar, and Contacts
 * each provide their port below during startup; the BP53 orchestrator looks them up on use via DI.
 */

export interface DriveImportFileInput {
  parentId: string | null;
  name: string;
  bytes: Uint8Array;
  mediaType: string;
  convertOffice: boolean;
}

export interface DriveImportFileResult {
  status: "created" | "skipped";
  fileId: string;
  kind: string;
  reason?: string;
}

export interface DriveImportPort {
  /** Resolves an existing writable folder in the target user's Drive, or returns undefined if unavailable. */
  resolveDestinationFolder(
    workspace: string,
    targetUserId: string,
    folderId: string,
  ): Promise<{ id: string; name: string } | undefined>;

  /** Walks or creates nested folders under `rootFolderId` for `targetUserId`, reusing existing sibling folders by name. */
  ensureFolderPath(
    workspace: string,
    targetUserId: string,
    rootFolderId: string | null,
    segments: readonly string[],
    actorContext: ExecutionContext,
  ): Promise<string | null>;

  /**
   * Imports one file into `targetUserId`'s Drive, enforcing BP26 storage quota strictly BEFORE `atomically(...)`,
   * applying Office editor registration when `convertOffice` is true, and skipping exact SHA-256 duplicates.
   */
  importFile(
    workspace: string,
    targetUserId: string,
    input: DriveImportFileInput,
    actorContext: ExecutionContext,
  ): Promise<DriveImportFileResult>;
}

export const DRIVE_IMPORT_PORT = token<DriveImportPort>(
  "drive.import-port",
  "idempotent Drive folder and file importer with BP26 storage quota enforcement",
);

export interface CalendarIcsImportInput {
  ics: string;
  calendarId?: string;
  skipExisting?: boolean;
}

export interface CalendarIcsImportResult {
  calendarId: string;
  total: number;
  imported: number;
  skipped: number;
  createdIds: string[];
  skippedUids: string[];
  warnings: string[];
}

export interface CalendarImportPort {
  /** Imports RFC 5545 iCalendar (`.ics`) events into `targetUserId`'s calendar with UID deduplication. */
  importIcs(
    workspace: string,
    targetUserId: string,
    input: CalendarIcsImportInput,
    actorContext: ExecutionContext,
  ): Promise<CalendarIcsImportResult>;
}

export const CALENDAR_IMPORT_PORT = token<CalendarImportPort>(
  "calendar.import-port",
  "RFC 5545 iCalendar (.ics) importer with UID deduplication for export migration",
);

export interface ContactsImportPortResult {
  total: number;
  imported: number;
  skipped: number;
  createdIds: string[];
  labelsCreated: number;
  warnings: string[];
}

export interface ContactsImportPort {
  /** Imports UTF-8 vCard contacts into `targetUserId`'s personal address book, skipping known UIDs/hashes. */
  importVCard(
    workspace: string,
    targetUserId: string,
    vcard: string,
    actorContext: ExecutionContext,
  ): Promise<ContactsImportPortResult>;

  /** Imports parsed CSV/XLSX contact table rows (Google/Outlook/Feishu/DingTalk) with OWASP neutralization & deduplication. */
  importTable(
    workspace: string,
    targetUserId: string,
    rows: readonly (readonly string[])[],
    actorContext: ExecutionContext,
  ): Promise<ContactsImportPortResult>;
}

export const CONTACTS_IMPORT_PORT = token<ContactsImportPort>(
  "contacts.import-port",
  "vCard and tabular address-book contacts importer for export migration",
);
