import { randomUUID } from "node:crypto";
import type { ExecutionContext } from "@open-workspace/core/context";
import { trashedIds } from "@open-workspace/core/files";
import {
  DEFAULT_STORAGE_PER_SEAT_BYTES, driveStorageSummaryCapability, emptyAppBreakdown, storageAlertLevel, storagePercent,
  type PersonalStorageSummary, type StorageCleanupItem,
} from "@open-workspace/core/storage-quota";
import type { Capability } from "@open-workspace/server-core/capabilities";
import type { Caller } from "@open-workspace/server-core/documents";
import type { StorageDriveContribution, StorageQuotaPort, StorageUsageContributor } from "@open-workspace/server-core/storage-quota";
import { driveIdOf } from "./access.ts";
import type { FilesRepository } from "./repository.ts";

/*
 * Drive pooled storage usage contributor, write-time quota guard and personal storage summary capability (BP26).
 *
 * Files inside a shared drive are attributed to their shared drive (`byDrive[driveId]`) and to `totalBytes`
 * once — never double-counted into individual members' personal quotas. Personal My Drive files and saved
 * drafts are attributed to their owner (`byUser[owner]`) and to `totalBytes`. The parts a file owns (parts.ts) count
 * with the file: to its shared drive or to its owner.
 */

/**
 * What one file counts in the storage of the place it is in: its content, by the larger of what its entry says and
 * what is stored, and the parts it owns beside it in full (OD1). The usage report, the check of a move across a quota
 * boundary and a shared drive's own report all count by this, so that none of them says less than another.
 */
export function countedBytes(file: { id: string; size?: number }, contentSizes: Record<string, number>, partSizes: Record<string, number>): number {
  return Math.max(0, Math.round(Math.max(file.size ?? 0, contentSizes[file.id] ?? 0) + (partSizes[file.id] ?? 0)));
}

export function driveStorageContributor(repository: FilesRepository): StorageUsageContributor {
  return {
    app: "drive",
    pooledBytes: repository.pooledBytes,
    async measure(workspace) {
      const [catalog, drives, contentSizes, draftSizes, partSizes] = await Promise.all([
        repository.catalog(workspace),
        repository.teamDrives(workspace, ""),
        repository.contentSizes ? repository.contentSizes(workspace) : Promise.resolve({} as Record<string, number>),
        repository.draftSizes ? repository.draftSizes(workspace) : Promise.resolve({ count: 0, totalBytes: 0, byUser: {} as Record<string, number> }),
        repository.partSizes ? repository.partSizes(workspace) : Promise.resolve({} as Record<string, number>),
      ]);

      let totalBytes = 0;
      const byUser: Record<string, number> = {};
      const byUserTrashedBytes: Record<string, number> = {};
      const byDrive: Record<string, StorageDriveContribution> = {};

      for (const drive of drives) {
        if (drive.trashedAt !== undefined) continue;
        byDrive[drive.id] = { name: drive.name, bytes: 0, fileCount: 0, trashedBytes: 0 };
      }

      let trashedBytes = 0;
      let trashedCount = 0;
      const largestFiles: StorageCleanupItem[] = [];

      // Share this snapshot only within one quota measurement. Rebuilding the
      // entire catalog index for each private file stalls every other request.
      const byId = new Map(catalog.map(file => [file.id, file]));
      const trash = trashedIds(catalog);
      for (const file of catalog) {
        if (file.kind === "folder" || file.kind === "project") continue;
        // Mounted external files keep no bytes in Open Workspace storage.
        if (file.source) continue;
        const size = countedBytes(file, contentSizes, partSizes);
        const driveId = file.parentId ? driveIdOf(byId, file.id) : undefined;
        const trashed = trash.has(file.id);

        totalBytes += size;
        if (driveId) {
          const entry = byDrive[driveId] ?? (byDrive[driveId] = {
            name: byId.get(driveId)?.name ?? driveId,
            bytes: 0,
            fileCount: 0,
            trashedBytes: 0,
          });
          entry.bytes += size;
          entry.fileCount += 1;
          if (trashed) entry.trashedBytes += size;
        } else {
          byUser[file.owner] = (byUser[file.owner] ?? 0) + size;
          if (trashed) {
            byUserTrashedBytes[file.owner] = (byUserTrashedBytes[file.owner] ?? 0) + size;
          }
        }

        if (trashed) {
          trashedBytes += size;
          trashedCount += 1;
        }
        if (size > 0) {
          largestFiles.push({
            kind: trashed ? "trash" : "large_file",
            id: file.id,
            name: file.name,
            ownerId: file.owner,
            ...(file.ownerName ? { ownerName: file.ownerName } : {}),
            ...(driveId ? { driveId } : {}),
            bytes: size,
            recommendation: trashed
              ? "Permanently delete this trashed file to reclaim storage immediately."
              : "Review, archive, or remove this large file to free pooled storage.",
          });
        }
      }

      if (draftSizes.totalBytes > 0) {
        totalBytes += draftSizes.totalBytes;
        for (const [owner, bytes] of Object.entries(draftSizes.byUser)) {
          byUser[owner] = (byUser[owner] ?? 0) + bytes;
        }
      }

      largestFiles.sort((left, right) => right.bytes - left.bytes || left.id.localeCompare(right.id));

      return {
        totalBytes,
        byUser,
        byDrive,
        cleanup: {
          trashedBytes,
          trashedCount,
          draftsBytes: draftSizes.totalBytes,
          draftsCount: draftSizes.count,
          byUserTrashedBytes,
          largestFiles: largestFiles.slice(0, 10),
        },
      };
    },
  };
}

