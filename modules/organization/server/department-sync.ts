import { randomUUID } from "node:crypto";
import type { ExecutionContext } from "@open-workspace/core/context";
import type { Member } from "@open-workspace/core/organization";
import { ancestorIdsOf, formatDepartmentPath, isDescendantPath, type Department } from "@open-workspace/core/departments";
import type { AuditRepository } from "@open-workspace/server-core/audit";
import type { DepartmentChatSpaces } from "@open-workspace/server-core/chat-posts";
import type { OrganizationRepository } from "./repository.ts";

/*
 * Automatic department groups (DEP-022, DAT-10) and optional linked department Chat spaces (DEP-023, DAT-11).
 *
 * Each active department maintains two system-managed read-only groups in `workspace_groups`:
 * - `dept-group:<id>:subtree` (`includeDescendants: true`, named "<Name> and below")
 * - `dept-group:<id>:direct` (`includeDescendants: false`, named "<Name> (direct only)")
 *
 * Groups are synchronized atomically inside the same database transaction as department/membership changes.
 * Linked Chat spaces (when enabled and Chat is configured) are synchronized immediately after commit via the
 * `DEPARTMENT_CHAT_SPACES` port in `platform/server-core` (zero direct import of `modules/chat`).
 */

export const departmentSubtreeGroupId = (departmentId: string) => `dept-group:${departmentId}:subtree`;
export const departmentDirectGroupId = (departmentId: string) => `dept-group:${departmentId}:direct`;

export function displayPathsMap(departments: readonly Department[]): Map<string, ReturnType<typeof formatDepartmentPath>> {
  const byId = new Map(departments.map((department) => [department.id, department]));
  const result = new Map<string, ReturnType<typeof formatDepartmentPath>>();
  for (const department of departments) {
    const names = ancestorIdsOf(department.path).map((id) => byId.get(id)?.name ?? id);
    result.set(department.id, formatDepartmentPath(names));
  }
  return result;
}

/**
 * Resolves all active department ids whose automatic group membership or metadata may have changed when any of
 * `touchedDepartmentIds` changed (those departments plus all of their active ancestors).
 */
export function expandAffectedDepartmentIds(
  allDepartments: readonly Department[],
  touchedDepartmentIds: Iterable<string>,
): string[] {
  const byId = new Map(allDepartments.map((department) => [department.id, department]));
  const affected = new Set<string>();
  for (const rawId of touchedDepartmentIds) {
    const dept = byId.get(rawId);
    if (!dept) continue;
    for (const ancestorId of ancestorIdsOf(dept.path)) {
      affected.add(ancestorId);
    }
  }
  return [...affected];
}

export interface SyncedDepartmentGroup {
  groupId: string;
  groupName: string;
  departmentId: string;
  memberCount: number;
  removed?: boolean;
}

/**
 * Records audit entries under `organization.group.department.sync` for automatic department groups updated
 * during a department tree or member department change (BP37; AUD-BP-002).
 */
export async function auditDepartmentGroupSync(
  audit: AuditRepository | undefined,
  context: ExecutionContext,
  synced: readonly SyncedDepartmentGroup[],
  at: number = Date.now(),
): Promise<void> {
  if (!audit || synced.length === 0) return;
  for (const item of synced) {
    await audit.add({
      id: randomUUID(),
      workspace: context.workspace,
      at,
      actor: context.actor,
      channel: context.channel,
      capability: "organization.group.department.sync",
      outcome: "done",
      requestId: context.requestId,
      ...(context.correlationId ? { correlationId: context.correlationId } : {}),
      operation: {
        service: "organization",
        resource: { workspace: context.workspace, type: "organization.group", id: item.groupId },
        groupChange: {
          groupId: item.groupId,
          groupName: item.groupName,
          groupKind: "department",
          action: item.removed ? "delete" : "department_sync",
          memberCount: item.memberCount,
        },
      },
    }).catch(() => undefined);
  }
}

/** The roster changes when someone becomes or stops being a guest, even if their account stays active. */
export function onDepartmentRoster(member: Pick<Member, "state" | "role">) {
  return member.state === "active" && member.role !== "guest";
}

/** Import and group synchronization share the roster of the current membership transaction. */
export async function departmentRoster(store: OrganizationRepository, workspace: string) {
  // The transaction has one connection. Finish each query before starting the next.
  const allDepartments = await store.departments(workspace, { includeArchived: true });
  const allMembers = await store.members(workspace);
  const memberDeptMap = await store.allMemberDepartments(workspace);
  return { allDepartments, allMembers, memberDeptMap };
}

/**
 * Synchronizes automatic system-managed department groups (`includeDescendants: true` and `false`) for the given
 * departments (or all active departments when `departmentIds` is omitted). Must run inside the organization write
 * transaction so Drive/Calendar/Mail authorization sees updated membership atomically.
 */
