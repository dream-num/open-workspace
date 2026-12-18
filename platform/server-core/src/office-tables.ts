import type { ExecutionContext } from "@open-workspace/core/context";
import type { Caller } from "./documents.ts";
import { token } from "./module.ts";

/*
 * Cross-module port between Forms (BP56) and Office (Univer Bases smart tables & linked spreadsheets).
 * Provided by `modules/office/server` and consumed by `modules/forms/server` so Forms never imports
 * Office or the Univer SDK directly (preserving module boundaries).
 *
 * Security invariant (BP56 C.3):
 * - Schema read/sync and record locking check `edit` / `read` access on `baseFileId` as `caller`.
 * - Scoped record writes (`writeRecordScoped`) execute a write-only "add/update one record through this form"
 *   operation under the smart table owner's authorization AFTER Forms has verified the respondent's publishing
 *   audience and validated ONLY visible form fields. It NEVER grants the respondent read permission on the
 *   smart table and NEVER returns other records.
 */

export type BaseFieldKind =
  | "text"
  | "number"
  | "currency"
  | "progress"
  | "rating"
  | "checkbox"
  | "date"
  | "singleSelect"
  | "multiSelect"
  | "link"
  | "email"
  | "phone";

export interface BaseTableFieldSummary {
  id: string;
  name: string;
  type: string;
  primary?: boolean;
  options?: string[];
}

export interface DesiredBaseField {
  /** Stable question id on the form, used to return `fieldIds[questionId]`. */
  questionId: string;
  /** Existing bound Base field id when already mapped. */
  fieldId?: string;
  /** Picked from the table. Validate the binding without changing the column. */
  linkedField?: boolean;
  /** Display name of the field in the smart table. */
  name: string;
  /** Univer Base field type. */
  type: BaseFieldKind;
  /** Option labels for singleSelect / multiSelect fields. */
  options?: string[];
}

export interface BaseSchemaSyncResult {
  tableId: string;
  tableName: string;
  /** Map from form `questionId` to bound Univer Base `fieldId`. */
  fieldIds: Record<string, string>;
  fields: BaseTableFieldSummary[];
}

export interface ScopedBaseRecordWrite {
  workspace: string;
  baseFileId: string;
  tableId: string;
  /** Drive owner / authorized actor for the bound smart table (never exposes table reads to respondent). */
  ownerId: string;
  /** Existing Base record id when updating an editable response; omit to add a new record. */
  recordId?: string;
  /** Validated field values keyed by Univer Base field id (ONLY fields declared on the form). */
  valuesByFieldId: Record<string, unknown>;
  /** When present, write only mapped columns. An empty list means the last picked question was removed. */
  linkedFields?: DesiredBaseField[];
  /** Correlation/request context for publishing `files.file.saved` / `office.document.changed` events. */
  context: ExecutionContext;
}

export interface ScopedBaseRecordDelete {
  workspace: string;
  baseFileId: string;
  tableId: string;
  ownerId: string;
  recordId: string;
  context: ExecutionContext;
}

export interface LinkedSheetSyncRequest {
  workspace: string;
  sheetFileId: string;
  ownerId: string;
  sheetName?: string;
  headers: string[];
  rows: (string | number | boolean | null)[][];
  context: ExecutionContext;
}

