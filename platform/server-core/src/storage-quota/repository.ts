import assert from "node:assert/strict";
import { test } from "node:test";
import {
  defaultStorageQuotaConfig,
  type StorageApp, type StorageDriveLimit, type StorageQuotaConfig, type StorageSubjectKind,
  type StorageUsageSnapshot, type StorageUserLimit,
} from "@open-workspace/core/storage-quota";
import { token } from "../module.ts";

/*
 * Repository contract for organization pooled storage quotas and app usage snapshots (BP26; migration 535).
 * SQL lives strictly in platform/database/src/sqlite/storage-quota.ts and postgres/storage-quota.ts.
 */

export interface StorageQuotaRepository {
  getConfig(workspace: string): Promise<StorageQuotaConfig | undefined>;
  saveConfig(config: StorageQuotaConfig & { updatedBy: string; updatedAt: number }): Promise<StorageQuotaConfig>;
  listUserLimits(workspace: string): Promise<StorageUserLimit[]>;
  getUserLimit(workspace: string, userId: string): Promise<StorageUserLimit | undefined>;
  putUserLimit(limit: StorageUserLimit): Promise<StorageUserLimit>;
  deleteUserLimit(workspace: string, userId: string): Promise<boolean>;
  listDriveLimits(workspace: string): Promise<StorageDriveLimit[]>;
  getDriveLimit(workspace: string, driveId: string): Promise<StorageDriveLimit | undefined>;
  putDriveLimit(limit: StorageDriveLimit): Promise<StorageDriveLimit>;
  deleteDriveLimit(workspace: string, driveId: string): Promise<boolean>;
  listUsageSnapshots(workspace: string, app?: StorageApp): Promise<StorageUsageSnapshot[]>;
  putUsageSnapshot(snapshot: StorageUsageSnapshot): Promise<StorageUsageSnapshot>;
  addUsageDelta(
    workspace: string,
    app: StorageApp,
    subjectKind: StorageSubjectKind,
    subjectId: string,
    deltaBytes: number,
    deltaItems: number,
    updatedAt: number,
  ): Promise<StorageUsageSnapshot>;
}

export const STORAGE_QUOTA_REPOSITORY = token<StorageQuotaRepository>(
  "workspace.storage-quota.repository",
  "organization pooled storage configuration, per-user/per-drive quota overrides and app usage snapshots",
);

const clone = <T>(value: T): T => structuredClone(value);

export function memoryStorageQuotaRepository(): StorageQuotaRepository {
  const configs = new Map<string, StorageQuotaConfig>();
  const userLimits = new Map<string, StorageUserLimit>();
  const driveLimits = new Map<string, StorageDriveLimit>();
  const snapshots = new Map<string, StorageUsageSnapshot>();

  const userKey = (workspace: string, userId: string) => `${workspace}\0${userId}`;
  const driveKey = (workspace: string, driveId: string) => `${workspace}\0${driveId}`;
  const snapKey = (workspace: string, app: StorageApp, kind: StorageSubjectKind, subjectId: string) =>
    `${workspace}\0${app}\0${kind}\0${subjectId}`;

  return {
    async getConfig(workspace) {
      const found = configs.get(workspace);
      return found ? clone(found) : undefined;
    },
    async saveConfig(config) {
      const stored = clone(config);
      configs.set(config.workspace, stored);
      return clone(stored);
    },
    async listUserLimits(workspace) {
      return [...userLimits.values()]
        .filter((entry) => entry.workspace === workspace)
        .sort((left, right) => left.userId.localeCompare(right.userId))
        .map(clone);
    },
    async getUserLimit(workspace, userId) {
      const found = userLimits.get(userKey(workspace, userId));
      return found ? clone(found) : undefined;
    },
    async putUserLimit(limit) {
      const stored = clone(limit);
      userLimits.set(userKey(limit.workspace, limit.userId), stored);
      return clone(stored);
    },
    async deleteUserLimit(workspace, userId) {
      return userLimits.delete(userKey(workspace, userId));
    },
    async listDriveLimits(workspace) {
      return [...driveLimits.values()]
        .filter((entry) => entry.workspace === workspace)
        .sort((left, right) => left.driveId.localeCompare(right.driveId))
        .map(clone);
    },
    async getDriveLimit(workspace, driveId) {
      const found = driveLimits.get(driveKey(workspace, driveId));
      return found ? clone(found) : undefined;
    },
    async putDriveLimit(limit) {
      const stored = clone(limit);
      driveLimits.set(driveKey(limit.workspace, limit.driveId), stored);
      return clone(stored);
    },
    async deleteDriveLimit(workspace, driveId) {
      return driveLimits.delete(driveKey(workspace, driveId));
    },
    async listUsageSnapshots(workspace, app) {
      return [...snapshots.values()]
        .filter((entry) => entry.workspace === workspace && (app === undefined || entry.app === app))
        .sort((left, right) => left.app.localeCompare(right.app) || left.subjectKind.localeCompare(right.subjectKind) || left.subjectId.localeCompare(right.subjectId))
        .map(clone);
    },
    async putUsageSnapshot(snapshot) {
      const stored: StorageUsageSnapshot = {
        ...clone(snapshot),
        bytes: Math.max(0, Math.round(snapshot.bytes)),
        itemCount: Math.max(0, Math.round(snapshot.itemCount)),
      };
      snapshots.set(snapKey(snapshot.workspace, snapshot.app, snapshot.subjectKind, snapshot.subjectId), stored);
      return clone(stored);
    },
    async addUsageDelta(workspace, app, subjectKind, subjectId, deltaBytes, deltaItems, updatedAt) {
      const k = snapKey(workspace, app, subjectKind, subjectId);
      const existing = snapshots.get(k);
      const next: StorageUsageSnapshot = {
        workspace,
        app,
        subjectKind,
        subjectId,
        bytes: Math.max(0, Math.round((existing?.bytes ?? 0) + deltaBytes)),
        itemCount: Math.max(0, Math.round((existing?.itemCount ?? 0) + deltaItems)),
        updatedAt,
      };
      snapshots.set(k, next);
      return clone(next);
    },
  };
}

