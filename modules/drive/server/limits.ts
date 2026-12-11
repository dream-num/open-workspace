import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import { isTrashed } from "@open-workspace/core/files";
import { administers } from "@open-workspace/core/organization";
import {
  SHARED_DRIVE_DEFAULT_MAX_DEPTH, SHARED_DRIVE_DEFAULT_MAX_ITEMS, SHARED_DRIVE_DEFAULT_MAX_MEMBERS,
  sharedDrivePolicySchema, sharedDriveStorageStatusSchema,
  type SharedDrivePolicy, type SharedDriveStorageStatus,
} from "@open-workspace/core/drive-ai";
import { formatStorageBytes, storageAlertLevel, storagePercent } from "@open-workspace/core/storage-quota";
import type { Capability } from "@open-workspace/server-core/capabilities";
import { placesOf, type ConfigurationService } from "@open-workspace/server-core/config/service";
import type { Caller } from "@open-workspace/server-core/documents";
import type { RetentionPort } from "@open-workspace/server-core/retention";
import type { StorageQuotaPort } from "@open-workspace/server-core/storage-quota";
import { driveIdOf } from "./access.ts";
import type { FilesRepository, OwnedFile } from "./repository.ts";
import { countedBytes } from "./storage-quota.ts";

/*
 * Shared-drive governance limits, retention checks and quota status (BP32; DRV-BP-005, DRV-BP-006):
 *   - Enforces per-shared-drive hard limits for items (default 400,000), nested folder depth (default 20),
 *     and active members (default 600).
 *   - Enforces organization/department/group policy for moving personal files into shared drives and
 *     creating shared drives.
 *   - Checks active legal holds via RETENTION_PORT before moving items out of a shared drive or
 *     permanently deleting Drive items.
 *   - Exposes `drive.drive.storage.get` and `drive.policy.sharedDrive.get` over HTTP, MCP, CLI and flows.
 */

export interface SharedDriveLimits {
  maxItems: number;
  maxDepth: number;
  maxMembers: number;
}

export function clampLimit(value: unknown, fallback: number, max: number): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 1) return fallback;
  return Math.min(max, Math.floor(value));
}

/** Reads the organization's effective shared-drive hard limits. */
export async function readSharedDriveLimits(
  configuration: Pick<ConfigurationService, "value"> | undefined,
  workspace: string,
): Promise<SharedDriveLimits> {
  if (!configuration) {
    return {
      maxItems: SHARED_DRIVE_DEFAULT_MAX_ITEMS,
      maxDepth: SHARED_DRIVE_DEFAULT_MAX_DEPTH,
      maxMembers: SHARED_DRIVE_DEFAULT_MAX_MEMBERS,
    };
  }
  const at = placesOf(workspace);
  const [items, depth, members] = await Promise.all([
    configuration.value<number>("files.sharedDriveMaxItems", at),
    configuration.value<number>("files.sharedDriveMaxDepth", at),
    configuration.value<number>("files.sharedDriveMaxMembers", at),
  ]);
  return {
    maxItems: clampLimit(items, SHARED_DRIVE_DEFAULT_MAX_ITEMS, SHARED_DRIVE_DEFAULT_MAX_ITEMS),
    maxDepth: clampLimit(depth, SHARED_DRIVE_DEFAULT_MAX_DEPTH, SHARED_DRIVE_DEFAULT_MAX_DEPTH),
    maxMembers: clampLimit(members, SHARED_DRIVE_DEFAULT_MAX_MEMBERS, SHARED_DRIVE_DEFAULT_MAX_MEMBERS),
  };
}

/** Reads the caller's effective shared-drive creation, personal-move and hard-limit policies (org/dept/group). */
export async function readSharedDrivePolicy(
  configuration: Pick<ConfigurationService, "value"> | undefined,
  caller: { workspace: string; user: string },
): Promise<SharedDrivePolicy> {
  const limits = await readSharedDriveLimits(configuration, caller.workspace);
  if (!configuration) {
    return {
      allowSharedDriveCreation: true,
      allowPersonalMoveToSharedDrive: true,
      ...limits,
    };
  }
  const at = placesOf(caller.workspace, caller.user);
  const [allowCreation, allowPersonalMove] = await Promise.all([
    configuration.value<boolean>("files.allowSharedDriveCreation", at),
    configuration.value<boolean>("files.allowPersonalMoveToSharedDrive", at),
  ]);
  return {
    allowSharedDriveCreation: allowCreation !== false,
    allowPersonalMoveToSharedDrive: allowPersonalMove !== false,
    ...limits,
  };
}

