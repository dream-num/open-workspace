import { administrationLeftOut, type CapabilityDefinition, type JsonSchema } from "./capability.ts";
import type { EventDefinition } from "./event.ts";

/*
 * Organization pooled storage and quota contracts (BP26; STG-001 to STG-005):
 *   - Shared organization storage pool defaulting to 5 TB per active licensed seat, expandable by administrators.
 *   - Cross-app accounting across Drive, Mail, Chat and Meet via STORAGE_QUOTA_PORT without module-to-module imports.
 *   - Organization default per-user limits, per-user overrides, per-shared-drive limits, soft warnings (80%/95%) and
 *     hard enforcement at 100% that ALWAYS allows deletion and Trash emptying so users can free space.
 */

export const BYTES_PER_KB = 1024;
export const BYTES_PER_MB = 1024 * 1024;
export const BYTES_PER_GB = 1024 * 1024 * 1024;
export const BYTES_PER_TB = 1024 * 1024 * 1024 * 1024;

/** Default pooled storage allocation per active licensed seat: 5 TB (Google Workspace Business Plus). */
export const DEFAULT_STORAGE_PER_SEAT_BYTES = 5 * BYTES_PER_TB;
export const DEFAULT_STORAGE_WARNING_PERCENT = 80;
export const DEFAULT_STORAGE_CRITICAL_PERCENT = 95;
/** Maximum safe configurable limit in bytes (1,000 TB, safely within IEEE-754 integer precision). */
export const MAX_STORAGE_BYTES = 1000 * BYTES_PER_TB;

export const ADMIN_STORAGE_RESOURCE = "admin.storage";
export const DRIVE_STORAGE_RESOURCE = "drive.storage";
export const STORAGE_QUOTA_EXCEEDED = "STORAGE_QUOTA_EXCEEDED";

export const storageApps = ["drive", "mail", "chat", "meet"] as const;
export type StorageApp = typeof storageApps[number];

export const storageAlertLevels = ["ok", "warning", "critical", "exceeded"] as const;
export type StorageAlertLevel = typeof storageAlertLevels[number];

export const storageScopes = ["organization", "user", "drive"] as const;
export type StorageQuotaScope = typeof storageScopes[number];

export const storageSubjectKinds = ["user", "drive", "organization"] as const;
export type StorageSubjectKind = typeof storageSubjectKinds[number];

export interface StorageAppBreakdown {
  drive: number;
  mail: number;
  chat: number;
  meet: number;
}

export interface StorageQuotaConfig {
  workspace: string;
  perSeatBytes: number;
  extraPoolBytes: number;
  defaultUserLimitBytes: number | null;
  warningPercent: number;
  criticalPercent: number;
  enforceHardLimit: boolean;
  updatedBy?: string;
  updatedAt?: number;
}

export interface StorageUserLimit {
  workspace: string;
  userId: string;
  limitBytes: number | null;
  note?: string;
  updatedBy: string;
  updatedAt: number;
}

export interface StorageDriveLimit {
  workspace: string;
  driveId: string;
  limitBytes: number | null;
  note?: string;
  updatedBy: string;
  updatedAt: number;
}

export interface StorageLimitsView {
  config: StorageQuotaConfig;
  userLimits: StorageUserLimit[];
  driveLimits: StorageDriveLimit[];
}

export interface StorageUsageSnapshot {
  workspace: string;
  app: StorageApp;
  subjectKind: StorageSubjectKind;
  subjectId: string;
  bytes: number;
  itemCount: number;
  updatedAt: number;
}

export interface StorageUserUsage {
  userId: string;
  name: string;
  email?: string;
  usedBytes: number;
  byApp: StorageAppBreakdown;
  effectiveLimitBytes: number | null;
  hasOverride: boolean;
  overrideLimitBytes?: number | null;
  overrideNote?: string;
  percentUsed: number;
  status: StorageAlertLevel;
}