/** Shared repository contract exercised by memory, SQLite and PostgreSQL implementations. */
export function storageQuotaRepositoryContract(
  label: string,
  create: () => Promise<{ repository: StorageQuotaRepository; close?: () => Promise<void> }>,
) {
  test(`${label}: stores org config, per-user/per-drive limits and usage snapshots with strict workspace isolation`, async (context) => {
    const { repository, close } = await create();
    if (close) context.after(close);

    const now = 1_795_178_678_700;
    assert.equal(await repository.getConfig("default"), undefined);

    const base = defaultStorageQuotaConfig("default");
    const saved = await repository.saveConfig({
      ...base,
      extraPoolBytes: 2 * 1024 ** 4,
      defaultUserLimitBytes: 500 * 1024 ** 3,
      warningPercent: 75,
      criticalPercent: 90,
      enforceHardLimit: true,
      updatedBy: "u-ada",
      updatedAt: now,
    });
    assert.equal(saved.extraPoolBytes, 2 * 1024 ** 4);
    assert.equal(saved.defaultUserLimitBytes, 500 * 1024 ** 3);
    assert.equal(saved.warningPercent, 75);
    assert.equal(saved.criticalPercent, 90);
    assert.equal(saved.enforceHardLimit, true);

    const fetched = await repository.getConfig("default");
    assert.deepEqual(fetched, saved);
    assert.equal(await repository.getConfig("other-org"), undefined);

    // User limits
    const u1 = await repository.putUserLimit({
      workspace: "default", userId: "u-grace", limitBytes: 100 * 1024 ** 2, note: "Contractor cap", updatedBy: "u-ada", updatedAt: now + 1,
    });
    assert.equal(u1.limitBytes, 100 * 1024 ** 2);
    assert.equal(u1.note, "Contractor cap");
    assert.equal((await repository.getUserLimit("default", "u-grace"))?.limitBytes, 100 * 1024 ** 2);
    assert.equal((await repository.listUserLimits("default")).length, 1);
    assert.equal((await repository.listUserLimits("other-org")).length, 0);

    // Update user limit
    await repository.putUserLimit({
      workspace: "default", userId: "u-grace", limitBytes: 250 * 1024 ** 2, updatedBy: "u-ada", updatedAt: now + 2,
    });
    assert.equal((await repository.getUserLimit("default", "u-grace"))?.limitBytes, 250 * 1024 ** 2);
    assert.equal((await repository.getUserLimit("default", "u-grace"))?.note, undefined);

    // Delete user limit
    assert.equal(await repository.deleteUserLimit("default", "u-grace"), true);
    assert.equal(await repository.deleteUserLimit("default", "u-grace"), false);
    assert.equal(await repository.getUserLimit("default", "u-grace"), undefined);

    // Drive limits
    const d1 = await repository.putDriveLimit({
      workspace: "default", driveId: "drv-eng", limitBytes: 1024 ** 3, note: "Eng team cap", updatedBy: "u-ada", updatedAt: now + 3,
    });
    assert.equal(d1.limitBytes, 1024 ** 3);
    assert.equal((await repository.getDriveLimit("default", "drv-eng"))?.note, "Eng team cap");
    assert.equal((await repository.listDriveLimits("default")).length, 1);
    assert.equal(await repository.deleteDriveLimit("default", "drv-eng"), true);
    assert.equal((await repository.listDriveLimits("default")).length, 0);

    // Usage snapshots and atomic deltas (clamped at 0)
    const snap1 = await repository.putUsageSnapshot({
      workspace: "default", app: "mail", subjectKind: "user", subjectId: "u-ada", bytes: 4096, itemCount: 2, updatedAt: now + 4,
    });
    assert.equal(snap1.bytes, 4096);
    assert.equal(snap1.itemCount, 2);

    const afterAdd = await repository.addUsageDelta("default", "mail", "user", "u-ada", 2048, 1, now + 5);
    assert.equal(afterAdd.bytes, 6144);
    assert.equal(afterAdd.itemCount, 3);

    const afterSub = await repository.addUsageDelta("default", "mail", "user", "u-ada", -10_000, -10, now + 6);
    assert.equal(afterSub.bytes, 0);
    assert.equal(afterSub.itemCount, 0);

    await repository.addUsageDelta("default", "chat", "user", "u-ada", 512, 1, now + 7);
    assert.equal((await repository.listUsageSnapshots("default", "mail")).length, 1);
    assert.equal((await repository.listUsageSnapshots("default")).length, 2);
    assert.equal((await repository.listUsageSnapshots("other-org")).length, 0);
  });
}
