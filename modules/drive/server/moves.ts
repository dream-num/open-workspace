import type { Action } from "@open-workspace/core/access";
import { CatalogError, planUpdate, type FilePatch, type WorkspaceFile } from "@open-workspace/core/files";
import { WorkspaceError } from "@open-workspace/core/errors";
import type { Caller } from "@open-workspace/server-core/documents";
import { driveIdOf, type FilesAccess } from "./access.ts";
import { assertSharedDrivePlacementLimits, subtreeStats, type SharedDriveLimits } from "./limits.ts";
import type { FilesRepository, OwnedFile, StoredTeamDrive } from "./repository.ts";
import { countedBytes, type DriveQuotaCheck } from "./storage-quota.ts";

export interface MovePolicyOptions {
  /** Enforces destination shared-drive or personal storage quota when moving across quota boundaries (BP26). */
  checkQuota?: DriveQuotaCheck;
  /** Checks whether the caller's org/dept/group policy permits moving personal files into a shared drive (BP32). */
  allowPersonalToSharedDrive?: (caller: Caller) => Promise<boolean>;
  /** Checks active legal holds via RETENTION_PORT before moving an item out of a shared drive (BP32). */
  checkRetention?: (caller: Caller, file: OwnedFile, sourceDriveId: string | undefined) => Promise<void>;
  /** Reads the organization's shared-drive item and folder-depth limits (BP32). */
  readLimits?: (workspace: string) => Promise<Pick<SharedDriveLimits, "maxItems" | "maxDepth">>;
}

export function planChange(catalog: OwnedFile[], id: string, patch: FilePatch, now: number): WorkspaceFile {
  const entry = planUpdate(catalog, id, patch, now);
  // The catalog has already checked an explicit destination. Keep it if restoring and moving together.
  if (patch.parentId !== undefined) return { ...entry, parentId: patch.parentId };
  if (!("trashedAt" in patch) || patch.trashedAt || entry.parentId !== null) return entry;
  const previous = catalog.find((file) => file.id === id)!;
  if (!previous.parentId) return entry;
  const sourceDrive = driveIdOf(catalog, id);
  if (!sourceDrive) return entry;
  // Restoring from a trashed folder must not accidentally take the file out of its Drive.
  if (catalog.find((file) => file.id === sourceDrive)?.trashedAt) throw new CatalogError("Restore the shared drive first.");
  return { ...entry, parentId: sourceDrive, modifiedAt: now };
}

function pathOf(catalog: OwnedFile[], ids: (string | null)[]) {
  const byId = new Map(catalog.map((file) => [file.id, file]));
  const found = new Map<string, OwnedFile>();
  for (let id of ids) {
    while (id && !found.has(id)) {
      const file = byId.get(id);
      if (!file) break;
      found.set(id, file);
      id = file.parentId;
    }
  }
  return [...found.values()].map(({ id, parentId, kind, owner, trashedAt }) => [id, parentId, kind, owner, trashedAt]);
}

function descendants(catalog: OwnedFile[], id: string) {
  const children = new Map<string, string[]>();
  for (const file of catalog) {
    if (!file.parentId) continue;
    const siblings = children.get(file.parentId);
    if (siblings) siblings.push(file.id);
    else children.set(file.parentId, [file.id]);
  }
  const ids = new Set([id]);
  for (const parent of ids) for (const child of children.get(parent) ?? []) ids.add(child);
  return ids;
}

