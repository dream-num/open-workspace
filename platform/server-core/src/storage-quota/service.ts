import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import {
  MAX_STORAGE_BYTES, STORAGE_QUOTA_EXCEEDED, defaultStorageQuotaConfig, emptyAppBreakdown, formatStorageBytes,
  storageAlertLevel, storageApps, storageEvents, storagePercent,
  type PersonalStorageSummary, type SetStorageLimitsInput, type StorageAlertLevel, type StorageApp,
  type StorageAppBreakdown, type StorageCleanupItem, type StorageCleanupSummary, type StorageDriveUsage,
  type StorageLimitsView, type StoragePoolOverview, type StorageQuotaCheckInput, type StorageQuotaConfig,
  type StorageQuotaDecision, type StorageQuotaScope, type StorageSubjectKind, type StorageUsageSnapshot,
  type StorageUserUsage,
} from "@open-workspace/core/storage-quota";
import type { Events } from "../events/bus.ts";
import { token } from "../module.ts";
import type { StorageQuotaRepository } from "./repository.ts";

/*
 * Pooled storage and quota service (BP26; STG-001 to STG-005).
 *
 * Modules register their usage contributor on STORAGE_QUOTA_PORT during startup or push usage deltas via
 * `addUsageDelta` / `reportUsage`, keeping every module decoupled (zero module-to-module imports).
 *
 * Accounting model (matches Google Workspace pooled storage):
 *   - Organization pool = max(1, activeLicensedSeats) * perSeatBytes + extraPoolBytes (default 5 TB/seat).
 *   - Personal My Drive files, personal Mail usage, Chat attachments and Meet recordings count toward both
 *     the user's personal quota and the organization pool.
 *   - Shared drive files count toward the shared drive's quota and the organization pool (never double-counted
 *     into individual users' personal quotas).
 *   - Deletions, Trash moves and Trash emptying are ALWAYS permitted (`operation === "delete"` or `deltaBytes <= 0`).
 */

export interface StorageDriveContribution {
  name: string;
  bytes: number;
  fileCount: number;
  trashedBytes: number;
}

export interface StorageCleanupContribution {
  trashedBytes: number;
  trashedCount: number;
  draftsBytes: number;
  draftsCount: number;
  worktreesBytes?: number;
  worktreesCount?: number;
  byUserTrashedBytes?: Record<string, number>;
  largestFiles: StorageCleanupItem[];
}

export interface StorageUsageReport {
  /** Total bytes consumed by this app across the entire organization (personal + shared drives + org-level). */
  totalBytes: number;
  /** Personal usage attributed to each member user id. */
  byUser: Record<string, number>;
  /** Shared drive usage attributed to each shared drive id (provided by Drive). */
  byDrive?: Record<string, StorageDriveContribution>;
  /** Cleanup recommendations (provided by Drive). */
  cleanup?: StorageCleanupContribution;
}

export interface StorageUsageContributor {
  readonly app: StorageApp;
  /** Optional exact total for checks without a scoped limit. Undefined requests the full measurement. */
  pooledBytes?(workspace: string): Promise<number | undefined>;
  measure(workspace: string, snapshots: readonly StorageUsageSnapshot[]): Promise<StorageUsageReport>;
}

export interface StorageMemberInfo {
  userId: string;
  name: string;
  email?: string;
  activeLicensed: boolean;
}

export interface StorageQuotaPort {
  registerContributor(contributor: StorageUsageContributor): void;
  reportUsage(
    workspace: string,
    app: StorageApp,
    subjectKind: StorageSubjectKind,
    subjectId: string,
    bytes: number,
    itemCount?: number,
  ): Promise<void>;
  addUsageDelta(
    workspace: string,
    app: StorageApp,
    subjectKind: StorageSubjectKind,
    subjectId: string,
    deltaBytes: number,
    deltaItems?: number,
  ): Promise<void>;
  getLimits(workspace: string): Promise<StorageLimitsView>;
  setLimits(ctx: ExecutionContext, input: SetStorageLimitsInput): Promise<StorageLimitsView>;
  overview(ctx: ExecutionContext): Promise<StoragePoolOverview>;
  listUsers(ctx: ExecutionContext, options?: { limit?: number; query?: string }): Promise<StorageUserUsage[]>;
  listDrives(ctx: ExecutionContext, options?: { limit?: number; query?: string }): Promise<StorageDriveUsage[]>;
  userSummary(ctx: ExecutionContext, userId?: string): Promise<PersonalStorageSummary>;
  checkQuota(ctx: ExecutionContext, input: StorageQuotaCheckInput): Promise<StorageQuotaDecision>;
  assertQuota(ctx: ExecutionContext, input: StorageQuotaCheckInput): Promise<void>;
}

export const STORAGE_QUOTA_PORT = token<StorageQuotaPort>(
  "workspace.storage-quota",
  "organization pooled storage accounting, quota configuration and enforcement",
);

export interface StorageQuotaServiceOptions {
  repository: StorageQuotaRepository;
  members?: (workspace: string) => Promise<StorageMemberInfo[]>;
  licensedSeats?: (workspace: string) => Promise<number>;
  events?: Events;
  now?: () => number;
}