export interface StorageDriveUsage {
  driveId: string;
  name: string;
  usedBytes: number;
  fileCount: number;
  trashedBytes: number;
  limitBytes: number | null;
  note?: string;
  percentUsed: number;
  status: StorageAlertLevel;
}

export interface StorageCleanupItem {
  kind: "large_file" | "trash" | "drafts_and_versions";
  id: string;
  name: string;
  ownerId?: string;
  ownerName?: string;
  driveId?: string;
  bytes: number;
  recommendation: string;
}

export interface StorageCleanupSummary {
  totalReclaimableBytes: number;
  trashedBytes: number;
  trashedCount: number;
  draftsBytes: number;
  draftsCount: number;
  worktreesBytes?: number;
  worktreesCount?: number;
  largestFiles: StorageCleanupItem[];
}

export interface StoragePoolOverview {
  workspace: string;
  licensedSeats: number;
  perSeatBytes: number;
  extraPoolBytes: number;
  poolTotalBytes: number;
  usedBytes: number;
  remainingBytes: number;
  percentUsed: number;
  status: StorageAlertLevel;
  byApp: StorageAppBreakdown;
  limits: StorageQuotaConfig;
  topUsers: StorageUserUsage[];
  topDrives: StorageDriveUsage[];
  cleanup: StorageCleanupSummary;
}

export interface PersonalStorageSummary {
  userId: string;
  usedBytes: number;
  byApp: StorageAppBreakdown;
  limitBytes: number | null;
  effectiveQuotaBytes: number;
  remainingBytes: number;
  percentUsed: number;
  status: StorageAlertLevel;
  enforced: boolean;
  trashedBytes: number;
  orgPool: {
    totalBytes: number;
    usedBytes: number;
    remainingBytes: number;
    percentUsed: number;
    licensedSeats: number;
    perSeatBytes: number;
    extraPoolBytes: number;
  };
  remediation?: string;
}

export interface StorageQuotaCheckInput {
  userId: string;
  driveId?: string;
  app: StorageApp;
  deltaBytes: number;
  operation?: "write" | "upload" | "copy" | "move" | "delete";
}

export interface StorageQuotaDecision {
  allowed: boolean;
  status: StorageAlertLevel;
  exceededScope?: StorageQuotaScope;
  usedBytes: number;
  limitBytes: number | null;
  requestedBytes: number;
  remediation?: string;
}

export interface SetStorageLimitsInput {
  perSeatBytes?: number;
  extraPoolBytes?: number;
  defaultUserLimitBytes?: number | null;
  warningPercent?: number;
  criticalPercent?: number;
  enforceHardLimit?: boolean;
  userLimit?: { userId: string; limitBytes: number | null; note?: string };
  driveLimit?: { driveId: string; limitBytes: number | null; note?: string };
  expectedWorkspace?: string;
}

/** Computes an alert status from usage and limit using configured warning and critical percentages. */
export function storageAlertLevel(
  usedBytes: number,
  limitBytes: number | null,
  warningPercent = DEFAULT_STORAGE_WARNING_PERCENT,
  criticalPercent = DEFAULT_STORAGE_CRITICAL_PERCENT,
): StorageAlertLevel {
  if (limitBytes === null || limitBytes <= 0) {
    return limitBytes === 0 && usedBytes > 0 ? "exceeded" : "ok";
  }
  if (usedBytes >= limitBytes) return "exceeded";
  const pct = (usedBytes / limitBytes) * 100;
  if (pct >= criticalPercent) return "critical";
  if (pct >= warningPercent) return "warning";
  return "ok";
}

/** Returns percentage used rounded to 1 decimal place, clamped to >= 0. */
export function storagePercent(usedBytes: number, limitBytes: number | null): number {
  if (limitBytes === null || limitBytes <= 0) return usedBytes > 0 && limitBytes === 0 ? 100 : 0;
  return Math.round((Math.max(0, usedBytes) / limitBytes) * 1000) / 10;
}

