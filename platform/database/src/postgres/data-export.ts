import type { DataExportRepository } from "@open-workspace/server-core/data-export";
import {
  buildDataExportPatch, dataExportOf, expectedStatusesOf, insertDataExport, insertDataExportValues,
  type DataExportRow,
} from "../schema/data-export.ts";
import type { PostgresDatabase } from "./database.ts";

const numbered = (text: string) => { let index = 0; return text.replace(/\?/g, () => `$${++index}`); };
const insertSql = numbered(insertDataExport);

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
      const where = ["workspace_id = $1"];
      const values: unknown[] = [workspace];
      if (options.status) { values.push(options.status); where.push(`status = $${values.length}`); }
      if (options.scope) { values.push(options.scope); where.push(`scope = $${values.length}`); }
      if (options.requestedBy) { values.push(options.requestedBy); where.push(`(requested_by::jsonb ->> 'id') = $${values.length}`); }
      values.push(limit);
      const { rows } = await database.pool.query<DataExportRow>(
        `SELECT * FROM data_exports WHERE ${where.join(" AND ")} ORDER BY created_at DESC, id ASC LIMIT $${values.length}`,
        values,
      );
      return rows.map(dataExportOf);
    },
    async update(workspace, id, patch, options) {
      const { columns, values } = buildDataExportPatch(patch);
      const expected = expectedStatusesOf(options);
      if (columns.length === 0) {
        const found = await this.get(workspace, id);
        if (!found) return undefined;
        return expected && !expected.includes(found.status) ? undefined : found;
      }
      const setSql = columns.map((column, index) => `${column} = $${index + 1}`).join(", ");
      const workspaceParam = columns.length + 1;
      const idParam = columns.length + 2;
      const params: unknown[] = [...values, workspace, id];
      let statusGuard = "";
      if (expected && expected.length > 0) {
        statusGuard = ` AND status = ANY($${columns.length + 3}::text[])`;
        params.push([...expected]);
      }
      const { rows } = await database.pool.query<DataExportRow>(
        `UPDATE data_exports SET ${setSql} WHERE workspace_id = $${workspaceParam} AND id = $${idParam}${statusGuard} RETURNING *`,
        params,
      );
      return rows[0] ? dataExportOf(rows[0]) : undefined;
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