function validatePositiveBytes(value: number, label: string, allowZero: boolean): number {
  if (typeof value !== "number" || !Number.isFinite(value) || !Number.isInteger(value) || value < (allowZero ? 0 : 1) || value > MAX_STORAGE_BYTES) {
    throw new WorkspaceError("invalid_input", `${label} must be a whole number of bytes between ${allowZero ? 0 : 1} and ${MAX_STORAGE_BYTES}.`);
  }
  return value;
}

/** Computes `licensedSeats * perSeatBytes + extraPoolBytes` using BigInt clamped to Number.MAX_SAFE_INTEGER. */
function computePoolTotalBytes(licensedSeats: number, perSeatBytes: number, extraPoolBytes: number): number {
  const seats = BigInt(Math.max(1, Math.trunc(licensedSeats)));
  const perSeat = BigInt(Math.max(0, Math.trunc(perSeatBytes)));
  const extra = BigInt(Math.max(0, Math.trunc(extraPoolBytes)));
  const total = seats * perSeat + extra;
  const maxSafe = BigInt(Number.MAX_SAFE_INTEGER);
  return total > maxSafe ? Number.MAX_SAFE_INTEGER : Number(total);
}

const alertSeverity: Record<StorageAlertLevel, number> = {
  ok: 0,
  warning: 1,
  critical: 2,
  exceeded: 3,
};

function aggregateFromSnapshots(snapshots: readonly StorageUsageSnapshot[]): StorageUsageReport {
  let totalBytes = 0;
  const byUser: Record<string, number> = {};
  for (const snap of snapshots) {
    const bytes = Math.max(0, snap.bytes);
    totalBytes += bytes;
    if (snap.subjectKind === "user") {
      byUser[snap.subjectId] = (byUser[snap.subjectId] ?? 0) + bytes;
    }
  }
  return { totalBytes, byUser };
}

function remediationFor(scope: StorageQuotaScope, status: StorageAlertLevel, limitBytes: number | null): string | undefined {
  if (status === "ok") return undefined;
  const limitLabel = limitBytes !== null ? formatStorageBytes(limitBytes) : "the storage limit";
  if (scope === "drive") {
    return status === "exceeded"
      ? `This shared drive has reached its ${limitLabel} quota. Delete unused files or empty Trash in the shared drive, or ask an administrator to raise its limit.`
      : `This shared drive is approaching its ${limitLabel} quota. Delete unused files or empty Trash to avoid upload interruptions.`;
  }
  if (scope === "organization") {
    return status === "exceeded"
      ? `Your organization's ${limitLabel} storage pool is full. Delete unused files, empty Trash, or ask an administrator to expand the storage pool.`
      : `Your organization's ${limitLabel} storage pool is nearly full. Delete unused files or ask an administrator to expand the pool.`;
  }
  return status === "exceeded"
    ? `Your storage quota (${limitLabel}) is full. Delete unused files or empty Trash to free space, or contact an administrator to increase your limit.`
    : `You are nearing your storage limit (${limitLabel}). Review large files or empty Trash to free space.`;
}

interface MeasuredWorkspace {
  config: StorageQuotaConfig;
  licensedSeats: number;
  poolTotalBytes: number;
  usedBytes: number;
  byApp: StorageAppBreakdown;
  members: Map<string, StorageMemberInfo>;
  userByApp: Map<string, StorageAppBreakdown>;
  userTrashedBytes: Map<string, number>;
  drives: Map<string, StorageDriveContribution>;
  cleanup: StorageCleanupSummary;
  userLimits: Map<string, { limitBytes: number | null; note?: string }>;
  driveLimits: Map<string, { limitBytes: number | null; note?: string }>;
}