/** Formats a byte quantity into a concise human-readable storage label (B, KB, MB, GB, TB). */
export function formatStorageBytes(bytes: number): string {
  const safe = Math.max(0, Number.isFinite(bytes) ? bytes : 0);
  if (safe >= BYTES_PER_TB) {
    const tb = safe / BYTES_PER_TB;
    return `${tb >= 10 || Number.isInteger(tb) ? tb.toFixed(0) : tb.toFixed(1)} TB`;
  }
  if (safe >= BYTES_PER_GB) {
    const gb = safe / BYTES_PER_GB;
    return `${gb >= 10 || Number.isInteger(gb) ? gb.toFixed(0) : gb.toFixed(1)} GB`;
  }
  if (safe >= BYTES_PER_MB) {
    const mb = safe / BYTES_PER_MB;
    return `${mb >= 10 || Number.isInteger(mb) ? mb.toFixed(0) : mb.toFixed(1)} MB`;
  }
  if (safe >= BYTES_PER_KB) {
    const kb = safe / BYTES_PER_KB;
    return `${kb >= 10 || Number.isInteger(kb) ? kb.toFixed(0) : kb.toFixed(1)} KB`;
  }
  return `${Math.round(safe)} B`;
}

export function emptyAppBreakdown(): StorageAppBreakdown {
  return { drive: 0, mail: 0, chat: 0, meet: 0 };
}

export function defaultStorageQuotaConfig(workspace: string): StorageQuotaConfig {
  return {
    workspace,
    perSeatBytes: DEFAULT_STORAGE_PER_SEAT_BYTES,
    extraPoolBytes: 0,
    defaultUserLimitBytes: null,
    warningPercent: DEFAULT_STORAGE_WARNING_PERCENT,
    criticalPercent: DEFAULT_STORAGE_CRITICAL_PERCENT,
    enforceHardLimit: true,
  };
}

const adminCommon = {
  version: 1, module: "admin", execution: "inline", openWorld: false, administrative: true,
  channels: ["http", "cli"], leftOut: administrationLeftOut,
} as const;

const appBreakdownSchema: JsonSchema = {
  type: "object", additionalProperties: false, required: ["drive", "mail", "chat", "meet"],
  properties: {
    drive: { type: "number", minimum: 0, description: "Bytes used by Drive files, snapshots, uploads, drafts and Trash." },
    mail: { type: "number", minimum: 0, description: "Bytes used by Mail mailboxes and attachments." },
    chat: { type: "number", minimum: 0, description: "Bytes used by Chat voice messages and attachments." },
    meet: { type: "number", minimum: 0, description: "Bytes used by Meet call recordings." },
  },
};

export const storageQuotaConfigSchema: JsonSchema = {
  type: "object", additionalProperties: false,
  required: ["workspace", "perSeatBytes", "extraPoolBytes", "defaultUserLimitBytes", "warningPercent", "criticalPercent", "enforceHardLimit"],
  properties: {
    workspace: { type: "string", description: "Organization id owning this storage configuration." },
    perSeatBytes: { type: "number", minimum: 0, maximum: MAX_STORAGE_BYTES, description: "Pooled storage bytes allocated per active licensed seat (defaults to 5 TB)." },
    extraPoolBytes: { type: "number", minimum: 0, maximum: MAX_STORAGE_BYTES, description: "Additional administrator-configured pool expansion capacity in bytes." },
    defaultUserLimitBytes: { type: ["number", "null"], minimum: 0, maximum: MAX_STORAGE_BYTES, description: "Organization default per-user storage limit in bytes, or null for unlimited within the pool." },
    warningPercent: { type: "integer", minimum: 1, maximum: 99, description: "Soft warning threshold percentage (default 80)." },
    criticalPercent: { type: "integer", minimum: 1, maximum: 100, description: "Critical warning threshold percentage (default 95)." },
    enforceHardLimit: { type: "boolean", description: "Whether writes and uploads are blocked at 100% usage while deletions stay allowed." },
    updatedBy: { type: "string", description: "User id of the administrator who last changed this configuration." },
    updatedAt: { type: "number", description: "Timestamp in milliseconds of the last configuration change." },
  },
};