/** Check the planned placement, then recheck permissions and placement in the write transaction. */
export async function prepareMove(repository: FilesRepository, access: FilesAccess, caller: Caller, id: string, patch: FilePatch,
  /** Run in the write transaction after the checks, with the store and where the file goes: a confirmed move's hold. */
  hold?: (store: FilesRepository, parentId: string | null) => Promise<void>,
  /** Quota, retention, personal-move policy and shared-drive limit checks (BP26, BP32). */
  options?: DriveQuotaCheck | MovePolicyOptions) {
  const policy: MovePolicyOptions = typeof options === "function" ? { checkQuota: options } : (options ?? {});
  const { checkQuota, allowPersonalToSharedDrive, checkRetention, readLimits } = policy;
  const { workspace, user } = caller;
  const catalog = await repository.catalog(workspace);
  const previous = catalog.find((file) => file.id === id);
  if (!previous) throw new WorkspaceError("not_found", "There is no such file.");
  if ("parentId" in patch) {
    // For a project root, the catalog either keeps it at the top level or rejects nesting it.
    const projectRoot = previous.kind === "project" && previous.parentId === null;
    await access.check(caller, id, projectRoot ? "edit" : "move");
    if (patch.parentId && !projectRoot) await access.check(caller, patch.parentId, "create_child");
  }
  const entry = planChange(catalog, id, patch, Date.now());
  if (entry.parentId === previous.parentId) return;
  const source = driveIdOf(catalog, id);
  const target = entry.parentId ? driveIdOf(catalog, entry.parentId) : undefined;
  const roots = new Set([source, target]);
  const teamState = (drives: StoredTeamDrive[]) => drives.filter((drive) => roots.has(drive.id))
    .map(({ id, role, removed, settingsVersion }) => [id, role, removed, settingsVersion]);
  const drives = source || target ? await repository.teamDrives(workspace, user) : [];
  if (source && source !== target) {
    const role = drives.find((drive) => drive.id === source)?.role;
    if (role !== "manager" && role !== "contentManager") {
      throw new WorkspaceError("forbidden", "Only a manager or content manager can move files out of a shared drive.");
    }
    // Check active legal holds before removing any item from its shared drive (BP32).
    if (checkRetention) {
      const subtreeIds = descendants(catalog, id);
      for (const file of catalog) {
        if (!subtreeIds.has(file.id)) continue;
        await checkRetention(caller, file, source);
      }
    }
  }
  if (!source && target) {
    // Enforce org/department/group policy for moving personal My Drive files into a shared drive (BP32).
    if (allowPersonalToSharedDrive && !await allowPersonalToSharedDrive(caller)) {
      throw new WorkspaceError("forbidden", "Your organization does not allow moving personal files into a shared drive.", {
        detail: { reason: "personal_move_to_shared_drive_disabled", driveId: target },
      });
    }
  }
  if (target && source !== target && previous.kind === "folder") {
    const targetRole = drives.find((drive) => drive.id === target)?.role;
    if (targetRole !== "manager" && targetRole !== "contentManager") {
      throw new WorkspaceError("forbidden", "Only a manager or content manager of the destination shared drive can move folders into it.");
    }
  }
  if (entry.parentId && entry.parentId !== patch.parentId) await access.check(caller, entry.parentId, "create_child");
  // A move that gives files another owner or another shared drive gives their protected parts to others too, as a copy
  // would: it needs what a copy needs (PP1, the owner's decision 4).
  const owner = entry.parentId ? catalog.find((file) => file.id === entry.parentId)?.owner : user;
  if (source !== target || (!target && owner !== previous.owner)) {
    const moved = descendants(catalog, id);
    for (const file of catalog) if (moved.has(file.id) && file.kind !== "folder" && file.kind !== "upload" && !file.source) await access.partsPassed(caller, file.id);
  }

  // Enforce shared-drive hard item count and folder nesting depth limits (BP32).
  const driveLimits = target && readLimits ? await readLimits(workspace) : undefined;
  if (target && driveLimits) {
    const stats = subtreeStats(catalog, id, { includeTrashedRoot: entry.trashedAt === undefined });
    assertSharedDrivePlacementLimits(
      catalog,
      entry.parentId,
      { items: stats.itemCount, folderDepth: stats.folderDepth, sameDrive: source === target && previous.trashedAt === undefined },
      driveLimits,
    );
  }

  // Crossing a quota boundary (into a shared drive, between shared drives, or out of a shared drive to My Drive)
  // enforces the destination's storage limit without double-charging the organization pool (BP26).
  if (checkQuota && source !== target) {
    // What moves counts where it lands as the usage counts it there: content and the parts files own (OD1).
    const [contentSizes, partSizes] = await Promise.all([repository.contentSizes(workspace), repository.partSizes(workspace)]);
    const subtreeIds = descendants(catalog, id);
    let subtreeBytes = 0;
    for (const file of catalog) {
      if (!subtreeIds.has(file.id)) continue;
      if (file.kind === "folder" || file.kind === "project" || file.source) continue;
      subtreeBytes += countedBytes(file, contentSizes, partSizes);
    }
    if (subtreeBytes > 0) {
      if (target) {
        await checkQuota(caller, { driveId: target }, subtreeBytes, "move");
      } else if (source) {
        const destinationOwner = entry.parentId ? catalog.find((file) => file.id === entry.parentId)?.owner ?? user : user;
        await checkQuota(caller, { owner: destinationOwner }, subtreeBytes, "move");
      }
    }
  }

  const ids = [id, entry.parentId];
  const expectedPath = JSON.stringify(pathOf(catalog, ids));
  const expectedDrives = JSON.stringify(teamState(drives));
  return async (store: FilesRepository, current: OwnedFile[], next: WorkspaceFile, actions: Action[]) => {
    if (next.parentId !== entry.parentId || JSON.stringify(pathOf(current, ids)) !== expectedPath) {
      throw new WorkspaceError("conflict", "Access or the destination changed. Try moving the file again.");
    }
    await access.checkMove(store, caller, id, next.parentId, "parentId" in patch ? [...actions, "move"] : actions, hold && (() => hold(store, next.parentId)));
    const currentDrives = source || target ? await store.teamDrives(workspace, user) : [];
    if (JSON.stringify(teamState(currentDrives)) !== expectedDrives) {
      throw new WorkspaceError("conflict", "Access or the destination changed. Try moving the file again.");
    }
    if (target && driveLimits) {
      const currentEntry = current.find((file) => file.id === id);
      const currentStats = subtreeStats(current, id, { includeTrashedRoot: next.trashedAt === undefined });
      assertSharedDrivePlacementLimits(
        current,
        next.parentId,
        {
          items: currentStats.itemCount,
          folderDepth: currentStats.folderDepth,
          sameDrive: source === target && currentEntry?.trashedAt === undefined,
        },
        driveLimits,
      );
    }
    if (source && !target) {
      const owner = next.parentId ? current.find((file) => file.id === next.parentId)!.owner : user;
      for (const child of descendants(current, id)) await store.setOwner(workspace, child, owner);
    }
  };
}
