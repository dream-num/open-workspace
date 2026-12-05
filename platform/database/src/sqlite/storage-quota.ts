import type { StorageQuotaRepository } from "@open-workspace/server-core/storage-quota/repository";
import {
  storageDriveLimitOf, storageQuotaConfigOf, storageUsageSnapshotOf, storageUserLimitOf,
  type StorageDriveLimitRow, type StorageQuotaConfigRow, type StorageUsageSnapshotRow, type StorageUserLimitRow,
} from "../schema/storage-quota.ts";
import type { SqliteDatabase } from "./database.ts";

export function sqliteStorageQuota(database: SqliteDatabase): StorageQuotaRepository {
  const selectConfig = database.prepare("SELECT * FROM workspace_storage_quotas WHERE workspace_id = ?");
  const upsertConfig = database.prepare(`
    INSERT INTO workspace_storage_quotas (
      workspace_id, per_seat_bytes, extra_pool_bytes, default_user_limit_bytes,
      warning_percent, critical_percent, enforce_hard_limit, updated_by, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (workspace_id) DO UPDATE SET
      per_seat_bytes = excluded.per_seat_bytes,
      extra_pool_bytes = excluded.extra_pool_bytes,
      default_user_limit_bytes = excluded.default_user_limit_bytes,
      warning_percent = excluded.warning_percent,
      critical_percent = excluded.critical_percent,
      enforce_hard_limit = excluded.enforce_hard_limit,
      updated_by = excluded.updated_by,
      updated_at = excluded.updated_at
    RETURNING *
  `);

  const listUserLimits = database.prepare("SELECT * FROM workspace_storage_user_limits WHERE workspace_id = ? ORDER BY user_id ASC");
  const selectUserLimit = database.prepare("SELECT * FROM workspace_storage_user_limits WHERE workspace_id = ? AND user_id = ?");
  const upsertUserLimit = database.prepare(`
    INSERT INTO workspace_storage_user_limits (workspace_id, user_id, limit_bytes, note, updated_by, updated_at)
    VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT (workspace_id, user_id) DO UPDATE SET
      limit_bytes = excluded.limit_bytes,
      note = excluded.note,
      updated_by = excluded.updated_by,
      updated_at = excluded.updated_at
    RETURNING *
  `);
  const deleteUserLimit = database.prepare("DELETE FROM workspace_storage_user_limits WHERE workspace_id = ? AND user_id = ?");

  const listDriveLimits = database.prepare("SELECT * FROM workspace_storage_drive_limits WHERE workspace_id = ? ORDER BY drive_id ASC");
  const selectDriveLimit = database.prepare("SELECT * FROM workspace_storage_drive_limits WHERE workspace_id = ? AND drive_id = ?");
  const upsertDriveLimit = database.prepare(`
    INSERT INTO workspace_storage_drive_limits (workspace_id, drive_id, limit_bytes, note, updated_by, updated_at)
    VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT (workspace_id, drive_id) DO UPDATE SET
      limit_bytes = excluded.limit_bytes,
      note = excluded.note,
      updated_by = excluded.updated_by,
      updated_at = excluded.updated_at
    RETURNING *
  `);
  const deleteDriveLimit = database.prepare("DELETE FROM workspace_storage_drive_limits WHERE workspace_id = ? AND drive_id = ?");

  const listAllSnapshots = database.prepare(
    "SELECT * FROM workspace_storage_usage_snapshots WHERE workspace_id = ? ORDER BY app ASC, subject_kind ASC, subject_id ASC",
  );
  const listAppSnapshots = database.prepare(
    "SELECT * FROM workspace_storage_usage_snapshots WHERE workspace_id = ? AND app = ? ORDER BY subject_kind ASC, subject_id ASC",
  );
  const upsertSnapshot = database.prepare(`
    INSERT INTO workspace_storage_usage_snapshots (workspace_id, app, subject_kind, subject_id, bytes, item_count, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (workspace_id, app, subject_kind, subject_id) DO UPDATE SET
      bytes = excluded.bytes,
      item_count = excluded.item_count,
      updated_at = excluded.updated_at
    RETURNING *
  `);
  const addSnapshotDelta = database.prepare(`
    INSERT INTO workspace_storage_usage_snapshots (workspace_id, app, subject_kind, subject_id, bytes, item_count, updated_at)
    VALUES (?, ?, ?, ?, MAX(0, ?), MAX(0, ?), ?)
    ON CONFLICT (workspace_id, app, subject_kind, subject_id) DO UPDATE SET
      bytes = MAX(0, workspace_storage_usage_snapshots.bytes + ?),
      item_count = MAX(0, workspace_storage_usage_snapshots.item_count + ?),
      updated_at = excluded.updated_at
    RETURNING *
  `);

  return {
    async getConfig(workspace) {
      const row = selectConfig.get(workspace) as StorageQuotaConfigRow | undefined;
      return row ? storageQuotaConfigOf(row) : undefined;
    },
    async saveConfig(config) {
      const row = upsertConfig.get(
        config.workspace,
        config.perSeatBytes,
        config.extraPoolBytes,
        config.defaultUserLimitBytes,
        config.warningPercent,
        config.criticalPercent,
        config.enforceHardLimit ? 1 : 0,
        config.updatedBy,
        config.updatedAt,
      ) as StorageQuotaConfigRow;
      return storageQuotaConfigOf(row);
    },
    async listUserLimits(workspace) {
      return (listUserLimits.all(workspace) as StorageUserLimitRow[]).map(storageUserLimitOf);
    },
    async getUserLimit(workspace, userId) {
      const row = selectUserLimit.get(workspace, userId) as StorageUserLimitRow | undefined;
      return row ? storageUserLimitOf(row) : undefined;
    },
    async putUserLimit(limit) {
      const row = upsertUserLimit.get(
        limit.workspace, limit.userId, limit.limitBytes, limit.note ?? null, limit.updatedBy, limit.updatedAt,
      ) as StorageUserLimitRow;
      return storageUserLimitOf(row);
    },
    async deleteUserLimit(workspace, userId) {
      return Number(deleteUserLimit.run(workspace, userId).changes) > 0;
    },
    async listDriveLimits(workspace) {
      return (listDriveLimits.all(workspace) as StorageDriveLimitRow[]).map(storageDriveLimitOf);
    },
    async getDriveLimit(workspace, driveId) {
      const row = selectDriveLimit.get(workspace, driveId) as StorageDriveLimitRow | undefined;
      return row ? storageDriveLimitOf(row) : undefined;
    },
    async putDriveLimit(limit) {
      const row = upsertDriveLimit.get(
        limit.workspace, limit.driveId, limit.limitBytes, limit.note ?? null, limit.updatedBy, limit.updatedAt,
      ) as StorageDriveLimitRow;
      return storageDriveLimitOf(row);
    },
    async deleteDriveLimit(workspace, driveId) {
      return Number(deleteDriveLimit.run(workspace, driveId).changes) > 0;
    },
    async listUsageSnapshots(workspace, app) {
      const rows = (app === undefined ? listAllSnapshots.all(workspace) : listAppSnapshots.all(workspace, app)) as StorageUsageSnapshotRow[];
      return rows.map(storageUsageSnapshotOf);
    },
    async putUsageSnapshot(snapshot) {
      const row = upsertSnapshot.get(
        snapshot.workspace,
        snapshot.app,
        snapshot.subjectKind,
        snapshot.subjectId,
        Math.max(0, Math.round(snapshot.bytes)),
        Math.max(0, Math.round(snapshot.itemCount)),
        snapshot.updatedAt,
      ) as StorageUsageSnapshotRow;
      return storageUsageSnapshotOf(row);
    },
    async addUsageDelta(workspace, app, subjectKind, subjectId, deltaBytes, deltaItems, updatedAt) {
      const dBytes = Math.round(deltaBytes);
      const dItems = Math.round(deltaItems);
      const row = addSnapshotDelta.get(
        workspace, app, subjectKind, subjectId, dBytes, dItems, updatedAt, dBytes, dItems,
      ) as StorageUsageSnapshotRow;
      return storageUsageSnapshotOf(row);
    },
  };
}