export interface OfficeFormsPort {
  /** Reads the schema (tableId, tableName, fields) of an existing smart table (`base`) file the caller may read. */
  readBaseSchema(caller: Caller, baseFileId: string, tableId?: string): Promise<{
    name: string;
    tables: { id: string; name: string }[];
    tableId: string;
    tableName: string;
    fields: BaseTableFieldSummary[];
  }>;
  /**
   * Ensures the bound smart table (`base`) has a table and fields matching `fields` 1:1 (adding missing fields,
   * renaming changed titles, and adding missing select options). Requires `edit` on `baseFileId`.
   */
  syncBaseFields(caller: Caller, baseFileId: string, tableId: string | undefined, desired: DesiredBaseField[], mappedFieldsOnly?: boolean): Promise<BaseSchemaSyncResult>;
  /**
   * Scoped write-only record append/update for a validated Form submission. Writes ONLY `valuesByFieldId`,
   * never reads or returns other records, and publishes `office.document.changed` so BP52 smart-table
   * flow starters trigger automatically.
   */
  writeRecordScoped(input: ScopedBaseRecordWrite): Promise<{ recordId: string; tableName: string }>;
  /** Removes a deleted response's record from the bound smart table. */
  deleteRecordScoped(input: ScopedBaseRecordDelete): Promise<void>;
  /**
   * Applies Univer Bases record-level editing permissions (`record.getPermission().setReadOnly()` / `setEditable`)
   * to the specified records (e.g., once a quiz is graded or a form closes). Restricts editing only, never reading.
   */
  setRecordsReadOnly(caller: Caller, baseFileId: string, tableId: string, recordIds: string[], readOnly: boolean): Promise<{ updated: number; lockedIds: string[] }>;
  /** Syncs a linked Drive spreadsheet (`sheet`) with the current form headers and response rows. */
  syncLinkedSheet(input: LinkedSheetSyncRequest): Promise<{ rowCount: number }>;
}

/** Provided by `modules/office`; consumed by `modules/forms` (BP56). */
export const OFFICE_FORMS_PORT = token<OfficeFormsPort>(
  "office.forms-port",
  "bound smart table schema sync, write-only form record writes, record edit locks, and linked spreadsheet sync",
);

/**
 * Authoritative read-only record lock lookup provided by `modules/forms` (backed by `forms_responses.record_locked`)
 * and checked by `office.base.write`, `office.base.reshape`, and live collaboration changesets (`submitChangeset`).
 * Restricts editing/deleting locked records (and deleting tables/fields containing locked records), never reading.
 */
export interface BaseRecordLocks {
  lockedRecordIds(workspace: string, baseFileId: string, tableId?: string): Promise<string[]>;
  lockedRecordsByTable(workspace: string, baseFileId: string): Promise<Map<string, Set<string>>>;
}

/** Provided by `modules/forms`; optionally consumed on-use by `modules/office` & collaboration. */
export const BASE_RECORD_LOCKS = token<BaseRecordLocks>(
  "office.base.record-locks",
  "authoritative read-only record lock lookup for smart tables bound to forms",
);

/** Provided by `modules/approvals`; optionally consumed on-use by `modules/office` & collaboration (BP55 B.4). */
export const APPROVAL_BASE_RECORD_LOCKS = token<BaseRecordLocks>(
  "approvals.base.record-locks",
  "authoritative read-only record lock lookup for smart tables synced by approvals reporting",
);

/** Aggregates multiple optional `BaseRecordLocks` providers (e.g. Forms + Approvals reporting sync) into one lookup. */
export function mergeBaseRecordLocks(
  ...providers: (() => BaseRecordLocks | undefined)[]
): BaseRecordLocks {
  return {
    async lockedRecordIds(workspace, baseFileId, tableId) {
      const merged = new Set<string>();
      for (const getProvider of providers) {
        const provider = getProvider();
        if (!provider) continue;
        const ids = await provider.lockedRecordIds(workspace, baseFileId, tableId).catch(() => []);
        for (const id of ids) merged.add(id);
      }
      return [...merged];
    },
    async lockedRecordsByTable(workspace, baseFileId) {
      const merged = new Map<string, Set<string>>();
      for (const getProvider of providers) {
        const provider = getProvider();
        if (!provider) continue;
        const map = await provider.lockedRecordsByTable(workspace, baseFileId).catch(() => undefined);
        if (!map) continue;
        for (const [tableId, ids] of map) {
          let set = merged.get(tableId);
          if (!set) {
            set = new Set<string>();
            merged.set(tableId, set);
          }
          for (const id of ids) set.add(id);
        }
      }
      return merged;
    },
  };
}
