import assert from "node:assert/strict";
import { test } from "node:test";
import type { ExecutionContext } from "@open-workspace/core/context";
import { isWorkspaceError } from "@open-workspace/core/errors";
import {
  BYTES_PER_GB, BYTES_PER_MB, BYTES_PER_TB, DEFAULT_STORAGE_PER_SEAT_BYTES, STORAGE_QUOTA_EXCEEDED,
  storageEvents,
} from "@open-workspace/core/storage-quota";
import { memoryStorageQuotaRepository, storageQuotaRepositoryContract } from "./repository.ts";
import { createStorageQuotaService } from "./service.ts";

const ctxOf = (workspace: string, actorId = "u-ada"): ExecutionContext => ({
  workspace,
  role: "admin",
  actor: { id: actorId, name: actorId, kind: "person" },
  scopes: ["read", "write"],
  channel: "http",
  requestId: "req-1",
});

storageQuotaRepositoryContract("memoryStorageQuotaRepository", async () => ({
  repository: memoryStorageQuotaRepository(),
}));

test("calculates 5 TB per licensed seat pool, supports pool expansion, and aggregates Drive/Mail/Chat/Meet", async () => {
  const repository = memoryStorageQuotaRepository();
  const published: { type: string; data: unknown }[] = [];
  const events = {
    publish: async (_ctx: ExecutionContext, type: string, data: unknown) => {
      published.push({ type, data });
      return "evt-1";
    },
  } as unknown as Parameters<typeof createStorageQuotaService>[0]["events"];

  const members = [
    { userId: "u-ada", name: "Ada Lovelace", email: "ada@example.com", activeLicensed: true },
    { userId: "u-grace", name: "Grace Hopper", email: "grace@example.com", activeLicensed: true },
    { userId: "u-guest", name: "Guest User", email: "guest@partner.com", activeLicensed: false },
  ];

  const service = createStorageQuotaService({
    repository,
    events,
    members: async () => members,
    now: () => 1_795_178_678_700,
  });

  service.registerContributor({
    app: "drive",
    async measure() {
      return {
        totalBytes: 30 * BYTES_PER_MB,
        byUser: { "u-ada": 10 * BYTES_PER_MB, "u-grace": 5 * BYTES_PER_MB },
        byDrive: {
          "drv-eng": { name: "Engineering", bytes: 15 * BYTES_PER_MB, fileCount: 3, trashedBytes: 2 * BYTES_PER_MB },
        },
        cleanup: {
          trashedBytes: 4 * BYTES_PER_MB,
          trashedCount: 2,
          draftsBytes: 1 * BYTES_PER_MB,
          draftsCount: 1,
          byUserTrashedBytes: { "u-ada": 2 * BYTES_PER_MB },
          largestFiles: [{
            kind: "large_file", id: "f-big", name: "video.mp4", ownerId: "u-ada", bytes: 8 * BYTES_PER_MB,
            recommendation: "Review or archive large file.",
          }],
        },
      };
    },
  });

  await service.addUsageDelta("org-a", "mail", "user", "u-ada", 4 * BYTES_PER_MB, 3);
  await service.addUsageDelta("org-a", "chat", "user", "u-grace", 2 * BYTES_PER_MB, 1);
  await service.addUsageDelta("org-a", "meet", "user", "u-ada", 6 * BYTES_PER_MB, 1);

  const overview = await service.overview(ctxOf("org-a"));
  assert.equal(overview.licensedSeats, 2);
  assert.equal(overview.perSeatBytes, DEFAULT_STORAGE_PER_SEAT_BYTES);
  assert.equal(overview.poolTotalBytes, 10 * BYTES_PER_TB);
  assert.equal(overview.byApp.drive, 30 * BYTES_PER_MB);
  assert.equal(overview.byApp.mail, 4 * BYTES_PER_MB);
  assert.equal(overview.byApp.chat, 2 * BYTES_PER_MB);
  assert.equal(overview.byApp.meet, 6 * BYTES_PER_MB);
  assert.equal(overview.usedBytes, 42 * BYTES_PER_MB);
  assert.equal(overview.cleanup.totalReclaimableBytes, 5 * BYTES_PER_MB);
  assert.equal(overview.cleanup.largestFiles[0]?.ownerName, "Ada Lovelace");

  // Expand the pool by +5 TB
  await service.setLimits(ctxOf("org-a"), { extraPoolBytes: 5 * BYTES_PER_TB });
  const expanded = await service.overview(ctxOf("org-a"));
  assert.equal(expanded.poolTotalBytes, 15 * BYTES_PER_TB);
  assert.ok(published.some((event) => event.type === storageEvents.limitChanged.type));

  // Per-user limit enforcement and delete-to-recover
  await service.setLimits(ctxOf("org-a"), {
    userLimit: { userId: "u-ada", limitBytes: 25 * BYTES_PER_MB, note: "Test cap" },
    driveLimit: { driveId: "drv-eng", limitBytes: 20 * BYTES_PER_MB, note: "Drive cap" },
  });

  // Ada uses 10 (Drive) + 4 (Mail) + 6 (Meet) = 20 MB of 25 MB limit
  const adaSummary = await service.userSummary(ctxOf("org-a", "u-ada"));
  assert.equal(adaSummary.usedBytes, 20 * BYTES_PER_MB);
  assert.equal(adaSummary.limitBytes, 25 * BYTES_PER_MB);
  assert.equal(adaSummary.status, "warning"); // 80%

  // A 10 MB write pushes Ada to 30 MB > 25 MB -> refused with STORAGE_QUOTA_EXCEEDED
  await assert.rejects(
    () => service.assertQuota(ctxOf("org-a", "u-ada"), { userId: "u-ada", app: "drive", deltaBytes: 10 * BYTES_PER_MB, operation: "upload" }),
    (error: unknown) => isWorkspaceError(error) && error.code === "forbidden" && (error.toBody().detail as { reason?: string })?.reason === STORAGE_QUOTA_EXCEEDED,
  );
  assert.ok(published.some((event) => event.type === storageEvents.thresholdReached.type));

  // A 6 MB write into drv-eng pushes it to 21 MB > 20 MB -> refused with scope "drive"
  await assert.rejects(
    () => service.assertQuota(ctxOf("org-a", "u-ada"), { userId: "u-ada", driveId: "drv-eng", app: "drive", deltaBytes: 6 * BYTES_PER_MB, operation: "upload" }),
    (error: unknown) => isWorkspaceError(error) && (error.toBody().detail as { scope?: string })?.scope === "drive",
  );

  // Deletions and negative deltas are ALWAYS allowed even when over limit
  await service.setLimits(ctxOf("org-a"), { userLimit: { userId: "u-ada", limitBytes: 1 * BYTES_PER_MB } });
  await service.assertQuota(ctxOf("org-a", "u-ada"), { userId: "u-ada", app: "drive", deltaBytes: 0, operation: "delete" });
  await service.assertQuota(ctxOf("org-a", "u-ada"), { userId: "u-ada", app: "drive", deltaBytes: -5 * BYTES_PER_MB, operation: "delete" });

  // Clearing per-user override restores default
  await service.setLimits(ctxOf("org-a"), { userLimit: { userId: "u-ada", limitBytes: null } });
  const cleared = await service.userSummary(ctxOf("org-a", "u-ada"));
  assert.equal(cleared.limitBytes, null);
  assert.equal(cleared.effectiveQuotaBytes, 15 * BYTES_PER_TB);

  // Rejects invalid thresholds (warning > critical)
  await assert.rejects(
    () => service.setLimits(ctxOf("org-a"), { warningPercent: 95, criticalPercent: 80 }),
    (error: unknown) => isWorkspaceError(error) && error.code === "invalid_input",
  );
  assert.equal(BYTES_PER_GB, 1024 ** 3);
});