export const storageUserLimitSchema: JsonSchema = {
  type: "object", additionalProperties: false,
  required: ["workspace", "userId", "limitBytes", "updatedBy", "updatedAt"],
  properties: {
    workspace: { type: "string", description: "Organization id." },
    userId: { type: "string", description: "Member user id with an explicit quota override." },
    limitBytes: { type: ["number", "null"], minimum: 0, maximum: MAX_STORAGE_BYTES, description: "Per-user limit in bytes, or null when cleared." },
    note: { type: "string", description: "Optional administrator note explaining the override." },
    updatedBy: { type: "string", description: "User id of the administrator who set the override." },
    updatedAt: { type: "number", description: "Timestamp in milliseconds when the override was updated." },
  },
};

export const storageDriveLimitSchema: JsonSchema = {
  type: "object", additionalProperties: false,
  required: ["workspace", "driveId", "limitBytes", "updatedBy", "updatedAt"],
  properties: {
    workspace: { type: "string", description: "Organization id." },
    driveId: { type: "string", description: "Shared drive id with an explicit quota limit." },
    limitBytes: { type: ["number", "null"], minimum: 0, maximum: MAX_STORAGE_BYTES, description: "Shared drive quota limit in bytes, or null when unlimited within the pool." },
    note: { type: "string", description: "Optional administrator note explaining the shared-drive quota." },
    updatedBy: { type: "string", description: "User id of the administrator who set the limit." },
    updatedAt: { type: "number", description: "Timestamp in milliseconds when the limit was updated." },
  },
};

export const storageUserUsageSchema: JsonSchema = {
  type: "object", additionalProperties: false,
  required: ["userId", "name", "usedBytes", "byApp", "effectiveLimitBytes", "hasOverride", "percentUsed", "status"],
  properties: {
    userId: { type: "string", description: "Member user id." },
    name: { type: "string", description: "Display name of the member." },
    email: { type: "string", description: "Member email address when available." },
    usedBytes: { type: "number", minimum: 0, description: "Total personal bytes used across Drive, Mail, Chat and Meet." },
    byApp: appBreakdownSchema,
    effectiveLimitBytes: { type: ["number", "null"], minimum: 0, description: "Effective personal quota in bytes, or null when sharing the organization pool." },
    hasOverride: { type: "boolean", description: "True when an explicit per-user quota override is active." },
    overrideLimitBytes: { type: ["number", "null"], minimum: 0, description: "Explicit per-user limit override in bytes, if configured." },
    overrideNote: { type: "string", description: "Optional administrator note on the per-user override." },
    percentUsed: { type: "number", minimum: 0, description: "Percentage of effective limit or pool used." },
    status: { type: "string", enum: [...storageAlertLevels], description: "Alert status (ok, warning, critical or exceeded)." },
  },
};

export const storageDriveUsageSchema: JsonSchema = {
  type: "object", additionalProperties: false,
  required: ["driveId", "name", "usedBytes", "fileCount", "trashedBytes", "limitBytes", "percentUsed", "status"],
  properties: {
    driveId: { type: "string", description: "Shared drive identifier." },
    name: { type: "string", description: "Shared drive display name." },
    usedBytes: { type: "number", minimum: 0, description: "Total bytes stored in this shared drive, including Trash." },
    fileCount: { type: "integer", minimum: 0, description: "Number of files stored in this shared drive." },
    trashedBytes: { type: "number", minimum: 0, description: "Bytes held in Trash inside this shared drive." },
    limitBytes: { type: ["number", "null"], minimum: 0, description: "Configured shared-drive quota in bytes, or null if unlimited within the pool." },
    note: { type: "string", description: "Optional administrator note on this shared drive's quota." },
    percentUsed: { type: "number", minimum: 0, description: "Percentage of shared-drive limit or pool used." },
    status: { type: "string", enum: [...storageAlertLevels], description: "Alert status (ok, warning, critical or exceeded)." },
  },
};