export async function syncDepartmentGroups(
  store: OrganizationRepository,
  workspace: string,
  departmentIds?: Iterable<string>,
  now: number = Date.now(),
): Promise<SyncedDepartmentGroup[]> {
  const synced: SyncedDepartmentGroup[] = [];
  const { allDepartments, allMembers, memberDeptMap } = await departmentRoster(store, workspace);
  const activeMemberIds = new Set(
    allMembers.filter(onDepartmentRoster).map((member) => member.userId),
  );
  const displayPaths = displayPathsMap(allDepartments);
  const byId = new Map(allDepartments.map((department) => [department.id, department]));

  // Map departmentId -> Set of active direct member userIds (both primary and secondary).
  const directMembers = new Map<string, Set<string>>();
  for (const [userId, assignment] of memberDeptMap) {
    if (!activeMemberIds.has(userId)) continue;
    const assigned = assignment.primaryDepartmentId
      ? [assignment.primaryDepartmentId, ...assignment.secondaryDepartmentIds]
      : assignment.secondaryDepartmentIds;
    for (const deptId of assigned) {
      let bucket = directMembers.get(deptId);
      if (!bucket) {
        bucket = new Set<string>();
        directMembers.set(deptId, bucket);
      }
      bucket.add(userId);
    }
  }

  const targets = departmentIds === undefined
    ? allDepartments
    : expandAffectedDepartmentIds(allDepartments, departmentIds)
      .map((id) => byId.get(id))
      .filter((dept): dept is Department => Boolean(dept));

  for (const dept of targets) {
    const subtreeId = departmentSubtreeGroupId(dept.id);
    const directId = departmentDirectGroupId(dept.id);
    if (dept.state !== "active") {
      await store.removeGroup(workspace, subtreeId);
      await store.removeGroup(workspace, directId);
      synced.push(
        { groupId: subtreeId, groupName: `${dept.name} and below`, departmentId: dept.id, memberCount: 0, removed: true },
        { groupId: directId, groupName: `${dept.name} (direct only)`, departmentId: dept.id, memberCount: 0, removed: true },
      );
      continue;
    }

    const displayPath = displayPaths.get(dept.id) ?? `/${dept.name}`;
    await store.putGroup({
      id: subtreeId,
      email: (await store.group(workspace, subtreeId))?.email,
      workspace,
      name: `${dept.name} and below`,
      description: `Automatic department group for ${displayPath} and sub-departments.`,
      createdAt: dept.createdAt || now,
      kind: "department",
      departmentId: dept.id,
      includeDescendants: true,
    });
    await store.putGroup({
      id: directId,
      workspace,
      name: `${dept.name} (direct only)`,
      description: `Automatic department group for direct members of ${displayPath}.`,
      createdAt: dept.createdAt || now,
      kind: "department",
      departmentId: dept.id,
      includeDescendants: false,
    });

    const directUsers = [...(directMembers.get(dept.id) ?? [])].sort();
    const subtreeUsersSet = new Set<string>(directUsers);
    for (const candidate of allDepartments) {
      if (candidate.state !== "active" || candidate.id === dept.id) continue;
      if (!isDescendantPath(candidate.path, dept.path, true)) continue;
      const bucket = directMembers.get(candidate.id);
      if (bucket) for (const userId of bucket) subtreeUsersSet.add(userId);
    }
    const subtreeUsers = [...subtreeUsersSet].sort();

    await store.setGroupUserMembers(workspace, directId, directUsers);
    await store.setGroupUserMembers(workspace, subtreeId, subtreeUsers);
    synced.push(
      { groupId: subtreeId, groupName: `${dept.name} and below`, departmentId: dept.id, memberCount: subtreeUsers.length },
      { groupId: directId, groupName: `${dept.name} (direct only)`, departmentId: dept.id, memberCount: directUsers.length },
    );
  }
  return synced;
}

/** Resolves active non-guest member user ids of a department (primary and secondary), optionally including descendants. */
export async function activeDepartmentMemberIds(
  store: OrganizationRepository,
  workspace: string,
  departmentId: string,
  includeDescendants: boolean,
): Promise<string[]> {
  const [members, allOrgMembers] = await Promise.all([
    store.departmentMembers(workspace, departmentId, includeDescendants),
    store.members(workspace),
  ]);
  const activeIds = new Set(
    allOrgMembers.filter(onDepartmentRoster).map((member) => member.userId),
  );
  return [...new Set(members.map((entry) => entry.memberId).filter((id) => activeIds.has(id)))].sort();
}

/**
 * Synchronizes any optional department Chat spaces linked to `touchedDepartmentIds` or their ancestor departments.
 * Runs after the organization transaction commits; failures are logged rather than breaking organization writes.
 */
export async function syncLinkedChatSpaces(options: {
  repository: OrganizationRepository;
  chatSpaces?: () => DepartmentChatSpaces | undefined;
  context: ExecutionContext;
  touchedDepartmentIds?: Iterable<string>;
  log?: (error: unknown) => void;
}): Promise<void> {
  const port = options.chatSpaces?.();
  if (!port) return;
  const workspace = options.context.workspace;
  if (!await port.available(workspace).catch(() => false)) return;

  const allDepartments = await options.repository.departments(workspace, { includeArchived: true });
  const linked = allDepartments.filter((dept) => dept.state === "active" && Boolean(dept.chatSpaceId));
  if (!linked.length) return;

  const touched = options.touchedDepartmentIds ? new Set(options.touchedDepartmentIds) : undefined;
  const byId = new Map(allDepartments.map((dept) => [dept.id, dept]));

  const toSync = linked.filter((dept) => {
    if (!touched) return true;
    if (touched.has(dept.id)) return true;
    if (dept.chatSpaceIncludeDescendants === false) return false;
    for (const id of touched) {
      const candidate = byId.get(id);
      if (candidate && isDescendantPath(candidate.path, dept.path)) return true;
    }
    return false;
  });

  for (const dept of toSync) {
    try {
      const includeDescendants = dept.chatSpaceIncludeDescendants !== false;
      // Roster refreshes must not undo the owner's decision to revoke a manager.
      const memberIds = await activeDepartmentMemberIds(options.repository, workspace, dept.id, includeDescendants);
      await port.syncMembers(options.context, {
        spaceId: dept.chatSpaceId!,
        name: dept.name,
        memberIds,
      });
    } catch (error) {
      options.log?.(error);
    }
  }
}
