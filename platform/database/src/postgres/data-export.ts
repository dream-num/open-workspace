import type { DataExportPatch, DataExportRepository, StoredDataExport } from "@open-workspace/server-core/data-export";
import {
  dataExportOf, insertDataExport, insertDataExportValues, updateDataExport, updateDataExportValues,
  type DataExportRow,
} from "../schema/data-export.ts";
import type { PostgresDatabase } from "./database.ts";

const numbered = (text: string) => { let index = 0; return text.replace(/\?/g, () => `$${++index}`); };
const insertSql = numbered(insertDataExport);
const updateSql = numbered(updateDataExport);

function applyPatch(existing: StoredDataExport, patch: DataExportPatch): StoredDataExport {
  const next: StoredDataExport = { ...existing, ...patch };
  for (const [field, value] of Object.entries(patch)) {
    if (value === undefined) delete (next as unknown as Record<string, unknown>)[field];
  }
  return next;
}

export function postgresDataExports(database: PostgresDatabase): DataExportRepository {
  return {
    async create(entry) {
      await database.pool.query(insertSql, insertDataExportValues(entry));
    },
    async get(workspace, id) {
      const { rows } = await database.pool.query<DataExportRow>(
        "SELECT * FROM data_exports WHERE workspace_id = $1 AND id = $2", [workspace, id],
      );
      return rows[0] ? dataExportOf(rows[0]) : undefined;
    },
    async list(workspace, options = {}) {
      const limit = options.limit ?? 50;
      const { rows } = options.status
        ? await database.pool.query<DataExportRow>(
          "SELECT * FROM data_exports WHERE workspace_id = $1 AND status = $2 ORDER BY created_at DESC, id ASC LIMIT $3",
          [workspace, options.status, limit],
        )
        : await database.pool.query<DataExportRow>(
          "SELECT * FROM data_exports WHERE workspace_id = $1 ORDER BY created_at DESC, id ASC LIMIT $2",
          [workspace, limit],
        );
      return rows.map(dataExportOf);
    },
    async update(workspace, id, patch) {
      const { rows } = await database.pool.query<DataExportRow>(
        "SELECT * FROM data_exports WHERE workspace_id = $1 AND id = $2", [workspace, id],
      );
      if (!rows[0]) return undefined;
      const updated = applyPatch(dataExportOf(rows[0]), patch);
      await database.pool.query(updateSql, updateDataExportValues(updated));
      return updated;
    },
    async remove(workspace, id) {
      const result = await database.pool.query(
        "DELETE FROM data_exports WHERE workspace_id = $1 AND id = $2", [workspace, id],
      );
      return (result.rowCount ?? 0) > 0;
    },
    async expired(now, limit) {
      const { rows } = await database.pool.query<DataExportRow>(
        "SELECT * FROM data_exports WHERE status = 'ready' AND expires_at IS NOT NULL AND expires_at <= $1 ORDER BY expires_at ASC, id ASC LIMIT $2",
        [now, limit],
      );
      return rows.map(dataExportOf);
    },
  };
}
