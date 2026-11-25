import type { OfficeRepository } from "@open-workspace/office-server/repository";
import { exportRow, exportValues, localeRow, localeValues, type ExportRow, type LocaleRow } from "../schema/office.ts";
import { repositoryOf, type PostgresDatabase, type Queryable } from "./database.ts";

export function postgresOffice(database: PostgresDatabase): OfficeRepository {
  const read = async (on: Queryable, workspace: string, file: string) => {
    const row = (await on.query<LocaleRow>("SELECT * FROM office_document_locales WHERE workspace_id = $1 AND file_id = $2", [workspace, file])).rows[0];
    return row && localeRow(row);
  };
  const readExport = async (on: Queryable, workspace: string, id: string) => {
    const row = (await on.query<ExportRow>("SELECT * FROM office_exports WHERE workspace_id = $1 AND id = $2", [workspace, id])).rows[0];
    return row && exportRow(row);
  };
  return repositoryOf<OfficeRepository>(database, {
    locale: read,
    async fixLocale(on, record) {
      await on.query(`INSERT INTO office_document_locales (workspace_id, file_id, content_language, calculation_locale, calculation_time_zone, origin, version,
        imported, created_at, created_by, updated_at, updated_by) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
        ON CONFLICT (workspace_id, file_id) DO NOTHING`, localeValues(record));
      return (await read(on, record.workspace, record.file))!;
    },
    async updateLocale(on, record, expected) {
      const result = await on.query(`UPDATE office_document_locales SET content_language = $1, calculation_locale = $2, calculation_time_zone = $3, version = $4,
        updated_at = $5, updated_by = $6 WHERE workspace_id = $7 AND file_id = $8 AND version = $9`,
      [record.contentLanguage, record.calculationLocale, record.calculationTimeZone, record.version, record.updatedAt, record.updatedBy, record.workspace, record.file, expected]);
      return (result.rowCount ?? 0) > 0;
    },
    export: readExport,
    async exportOf(on, workspace, file) {
      const row = (await on.query<ExportRow>("SELECT * FROM office_exports WHERE workspace_id = $1 AND file_id = $2", [workspace, file])).rows[0];
      return row && exportRow(row);
    },
    async fixExport(on, record) {
      await on.query("INSERT INTO office_exports (workspace_id, id, source_id, file_id, record, asked_at) VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT (workspace_id, id) DO NOTHING", exportValues(record));
      return (await readExport(on, record.workspace, record.id))!;
    },
    async exported(on, workspace, id, file) {
      await on.query("UPDATE office_exports SET file_id = $1 WHERE workspace_id = $2 AND id = $3", [file, workspace, id]);
    },
  }, { lock: "office" });
}
