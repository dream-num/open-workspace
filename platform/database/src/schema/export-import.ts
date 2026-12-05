import type {
  ExportImportCounts,
  ExportImportDetectedSource,
  ExportImportItem,
  ExportImportItemKind,
  ExportImportItemStatus,
  ExportImportQuotaCheck,
  ExportImportSource,
  ExportImportStatus,
  ExportImportTargetApp,
} from "@open-workspace/core/export-import";
import type {
  ExportImportItemPatch,
  ExportImportJobPatch,
  ExportImportJobUpdateOptions,
  StoredExportImportJob,
} from "@open-workspace/server-core/export-import/repository";
import type { Migration } from "./migration.ts";

/*
 * File-based export import jobs & per-item plans/reports (BP53), migration 580.
 *
 * Every table carries transitive `ON DELETE CASCADE` from `workspaces(id)`:
 *   - `archive_import_jobs.workspace_id REFERENCES workspaces(id) ON DELETE CASCADE`
 *   - `archive_import_items (workspace_id, job_id) REFERENCES archive_import_jobs(workspace_id, id) ON DELETE CASCADE`
 */

const tables = (time: string) => `
  CREATE TABLE archive_import_jobs (
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    id TEXT NOT NULL,
    source_requested TEXT NOT NULL,
    source_detected TEXT NOT NULL,
    archive_name TEXT NOT NULL,
    status TEXT NOT NULL,
    requested_by_id TEXT NOT NULL,
    requested_by_name TEXT NOT NULL,
    target_user_id TEXT NOT NULL,
    target_user_name TEXT NOT NULL,
    destination_folder_id TEXT,
    destination_folder_name TEXT,
    calendar_id TEXT,
    convert_office INTEGER NOT NULL DEFAULT 1,
    task_id TEXT,
    payload_key TEXT,
    counts_json TEXT NOT NULL,
    warnings_json TEXT NOT NULL,
    quota_check_json TEXT,
    created_at ${time} NOT NULL,
    expires_at ${time},
    started_at ${time},
    completed_at ${time},
    error TEXT,
    PRIMARY KEY (workspace_id, id)
  );
  CREATE INDEX idx_archive_import_jobs_workspace_created ON archive_import_jobs (workspace_id, created_at DESC, id ASC);
  CREATE INDEX idx_archive_import_jobs_workspace_target ON archive_import_jobs (workspace_id, target_user_id, created_at DESC);
  CREATE INDEX idx_archive_import_jobs_preview_expiry ON archive_import_jobs (status, expires_at);

  CREATE TABLE archive_import_items (
    workspace_id TEXT NOT NULL,
    job_id TEXT NOT NULL,
    id TEXT NOT NULL,
    item_index INTEGER NOT NULL,
    source_path TEXT NOT NULL,
    kind TEXT NOT NULL,
    target_app TEXT NOT NULL,
    target_path TEXT,
    target_kind TEXT,
    media_type TEXT,
    size_bytes ${time} NOT NULL,
    estimated_count INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL,
    reason TEXT,
    created_id TEXT,
    created_count INTEGER,
    skipped_count INTEGER,
    failed_count INTEGER,
    PRIMARY KEY (workspace_id, job_id, id),
    FOREIGN KEY (workspace_id, job_id) REFERENCES archive_import_jobs(workspace_id, id) ON DELETE CASCADE
  );
  CREATE INDEX idx_archive_import_items_job_order ON archive_import_items (workspace_id, job_id, item_index ASC);
`;

export const exportImportMigration: Migration = {
  id: 580,
  name: "file-based export import jobs and items",
  sqlite: tables("INTEGER"),
  postgres: tables("BIGINT"),
};

export const exportImportTables = ["archive_import_jobs", "archive_import_items"] as const;

export interface ExportImportJobRow {
  workspace_id: string;
  id: string;
  source_requested: string;
  source_detected: string;
  archive_name: string;
  status: string;
  requested_by_id: string;
  requested_by_name: string;
  target_user_id: string;
  target_user_name: string;
  destination_folder_id: string | null;
  destination_folder_name: string | null;
  calendar_id: string | null;
  convert_office: number;
  task_id: string | null;
  payload_key: string | null;
  counts_json: string;
  warnings_json: string;
  quota_check_json: string | null;
  created_at: number | string;
  expires_at: number | string | null;
  started_at: number | string | null;
  completed_at: number | string | null;
  error: string | null;
}