/** Folder nesting depth of `id` inside its shared drive (shared drive root = 0, direct child folder = 1, ...). */
export function driveDepthOf(catalog: readonly OwnedFile[], id: string): number {
  const byId = new Map(catalog.map((entry) => [entry.id, entry]));
  let depth = 0;
  const seen = new Set<string>();
  let current: string | null = id;
  while (current && !seen.has(current)) {
    seen.add(current);
    const entry = byId.get(current);
    if (!entry) return 0;
    if (entry.kind === "project") return depth;
    if (entry.kind === "folder") depth += 1;
    current = entry.parentId;
  }
  return 0;
}

/** Returns total non-trashed items in the subtree rooted at `rootId` and the deepest folder level below its parent. */
export function subtreeStats(
  catalog: readonly OwnedFile[],
  rootId: string,
  options: { includeTrashedRoot?: boolean } = {},
): { itemCount: number; folderDepth: number } {
  const byId = new Map(catalog.map((entry) => [entry.id, entry]));
  const children = new Map<string, OwnedFile[]>();
  for (const entry of catalog) {
    if (!entry.parentId) continue;
    const list = children.get(entry.parentId);
    if (list) list.push(entry);
    else children.set(entry.parentId, [entry]);
  }
  const root = byId.get(rootId);
  if (!root) return { itemCount: 0, folderDepth: 0 };
  if (root.trashedAt !== undefined && !options.includeTrashedRoot) {
    return { itemCount: 0, folderDepth: 0 };
  }

  let itemCount = 0;
  let folderDepth = 0;
  const stack: Array<{ entry: OwnedFile; depth: number }> = [{ entry: root, depth: root.kind === "folder" ? 1 : 0 }];
  const visited = new Set<string>();
  while (stack.length > 0) {
    const { entry, depth } = stack.pop()!;
    if (visited.has(entry.id)) continue;
    visited.add(entry.id);
    // Do not count or descend into trashed non-root subtrees so descendants of trashed subfolders are never overcounted.
    if (entry.id !== root.id && entry.trashedAt !== undefined) continue;
    itemCount += 1;
    if (depth > folderDepth) folderDepth = depth;
    for (const child of children.get(entry.id) ?? []) {
      stack.push({ entry: child, depth: child.kind === "folder" ? depth + 1 : depth });
    }
  }
  return { itemCount, folderDepth };
}

/** Counts all items (excluding the root entry itself) and deepest nested folder level inside a shared drive. */
export function sharedDriveStats(catalog: readonly OwnedFile[], driveId: string): { itemCount: number; fileCount: number; currentMaxDepth: number } {
  let itemCount = 0;
  let fileCount = 0;
  let currentMaxDepth = 0;
  for (const entry of catalog) {
    if (entry.id === driveId) continue;
    if (driveIdOf(catalog as OwnedFile[], entry.id) !== driveId) continue;
    if (isTrashed(catalog as OwnedFile[], entry)) continue;
    itemCount += 1;
    if (entry.kind !== "folder" && entry.kind !== "project") fileCount += 1;
    if (entry.kind === "folder") {
      const depth = driveDepthOf(catalog, entry.id);
      if (depth > currentMaxDepth) currentMaxDepth = depth;
    }
  }
  return { itemCount, fileCount, currentMaxDepth };
}

/**
 * Verifies that adding `addedItems` and `addedFolderDepth` under `targetParentId` respects the target
 * shared drive's hard item count and folder nesting depth ceilings. No-op when targeting personal My Drive.
 */
