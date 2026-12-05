import type { ExportImportRepository } from "@open-workspace/server-core/export-import/repository";
import {
  buildExportImportItemPatch,
  buildExportImportJobPatch,
  expectedImportStatusesOf,
  exportImportItemOf,
  exportImportJobOf,
  insertExportImportItem,
  insertExportImportItemValues,
  insertExportImportJob,
  insertExportImportJobValues,
  type ExportImportItemRow,
  type ExportImportJobRow,
} from "../schema/export-import.ts";
import type { PostgresDatabase } from "./database.ts";

const numbered = (text: string) => { let index = 0; return text.replace(/\?/g, () => `$${++index}`); };
const insertJobSql = numbered(insertExportImportJob);
const insertItemSql = numbered(insertExportImportItem);

export function postgresExportImports(database: PostgresDatabase): ExportImportRepository {
  return {
    async createJob(job, items) {
      const client = await database.pool.connect();
      try {
        await client.query("BEGIN");
        await client.query(insertJobSql, insertExportImportJobValues(job));
        for (const item of items) {
          await client.query(insertItemSql, insertExportImportItemValues(job.workspace, item));
        }
        await client.query("COMMIT");
      } catch (error) {
        await client.query("ROLLBACK").catch(() => undefined);
        throw error;
      } finally {
        client.release();
      }
    },
    async getJob(workspace, id, includeItems = false) {
      const { rows } = await database.pool.query<ExportImportJobRow>(
        "SELECT * FROM archive_import_jobs WHERE workspace_id = $1 AND id = $2",
        [workspace, id],
      );
      if (!rows[0]) return undefined;
      const result = exportImportJobOf(rows[0]);
      if (includeItems) {
        const itemRes = await database.pool.query<ExportImportItemRow>(
          "SELECT * FROM archive_import_items WHERE workspace_id = $1 AND job_id = $2 ORDER BY item_index ASC",
          [workspace, id],
        );
        result.items = itemRes.rows.map(exportImportItemOf);
      }
      return result;
    },
    async listJobs(workspace, options = {}) {
      const limit = options.limit ?? 50;
      const where = ["workspace_id = $1"];
      const values: unknown[] = [workspace];
      if (options.requestedById) { values.push(options.requestedById); where.push(`requested_by_id = $${values.length}`); }
      if (options.targetUserId) { values.push(options.targetUserId); where.push(`target_user_id = $${values.length}`); }
      if (options.status) { values.push(options.status); where.push(`status = $${values.length}`); }
      values.push(limit);
      const { rows } = await database.pool.query<ExportImportJobRow>(
        `SELECT * FROM archive_import_jobs WHERE ${where.join(" AND ")} ORDER BY created_at DESC, id ASC LIMIT $${values.length}`,
        values,
      );
      return rows.map(exportImportJobOf);
    },
    async updateJob(workspace, id, patch, options) {
      const { columns, values } = buildExportImportJobPatch(patch);
      const expected = expectedImportStatusesOf(options);
      if (columns.length === 0) {
        const found = await this.getJob(workspace, id, false);
        if (!found) return undefined;
        if (expected && !expected.includes(found.status)) return undefined;
        if (options?.expectedRequestedById && found.requestedBy.id !== options.expectedRequestedById) return undefined;
        return found;
      }
      const setSql = columns.map((column, index) => `${column} = $${index + 1}`).join(", ");
      const params: unknown[] = [...values, workspace, id];
      const workspaceParam = columns.length + 1;
      const idParam = columns.length + 2;
      const guards: string[] = [];
      if (expected && expected.length > 0) {
        params.push([...expected]);
        guards.push(`status = ANY($${params.length}::text[])`);
      }
      if (options?.expectedRequestedById !== undefined) {
        params.push(options.expectedRequestedById);
        guards.push(`requested_by_id = $${params.length}`);
      }
      const guardSql = guards.length ? ` AND ${guards.join(" AND ")}` : "";
      const { rows } = await database.pool.query<ExportImportJobRow>(
        `UPDATE archive_import_jobs SET ${setSql} WHERE workspace_id = $${workspaceParam} AND id = $${idParam}${guardSql} RETURNING *`,
        params,
      );
      return rows[0] ? exportImportJobOf(rows[0]) : undefined;
    },
    async listItems(workspace, jobId) {
      const { rows } = await database.pool.query<ExportImportItemRow>(
        "SELECT * FROM archive_import_items WHERE workspace_id = $1 AND job_id = $2 ORDER BY item_index ASC",
        [workspace, jobId],
      );
      return rows.map(exportImportItemOf);
    },
    async updateItem(workspace, jobId, itemId, patch) {
      const { columns, values } = buildExportImportItemPatch(patch);
      if (columns.length === 0) return;
      const setSql = columns.map((column, index) => `${column} = $${index + 1}`).join(", ");
      const params: unknown[] = [...values, workspace, jobId, itemId];
      await database.pool.query(
        `UPDATE archive_import_items SET ${setSql} WHERE workspace_id = $${columns.length + 1} AND job_id = $${columns.length + 2} AND id = $${columns.length + 3}`,
        params,
      );
    },
    async removeJob(workspace, id) {
      const result = await database.pool.query(
        "DELETE FROM archive_import_jobs WHERE workspace_id = $1 AND id = $2",
        [workspace, id],
      );
      return (result.rowCount ?? 0) > 0;
    },
    async expiredPreviews(now, limit) {
      const { rows } = await database.pool.query<ExportImportJobRow>(
        "SELECT * FROM archive_import_jobs WHERE status = 'preview' AND expires_at IS NOT NULL AND expires_at <= $1 ORDER BY expires_at ASC, id ASC LIMIT $2",
        [now, limit],
      );
      return rows.map(exportImportJobOf);
    },
    async countActivePreviews(workspace, requestedById, now) {
      const { rows } = await database.pool.query<{ cnt: string | number }>(
        "SELECT COUNT(*) AS cnt FROM archive_import_jobs WHERE workspace_id = $1 AND requested_by_id = $2 AND status = 'preview' AND (expires_at IS NULL OR expires_at > $3)",
        [workspace, requestedById, now],
      );
      return Number(rows[0]?.cnt ?? 0);
    },
  };
}