export const storageCleanupItemSchema: JsonSchema = {
  type: "object", additionalProperties: false,
  required: ["kind", "id", "name", "bytes", "recommendation"],
  properties: {
    kind: { type: "string", enum: ["large_file", "trash", "drafts_and_versions"], description: "Category of cleanup recommendation." },
    id: { type: "string", description: "Identifier of the file or cleanup category." },
    name: { type: "string", description: "Display name of the file or cleanup item." },
    ownerId: { type: "string", description: "Owner user id when applicable." },
    ownerName: { type: "string", description: "Owner display name when available." },
    driveId: { type: "string", description: "Shared drive id when the file belongs to a shared drive." },
    bytes: { type: "number", minimum: 0, description: "Size in bytes of the item or reclaimable bucket." },
    recommendation: { type: "string", description: "Actionable cleanup suggestion for administrators." },
  },
};

export const storageCleanupSummarySchema: JsonSchema = {
  type: "object", additionalProperties: false,
  required: ["totalReclaimableBytes", "trashedBytes", "trashedCount", "draftsBytes", "draftsCount", "largestFiles"],
  properties: {
    totalReclaimableBytes: { type: "number", minimum: 0, description: "Total bytes reclaimable by emptying Trash and clearing old drafts." },
    trashedBytes: { type: "number", minimum: 0, description: "Total bytes currently sitting in Drive Trash." },
    trashedCount: { type: "integer", minimum: 0, description: "Number of files currently in Drive Trash." },
    draftsBytes: { type: "number", minimum: 0, description: "Total bytes held by saved conflict/recovery drafts." },
    draftsCount: { type: "integer", minimum: 0, description: "Number of conflict/recovery drafts stored." },
    worktreesBytes: { type: "number", minimum: 0, description: "Total bytes held by active Office agent worktrees." },
    worktreesCount: { type: "integer", minimum: 0, description: "Number of active Office agent worktrees stored." },
    largestFiles: { type: "array", items: storageCleanupItemSchema, description: "Largest files in the organization ordered by size descending." },
  },
};

export const storagePoolOverviewSchema: JsonSchema = {
  type: "object", additionalProperties: false,
  required: ["workspace", "licensedSeats", "perSeatBytes", "extraPoolBytes", "poolTotalBytes", "usedBytes", "remainingBytes", "percentUsed", "status", "byApp", "limits", "topUsers", "topDrives", "cleanup"],
  properties: {
    workspace: { type: "string", description: "Organization id." },
    licensedSeats: { type: "integer", minimum: 1, description: "Number of active licensed seats contributing to the pool." },
    perSeatBytes: { type: "number", minimum: 0, description: "Pooled storage allocation per licensed seat in bytes." },
    extraPoolBytes: { type: "number", minimum: 0, description: "Administrator-configured pool expansion bytes." },
    poolTotalBytes: { type: "number", minimum: 0, description: "Total organization storage pool capacity in bytes (licensedSeats * perSeatBytes + extraPoolBytes)." },
    usedBytes: { type: "number", minimum: 0, description: "Total bytes currently used across all apps in the organization." },
    remainingBytes: { type: "number", minimum: 0, description: "Remaining available bytes in the organization storage pool." },
    percentUsed: { type: "number", minimum: 0, description: "Percentage of the organization pool used." },
    status: { type: "string", enum: [...storageAlertLevels], description: "Pool alert status (ok, warning, critical or exceeded)." },
    byApp: appBreakdownSchema,
    limits: storageQuotaConfigSchema,
    topUsers: { type: "array", items: storageUserUsageSchema, description: "Top storage-consuming members in the organization." },
    topDrives: { type: "array", items: storageDriveUsageSchema, description: "Top storage-consuming shared drives in the organization." },
    cleanup: storageCleanupSummarySchema,
  },
};

