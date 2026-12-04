import type { DataExportPatch, DataExportRepository, StoredDataExport } from "@open-workspace/server-core/data-export";
import {
  dataExportOf, insertDataExport, insertDataExportValues, updateDataExport, updateDataExportValues,
  type DataExportRow,
} from "../schema/data-export.ts";
import type { SqliteDatabase } from "./database.ts";

function applyPatch(existing: StoredDataExport, patch: DataExportPatch): StoredDataExport {
  const next: StoredDataExport = { ...existing, ...patch };
  for (const [field, value] of Object.entries(patch)) {
    if (value === undefined) delete (next as unknown as Record<string, unknown>)[field];
  }
  return next;
}

export function sqliteDataExports(database: SqliteDatabase): DataExportRepository {
  const insert = database.prepare(insertDataExport);
  const selectOne = database.prepare("SELECT * FROM data_exports WHERE workspace_id = ? AND id = ?");
  const selectAll = database.prepare("SELECT * FROM data_exports WHERE workspace_id = ? ORDER BY created_at DESC, id ASC LIMIT ?");
  const selectByStatus = database.prepare("SELECT * FROM data_exports WHERE workspace_id = ? AND status = ? ORDER BY created_at DESC, id ASC LIMIT ?");
  const update = database.prepare(updateDataExport);
  const remove = database.prepare("DELETE FROM data_exports WHERE workspace_id = ? AND id = ?");
  const selectExpired = database.prepare("SELECT * FROM data_exports WHERE status = 'ready' AND expires_at IS NOT NULL AND expires_at <= ? ORDER BY expires_at ASC, id ASC LIMIT ?");

  return {
    async create(entry) {
      insert.run(...insertDataExportValues(entry));
    },
    async get(workspace, id) {
      const row = selectOne.get(workspace, id) as DataExportRow | undefined;
      return row ? dataExportOf(row) : undefined;
    },
    async list(workspace, options = {}) {
      const limit = options.limit ?? 50;
      const rows = (options.status
        ? selectByStatus.all(workspace, options.status, limit)
        : selectAll.all(workspace, limit)) as DataExportRow[];
      return rows.map(dataExportOf);
    },
    async update(workspace, id, patch) {
      const row = selectOne.get(workspace, id) as DataExportRow | undefined;
      if (!row) return undefined;
      const updated = applyPatch(dataExportOf(row), patch);
      update.run(...updateDataExportValues(updated));
      return updated;
    },
    async remove(workspace, id) {
      return remove.run(workspace, id).changes > 0;
    },
    async expired(now, limit) {
      return (selectExpired.all(now, limit) as DataExportRow[]).map(dataExportOf);
    },
  };
}
