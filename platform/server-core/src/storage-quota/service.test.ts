import assert from "node:assert/strict";
import { test } from "node:test";
import type { ExecutionContext } from "@open-workspace/core/context";
import { isWorkspaceError } from "@open-workspace/core/errors";
import {
  BYTES_PER_GB, BYTES_PER_MB, BYTES_PER_TB, DEFAULT_STORAGE_PER_SEAT_BYTES, MAX_STORAGE_BYTES, STORAGE_QUOTA_EXCEEDED,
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

test("BP26: only unscoped checks may use pooled totals, with fresh seats and all contributors", async () => {
  const ctx = ctxOf("org");
  let seats = 2, full = 0, directory = 0, total: number | undefined = 60;
  const service = createStorageQuotaService({
    repository: memoryStorageQuotaRepository(),
    licensedSeats: async () => seats,
    members: async () => { directory++; return []; },
  });
  service.registerContributor({
    app: "drive",
    pooledBytes: async () => total,
    async measure() {
      full++;
      return { totalBytes: 60, byUser: { ada: 40 },
        byDrive: { team: { name: "Team", bytes: 20, fileCount: 1, trashedBytes: 0 } } };
    },
  });
  await service.reportUsage(ctx.workspace, "mail", "user", "ada", 5, 1);
  const input = { userId: "ada", app: "drive" as const, deltaBytes: 50 };
  await service.setLimits(ctx, { perSeatBytes: 100 });
  await service.assertQuota(ctx, input);
  seats = 1;
  assert.equal((await service.checkQuota(ctx, input)).exceededScope, "organization");
  assert.deepEqual([directory, full], [0, 0]);
  await service.setLimits(ctx, { defaultUserLimitBytes: 45, driveLimit: { driveId: "team", limitBytes: 20 } });
  // Saving a shared drive limit also verifies the drive against a full report.
  full = 0;
  assert.equal((await service.checkQuota(ctx, { ...input, deltaBytes: 1 })).exceededScope, "user");
  assert.equal((await service.checkQuota(ctx, { ...input, deltaBytes: 1, driveId: "team" })).exceededScope, "drive");
  assert.equal(full, 2);
  total = undefined;
  assert.equal((await service.checkQuota(ctx, { ...input, driveId: "other" })).exceededScope, "organization");
  assert.equal(full, 3);
  assert.equal((await service.userSummary(ctx, "ada")).usedBytes, 45);
  assert.deepEqual([directory, full], [1, 4]);
});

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

test("enforces org-pool hard ceiling even when user or shared drive crosses warning/critical threshold, validates targets, handles moves and guards non-finite/overflow inputs", async () => {
  const repository = memoryStorageQuotaRepository();
  const members = [
    { userId: "u-ada", name: "Ada Lovelace", email: "ada@example.com", activeLicensed: true },
    { userId: "u-grace", name: "Grace Hopper", email: "grace@example.com", activeLicensed: true },
  ];
  const service = createStorageQuotaService({
    repository,
    members: async () => members,
    now: () => 1_795_178_678_700,
  });

  service.registerContributor({
    app: "drive",
    async measure() {
      return {
        totalBytes: 140 * BYTES_PER_MB,
        byUser: { "u-ada": 70 * BYTES_PER_MB },
        byDrive: {
          "drv-eng": { name: "Engineering", bytes: 70 * BYTES_PER_MB, fileCount: 2, trashedBytes: 0 },
        },
      };
    },
  });

  // Org pool = 2 seats * 75 MB = 150 MB (org used = 140 MB, remaining = 10 MB).
  // User limit = 100 MB (used = 70 MB, warning at 80% = 80 MB).
  // Drive limit = 100 MB (used = 70 MB, warning at 80% = 80 MB).
  await service.setLimits(ctxOf("org-a"), {
    perSeatBytes: 75 * BYTES_PER_MB,
    extraPoolBytes: 0,
    userLimit: { userId: "u-ada", limitBytes: 100 * BYTES_PER_MB },
    driveLimit: { driveId: "drv-eng", limitBytes: 100 * BYTES_PER_MB },
  });

  // 1. User crosses warning (70 + 16 = 86 MB of 100 MB = 86%), while org pool would reach 156 > 150 MB -> MUST BE REFUSED!
  const userCheck = await service.checkQuota(ctxOf("org-a", "u-ada"), {
    userId: "u-ada", app: "drive", deltaBytes: 16 * BYTES_PER_MB, operation: "upload",
  });
  assert.equal(userCheck.allowed, false);
  assert.equal(userCheck.exceededScope, "organization");
  await assert.rejects(
    () => service.assertQuota(ctxOf("org-a", "u-ada"), { userId: "u-ada", app: "drive", deltaBytes: 16 * BYTES_PER_MB, operation: "upload" }),
    (error: unknown) => isWorkspaceError(error) && error.code === "forbidden" && (error.toBody().detail as { scope?: string })?.scope === "organization",
  );

  // 2. Shared drive crosses warning (70 + 16 = 86 MB of 100 MB = 86%), while org pool would reach 156 > 150 MB -> MUST BE REFUSED!
  const driveCheck = await service.checkQuota(ctxOf("org-a", "u-ada"), {
    userId: "u-ada", driveId: "drv-eng", app: "drive", deltaBytes: 16 * BYTES_PER_MB, operation: "upload",
  });
  assert.equal(driveCheck.allowed, false);
  assert.equal(driveCheck.exceededScope, "organization");

  // 3. Same-workspace move (`operation: "move"`) does NOT double-charge org pool, but DOES enforce destination drive/user cap!
  const moveOk = await service.checkQuota(ctxOf("org-a", "u-ada"), {
    userId: "u-ada", driveId: "drv-eng", app: "drive", deltaBytes: 20 * BYTES_PER_MB, operation: "move",
  });
  assert.equal(moveOk.allowed, true);
  assert.equal(moveOk.status, "warning");
  const moveBlocked = await service.checkQuota(ctxOf("org-a", "u-ada"), {
    userId: "u-ada", driveId: "drv-eng", app: "drive", deltaBytes: 35 * BYTES_PER_MB, operation: "move",
  });
  assert.equal(moveBlocked.allowed, false);
  assert.equal(moveBlocked.exceededScope, "drive");

  // 4. Rejects foreign/non-existent userId and driveId with not_found (404), leaving config unchanged, while allowing limitBytes: null cleanup.
  await assert.rejects(
    () => service.setLimits(ctxOf("org-a"), {
      extraPoolBytes: 10 * BYTES_PER_MB,
      userLimit: { userId: "u-outsider", limitBytes: 50 * BYTES_PER_MB },
    }),
    (error: unknown) => isWorkspaceError(error) && error.code === "not_found",
  );
  await assert.rejects(
    () => service.setLimits(ctxOf("org-a"), {
      driveLimit: { driveId: "drv-nonexistent", limitBytes: 50 * BYTES_PER_MB },
    }),
    (error: unknown) => isWorkspaceError(error) && error.code === "not_found",
  );
  assert.equal((await service.getLimits("org-a")).config.extraPoolBytes, 0, "failed validation must not partially save org config");
  // Clearing a stale override with limitBytes: null still succeeds.
  await service.setLimits(ctxOf("org-a"), { userLimit: { userId: "u-departed", limitBytes: null } });
  await service.setLimits(ctxOf("org-a"), { driveLimit: { driveId: "drv-deleted", limitBytes: null } });

  // 5. Rejects NaN / Infinity deltaBytes, trims subjectId on addUsageDelta, and clamps poolTotalBytes safely.
  for (const badDelta of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
    await assert.rejects(
      () => service.checkQuota(ctxOf("org-a", "u-ada"), { userId: "u-ada", app: "drive", deltaBytes: badDelta, operation: "write" }),
      (error: unknown) => isWorkspaceError(error) && error.code === "invalid_input",
    );
    await assert.rejects(
      () => service.assertQuota(ctxOf("org-a", "u-ada"), { userId: "u-ada", app: "drive", deltaBytes: badDelta, operation: "write" }),
      (error: unknown) => isWorkspaceError(error) && error.code === "invalid_input",
    );
  }

  await service.addUsageDelta("org-a", "chat", "user", "  u-grace  ", 1_024, 1);
  await service.addUsageDelta("org-a", "chat", "user", "u-grace", Number.NaN, 1);
  await service.reportUsage("org-a", "mail", "user", "u-grace", Number.POSITIVE_INFINITY, 1);
  const graceSummary = await service.userSummary(ctxOf("org-a", "u-grace"));
  assert.equal(graceSummary.byApp.chat, 1_024);
  assert.equal(graceSummary.byApp.mail, 0);

  // Safe integer clamping when seats * perSeatBytes + extraPoolBytes exceeds Number.MAX_SAFE_INTEGER.
  const manySeats = Array.from({ length: 12 }, (_, idx) => ({
    userId: `u-${idx}`, name: `User ${idx}`, activeLicensed: true,
  }));
  const largeService = createStorageQuotaService({ repository: memoryStorageQuotaRepository(), members: async () => manySeats });
  await largeService.setLimits(ctxOf("org-big"), { perSeatBytes: MAX_STORAGE_BYTES, extraPoolBytes: MAX_STORAGE_BYTES });
  const bigOverview = await largeService.overview(ctxOf("org-big"));
  assert.equal(bigOverview.poolTotalBytes, Number.MAX_SAFE_INTEGER);
  assert.ok(Number.isSafeInteger(bigOverview.poolTotalBytes));
});