export type DriveQuotaCheck = (
  caller: Caller,
  target: { parentId?: string | null; fileId?: string; driveId?: string; owner?: string },
  deltaBytes: number,
  operation?: "write" | "upload" | "copy" | "move",
) => Promise<void>;

export function createDriveQuotaCheck(storageQuota: StorageQuotaPort | undefined, repository: FilesRepository): DriveQuotaCheck {
  return async (caller, target, deltaBytes, operation = "write") => {
    if (!storageQuota) return;
    if (Number.isFinite(deltaBytes) && deltaBytes <= 0) return;
    let driveId = target.driveId;
    let owner = target.owner ?? caller.user;
    if (driveId === undefined && (target.fileId || target.parentId)) {
      const lookupId = target.fileId ?? target.parentId!;
      const catalog = await repository.catalog(caller.workspace, [lookupId]);
      const found = catalog.find((entry) => entry.id === lookupId);
      if (found) {
        driveId = found.kind === "project" ? found.id : driveIdOf(catalog, found.id);
        if (target.fileId && !driveId) owner = found.owner;
      }
    }
    const ctx: ExecutionContext = caller.context ?? {
      workspace: caller.workspace,
      actor: { id: caller.user, name: caller.user, kind: "person" },
      scopes: ["read", "write"],
      channel: "http",
      requestId: randomUUID(),
    };
    await storageQuota.assertQuota(ctx, {
      userId: owner,
      ...(driveId ? { driveId } : {}),
      app: "drive",
      deltaBytes,
      operation,
    });
  };
}

export function driveStorageSummaryCap(storageQuota: StorageQuotaPort | undefined, repository: FilesRepository): Capability {
  const fallbackContributor = driveStorageContributor(repository);
  return {
    definition: driveStorageSummaryCapability,
    async run(_input: Record<string, never>, context): Promise<PersonalStorageSummary> {
      if (storageQuota) {
        return storageQuota.userSummary(context);
      }
      const report = await fallbackContributor.measure(context.workspace, []);
      const usedBytes = report.byUser[context.actor.id] ?? 0;
      const poolTotal = DEFAULT_STORAGE_PER_SEAT_BYTES;
      const remaining = Math.max(0, poolTotal - report.totalBytes);
      const byApp = { ...emptyAppBreakdown(), drive: usedBytes };
      return {
        userId: context.actor.id,
        usedBytes,
        byApp,
        limitBytes: null,
        effectiveQuotaBytes: poolTotal,
        remainingBytes: remaining,
        percentUsed: storagePercent(report.totalBytes, poolTotal),
        status: storageAlertLevel(report.totalBytes, poolTotal),
        enforced: true,
        trashedBytes: report.cleanup?.byUserTrashedBytes?.[context.actor.id] ?? 0,
        orgPool: {
          totalBytes: poolTotal,
          usedBytes: report.totalBytes,
          remainingBytes: remaining,
          percentUsed: storagePercent(report.totalBytes, poolTotal),
          licensedSeats: 1,
          perSeatBytes: DEFAULT_STORAGE_PER_SEAT_BYTES,
          extraPoolBytes: 0,
        },
      };
    },
  };
}