export function assertSharedDrivePlacementLimits(
  catalog: readonly OwnedFile[],
  targetParentId: string | null | undefined,
  added: { items: number; folderDepth: number; sameDrive?: boolean },
  limits: Pick<SharedDriveLimits, "maxItems" | "maxDepth">,
): void {
  if (!targetParentId) return;
  const target = catalog.find((entry) => entry.id === targetParentId);
  if (!target) return;
  const driveId = target.kind === "project" ? target.id : driveIdOf(catalog as OwnedFile[], target.id);
  if (!driveId) return;

  if (!added.sameDrive && added.items > 0) {
    const { itemCount } = sharedDriveStats(catalog, driveId);
    if (itemCount + added.items > limits.maxItems) {
      throw new WorkspaceError(
        "invalid_input",
        `This shared drive has reached its limit of ${limits.maxItems.toLocaleString("en-US")} items. Delete or move unused items before adding more.`,
        {
          detail: {
            reason: "SHARED_DRIVE_ITEM_LIMIT",
            driveId,
            limit: limits.maxItems,
            current: itemCount,
            requested: added.items,
          },
        },
      );
    }
  }

  if (added.folderDepth > 0) {
    const parentDepth = driveDepthOf(catalog, target.id);
    if (parentDepth + added.folderDepth > limits.maxDepth) {
      throw new WorkspaceError(
        "invalid_input",
        `Folders inside a shared drive can be nested at most ${limits.maxDepth} levels deep.`,
        {
          detail: {
            reason: "SHARED_DRIVE_DEPTH_LIMIT",
            driveId,
            limit: limits.maxDepth,
            current: parentDepth,
            requestedDepth: parentDepth + added.folderDepth,
          },
        },
      );
    }
  }
}

/**
 * Checks active legal holds via RETENTION_PORT before removing an item from a shared drive or permanently
 * deleting Drive items. Only blocks on an active legal hold (`blockedBy === "hold"`).
 */
export async function assertNoDriveLegalHold(
  retention: RetentionPort | undefined,
  caller: Caller,
  file: OwnedFile,
  sourceDriveId: string | undefined,
  action: "move_out" | "delete" | "free",
): Promise<void> {
  if (!retention || !caller.context) return;
  const decision = await retention.canDeleteByPolicy(caller.context, {
    app: "drive",
    resourceId: file.id,
    ...(sourceDriveId ? { containerId: sourceDriveId, scope: sourceDriveId } : {}),
    userIds: [file.owner],
    createdAt: file.createdAt,
  });
  if (!decision.allowed && decision.blockedBy === "hold") {
    const refusal = action === "free" ? "This file's space cannot be freed" : `This item cannot be ${action === "move_out" ? "moved out of its shared drive" : "permanently deleted"}`;
    throw new WorkspaceError("forbidden", `${refusal}: ${decision.reason}`, {
      detail: {
        reason: "LEGAL_HOLD",
        ...(decision.holdId ? { holdId: decision.holdId } : {}),
        fileId: file.id,
      },
    });
  }
}

export interface SharedDriveGovernanceOptions {
  repository: FilesRepository;
  configuration?: Pick<ConfigurationService, "value">;
  storageQuota?: StorageQuotaPort;
}

const base = { version: 1, module: "drive", execution: "inline", channels: ["http", "mcp", "cli", "automation"], openWorld: false } as const;
const query = { ...base, kind: "query", effect: "none", idempotent: true, requires: { scopes: ["read"] } } as const;

