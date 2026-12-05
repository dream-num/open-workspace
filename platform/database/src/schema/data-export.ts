import type { DataExportManifest, DataExportScope, DataExportStatus } from "@open-workspace/core/data-export";
import type { DataExportPatch, DataExportUpdateOptions, StoredDataExport } from "@open-workspace/server-core/data-export";
import type { Migration } from "./migration.ts";

/*
 * Organization data export (Takeout) jobs (BP18; ADP-050), migration 346.
 * Each job belongs to one workspace; its archive bytes live in BLOB_STORAGE under `archive_key` until expiry or deletion.
 */
const table = (time: string) => `
  CREATE TABLE data_exports (
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    id TEXT NOT NULL,
    status TEXT NOT NULL,
    apps TEXT NOT NULL,
    users TEXT,
    requested_by TEXT NOT NULL,
    task_id TEXT,
    created_at ${time} NOT NULL,
    started_at ${time},
    completed_at ${time},
    expires_at ${time},
    archive_key TEXT,
    archive_size ${time},
    archive_sha256 TEXT,
    file_count INTEGER,
    manifest TEXT,
    error TEXT,
    PRIMARY KEY (workspace_id, id)
  );
  CREATE INDEX idx_data_exports_workspace_created ON data_exports (workspace_id, created_at DESC, id ASC);
  CREATE INDEX idx_data_exports_status_expires ON data_exports (status, expires_at);
`;

export const dataExportMigration: Migration = {
  id: 346,
  name: "organization data export jobs",
  sqlite: table("INTEGER"),
  postgres: table("BIGINT"),
};

export const dataExportTables = ["data_exports"] as const;

export interface DataExportRow {
  workspace_id: string;
  id: string;
  scope?: string;
  status: string;
  apps: string;
  users: string | null;
  requested_by: string;
  task_id: string | null;
  created_at: number | string;
  started_at: number | string | null;
  completed_at: number | string | null;
  expires_at: number | string | null;
  archive_key: string | null;
  archive_size: number | string | null;
  archive_sha256: string | null;
  file_count: number | null;
  manifest: string | null;
  error: string | null;
}

export function dataExportOf(row: DataExportRow): StoredDataExport {
  return {
    id: row.id,
    workspace: row.workspace_id,
    scope: (row.scope === "personal" ? "personal" : "organization") as DataExportScope,
    status: row.status as DataExportStatus,
    apps: JSON.parse(row.apps) as string[],
    ...(row.users ? { users: JSON.parse(row.users) as string[] } : {}),
    requestedBy: JSON.parse(row.requested_by) as { id: string; name: string },
    ...(row.task_id ? { taskId: row.task_id } : {}),
    createdAt: Number(row.created_at),
    ...(row.started_at !== null ? { startedAt: Number(row.started_at) } : {}),
    ...(row.completed_at !== null ? { completedAt: Number(row.completed_at) } : {}),
    ...(row.expires_at !== null ? { expiresAt: Number(row.expires_at) } : {}),
    ...(row.archive_key ? { archiveKey: row.archive_key } : {}),
    ...(row.archive_size !== null ? { archiveSize: Number(row.archive_size) } : {}),
    ...(row.archive_sha256 ? { archiveSha256: row.archive_sha256 } : {}),
    ...(row.file_count !== null ? { fileCount: Number(row.file_count) } : {}),
    ...(row.manifest ? { manifest: JSON.parse(row.manifest) as DataExportManifest } : {}),
    ...(row.error ? { error: row.error } : {}),
  };
}

export const insertDataExport = `INSERT INTO data_exports (
  workspace_id, id, scope, status, apps, users, requested_by, task_id, created_at,
  started_at, completed_at, expires_at, archive_key, archive_size, archive_sha256,
  file_count, manifest, error
) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`;

export function insertDataExportValues(entry: StoredDataExport) {
  return [
    entry.workspace, entry.id, entry.scope ?? "organization", entry.status, JSON.stringify(entry.apps),
    entry.users ? JSON.stringify(entry.users) : null, JSON.stringify(entry.requestedBy),
    entry.taskId ?? null, entry.createdAt, entry.startedAt ?? null, entry.completedAt ?? null,
    entry.expiresAt ?? null, entry.archiveKey ?? null, entry.archiveSize ?? null,
    entry.archiveSha256 ?? null, entry.fileCount ?? null,
    entry.manifest ? JSON.stringify(entry.manifest) : null, entry.error ?? null,
  ];
}

const patchColumns: readonly { field: keyof DataExportPatch; column: string; encode: (value: unknown) => unknown }[] = [
  { field: "status", column: "status", encode: (value) => value },
  { field: "apps", column: "apps", encode: (value) => JSON.stringify(value) },
  { field: "users", column: "users", encode: (value) => value === undefined ? null : JSON.stringify(value) },
  { field: "taskId", column: "task_id", encode: (value) => value ?? null },
  { field: "startedAt", column: "started_at", encode: (value) => value ?? null },
  { field: "completedAt", column: "completed_at", encode: (value) => value ?? null },
  { field: "expiresAt", column: "expires_at", encode: (value) => value ?? null },
  { field: "archiveKey", column: "archive_key", encode: (value) => value ?? null },
  { field: "archiveSize", column: "archive_size", encode: (value) => value ?? null },
  { field: "archiveSha256", column: "archive_sha256", encode: (value) => value ?? null },
  { field: "fileCount", column: "file_count", encode: (value) => value ?? null },
  { field: "manifest", column: "manifest", encode: (value) => value === undefined ? null : JSON.stringify(value) },
  { field: "error", column: "error", encode: (value) => value ?? null },
];

/** Builds column assignments for ONLY the keys explicitly present in `patch` (atomic partial SQL UPDATE). */
export function buildDataExportPatch(patch: DataExportPatch): { columns: string[]; values: unknown[] } {
  const columns: string[] = [];
  const values: unknown[] = [];
  for (const spec of patchColumns) {
    if (!Object.hasOwn(patch, spec.field)) continue;
    columns.push(spec.column);
    values.push(spec.encode(patch[spec.field]));
  }
  return { columns, values };
}

export function expectedStatusesOf(options?: DataExportUpdateOptions): readonly DataExportStatus[] | undefined {
  if (options?.expectedStatus === undefined) return undefined;
  return typeof options.expectedStatus === "string" ? [options.expectedStatus] : options.expectedStatus;
}