export interface ExportImportItemRow {
  workspace_id: string;
  job_id: string;
  id: string;
  item_index: number;
  source_path: string;
  kind: string;
  target_app: string;
  target_path: string | null;
  target_kind: string | null;
  media_type: string | null;
  size_bytes: number | string;
  estimated_count: number;
  status: string;
  reason: string | null;
  created_id: string | null;
  created_count: number | null;
  skipped_count: number | null;
  failed_count: number | null;
}

export function exportImportJobOf(row: ExportImportJobRow): StoredExportImportJob {
  return {
    id: row.id,
    workspace: row.workspace_id,
    sourceRequested: row.source_requested as ExportImportSource,
    sourceDetected: row.source_detected as ExportImportDetectedSource,
    archiveName: row.archive_name,
    status: row.status as ExportImportStatus,
    requestedBy: { id: row.requested_by_id, name: row.requested_by_name },
    targetUser: { id: row.target_user_id, name: row.target_user_name },
    ...(row.destination_folder_id !== null ? { destinationFolderId: row.destination_folder_id } : {}),
    ...(row.destination_folder_name !== null ? { destinationFolderName: row.destination_folder_name } : {}),
    ...(row.calendar_id !== null ? { calendarId: row.calendar_id } : {}),
    convertOffice: Boolean(row.convert_office),
    ...(row.task_id !== null ? { taskId: row.task_id } : {}),
    ...(row.payload_key !== null ? { payloadKey: row.payload_key } : {}),
    counts: JSON.parse(row.counts_json) as ExportImportCounts,
    warnings: JSON.parse(row.warnings_json) as string[],
    ...(row.quota_check_json !== null ? { quotaCheck: JSON.parse(row.quota_check_json) as ExportImportQuotaCheck } : {}),
    createdAt: Number(row.created_at),
    ...(row.expires_at !== null ? { expiresAt: Number(row.expires_at) } : {}),
    ...(row.started_at !== null ? { startedAt: Number(row.started_at) } : {}),
    ...(row.completed_at !== null ? { completedAt: Number(row.completed_at) } : {}),
    ...(row.error !== null ? { error: row.error } : {}),
  };
}

export function exportImportItemOf(row: ExportImportItemRow): ExportImportItem {
  return {
    id: row.id,
    jobId: row.job_id,
    index: Number(row.item_index),
    sourcePath: row.source_path,
    kind: row.kind as ExportImportItemKind,
    targetApp: row.target_app as ExportImportTargetApp,
    ...(row.target_path !== null ? { targetPath: row.target_path } : {}),
    ...(row.target_kind !== null ? { targetKind: row.target_kind } : {}),
    ...(row.media_type !== null ? { mediaType: row.media_type } : {}),
    sizeBytes: Number(row.size_bytes),
    estimatedCount: Number(row.estimated_count),
    status: row.status as ExportImportItemStatus,
    ...(row.reason !== null ? { reason: row.reason } : {}),
    ...(row.created_id !== null ? { createdId: row.created_id } : {}),
    ...(row.created_count !== null ? { createdCount: Number(row.created_count) } : {}),
    ...(row.skipped_count !== null ? { skippedCount: Number(row.skipped_count) } : {}),
    ...(row.failed_count !== null ? { failedCount: Number(row.failed_count) } : {}),
  };
}

export const insertExportImportJob = `INSERT INTO archive_import_jobs (
  workspace_id, id, source_requested, source_detected, archive_name, status,
  requested_by_id, requested_by_name, target_user_id, target_user_name,
  destination_folder_id, destination_folder_name, calendar_id, convert_office,
  task_id, payload_key, counts_json, warnings_json, quota_check_json,
  created_at, expires_at, started_at, completed_at, error
) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`;

export function insertExportImportJobValues(job: StoredExportImportJob) {
  return [
    job.workspace,
    job.id,
    job.sourceRequested,
    job.sourceDetected,
    job.archiveName,
    job.status,
    job.requestedBy.id,
    job.requestedBy.name,
    job.targetUser.id,
    job.targetUser.name,
    job.destinationFolderId ?? null,
    job.destinationFolderName ?? null,
    job.calendarId ?? null,
    job.convertOffice ? 1 : 0,
    job.taskId ?? null,
    job.payloadKey ?? null,
    JSON.stringify(job.counts),
    JSON.stringify(job.warnings),
    job.quotaCheck ? JSON.stringify(job.quotaCheck) : null,
    job.createdAt,
    job.expiresAt ?? null,
    job.startedAt ?? null,
    job.completedAt ?? null,
    job.error ?? null,
  ];
}

