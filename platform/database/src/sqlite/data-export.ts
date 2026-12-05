import type { DataExportRepository } from "@open-workspace/server-core/data-export";
import {
  buildDataExportPatch, dataExportOf, expectedStatusesOf, insertDataExport, insertDataExportValues,
  type DataExportRow,
} from "../schema/data-export.ts";
import type { SqliteDatabase } from "./database.ts";

export function sqliteDataExports(database: SqliteDatabase): DataExportRepository {
  const insert = database.prepare(insertDataExport);
  const selectOne = database.prepare("SELECT * FROM data_exports WHERE workspace_id = ? AND id = ?");
  const selectAll = database.prepare("SELECT * FROM data_exports WHERE workspace_id = ? ORDER BY created_at DESC, id ASC LIMIT ?");
  const selectByStatus = database.prepare("SELECT * FROM data_exports WHERE workspace_id = ? AND status = ? ORDER BY created_at DESC, id ASC LIMIT ?");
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
      const where = ["workspace_id = ?"];
      const values: unknown[] = [workspace];
      if (options.status) { where.push("status = ?"); values.push(options.status); }
      if (options.scope) { where.push("scope = ?"); values.push(options.scope); }
      if (options.requestedBy) { where.push("json_extract(requested_by, '$.id') = ?"); values.push(options.requestedBy); }
      const rows = database.prepare(`SELECT * FROM data_exports WHERE ${where.join(" AND ")} ORDER BY created_at DESC, id ASC LIMIT ?`).all(...values, limit) as DataExportRow[];
      return rows.map(dataExportOf);
    },
    async update(workspace, id, patch, options) {
      const { columns, values } = buildDataExportPatch(patch);
      const expected = expectedStatusesOf(options);
      if (columns.length === 0) {
        const row = selectOne.get(workspace, id) as DataExportRow | undefined;
        if (!row) return undefined;
        const found = dataExportOf(row);
        return expected && !expected.includes(found.status) ? undefined : found;
      }
      const setSql = columns.map((column) => `${column} = ?`).join(", ");
      const statusGuard = expected && expected.length > 0
        ? ` AND status IN (${expected.map(() => "?").join(", ")})`
        : "";
      const params = [...values, workspace, id, ...(expected ?? [])];
      const row = database.prepare(`UPDATE data_exports SET ${setSql} WHERE workspace_id = ? AND id = ?${statusGuard} RETURNING *`).get(...params) as DataExportRow | undefined;
      return row ? dataExportOf(row) : undefined;
    },
    async remove(workspace, id) {
      return remove.run(workspace, id).changes > 0;
    },
    async expired(now, limit) {
      return (selectExpired.all(now, limit) as DataExportRow[]).map(dataExportOf);
    },
  };
}
