import type {
  StorageApp, StorageDriveLimit, StorageQuotaConfig, StorageSubjectKind, StorageUsageSnapshot, StorageUserLimit,
} from "@open-workspace/core/storage-quota";
import type { Migration } from "./migration.ts";

/*
 * Organization pooled storage quotas, per-user/per-shared-drive limit overrides and cross-app usage snapshots
 * (BP26; STG-001 to STG-004), migration 535.
 * Every table referencing workspaces(id) declares ON DELETE CASCADE.
 */

const tables = (bigint: string) => `
  CREATE TABLE workspace_storage_quotas (
    workspace_id TEXT PRIMARY KEY REFERENCES workspaces(id) ON DELETE CASCADE,
    per_seat_bytes ${bigint} NOT NULL,
    extra_pool_bytes ${bigint} NOT NULL,
    default_user_limit_bytes ${bigint},
    warning_percent INTEGER NOT NULL,
    critical_percent INTEGER NOT NULL,
    enforce_hard_limit INTEGER NOT NULL,
    updated_by TEXT NOT NULL,
    updated_at ${bigint} NOT NULL
  );

  CREATE TABLE workspace_storage_user_limits (
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    user_id TEXT NOT NULL,
    limit_bytes ${bigint},
    note TEXT,
    updated_by TEXT NOT NULL,
    updated_at ${bigint} NOT NULL,
    PRIMARY KEY (workspace_id, user_id)
  );

  CREATE TABLE workspace_storage_drive_limits (
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    drive_id TEXT NOT NULL,
    limit_bytes ${bigint},
    note TEXT,
    updated_by TEXT NOT NULL,
    updated_at ${bigint} NOT NULL,
    PRIMARY KEY (workspace_id, drive_id)
  );

  CREATE TABLE workspace_storage_usage_snapshots (
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    app TEXT NOT NULL,
    subject_kind TEXT NOT NULL,
    subject_id TEXT NOT NULL,
    bytes ${bigint} NOT NULL,
    item_count INTEGER NOT NULL,
    updated_at ${bigint} NOT NULL,
    PRIMARY KEY (workspace_id, app, subject_kind, subject_id)
  );
  CREATE INDEX idx_workspace_storage_usage_app ON workspace_storage_usage_snapshots (workspace_id, app);
`;

export const storageQuotaMigration: Migration = {
  id: 535,
  name: "pooled storage quotas, per-user and shared-drive limits, and usage snapshots",
  sqlite: tables("INTEGER"),
  postgres: tables("BIGINT"),
};

export const storageQuotaTables = [
  "workspace_storage_quotas",
  "workspace_storage_user_limits",
  "workspace_storage_drive_limits",
  "workspace_storage_usage_snapshots",
] as const;

export interface StorageQuotaConfigRow {
  workspace_id: string;
  per_seat_bytes: number | string;
  extra_pool_bytes: number | string;
  default_user_limit_bytes: number | string | null;
  warning_percent: number;
  critical_percent: number;
  enforce_hard_limit: number;
  updated_by: string;
  updated_at: number | string;
}

export interface StorageUserLimitRow {
  workspace_id: string;
  user_id: string;
  limit_bytes: number | string | null;
  note: string | null;
  updated_by: string;
  updated_at: number | string;
}

export interface StorageDriveLimitRow {
  workspace_id: string;
  drive_id: string;
  limit_bytes: number | string | null;
  note: string | null;
  updated_by: string;
  updated_at: number | string;
}

export interface StorageUsageSnapshotRow {
  workspace_id: string;
  app: string;
  subject_kind: string;
  subject_id: string;
  bytes: number | string;
  item_count: number;
  updated_at: number | string;
}

export function storageQuotaConfigOf(row: StorageQuotaConfigRow): StorageQuotaConfig {
  return {
    workspace: row.workspace_id,
    perSeatBytes: Number(row.per_seat_bytes),
    extraPoolBytes: Number(row.extra_pool_bytes),
    defaultUserLimitBytes: row.default_user_limit_bytes === null ? null : Number(row.default_user_limit_bytes),
    warningPercent: Number(row.warning_percent),
    criticalPercent: Number(row.critical_percent),
    enforceHardLimit: Number(row.enforce_hard_limit) !== 0,
    updatedBy: row.updated_by,
    updatedAt: Number(row.updated_at),
  };
}

export function storageUserLimitOf(row: StorageUserLimitRow): StorageUserLimit {
  return {
    workspace: row.workspace_id,
    userId: row.user_id,
    limitBytes: row.limit_bytes === null ? null : Number(row.limit_bytes),
    ...(row.note ? { note: row.note } : {}),
    updatedBy: row.updated_by,
    updatedAt: Number(row.updated_at),
  };
}

export function storageDriveLimitOf(row: StorageDriveLimitRow): StorageDriveLimit {
  return {
    workspace: row.workspace_id,
    driveId: row.drive_id,
    limitBytes: row.limit_bytes === null ? null : Number(row.limit_bytes),
    ...(row.note ? { note: row.note } : {}),
    updatedBy: row.updated_by,
    updatedAt: Number(row.updated_at),
  };
}

export function storageUsageSnapshotOf(row: StorageUsageSnapshotRow): StorageUsageSnapshot {
  return {
    workspace: row.workspace_id,
    app: row.app as StorageApp,
    subjectKind: row.subject_kind as StorageSubjectKind,
    subjectId: row.subject_id,
    bytes: Number(row.bytes),
    itemCount: Number(row.item_count),
    updatedAt: Number(row.updated_at),
  };
}