export const storageLimitsViewSchema: JsonSchema = {
  type: "object", additionalProperties: false,
  required: ["config", "userLimits", "driveLimits"],
  properties: {
    config: storageQuotaConfigSchema,
    userLimits: { type: "array", items: storageUserLimitSchema, description: "Explicit per-user quota overrides." },
    driveLimits: { type: "array", items: storageDriveLimitSchema, description: "Explicit per-shared-drive quota limits." },
  },
};

export const personalStorageSummarySchema: JsonSchema = {
  type: "object", additionalProperties: false,
  required: ["userId", "usedBytes", "byApp", "limitBytes", "effectiveQuotaBytes", "remainingBytes", "percentUsed", "status", "enforced", "trashedBytes", "orgPool"],
  properties: {
    userId: { type: "string", description: "Caller's user id." },
    usedBytes: { type: "number", minimum: 0, description: "Total personal bytes used by the caller across Drive, Mail, Chat and Meet." },
    byApp: appBreakdownSchema,
    limitBytes: { type: ["number", "null"], minimum: 0, description: "Effective personal quota limit in bytes, or null when sharing the organization pool." },
    effectiveQuotaBytes: { type: "number", minimum: 0, description: "Concrete effective quota ceiling in bytes (personal limit or organization pool)." },
    remainingBytes: { type: "number", minimum: 0, description: "Remaining bytes available before hitting the effective quota or pool ceiling." },
    percentUsed: { type: "number", minimum: 0, description: "Percentage of effective quota used." },
    status: { type: "string", enum: [...storageAlertLevels], description: "Caller's current storage alert level." },
    enforced: { type: "boolean", description: "Whether hard upload/write refusal at 100% is enabled." },
    trashedBytes: { type: "number", minimum: 0, description: "Bytes in the caller's Drive Trash that can be reclaimed." },
    orgPool: {
      type: "object", additionalProperties: false,
      required: ["totalBytes", "usedBytes", "remainingBytes", "percentUsed", "licensedSeats", "perSeatBytes", "extraPoolBytes"],
      properties: {
        totalBytes: { type: "number", minimum: 0, description: "Organization total storage pool in bytes." },
        usedBytes: { type: "number", minimum: 0, description: "Organization total bytes used across all apps." },
        remainingBytes: { type: "number", minimum: 0, description: "Organization remaining storage pool in bytes." },
        percentUsed: { type: "number", minimum: 0, description: "Percentage of the organization pool currently used." },
        licensedSeats: { type: "integer", minimum: 1, description: "Number of active licensed seats." },
        perSeatBytes: { type: "number", minimum: 0, description: "Per-seat storage allocation in bytes." },
        extraPoolBytes: { type: "number", minimum: 0, description: "Administrator-configured expansion bytes." },
      },
    },
    remediation: { type: "string", description: "Guidance for freeing space when approaching or exceeding quota." },
  },
};