export const insertExportImportItem = `INSERT INTO archive_import_items (
  workspace_id, job_id, id, item_index, source_path, kind, target_app,
  target_path, target_kind, media_type, size_bytes, estimated_count,
  status, reason, created_id, created_count, skipped_count, failed_count
) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`;

export function insertExportImportItemValues(workspace: string, item: ExportImportItem) {
  return [
    workspace,
    item.jobId,
    item.id,
    item.index,
    item.sourcePath,
    item.kind,
    item.targetApp,
    item.targetPath ?? null,
    item.targetKind ?? null,
    item.mediaType ?? null,
    item.sizeBytes,
    item.estimatedCount,
    item.status,
    item.reason ?? null,
    item.createdId ?? null,
    item.createdCount ?? null,
    item.skippedCount ?? null,
    item.failedCount ?? null,
  ];
}

const jobPatchColumns: readonly { field: keyof ExportImportJobPatch; column: string; encode: (value: unknown) => unknown }[] = [
  { field: "status", column: "status", encode: (v) => v },
  { field: "destinationFolderId", column: "destination_folder_id", encode: (v) => v ?? null },
  { field: "destinationFolderName", column: "destination_folder_name", encode: (v) => v ?? null },
  { field: "calendarId", column: "calendar_id", encode: (v) => v ?? null },
  { field: "convertOffice", column: "convert_office", encode: (v) => v ? 1 : 0 },
  { field: "taskId", column: "task_id", encode: (v) => v ?? null },
  { field: "payloadKey", column: "payload_key", encode: (v) => v ?? null },
  { field: "counts", column: "counts_json", encode: (v) => JSON.stringify(v) },
  { field: "warnings", column: "warnings_json", encode: (v) => JSON.stringify(v) },
  { field: "quotaCheck", column: "quota_check_json", encode: (v) => v === undefined ? null : JSON.stringify(v) },
  { field: "expiresAt", column: "expires_at", encode: (v) => v ?? null },
  { field: "startedAt", column: "started_at", encode: (v) => v ?? null },
  { field: "completedAt", column: "completed_at", encode: (v) => v ?? null },
  { field: "error", column: "error", encode: (v) => v ?? null },
];

export function buildExportImportJobPatch(patch: ExportImportJobPatch): { columns: string[]; values: unknown[] } {
  const columns: string[] = [];
  const values: unknown[] = [];
  for (const spec of jobPatchColumns) {
    if (!Object.hasOwn(patch, spec.field)) continue;
    columns.push(spec.column);
    values.push(spec.encode(patch[spec.field]));
  }
  return { columns, values };
}

const itemPatchColumns: readonly { field: keyof ExportImportItemPatch; column: string; encode: (value: unknown) => unknown }[] = [
  { field: "status", column: "status", encode: (v) => v },
  { field: "reason", column: "reason", encode: (v) => v ?? null },
  { field: "createdId", column: "created_id", encode: (v) => v ?? null },
  { field: "createdCount", column: "created_count", encode: (v) => v ?? null },
  { field: "skippedCount", column: "skipped_count", encode: (v) => v ?? null },
  { field: "failedCount", column: "failed_count", encode: (v) => v ?? null },
];

export function buildExportImportItemPatch(patch: ExportImportItemPatch): { columns: string[]; values: unknown[] } {
  const columns: string[] = [];
  const values: unknown[] = [];
  for (const spec of itemPatchColumns) {
    if (!Object.hasOwn(patch, spec.field)) continue;
    columns.push(spec.column);
    values.push(spec.encode(patch[spec.field]));
  }
  return { columns, values };
}

export function expectedImportStatusesOf(options?: ExportImportJobUpdateOptions): readonly ExportImportStatus[] | undefined {
  if (options?.expectedStatus === undefined) return undefined;
  return typeof options.expectedStatus === "string" ? [options.expectedStatus] : options.expectedStatus;
}