export function sharedDriveGovernanceCapabilities({ repository, configuration, storageQuota }: SharedDriveGovernanceOptions): Capability[] {
  return [
    {
      definition: {
        ...query,
        id: "drive.drive.storage.get",
        acts: [{ act: "read", resource: "drive.drive", target: "id" }],
        description: "Reads a shared drive's live storage usage, configured byte quota, alert level, item count vs item limit, nesting depth vs depth limit, and active member count vs member limit. Accessible to active members of that shared drive and organization administrators.",
        input: {
          type: "object",
          required: ["id"],
          additionalProperties: false,
          properties: {
            id: { type: "string", minLength: 1, description: "The shared drive id." },
          },
        },
        output: sharedDriveStorageStatusSchema,
      },
      async run(input: { id: string }, context: ExecutionContext): Promise<SharedDriveStorageStatus> {
        const drives = await repository.teamDrives(context.workspace, context.actor.id);
        const drive = drives.find((entry) => entry.id === input.id);
        const isAdmin = administers(context.role);
        const isGuest = context.role === "guest" && context.actor.kind !== "service";
        const memberVisible = Boolean(drive && !drive.removed && drive.role && (!isGuest || drive.settings.allowGuests) && drive.trashedAt === undefined);
        if (!drive || (!memberVisible && !isAdmin)) {
          throw new WorkspaceError("not_found", "The requested item is unavailable.");
        }

        const [catalog, contentSizes, partSizes, members, limits, quotaLimits] = await Promise.all([
          repository.catalog(context.workspace),
          repository.contentSizes(context.workspace),
          repository.partSizes(context.workspace),
          repository.teamDriveMembers(context.workspace, drive.id),
          readSharedDriveLimits(configuration, context.workspace),
          storageQuota ? storageQuota.getLimits(context.workspace) : Promise.resolve(undefined),
        ]);

        let usedBytes = 0;
        let trashedBytes = 0;
        let fileCount = 0;
        for (const entry of catalog) {
          if (entry.id === drive.id || entry.kind === "folder" || entry.kind === "project" || entry.source) continue;
          if (driveIdOf(catalog, entry.id) !== drive.id) continue;
          // As the quota counts the drive: content and the parts files own.
          const bytes = countedBytes(entry, contentSizes, partSizes);
          usedBytes += bytes;
          fileCount += 1;
          if (isTrashed(catalog, entry)) trashedBytes += bytes;
        }

        const { itemCount, currentMaxDepth } = sharedDriveStats(catalog, drive.id);
        const driveLimitRecord = quotaLimits?.driveLimits.find((entry) => entry.driveId === drive.id);
        const limitBytes = driveLimitRecord?.limitBytes ?? null;
        const warningPct = quotaLimits?.config.warningPercent ?? 80;
        const criticalPct = quotaLimits?.config.criticalPercent ?? 90;
        const remainingBytes = limitBytes !== null ? Math.max(0, limitBytes - usedBytes) : null;
        const percentUsed = limitBytes !== null ? storagePercent(usedBytes, limitBytes) : 0;
        const status = limitBytes !== null ? storageAlertLevel(usedBytes, limitBytes, warningPct, criticalPct) : "ok";
        const remediation = limitBytes !== null && status !== "ok"
          ? status === "exceeded"
            ? `This shared drive has reached its ${formatStorageBytes(limitBytes)} quota. Delete unused files or empty Trash in the shared drive, or ask an administrator to raise its limit.`
            : `This shared drive is approaching its ${formatStorageBytes(limitBytes)} quota. Delete unused files or empty Trash to avoid upload interruptions.`
          : undefined;

        return {
          driveId: drive.id,
          name: drive.name,
          usedBytes,
          limitBytes,
          remainingBytes,
          percentUsed,
          status,
          ...(remediation ? { remediation } : {}),
          fileCount,
          trashedBytes,
          itemCount,
          maxItems: limits.maxItems,
          currentMaxDepth,
          maxDepth: limits.maxDepth,
          memberCount: members.length,
          maxMembers: limits.maxMembers,
        };
      },
    } as Capability,
    {
      definition: {
        ...query,
        id: "drive.policy.shareddrive.get",
        acts: [{ act: "reach", resource: "drive.drive" }],
        description: "Reads the caller's effective shared-drive policies in their organization, including department and group exceptions for creating shared drives, moving personal files into shared drives, and shared-drive item, nesting depth and member limits.",
        input: { type: "object", additionalProperties: false, properties: {} },
        output: sharedDrivePolicySchema,
      },
      async run(_input: Record<string, never>, context: ExecutionContext): Promise<SharedDrivePolicy> {
        return readSharedDrivePolicy(configuration, { workspace: context.workspace, user: context.actor.id });
      },
    } as Capability,
  ];
}
