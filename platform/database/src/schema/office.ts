import type { DocumentLocaleRecord, ExportRecord } from "@open-workspace/office-server/repository";
import type { Migration } from "./migration.ts";

/*
 * The Office module's tables (modules/office, G6; GLB-035, GLB-036, GLB-041). A document's own locale, one row per
 * document, with its version and, for a document an import made, how the file was read, as JSON text. The context of
 * each export, one row per export task, as JSON text beside the columns it is found by: the document and the file
 * it made. The documents themselves are Drive's and the collaboration service's.
 */
const tables = (big: string) => `
  CREATE TABLE office_document_locales (
    workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    file_id TEXT NOT NULL,
    content_language TEXT NOT NULL,
    calculation_locale TEXT NOT NULL,
    calculation_time_zone TEXT NOT NULL,
    origin TEXT NOT NULL,
    version INTEGER NOT NULL,
    imported TEXT,
    created_at ${big} NOT NULL,
    created_by TEXT NOT NULL,
    updated_at ${big} NOT NULL,
    updated_by TEXT NOT NULL,
    PRIMARY KEY (workspace_id, file_id)
  );
  CREATE TABLE office_exports (
    workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    id TEXT NOT NULL,
    source_id TEXT NOT NULL,
    file_id TEXT,
    record TEXT NOT NULL,
    asked_at TEXT NOT NULL,
    PRIMARY KEY (workspace_id, id)
  );
  CREATE INDEX office_exports_file ON office_exports (workspace_id, file_id);
`;

/** G6's one step: an addition. Documents made before it get their settings the first time they are read. */
export const officeMigration: Migration = {
  id: 176, name: "office: a document's own locale and the context of each export",
  sqlite: tables("INTEGER"), postgres: tables("BIGINT"),
};
export const officeTables = ["office_document_locales", "office_exports"] as const;

export interface LocaleRow {
  workspace_id: string; file_id: string; content_language: string; calculation_locale: string; calculation_time_zone: string; origin: string;
  version: number | string; imported: string | null; created_at: number | string; created_by: string; updated_at: number | string; updated_by: string;
}
export const localeValues = (record: DocumentLocaleRecord) => [
  record.workspace, record.file, record.contentLanguage, record.calculationLocale, record.calculationTimeZone, record.origin, record.version,
  record.imported ? JSON.stringify(record.imported) : null, record.createdAt, record.createdBy, record.updatedAt, record.updatedBy,
];
export const localeRow = (row: LocaleRow): DocumentLocaleRecord => ({
  workspace: row.workspace_id, file: row.file_id, contentLanguage: row.content_language, calculationLocale: row.calculation_locale,
  calculationTimeZone: row.calculation_time_zone, origin: row.origin as DocumentLocaleRecord["origin"], version: Number(row.version),
  ...(row.imported !== null ? { imported: JSON.parse(row.imported) } : {}),
  createdAt: Number(row.created_at), createdBy: row.created_by, updatedAt: Number(row.updated_at), updatedBy: row.updated_by,
});

export interface ExportRow { workspace_id: string; id: string; source_id: string; file_id: string | null; record: string; asked_at: string }
export const exportValues = (record: ExportRecord) => {
  const { workspace, id, ...kept } = record;
  return [workspace, id, record.source, record.file, JSON.stringify(kept), record.askedAt];
};
export const exportRow = (row: ExportRow): ExportRecord => ({ ...JSON.parse(row.record), workspace: row.workspace_id, id: row.id, file: row.file_id });