export function createStorageQuotaService(options: StorageQuotaServiceOptions): StorageQuotaPort {
  const { repository, events } = options;
  const now = options.now ?? Date.now;
  const contributors = new Map<StorageApp, StorageUsageContributor[]>();

  async function measureWorkspace(workspace: string, check?: StorageQuotaCheckInput): Promise<MeasuredWorkspace> {
    const countSeats = check && options.licensedSeats;
    const [storedConfig, userLimitList, driveLimitList, allSnapshots, memberList, seats] = await Promise.all([
      repository.getConfig(workspace),
      repository.listUserLimits(workspace),
      repository.listDriveLimits(workspace),
      repository.listUsageSnapshots(workspace),
      !countSeats && options.members ? options.members(workspace).catch(() => []) : Promise.resolve([]),
      countSeats?.(workspace),
    ]);

    const config = storedConfig ?? defaultStorageQuotaConfig(workspace);
    const members = new Map<string, StorageMemberInfo>();
    let activeLicensedCount = 0;
    for (const member of memberList) {
      members.set(member.userId, member);
      if (member.activeLicensed) activeLicensedCount += 1;
    }
    const licensedSeats = Math.max(1, seats ?? activeLicensedCount);
    // An explicit unlimited override takes precedence over a finite default.
    const personal = check && userLimitList.find(row => row.userId === check.userId);
    const poolOnly = check && (check.driveId
      ? !driveLimitList.some(row => row.driveId === check.driveId && row.limitBytes !== null)
      : (personal ? personal.limitBytes : config.defaultUserLimitBytes) === null);
    const poolTotalBytes = computePoolTotalBytes(licensedSeats, config.perSeatBytes, config.extraPoolBytes);

    const snapshotsByApp = new Map<StorageApp, StorageUsageSnapshot[]>();
    for (const app of storageApps) snapshotsByApp.set(app, []);
    for (const snap of allSnapshots) {
      snapshotsByApp.get(snap.app)?.push(snap);
    }

    const byApp = emptyAppBreakdown();
    const userByApp = new Map<string, StorageAppBreakdown>();
    const userTrashedBytes = new Map<string, number>();
    const drives = new Map<string, StorageDriveContribution>();
    let trashedBytes = 0;
    let trashedCount = 0;
    let draftsBytes = 0;
    let draftsCount = 0;
    let worktreesBytes = 0;
    let worktreesCount = 0;
    const largestFiles: StorageCleanupItem[] = [];

    const ensureUser = (userId: string) => {
      let entry = userByApp.get(userId);
      if (!entry) {
        entry = emptyAppBreakdown();
        userByApp.set(userId, entry);
      }
      return entry;
    };

    const reports = await Promise.all(storageApps.map(async (app) => {
      const snaps = snapshotsByApp.get(app) ?? [];
      const appContributors = contributors.get(app);
      if (!appContributors || appContributors.length === 0) {
        return { app, reports: [aggregateFromSnapshots(snaps)] };
      }
      const measuredList = await Promise.all(appContributors.map(async (c): Promise<StorageUsageReport> => {
        if (poolOnly && c.pooledBytes) {
          const totalBytes = await c.pooledBytes(workspace);
          if (totalBytes !== undefined) return { totalBytes, byUser: {} };
        }
        return c.measure(workspace, snaps);
      }));
      return { app, reports: measuredList };
    }));

    for (const { app, reports: appReports } of reports) {
      for (const report of appReports) {
        byApp[app] += Math.max(0, Math.round(report.totalBytes));
        for (const [userId, bytes] of Object.entries(report.byUser)) {
          const clean = Math.max(0, Math.round(bytes));
          ensureUser(userId)[app] += clean;
        }
        if (report.byDrive) {
          for (const [driveId, info] of Object.entries(report.byDrive)) {
            const existing = drives.get(driveId);
            drives.set(driveId, {
              name: existing?.name || info.name,
              bytes: (existing?.bytes ?? 0) + Math.max(0, Math.round(info.bytes)),
              fileCount: (existing?.fileCount ?? 0) + Math.max(0, Math.round(info.fileCount)),
              trashedBytes: (existing?.trashedBytes ?? 0) + Math.max(0, Math.round(info.trashedBytes)),
            });
          }
        }
        if (report.cleanup) {
          trashedBytes += Math.max(0, Math.round(report.cleanup.trashedBytes));
          trashedCount += Math.max(0, Math.round(report.cleanup.trashedCount));
          draftsBytes += Math.max(0, Math.round(report.cleanup.draftsBytes));
          draftsCount += Math.max(0, Math.round(report.cleanup.draftsCount));
          worktreesBytes += Math.max(0, Math.round(report.cleanup.worktreesBytes ?? 0));
          worktreesCount += Math.max(0, Math.round(report.cleanup.worktreesCount ?? 0));
          if (report.cleanup.byUserTrashedBytes) {
            for (const [userId, bytes] of Object.entries(report.cleanup.byUserTrashedBytes)) {
              userTrashedBytes.set(userId, (userTrashedBytes.get(userId) ?? 0) + Math.max(0, Math.round(bytes)));
            }
          }
          for (const item of report.cleanup.largestFiles) {
            const owner = item.ownerId ? members.get(item.ownerId) : undefined;
            largestFiles.push({
              ...item,
              ...(owner && !item.ownerName ? { ownerName: owner.name } : {}),
            });
          }
        }
      }
    }

    const usedBytes = byApp.drive + byApp.mail + byApp.chat + byApp.meet;
    largestFiles.sort((left, right) => right.bytes - left.bytes || left.id.localeCompare(right.id));

    const userLimits = new Map<string, { limitBytes: number | null; note?: string }>();
    for (const entry of userLimitList) {
      userLimits.set(entry.userId, { limitBytes: entry.limitBytes, ...(entry.note ? { note: entry.note } : {}) });
    }
    const driveLimits = new Map<string, { limitBytes: number | null; note?: string }>();
    for (const entry of driveLimitList) {
      driveLimits.set(entry.driveId, { limitBytes: entry.limitBytes, ...(entry.note ? { note: entry.note } : {}) });
    }

    return {
      config,
      licensedSeats,
      poolTotalBytes,
      usedBytes,
      byApp,
      members,
      userByApp,
      userTrashedBytes,
      drives,
      cleanup: {
        totalReclaimableBytes: trashedBytes + draftsBytes + worktreesBytes,
        trashedBytes,
        trashedCount,
        draftsBytes,
        draftsCount,
        ...(worktreesBytes > 0 || worktreesCount > 0 ? { worktreesBytes, worktreesCount } : {}),
        largestFiles: largestFiles.slice(0, 10),
      },
      userLimits,
      driveLimits,
    };
  }

  function buildUserRows(measured: MeasuredWorkspace): StorageUserUsage[] {
    const userIds = new Set<string>([
      ...measured.members.keys(),
      ...measured.userByApp.keys(),
      ...measured.userLimits.keys(),
    ]);
    const rows: StorageUserUsage[] = [];
    for (const userId of userIds) {
      const info = measured.members.get(userId);
      const breakdown = measured.userByApp.get(userId) ?? emptyAppBreakdown();
      const usedBytes = breakdown.drive + breakdown.mail + breakdown.chat + breakdown.meet;
      const override = measured.userLimits.get(userId);
      const hasOverride = override !== undefined;
      const effectiveLimitBytes = hasOverride ? override.limitBytes : measured.config.defaultUserLimitBytes;
      const denominator = effectiveLimitBytes !== null ? effectiveLimitBytes : measured.poolTotalBytes;
      const status = storageAlertLevel(
        usedBytes,
        denominator,
        measured.config.warningPercent,
        measured.config.criticalPercent,
      );
      rows.push({
        userId,
        name: info?.name ?? userId,
        ...(info?.email ? { email: info.email } : {}),
        usedBytes,
        byApp: { ...breakdown },
        effectiveLimitBytes,
        hasOverride,
        ...(hasOverride ? { overrideLimitBytes: override.limitBytes } : {}),
        ...(override?.note ? { overrideNote: override.note } : {}),
        percentUsed: storagePercent(usedBytes, denominator),
        status,
      });
    }
    return rows.sort((left, right) => right.usedBytes - left.usedBytes || left.name.localeCompare(right.name) || left.userId.localeCompare(right.userId));
  }

  function buildDriveRows(measured: MeasuredWorkspace): StorageDriveUsage[] {
    const driveIds = new Set<string>([
      ...measured.drives.keys(),
      ...measured.driveLimits.keys(),
    ]);
    const rows: StorageDriveUsage[] = [];
    for (const driveId of driveIds) {
      const info = measured.drives.get(driveId);
      const limit = measured.driveLimits.get(driveId);
      const usedBytes = info?.bytes ?? 0;
      const limitBytes = limit?.limitBytes ?? null;
      const denominator = limitBytes !== null ? limitBytes : measured.poolTotalBytes;
      const status = storageAlertLevel(
        usedBytes,
        denominator,
        measured.config.warningPercent,
        measured.config.criticalPercent,
      );
      rows.push({
        driveId,
        name: info?.name ?? driveId,
        usedBytes,
        fileCount: info?.fileCount ?? 0,
        trashedBytes: info?.trashedBytes ?? 0,
        limitBytes,
        ...(limit?.note ? { note: limit.note } : {}),
        percentUsed: storagePercent(usedBytes, denominator),
        status,
      });
    }
    return rows.sort((left, right) => right.usedBytes - left.usedBytes || left.name.localeCompare(right.name) || left.driveId.localeCompare(right.driveId));
  }

  async function publishThreshold(
    ctx: ExecutionContext,
    scope: StorageQuotaScope,
    targetId: string,
    level: "warning" | "critical" | "exceeded",
    usedBytes: number,
    limitBytes: number,
  ): Promise<void> {
    if (!events) return;
    await events.publish(ctx, storageEvents.thresholdReached.type, {
      scope,
      targetId,
      level,
      usedBytes,
      limitBytes,
      percentUsed: storagePercent(usedBytes, limitBytes),
    }, { subject: targetId });
  }

  async function evaluateQuota(
    measured: MeasuredWorkspace,
    input: StorageQuotaCheckInput,
  ): Promise<{ decision: StorageQuotaDecision; crossed?: { scope: StorageQuotaScope; targetId: string; level: "warning" | "critical" | "exceeded"; usedBytes: number; limitBytes: number } }> {
    if (typeof input.deltaBytes !== "number" || !Number.isFinite(input.deltaBytes)) {
      throw new WorkspaceError("invalid_input", "deltaBytes must be a finite number.");
    }
    const { config, poolTotalBytes, usedBytes: orgUsed } = measured;
    const requested = Math.max(0, Math.round(input.deltaBytes));

    // Deletions and zero/negative deltas are ALWAYS permitted so users can free space.
    if (input.operation === "delete" || input.deltaBytes <= 0) {
      return {
        decision: {
          allowed: true,
          status: "ok",
          usedBytes: orgUsed,
          limitBytes: poolTotalBytes,
          requestedBytes: 0,
        },
      };
    }

    type CrossedThreshold = { scope: StorageQuotaScope; targetId: string; level: "warning" | "critical" | "exceeded"; usedBytes: number; limitBytes: number };
    let scopeDecision: StorageQuotaDecision | undefined;
    let scopeCrossed: CrossedThreshold | undefined;

    // 1. Check per-shared-drive limit when targeting a shared drive.
    if (input.driveId) {
      const driveUsed = measured.drives.get(input.driveId)?.bytes ?? 0;
      const driveLimit = measured.driveLimits.get(input.driveId)?.limitBytes ?? null;
      if (driveLimit !== null) {
        const projected = driveUsed + requested;
        if (projected > driveLimit) {
          const decision: StorageQuotaDecision = {
            allowed: !config.enforceHardLimit,
            status: "exceeded",
            exceededScope: "drive",
            usedBytes: driveUsed,
            limitBytes: driveLimit,
            requestedBytes: requested,
            remediation: remediationFor("drive", "exceeded", driveLimit),
          };
          return {
            decision,
            crossed: { scope: "drive", targetId: input.driveId, level: "exceeded", usedBytes: projected, limitBytes: driveLimit },
          };
        }
        const beforeLevel = storageAlertLevel(driveUsed, driveLimit, config.warningPercent, config.criticalPercent);
        const afterLevel = storageAlertLevel(projected, driveLimit, config.warningPercent, config.criticalPercent);
        if (afterLevel !== "ok") {
          scopeDecision = {
            allowed: true,
            status: afterLevel,
            usedBytes: driveUsed,
            limitBytes: driveLimit,
            requestedBytes: requested,
            remediation: remediationFor("drive", afterLevel, driveLimit),
          };
          if (afterLevel !== beforeLevel) {
            scopeCrossed = { scope: "drive", targetId: input.driveId, level: afterLevel, usedBytes: projected, limitBytes: driveLimit };
          }
        }
      }
    } else {
      // 2. Check per-user limit for personal storage (My Drive, personal Mail, Chat, Meet).
      const userBreakdown = measured.userByApp.get(input.userId) ?? emptyAppBreakdown();
      const userUsed = userBreakdown.drive + userBreakdown.mail + userBreakdown.chat + userBreakdown.meet;
      const override = measured.userLimits.get(input.userId);
      const effectiveUserLimit = override !== undefined ? override.limitBytes : config.defaultUserLimitBytes;
      if (effectiveUserLimit !== null) {
        const projected = userUsed + requested;
        if (projected > effectiveUserLimit) {
          const decision: StorageQuotaDecision = {
            allowed: !config.enforceHardLimit,
            status: "exceeded",
            exceededScope: "user",
            usedBytes: userUsed,
            limitBytes: effectiveUserLimit,
            requestedBytes: requested,
            remediation: remediationFor("user", "exceeded", effectiveUserLimit),
          };
          return {
            decision,
            crossed: { scope: "user", targetId: input.userId, level: "exceeded", usedBytes: projected, limitBytes: effectiveUserLimit },
          };
        }
        const beforeLevel = storageAlertLevel(userUsed, effectiveUserLimit, config.warningPercent, config.criticalPercent);
        const afterLevel = storageAlertLevel(projected, effectiveUserLimit, config.warningPercent, config.criticalPercent);
        if (afterLevel !== "ok") {
          scopeDecision = {
            allowed: true,
            status: afterLevel,
            usedBytes: userUsed,
            limitBytes: effectiveUserLimit,
            requestedBytes: requested,
            remediation: remediationFor("user", afterLevel, effectiveUserLimit),
          };
          if (afterLevel !== beforeLevel) {
            scopeCrossed = { scope: "user", targetId: input.userId, level: afterLevel, usedBytes: projected, limitBytes: effectiveUserLimit };
          }
        }
      }
    }

    // Same-workspace moves stay inside the organization pool (zero net org delta), so skip step 3.
    if (input.operation === "move") {
      return scopeDecision
        ? { decision: scopeDecision, ...(scopeCrossed ? { crossed: scopeCrossed } : {}) }
        : {
          decision: {
            allowed: true,
            status: "ok",
            usedBytes: orgUsed,
            limitBytes: poolTotalBytes,
            requestedBytes: requested,
          },
        };
    }

    // 3. ALWAYS check organization storage pool ceiling, even if step 1 or 2 crossed a warning/critical threshold.
    const orgProjected = orgUsed + requested;
    if (orgProjected > poolTotalBytes) {
      const decision: StorageQuotaDecision = {
        allowed: !config.enforceHardLimit,
        status: "exceeded",
        exceededScope: "organization",
        usedBytes: orgUsed,
        limitBytes: poolTotalBytes,
        requestedBytes: requested,
        remediation: remediationFor("organization", "exceeded", poolTotalBytes),
      };
      return {
        decision,
        crossed: { scope: "organization", targetId: config.workspace, level: "exceeded", usedBytes: orgProjected, limitBytes: poolTotalBytes },
      };
    }
    const beforeOrg = storageAlertLevel(orgUsed, poolTotalBytes, config.warningPercent, config.criticalPercent);
    const afterOrg = storageAlertLevel(orgProjected, poolTotalBytes, config.warningPercent, config.criticalPercent);
    const orgDecision: StorageQuotaDecision = {
      allowed: true,
      status: afterOrg,
      usedBytes: orgUsed,
      limitBytes: poolTotalBytes,
      requestedBytes: requested,
      ...(afterOrg !== "ok" ? { remediation: remediationFor("organization", afterOrg, poolTotalBytes) } : {}),
    };
    const orgCrossed: CrossedThreshold | undefined = afterOrg !== "ok" && afterOrg !== beforeOrg
      ? { scope: "organization", targetId: config.workspace, level: afterOrg, usedBytes: orgProjected, limitBytes: poolTotalBytes }
      : undefined;

    if (scopeDecision && alertSeverity[scopeDecision.status] >= alertSeverity[orgDecision.status]) {
      return { decision: scopeDecision, ...(scopeCrossed ? { crossed: scopeCrossed } : orgCrossed ? { crossed: orgCrossed } : {}) };
    }
    return {
      decision: orgDecision,
      ...(orgCrossed ? { crossed: orgCrossed } : scopeCrossed ? { crossed: scopeCrossed } : {}),
    };
  }

  return {
    registerContributor(contributor) {
      const list = contributors.get(contributor.app) ?? [];
      list.push(contributor);
      contributors.set(contributor.app, list);
    },

    async reportUsage(workspace, app, subjectKind, subjectId, bytes, itemCount = 0) {
      const target = subjectId.trim();
      if (!target || !Number.isFinite(bytes) || !Number.isFinite(itemCount)) return;
      await repository.putUsageSnapshot({
        workspace,
        app,
        subjectKind,
        subjectId: target,
        bytes: Math.max(0, Math.round(bytes)),
        itemCount: Math.max(0, Math.round(itemCount)),
        updatedAt: now(),
      });
    },

    async addUsageDelta(workspace, app, subjectKind, subjectId, deltaBytes, deltaItems = 0) {
      const target = subjectId.trim();
      if (!target || !Number.isFinite(deltaBytes) || !Number.isFinite(deltaItems)) return;
      const roundedBytes = Math.round(deltaBytes);
      const roundedItems = Math.round(deltaItems);
      if (roundedBytes === 0 && roundedItems === 0) return;
      await repository.addUsageDelta(workspace, app, subjectKind, target, roundedBytes, roundedItems, now());
    },

    async getLimits(workspace) {
      const [storedConfig, userLimits, driveLimits] = await Promise.all([
        repository.getConfig(workspace),
        repository.listUserLimits(workspace),
        repository.listDriveLimits(workspace),
      ]);
      return {
        config: storedConfig ?? defaultStorageQuotaConfig(workspace),
        userLimits,
        driveLimits,
      };
    },

    async setLimits(ctx, input) {
      const workspace = ctx.workspace;
      const existing = await repository.getConfig(workspace) ?? defaultStorageQuotaConfig(workspace);
      const timestamp = now();

      const nextPerSeat = input.perSeatBytes !== undefined
        ? validatePositiveBytes(input.perSeatBytes, "perSeatBytes", false)
        : existing.perSeatBytes;
      const nextExtraPool = input.extraPoolBytes !== undefined
        ? validatePositiveBytes(input.extraPoolBytes, "extraPoolBytes", true)
        : existing.extraPoolBytes;
      const nextDefaultUser = input.defaultUserLimitBytes !== undefined
        ? (input.defaultUserLimitBytes === null ? null : validatePositiveBytes(input.defaultUserLimitBytes, "defaultUserLimitBytes", true))
        : existing.defaultUserLimitBytes;
      const nextWarning = input.warningPercent !== undefined ? input.warningPercent : existing.warningPercent;
      const nextCritical = input.criticalPercent !== undefined ? input.criticalPercent : existing.criticalPercent;
      if (!Number.isInteger(nextWarning) || nextWarning < 1 || nextWarning > 99) {
        throw new WorkspaceError("invalid_input", "warningPercent must be an integer between 1 and 99.");
      }
      if (!Number.isInteger(nextCritical) || nextCritical < 1 || nextCritical > 100) {
        throw new WorkspaceError("invalid_input", "criticalPercent must be an integer between 1 and 100.");
      }
      if (nextWarning > nextCritical) {
        throw new WorkspaceError("invalid_input", "warningPercent cannot exceed criticalPercent.");
      }
      const nextEnforce = input.enforceHardLimit !== undefined ? input.enforceHardLimit : existing.enforceHardLimit;

      const configTouched = input.perSeatBytes !== undefined
        || input.extraPoolBytes !== undefined
        || input.defaultUserLimitBytes !== undefined
        || input.warningPercent !== undefined
        || input.criticalPercent !== undefined
        || input.enforceHardLimit !== undefined;

      // Validate userLimit and driveLimit ownership before mutating any state so a failed check never partially writes.
      let validatedUserLimit: { userId: string; limitBytes: number | null; note?: string } | undefined;
      if (input.userLimit) {
        const userId = input.userLimit.userId.trim();
        if (!userId) throw new WorkspaceError("invalid_input", "userLimit.userId is required.");
        if (input.userLimit.limitBytes === null) {
          validatedUserLimit = { userId, limitBytes: null };
        } else {
          const limitBytes = validatePositiveBytes(input.userLimit.limitBytes, "userLimit.limitBytes", true);
          if (options.members) {
            const memberList = await options.members(workspace);
            if (!memberList.some((member) => member.userId === userId)) {
              throw new WorkspaceError("not_found", `User "${userId}" is not a member of this organization.`);
            }
          }
          const note = input.userLimit.note?.trim() || undefined;
          validatedUserLimit = { userId, limitBytes, ...(note ? { note } : {}) };
        }
      }

      let validatedDriveLimit: { driveId: string; limitBytes: number | null; note?: string } | undefined;
      if (input.driveLimit) {
        const driveId = input.driveLimit.driveId.trim();
        if (!driveId) throw new WorkspaceError("invalid_input", "driveLimit.driveId is required.");
        if (input.driveLimit.limitBytes === null) {
          validatedDriveLimit = { driveId, limitBytes: null };
        } else {
          const limitBytes = validatePositiveBytes(input.driveLimit.limitBytes, "driveLimit.limitBytes", true);
          const driveContributors = contributors.get("drive") ?? [];
          if (driveContributors.length > 0) {
            const driveReports = await Promise.all(driveContributors.map((c) => c.measure(workspace, [])));
            const knownDrive = driveReports.some((r) => Boolean(r.byDrive && driveId in r.byDrive));
            if (!knownDrive) {
              throw new WorkspaceError("not_found", `Shared drive "${driveId}" was not found in this organization.`);
            }
          }
          const note = input.driveLimit.note?.trim() || undefined;
          validatedDriveLimit = { driveId, limitBytes, ...(note ? { note } : {}) };
        }
      }

      let config = existing;
      if (configTouched) {
        config = await repository.saveConfig({
          workspace,
          perSeatBytes: nextPerSeat,
          extraPoolBytes: nextExtraPool,
          defaultUserLimitBytes: nextDefaultUser,
          warningPercent: nextWarning,
          criticalPercent: nextCritical,
          enforceHardLimit: nextEnforce,
          updatedBy: ctx.actor.id,
          updatedAt: timestamp,
        });
        await events?.publish(ctx, storageEvents.limitChanged.type, {
          scope: "organization",
          targetId: workspace,
          limitBytes: config.defaultUserLimitBytes,
          perSeatBytes: config.perSeatBytes,
          extraPoolBytes: config.extraPoolBytes,
          enforceHardLimit: config.enforceHardLimit,
        }, { subject: workspace });
      }

      if (validatedUserLimit) {
        const { userId, limitBytes, note } = validatedUserLimit;
        if (limitBytes === null) {
          await repository.deleteUserLimit(workspace, userId);
        } else {
          await repository.putUserLimit({
            workspace,
            userId,
            limitBytes,
            ...(note ? { note } : {}),
            updatedBy: ctx.actor.id,
            updatedAt: timestamp,
          });
        }
        await events?.publish(ctx, storageEvents.limitChanged.type, {
          scope: "user",
          targetId: userId,
          limitBytes,
          perSeatBytes: config.perSeatBytes,
          extraPoolBytes: config.extraPoolBytes,
          enforceHardLimit: config.enforceHardLimit,
        }, { subject: userId });
      }

      if (validatedDriveLimit) {
        const { driveId, limitBytes, note } = validatedDriveLimit;
        if (limitBytes === null) {
          await repository.deleteDriveLimit(workspace, driveId);
        } else {
          await repository.putDriveLimit({
            workspace,
            driveId,
            limitBytes,
            ...(note ? { note } : {}),
            updatedBy: ctx.actor.id,
            updatedAt: timestamp,
          });
        }
        await events?.publish(ctx, storageEvents.limitChanged.type, {
          scope: "drive",
          targetId: driveId,
          limitBytes,
          perSeatBytes: config.perSeatBytes,
          extraPoolBytes: config.extraPoolBytes,
          enforceHardLimit: config.enforceHardLimit,
        }, { subject: driveId });
      }

      const [userLimits, driveLimits] = await Promise.all([
        repository.listUserLimits(workspace),
        repository.listDriveLimits(workspace),
      ]);
      return { config, userLimits, driveLimits };
    },

    async overview(ctx) {
      const measured = await measureWorkspace(ctx.workspace);
      const remainingBytes = Math.max(0, measured.poolTotalBytes - measured.usedBytes);
      const percentUsed = storagePercent(measured.usedBytes, measured.poolTotalBytes);
      const status = storageAlertLevel(
        measured.usedBytes,
        measured.poolTotalBytes,
        measured.config.warningPercent,
        measured.config.criticalPercent,
      );
      return {
        workspace: ctx.workspace,
        licensedSeats: measured.licensedSeats,
        perSeatBytes: measured.config.perSeatBytes,
        extraPoolBytes: measured.config.extraPoolBytes,
        poolTotalBytes: measured.poolTotalBytes,
        usedBytes: measured.usedBytes,
        remainingBytes,
        percentUsed,
        status,
        byApp: measured.byApp,
        limits: measured.config,
        topUsers: buildUserRows(measured).slice(0, 10),
        topDrives: buildDriveRows(measured).slice(0, 10),
        cleanup: measured.cleanup,
      };
    },

    async listUsers(ctx, filter = {}) {
      const measured = await measureWorkspace(ctx.workspace);
      let rows = buildUserRows(measured);
      const q = filter.query?.trim().toLowerCase();
      if (q) {
        rows = rows.filter((row) =>
          row.name.toLowerCase().includes(q)
          || row.userId.toLowerCase().includes(q)
          || (row.email?.toLowerCase().includes(q) ?? false));
      }
      return rows.slice(0, filter.limit ?? 100);
    },

    async listDrives(ctx, filter = {}) {
      const measured = await measureWorkspace(ctx.workspace);
      let rows = buildDriveRows(measured);
      const q = filter.query?.trim().toLowerCase();
      if (q) {
        rows = rows.filter((row) =>
          row.name.toLowerCase().includes(q)
          || row.driveId.toLowerCase().includes(q));
      }
      return rows.slice(0, filter.limit ?? 100);
    },

    async userSummary(ctx, userId = ctx.actor.id) {
      const measured = await measureWorkspace(ctx.workspace);
      const byApp = measured.userByApp.get(userId) ?? emptyAppBreakdown();
      const usedBytes = byApp.drive + byApp.mail + byApp.chat + byApp.meet;
      const override = measured.userLimits.get(userId);
      const limitBytes = override !== undefined ? override.limitBytes : measured.config.defaultUserLimitBytes;
      const orgRemaining = Math.max(0, measured.poolTotalBytes - measured.usedBytes);
      const effectiveQuotaBytes = limitBytes !== null ? Math.min(limitBytes, measured.poolTotalBytes) : measured.poolTotalBytes;
      const personalRemaining = limitBytes !== null ? Math.max(0, limitBytes - usedBytes) : orgRemaining;
      const remainingBytes = Math.min(personalRemaining, orgRemaining);

      const userStatus = limitBytes !== null
        ? storageAlertLevel(usedBytes, limitBytes, measured.config.warningPercent, measured.config.criticalPercent)
        : "ok";
      const orgStatus = storageAlertLevel(measured.usedBytes, measured.poolTotalBytes, measured.config.warningPercent, measured.config.criticalPercent);

      const severity: Record<StorageAlertLevel, number> = { ok: 0, warning: 1, critical: 2, exceeded: 3 };
      const governingOrg = severity[orgStatus] > severity[userStatus];
      const status = governingOrg ? orgStatus : userStatus;
      const percentUsed = limitBytes !== null
        ? storagePercent(usedBytes, limitBytes)
        : storagePercent(measured.usedBytes, measured.poolTotalBytes);
      const remediation = governingOrg
        ? remediationFor("organization", orgStatus, measured.poolTotalBytes)
        : remediationFor("user", userStatus, limitBytes);

      return {
        userId,
        usedBytes,
        byApp: { ...byApp },
        limitBytes,
        effectiveQuotaBytes,
        remainingBytes,
        percentUsed,
        status,
        enforced: measured.config.enforceHardLimit,
        trashedBytes: measured.userTrashedBytes.get(userId) ?? 0,
        orgPool: {
          totalBytes: measured.poolTotalBytes,
          usedBytes: measured.usedBytes,
          remainingBytes: orgRemaining,
          percentUsed: storagePercent(measured.usedBytes, measured.poolTotalBytes),
          licensedSeats: measured.licensedSeats,
          perSeatBytes: measured.config.perSeatBytes,
          extraPoolBytes: measured.config.extraPoolBytes,
        },
        ...(remediation ? { remediation } : {}),
      };
    },

    async checkQuota(ctx, input) {
      const measured = await measureWorkspace(ctx.workspace, input);
      const { decision } = await evaluateQuota(measured, input);
      return decision;
    },

    async assertQuota(ctx, input) {
      if (typeof input.deltaBytes !== "number" || !Number.isFinite(input.deltaBytes)) {
        throw new WorkspaceError("invalid_input", "deltaBytes must be a finite number.");
      }
      if (input.operation === "delete" || input.deltaBytes <= 0) return;
      const measured = await measureWorkspace(ctx.workspace, input);
      const { decision, crossed } = await evaluateQuota(measured, input);
      if (crossed) {
        await publishThreshold(ctx, crossed.scope, crossed.targetId, crossed.level, crossed.usedBytes, crossed.limitBytes);
      }
      if (!decision.allowed) {
        const scope = decision.exceededScope ?? "user";
        const message = decision.remediation ?? "Storage quota exceeded. Delete unused files or empty Trash to free space.";
        throw new WorkspaceError("forbidden", message, {
          detail: {
            reason: STORAGE_QUOTA_EXCEEDED,
            scope,
            usedBytes: decision.usedBytes,
            limitBytes: decision.limitBytes,
            requestedBytes: decision.requestedBytes,
          },
          hint: decision.remediation,
        });
      }
    },
  };
}