export const adminStorageCapabilities = {
  overview: {
    ...adminCommon, id: "admin.storage.overview", kind: "query", effect: "none", idempotent: true, requires: { scopes: ["read"] },
    acts: [{ act: "read", resource: ADMIN_STORAGE_RESOURCE }],
    description: "Returns the organization's pooled storage overview: total pool capacity (active licensed seats times per-seat allocation plus expansion), used and remaining bytes, breakdown across Drive, Mail, Chat and Meet, top users, top shared drives, configured limits and cleanup recommendations. For organization administrators.",
    input: { type: "object", additionalProperties: false, properties: {} },
    output: storagePoolOverviewSchema,
  },
  limitsGet: {
    ...adminCommon, id: "admin.storage.limits.get", kind: "query", effect: "none", idempotent: true, requires: { scopes: ["read"] },
    acts: [{ act: "read", resource: ADMIN_STORAGE_RESOURCE }],
    description: "Reads the organization's pooled storage configuration (per-seat bytes, expansion bytes, default per-user limit, warning/critical percentages and hard enforcement flag) along with all per-user and per-shared-drive quota overrides. For organization administrators.",
    input: { type: "object", additionalProperties: false, properties: {} },
    output: storageLimitsViewSchema,
  },
  limitsSet: {
    ...adminCommon, id: "admin.storage.limits.set", kind: "command", effect: "write", idempotent: true, audited: true, requires: { scopes: ["write"] },
    acts: [{ act: "set_policy", resource: ADMIN_STORAGE_RESOURCE }],
    description: "Updates the organization's pooled storage configuration (per-seat allocation, extra pool expansion capacity, default per-user quota, warning/critical thresholds, hard enforcement) and/or sets or clears a per-user or per-shared-drive storage quota override. Publishes admin.storage.limit.changed. For organization administrators.",
    input: {
      type: "object", additionalProperties: false,
      properties: {
        perSeatBytes: { type: "number", minimum: 1, maximum: MAX_STORAGE_BYTES, description: "Pooled storage allocation per active licensed seat in bytes (defaults to 5 TB)." },
        extraPoolBytes: { type: "number", minimum: 0, maximum: MAX_STORAGE_BYTES, description: "Additional administrator-configured pool expansion bytes added to the organization pool." },
        defaultUserLimitBytes: { type: ["number", "null"], minimum: 0, maximum: MAX_STORAGE_BYTES, description: "Default per-user storage limit in bytes, or null to allow users to draw directly from the organization pool." },
        warningPercent: { type: "integer", minimum: 1, maximum: 99, description: "Soft warning threshold percentage (1 to 99, must be less than or equal to criticalPercent)." },
        criticalPercent: { type: "integer", minimum: 1, maximum: 100, description: "Critical warning threshold percentage (1 to 100)." },
        enforceHardLimit: { type: "boolean", description: "Whether to refuse new uploads and file writes at 100% usage while always permitting deletions." },
        userLimit: {
          type: "object", additionalProperties: false, required: ["userId", "limitBytes"],
          description: "Optional per-user quota override to set or clear (pass limitBytes: null to remove the override).",
          properties: {
            userId: { type: "string", minLength: 1, maxLength: 128, description: "Target member user id." },
            limitBytes: { type: ["number", "null"], minimum: 0, maximum: MAX_STORAGE_BYTES, description: "Per-user limit in bytes, or null to remove the override." },
            note: { type: "string", maxLength: 240, description: "Optional note explaining the per-user quota override." },
          },
        },
        driveLimit: {
          type: "object", additionalProperties: false, required: ["driveId", "limitBytes"],
          description: "Optional per-shared-drive quota limit to set or clear (pass limitBytes: null to remove the limit).",
          properties: {
            driveId: { type: "string", minLength: 1, maxLength: 128, description: "Target shared drive id." },
            limitBytes: { type: ["number", "null"], minimum: 0, maximum: MAX_STORAGE_BYTES, description: "Shared drive quota in bytes, or null to remove the limit." },
            note: { type: "string", maxLength: 240, description: "Optional note explaining the shared drive quota." },
          },
        },
        expectedWorkspace: { type: "string", minLength: 1, maxLength: 128, description: "The organization shown when the page was loaded." },
      },
    },
    output: storageLimitsViewSchema,
  },
  usersList: {
    ...adminCommon, id: "admin.storage.users.list", kind: "query", effect: "none", idempotent: true, requires: { scopes: ["read"] },
    acts: [{ act: "read", resource: ADMIN_STORAGE_RESOURCE }],
    description: "Lists members in the organization with their pooled storage consumption broken down by Drive, Mail, Chat and Meet, their effective quota limit, override status and alert state, ordered by highest usage first. For organization administrators.",
    input: {
      type: "object", additionalProperties: false,
      properties: {
        limit: { type: "integer", minimum: 1, maximum: 500, description: "Maximum number of users to return (defaults to 100)." },
        query: { type: "string", maxLength: 120, description: "Optional filter matching member name, email or user id." },
      },
    },
    output: { type: "array", items: storageUserUsageSchema },
  },
  drivesList: {
    ...adminCommon, id: "admin.storage.drives.list", kind: "query", effect: "none", idempotent: true, requires: { scopes: ["read"] },
    acts: [{ act: "read", resource: ADMIN_STORAGE_RESOURCE }],
    description: "Lists shared drives in the organization with their total storage usage, file count, Trash bytes, configured quota limit and alert state, ordered by highest usage first. For organization administrators.",
    input: {
      type: "object", additionalProperties: false,
      properties: {
        limit: { type: "integer", minimum: 1, maximum: 500, description: "Maximum number of shared drives to return (defaults to 100)." },
        query: { type: "string", maxLength: 120, description: "Optional filter matching shared drive name or id." },
      },
    },
    output: { type: "array", items: storageDriveUsageSchema },
  },
} satisfies Record<string, CapabilityDefinition>;

