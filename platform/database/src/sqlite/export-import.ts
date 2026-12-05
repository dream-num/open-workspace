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
import type { SqliteDatabase } from "./database.ts";

export function sqliteExportImports(database: SqliteDatabase): ExportImportRepository {
  const insertJob = database.prepare(insertExportImportJob);
  const insertItem = database.prepare(insertExportImportItem);
  const selectJob = database.prepare("SELECT * FROM archive_import_jobs WHERE workspace_id = ? AND id = ?");
  const selectItems = database.prepare("SELECT * FROM archive_import_items WHERE workspace_id = ? AND job_id = ? ORDER BY item_index ASC");
  const deleteJob = database.prepare("DELETE FROM archive_import_jobs WHERE workspace_id = ? AND id = ?");
  const selectExpiredPreviews = database.prepare(
    "SELECT * FROM archive_import_jobs WHERE status = 'preview' AND expires_at IS NOT NULL AND expires_at <= ? ORDER BY expires_at ASC, id ASC LIMIT ?",
  );
  const countActivePreviewsStmt = database.prepare(
    "SELECT COUNT(*) AS cnt FROM archive_import_jobs WHERE workspace_id = ? AND requested_by_id = ? AND status = 'preview' AND (expires_at IS NULL OR expires_at > ?)",
  );

  const insertAll = database.transaction((workspace: string, jobValues: unknown[], itemValuesList: unknown[][]) => {
    insertJob.run(...jobValues);
    for (const itemValues of itemValuesList) {
      insertItem.run(...itemValues);
    }
    return workspace;
  });

  return {
    async createJob(job, items) {
      insertAll(
        job.workspace,
        insertExportImportJobValues(job),
        items.map((item) => insertExportImportItemValues(job.workspace, item)),
      );
    },
    async getJob(workspace, id, includeItems = false) {
      const row = selectJob.get(workspace, id) as ExportImportJobRow | undefined;
      if (!row) return undefined;
      const result = exportImportJobOf(row);
      if (includeItems) {
        result.items = (selectItems.all(workspace, id) as ExportImportItemRow[]).map(exportImportItemOf);
      }
      return result;
    },
    async listJobs(workspace, options = {}) {
      const limit = options.limit ?? 50;
      const where = ["workspace_id = ?"];
      const values: unknown[] = [workspace];
      if (options.requestedById) { where.push("requested_by_id = ?"); values.push(options.requestedById); }
      if (options.targetUserId) { where.push("target_user_id = ?"); values.push(options.targetUserId); }
      if (options.status) { where.push("status = ?"); values.push(options.status); }
      const rows = database.prepare(
        `SELECT * FROM archive_import_jobs WHERE ${where.join(" AND ")} ORDER BY created_at DESC, id ASC LIMIT ?`,
      ).all(...values, limit) as ExportImportJobRow[];
      return rows.map(exportImportJobOf);
    },
    async updateJob(workspace, id, patch, options) {
      const { columns, values } = buildExportImportJobPatch(patch);
      const expected = expectedImportStatusesOf(options);
      if (columns.length === 0) {
        const row = selectJob.get(workspace, id) as ExportImportJobRow | undefined;
        if (!row) return undefined;
        const found = exportImportJobOf(row);
        if (expected && !expected.includes(found.status)) return undefined;
        if (options?.expectedRequestedById && found.requestedBy.id !== options.expectedRequestedById) return undefined;
        return found;
      }
      const setSql = columns.map((column) => `${column} = ?`).join(", ");
      const guards: string[] = [];
      const params: unknown[] = [...values, workspace, id];
      if (expected && expected.length > 0) {
        guards.push(`status IN (${expected.map(() => "?").join(", ")})`);
        params.push(...expected);
      }
      if (options?.expectedRequestedById !== undefined) {
        guards.push("requested_by_id = ?");
        params.push(options.expectedRequestedById);
      }
      const guardSql = guards.length ? ` AND ${guards.join(" AND ")}` : "";
      const row = database.prepare(
        `UPDATE archive_import_jobs SET ${setSql} WHERE workspace_id = ? AND id = ?${guardSql} RETURNING *`,
      ).get(...params) as ExportImportJobRow | undefined;
      return row ? exportImportJobOf(row) : undefined;
    },
    async listItems(workspace, jobId) {
      return (selectItems.all(workspace, jobId) as ExportImportItemRow[]).map(exportImportItemOf);
    },
    async updateItem(workspace, jobId, itemId, patch) {
      const { columns, values } = buildExportImportItemPatch(patch);
      if (columns.length === 0) return;
      const setSql = columns.map((column) => `${column} = ?`).join(", ");
      database.prepare(
        `UPDATE archive_import_items SET ${setSql} WHERE workspace_id = ? AND job_id = ? AND id = ?`,
      ).run(...values, workspace, jobId, itemId);
    },
    async removeJob(workspace, id) {
      return deleteJob.run(workspace, id).changes > 0;
    },
    async expiredPreviews(now, limit) {
      return (selectExpiredPreviews.all(now, limit) as ExportImportJobRow[]).map(exportImportJobOf);
    },
    async countActivePreviews(workspace, requestedById, now) {
      const row = countActivePreviewsStmt.get(workspace, requestedById, now) as { cnt: number | bigint } | undefined;
      return Number(row?.cnt ?? 0);
    },
  };
}
