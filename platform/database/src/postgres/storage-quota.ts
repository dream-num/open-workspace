import type { StorageQuotaRepository } from "@open-workspace/server-core/storage-quota/repository";
import {
  storageDriveLimitOf, storageQuotaConfigOf, storageUsageSnapshotOf, storageUserLimitOf,
  type StorageDriveLimitRow, type StorageQuotaConfigRow, type StorageUsageSnapshotRow, type StorageUserLimitRow,
} from "../schema/storage-quota.ts";
import type { PostgresDatabase } from "./database.ts";

export function postgresStorageQuota(database: PostgresDatabase): StorageQuotaRepository {
  return {
    async getConfig(workspace) {
      const { rows } = await database.pool.query<StorageQuotaConfigRow>(
        "SELECT * FROM workspace_storage_quotas WHERE workspace_id = $1",
        [workspace],
      );
      return rows[0] ? storageQuotaConfigOf(rows[0]) : undefined;
    },
    async saveConfig(config) {
      const { rows } = await database.pool.query<StorageQuotaConfigRow>(
        `INSERT INTO workspace_storage_quotas (
          workspace_id, per_seat_bytes, extra_pool_bytes, default_user_limit_bytes,
          warning_percent, critical_percent, enforce_hard_limit, updated_by, updated_at
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
        ON CONFLICT (workspace_id) DO UPDATE SET
          per_seat_bytes = EXCLUDED.per_seat_bytes,
          extra_pool_bytes = EXCLUDED.extra_pool_bytes,
          default_user_limit_bytes = EXCLUDED.default_user_limit_bytes,
          warning_percent = EXCLUDED.warning_percent,
          critical_percent = EXCLUDED.critical_percent,
          enforce_hard_limit = EXCLUDED.enforce_hard_limit,
          updated_by = EXCLUDED.updated_by,
          updated_at = EXCLUDED.updated_at
        RETURNING *`,
        [
          config.workspace,
          config.perSeatBytes,
          config.extraPoolBytes,
          config.defaultUserLimitBytes,
          config.warningPercent,
          config.criticalPercent,
          config.enforceHardLimit ? 1 : 0,
          config.updatedBy,
          config.updatedAt,
        ],
      );
      return storageQuotaConfigOf(rows[0]);
    },
    async listUserLimits(workspace) {
      const { rows } = await database.pool.query<StorageUserLimitRow>(
        "SELECT * FROM workspace_storage_user_limits WHERE workspace_id = $1 ORDER BY user_id ASC",
        [workspace],
      );
      return rows.map(storageUserLimitOf);
    },
    async getUserLimit(workspace, userId) {
      const { rows } = await database.pool.query<StorageUserLimitRow>(
        "SELECT * FROM workspace_storage_user_limits WHERE workspace_id = $1 AND user_id = $2",
        [workspace, userId],
      );
      return rows[0] ? storageUserLimitOf(rows[0]) : undefined;
    },
    async putUserLimit(limit) {
      const { rows } = await database.pool.query<StorageUserLimitRow>(
        `INSERT INTO workspace_storage_user_limits (workspace_id, user_id, limit_bytes, note, updated_by, updated_at)
        VALUES ($1, $2, $3, $4, $5, $6)
        ON CONFLICT (workspace_id, user_id) DO UPDATE SET
          limit_bytes = EXCLUDED.limit_bytes,
          note = EXCLUDED.note,
          updated_by = EXCLUDED.updated_by,
          updated_at = EXCLUDED.updated_at
        RETURNING *`,
        [limit.workspace, limit.userId, limit.limitBytes, limit.note ?? null, limit.updatedBy, limit.updatedAt],
      );
      return storageUserLimitOf(rows[0]);
    },
    async deleteUserLimit(workspace, userId) {
      const result = await database.pool.query(
        "DELETE FROM workspace_storage_user_limits WHERE workspace_id = $1 AND user_id = $2",
        [workspace, userId],
      );
      return (result.rowCount ?? 0) > 0;
    },
    async listDriveLimits(workspace) {
      const { rows } = await database.pool.query<StorageDriveLimitRow>(
        "SELECT * FROM workspace_storage_drive_limits WHERE workspace_id = $1 ORDER BY drive_id ASC",
        [workspace],
      );
      return rows.map(storageDriveLimitOf);
    },
    async getDriveLimit(workspace, driveId) {
      const { rows } = await database.pool.query<StorageDriveLimitRow>(
        "SELECT * FROM workspace_storage_drive_limits WHERE workspace_id = $1 AND drive_id = $2",
        [workspace, driveId],
      );
      return rows[0] ? storageDriveLimitOf(rows[0]) : undefined;
    },
    async putDriveLimit(limit) {
      const { rows } = await database.pool.query<StorageDriveLimitRow>(
        `INSERT INTO workspace_storage_drive_limits (workspace_id, drive_id, limit_bytes, note, updated_by, updated_at)
        VALUES ($1, $2, $3, $4, $5, $6)
        ON CONFLICT (workspace_id, drive_id) DO UPDATE SET
          limit_bytes = EXCLUDED.limit_bytes,
          note = EXCLUDED.note,
          updated_by = EXCLUDED.updated_by,
          updated_at = EXCLUDED.updated_at
        RETURNING *`,
        [limit.workspace, limit.driveId, limit.limitBytes, limit.note ?? null, limit.updatedBy, limit.updatedAt],
      );
      return storageDriveLimitOf(rows[0]);
    },
    async deleteDriveLimit(workspace, driveId) {
      const result = await database.pool.query(
        "DELETE FROM workspace_storage_drive_limits WHERE workspace_id = $1 AND drive_id = $2",
        [workspace, driveId],
      );
      return (result.rowCount ?? 0) > 0;
    },
    async listUsageSnapshots(workspace, app) {
      const { rows } = app === undefined
        ? await database.pool.query<StorageUsageSnapshotRow>(
          "SELECT * FROM workspace_storage_usage_snapshots WHERE workspace_id = $1 ORDER BY app ASC, subject_kind ASC, subject_id ASC",
          [workspace],
        )
        : await database.pool.query<StorageUsageSnapshotRow>(
          "SELECT * FROM workspace_storage_usage_snapshots WHERE workspace_id = $1 AND app = $2 ORDER BY subject_kind ASC, subject_id ASC",
          [workspace, app],
        );
      return rows.map(storageUsageSnapshotOf);
    },
    async putUsageSnapshot(snapshot) {
      const { rows } = await database.pool.query<StorageUsageSnapshotRow>(
        `INSERT INTO workspace_storage_usage_snapshots (workspace_id, app, subject_kind, subject_id, bytes, item_count, updated_at)
        VALUES ($1, $2, $3, $4, $5, $6, $7)
        ON CONFLICT (workspace_id, app, subject_kind, subject_id) DO UPDATE SET
          bytes = EXCLUDED.bytes,
          item_count = EXCLUDED.item_count,
          updated_at = EXCLUDED.updated_at
        RETURNING *`,
        [
          snapshot.workspace,
          snapshot.app,
          snapshot.subjectKind,
          snapshot.subjectId,
          Math.max(0, Math.round(snapshot.bytes)),
          Math.max(0, Math.round(snapshot.itemCount)),
          snapshot.updatedAt,
        ],
      );
      return storageUsageSnapshotOf(rows[0]);
    },
    async addUsageDelta(workspace, app, subjectKind, subjectId, deltaBytes, deltaItems, updatedAt) {
      const dBytes = Math.round(deltaBytes);
      const dItems = Math.round(deltaItems);
      const { rows } = await database.pool.query<StorageUsageSnapshotRow>(
        `INSERT INTO workspace_storage_usage_snapshots (workspace_id, app, subject_kind, subject_id, bytes, item_count, updated_at)
        VALUES ($1, $2, $3, $4, GREATEST(0, $5::bigint), GREATEST(0, $6::integer), $7)
        ON CONFLICT (workspace_id, app, subject_kind, subject_id) DO UPDATE SET
          bytes = GREATEST(0, workspace_storage_usage_snapshots.bytes + $5::bigint),
          item_count = GREATEST(0, workspace_storage_usage_snapshots.item_count + $6::integer),
          updated_at = EXCLUDED.updated_at
        RETURNING *`,
        [workspace, app, subjectKind, subjectId, dBytes, dItems, updatedAt],
      );
      return storageUsageSnapshotOf(rows[0]);
    },
  };
}