export const driveStorageSummaryCapability: CapabilityDefinition = {
  version: 1,
  module: "drive",
  id: "drive.storage.summary",
  kind: "query",
  effect: "none",
  idempotent: true,
  openWorld: false,
  execution: "inline",
  channels: ["http", "mcp", "cli", "automation"],
  requires: { scopes: ["read"] },
  acts: [{ act: "read", resource: DRIVE_STORAGE_RESOURCE }],
  description: "Returns the caller's personal storage usage broken down by Drive, Mail, Chat and Meet, their effective personal quota or shared organization storage pool capacity, Trash reclaimable bytes, warning or exceeded state and remediation guidance.",
  input: { type: "object", additionalProperties: false, properties: {} },
  output: personalStorageSummarySchema,
};

export const storageEvents = {
  limitChanged: {
    type: "admin.storage.limit.changed", version: 1, resource: ADMIN_STORAGE_RESOURCE,
    description: "An administrator updated the organization's pooled storage capacity, default quota, thresholds or a per-user/per-shared-drive limit.",
    data: {
      type: "object", additionalProperties: false, required: ["scope", "targetId", "perSeatBytes", "extraPoolBytes", "enforceHardLimit"],
      properties: {
        scope: { type: "string", enum: [...storageScopes], description: "Which storage scope changed: organization, user or drive." },
        targetId: { type: "string", description: "Workspace id, user id or shared drive id whose quota changed." },
        limitBytes: { type: ["number", "null"], description: "New limit in bytes when a user, drive or default user limit changed." },
        perSeatBytes: { type: "number", minimum: 0, description: "Current per-seat allocation in bytes." },
        extraPoolBytes: { type: "number", minimum: 0, description: "Current pool expansion capacity in bytes." },
        enforceHardLimit: { type: "boolean", description: "Whether hard quota enforcement at 100% is active." },
      },
    },
  },
  thresholdReached: {
    type: "admin.storage.threshold.reached", version: 1, resource: ADMIN_STORAGE_RESOURCE,
    description: "An organization pool, member or shared drive reached a storage warning, critical or exceeded threshold.",
    data: {
      type: "object", additionalProperties: false, required: ["scope", "targetId", "level", "usedBytes", "limitBytes", "percentUsed"],
      properties: {
        scope: { type: "string", enum: [...storageScopes], description: "Scope that crossed a threshold: organization, user or drive." },
        targetId: { type: "string", description: "Workspace id, user id or shared drive id." },
        level: { type: "string", enum: ["warning", "critical", "exceeded"], description: "Threshold level reached." },
        usedBytes: { type: "number", minimum: 0, description: "Current or projected bytes used." },
        limitBytes: { type: "number", minimum: 0, description: "Configured limit in bytes." },
        percentUsed: { type: "number", minimum: 0, description: "Percentage of limit used." },
      },
    },
  },
} satisfies Record<string, EventDefinition>;
