import type { DocumentLocaleRecord, OfficeRepository } from "@open-workspace/office-server/repository";
import { exportRow, exportValues, localeRow, localeValues, type ExportRow, type LocaleRow } from "../schema/office.ts";
import { repositoryOf, type SqliteDatabase } from "./database.ts";

export function sqliteOffice(database: SqliteDatabase): OfficeRepository {
  const sql = (text: string) => database.prepare(text);
  const locale = sql("SELECT * FROM office_document_locales WHERE workspace_id = ? AND file_id = ?");
  const fixLocale = sql(`INSERT INTO office_document_locales (workspace_id, file_id, content_language, calculation_locale, calculation_time_zone, origin, version,
    imported, created_at, created_by, updated_at, updated_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (workspace_id, file_id) DO NOTHING`);
  const updateLocale = sql(`UPDATE office_document_locales SET content_language = ?, calculation_locale = ?, calculation_time_zone = ?, version = ?,
    updated_at = ?, updated_by = ? WHERE workspace_id = ? AND file_id = ? AND version = ?`);
  const exported = sql("SELECT * FROM office_exports WHERE workspace_id = ? AND id = ?");
  const exportOf = sql("SELECT * FROM office_exports WHERE workspace_id = ? AND file_id = ?");
  const fixExport = sql("INSERT INTO office_exports (workspace_id, id, source_id, file_id, record, asked_at) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT (workspace_id, id) DO NOTHING");
  const setFile = sql("UPDATE office_exports SET file_id = ? WHERE workspace_id = ? AND id = ?");
  const read = (workspace: string, file: string) => { const row = locale.get(workspace, file) as LocaleRow | undefined; return row && localeRow(row); };
  const readExport = (workspace: string, id: string) => { const row = exported.get(workspace, id) as ExportRow | undefined; return row && exportRow(row); };
  return repositoryOf<OfficeRepository>(database, {
    locale: read,
    fixLocale: (record) => { fixLocale.run(...localeValues(record)); return read(record.workspace, record.file)!; },
    updateLocale: (record: DocumentLocaleRecord, expected: number) => updateLocale.run(record.contentLanguage, record.calculationLocale, record.calculationTimeZone,
      record.version, record.updatedAt, record.updatedBy, record.workspace, record.file, expected).changes > 0,
    export: readExport,
    exportOf: (workspace, file) => { const row = exportOf.get(workspace, file) as ExportRow | undefined; return row && exportRow(row); },
    fixExport: (record) => { fixExport.run(...exportValues(record)); return readExport(record.workspace, record.id)!; },
    exported: (workspace, id, file) => void setFile.run(file, workspace, id),
  });
}
