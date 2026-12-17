import { randomUUID } from "node:crypto";
import type { ExecutionContext } from "@open-workspace/core/context";
import {
  ancestorIdsOf, DEFAULT_DEPARTMENT_DEPTH_LIMIT, departmentEvents, departmentIdPath, departmentSettingKeys,
  formatDepartmentPath, mapScimDepartmentPath, normalizeDepartmentName, type Department,
} from "@open-workspace/core/departments";
import { WorkspaceError } from "@open-workspace/core/errors";
import { administers, type Member } from "@open-workspace/core/organization";
import type { AdminPrivilegeService } from "@open-workspace/server-core/admin-roles";
import type { DepartmentChatSpaces } from "@open-workspace/server-core/chat-posts";
import type { ConfigurationService } from "@open-workspace/server-core/config/service";
import type { Events } from "@open-workspace/server-core/events";
import type { ScimDirectory, ScimGroupRecord, ScimUserRecord } from "@open-workspace/server-core/scim";
import { transitiveAdminAssignmentsForGroup } from "./admin-scopes.ts";
import { syncDepartmentGroups, syncLinkedChatSpaces } from "./department-sync.ts";
import { syncDynamicGroups, transitiveGroupIdsAffectingLocks } from "./dynamic-groups.ts";
import type { MemberNews } from "./index.ts";
import type { OrganizationRepository } from "./repository.ts";
import { consumesSeat, type SeatManagement } from "./seats.ts";

/*
 * Organization-side implementation of the `SCIM_DIRECTORY` port (BP31).
 * Bridges inbound SCIM 2.0 Users & Groups requests (from `modules/identity`) onto `OrganizationRepository`
 * without direct module-to-module imports, enforcing last-owner/last-admin protection, Google-style department
 * paths, and manager cycle validation.
 */

export function normalizeDepartmentPathInput(raw: string): string[] | undefined {
  const trimmed = raw.trim();
  if (!trimmed || trimmed === "/") return [];
  return mapScimDepartmentPath(trimmed)?.segments;
}

function buildDisplayPathMap(departments: readonly Department[]): Map<string, string> {
  const byId = new Map(departments.map((department) => [department.id, department]));
  const result = new Map<string, string>();
  for (const department of departments) {
    const names = ancestorIdsOf(department.path).map((id) => byId.get(id)?.name ?? id);
    result.set(department.id, formatDepartmentPath(names));
  }
  return result;
}

export async function ensureDepartmentPath(
  store: OrganizationRepository,
  workspace: string,
  segments: readonly string[],
  depthLimit: number,
  now: number,
  createMissing: boolean,
): Promise<{ departmentId: string | null; createdPaths: string[]; createdDepartments: Department[] }> {
  if (segments.length === 0) return { departmentId: null, createdPaths: [], createdDepartments: [] };
  if (segments.length > depthLimit) {
    throw new WorkspaceError("invalid_input", `Department path exceeds the maximum depth of ${depthLimit}.`);
  }
  const existing = await store.departments(workspace, { includeArchived: false });
  let parentId: string | null = null;
  let parentPath: string | null = null;
  const createdPaths: string[] = [];
  const createdDepartments: Department[] = [];
  const prefixNames: string[] = [];

  for (const rawSegment of segments) {
    const name = normalizeDepartmentName(rawSegment);
    if (!name) throw new WorkspaceError("invalid_input", `Invalid department segment "${rawSegment}".`);
    prefixNames.push(name);
    const match = existing.find((dept) => dept.parentId === parentId && dept.name.toLowerCase() === name.toLowerCase());
    if (match) {
      parentId = match.id;
      parentPath = match.path;
      continue;
    }
    if (!createMissing) {
      throw new WorkspaceError("not_found", `Department "${formatDepartmentPath(prefixNames)}" does not exist.`);
    }
    const id = randomUUID();
    const path = departmentIdPath(parentPath, id);
    const siblings = existing.filter((dept) => dept.parentId === parentId);
    const sortOrder = siblings.length;
    const created: Department = {
      id, workspaceId: workspace, parentId, name, sortOrder, path, state: "active", createdAt: now, updatedAt: now, version: 1,
    };
    await store.createDepartment(created);
    existing.push(created);
    createdPaths.push(formatDepartmentPath(prefixNames));
    createdDepartments.push(created);
    parentId = id;
    parentPath = path;
  }
  return { departmentId: parentId, createdPaths, createdDepartments };
}

function toScimUser(member: Member, displayPaths: Map<string, string>): ScimUserRecord {
  return {
    userId: member.userId,
    name: member.name,
    ...(member.email ? { email: member.email } : {}),
    role: member.role,
    state: member.state,
    ...(member.title ? { title: member.title } : {}),
    ...(member.managerId ? { managerId: member.managerId } : {}),
    ...(member.employeeId ? { employeeId: member.employeeId } : {}),
    ...(member.costCenter ? { costCenter: member.costCenter } : {}),
    ...(member.employeeType ? { employeeType: member.employeeType } : {}),
    ...(member.primaryDepartmentId ? {
      primaryDepartmentId: member.primaryDepartmentId,
      primaryDepartmentPath: displayPaths.get(member.primaryDepartmentId),
    } : {}),
    joinedAt: member.joinedAt,
  };
}

async function assertCanDeactivate(store: OrganizationRepository, workspace: string, target: Member) {
  if (target.state !== "active") return;
  if (target.role === "owner" && await store.owners(workspace) <= 1) {
    throw new WorkspaceError("conflict", "Cannot deactivate the last active organization owner.");
  }
  if (administers(target.role)) {
    const activeAdmins = (await store.members(workspace)).filter((member) => member.state === "active" && administers(member.role));
    if (activeAdmins.length <= 1) {
      throw new WorkspaceError("conflict", "Cannot deactivate the last active organization administrator.");
    }
  }
}

export async function checkManagerNoCycle(store: OrganizationRepository, workspace: string, userId: string, managerId: string) {
  if (managerId === userId) throw new WorkspaceError("invalid_input", "A member cannot be their own manager.");
  const members = await store.members(workspace);
  const byId = new Map(members.map((member) => [member.userId, member]));
  const manager = byId.get(managerId);
  if (!manager || manager.state !== "active" || manager.role === "guest") {
    throw new WorkspaceError("invalid_input", "Manager must be an active non-guest member of this organization.");
  }
  let cursor: string | undefined = manager.managerId;
  const visited = new Set<string>([userId, managerId]);
  while (cursor) {
    if (visited.has(cursor)) throw new WorkspaceError("conflict", "Assigning that manager would create a reporting cycle.");
    visited.add(cursor);
    cursor = byId.get(cursor)?.managerId;
  }
}

export function createScimDirectory(options: {
  repository: OrganizationRepository;
  configuration?: ConfigurationService;
  events?: Events;
  memberNews: MemberNews;
  seats?: SeatManagement;
  chatSpaces?: () => DepartmentChatSpaces | undefined;
  adminPrivileges?: AdminPrivilegeService;
  log?: (error: unknown) => void;
}): ScimDirectory {
  const { repository, configuration, events, memberNews, seats, chatSpaces, adminPrivileges, log } = options;

  const depthLimitOf = async (workspace: string) =>
    (await configuration?.value<number>(departmentSettingKeys.depthLimit, { organization: workspace }).catch(() => undefined))
    ?? DEFAULT_DEPARTMENT_DEPTH_LIMIT;

  function assertGroupNotDepartmentManaged(group: { kind?: string }): void {
    if (group.kind === "department") {
      throw new WorkspaceError("forbidden", "Department groups are managed automatically from the department tree and cannot be edited via SCIM.");
    }
  }
  function assertGroupNotDynamicManaged(group: { kind?: string }): void {
    if (group.kind === "dynamic") {
      throw new WorkspaceError("conflict", "Dynamic group membership is computed automatically from its rule and cannot be edited manually via SCIM.");
    }
  }

  async function transitiveGroupExceptions(workspace: string, groupId: string, store: OrganizationRepository): Promise<string[]> {
    if (!configuration) return [];
    const groupIds = await transitiveGroupIdsAffectingLocks(store, workspace, groupId);
    const keys = new Set<string>();
    for (const gid of groupIds) {
      for (const settingKey of await configuration.groupExceptions(workspace, gid)) keys.add(settingKey);
    }
    return [...keys].sort();
  }

  async function assertGroupNotItLocked(workspace: string, groupId: string, store: OrganizationRepository): Promise<void> {
    const locks = await transitiveGroupExceptions(workspace, groupId, store);
    if (locks.length > 0) {
      throw new WorkspaceError("forbidden", `Group membership is locked to IT administrators because it carries policy exceptions (${locks.join(", ")}).`);
    }
    const roleLocks = await transitiveAdminAssignmentsForGroup(store, workspace, groupId);
    if (roleLocks.length > 0) {
      throw new WorkspaceError("forbidden", "Group membership is locked because this group (or an ancestor group) holds administrator role assignments and cannot be modified via SCIM.");
    }
  }

  async function enrichMember(workspace: string, member: Member): Promise<ScimUserRecord> {
    const [depts, memberDepts] = await Promise.all([
      repository.departments(workspace, { includeArchived: false }),
      repository.memberDepartments(workspace, member.userId),
    ]);
    const merged: Member = {
      ...member,
      ...(memberDepts.primaryDepartmentId ? { primaryDepartmentId: memberDepts.primaryDepartmentId } : {}),
      secondaryDepartmentIds: memberDepts.secondaryDepartmentIds,
    };
    return toScimUser(merged, buildDisplayPathMap(depts));
  }

  async function enrichGroup(workspace: string, groupId: string): Promise<ScimGroupRecord | undefined> {
    const group = await repository.group(workspace, groupId);
    if (!group) return undefined;
    const members = await repository.groupMembers(workspace, groupId);
    return {
      id: group.id, name: group.name, ...(group.email ? { email: group.email } : {}),
      ...(group.description ? { description: group.description } : {}),
      ...(group.kind ? { kind: group.kind } : {}),
      createdAt: group.createdAt,
      members: members.map((entry) => ({ id: entry.id, name: entry.name, ...(entry.email ? { email: entry.email } : {}), kind: entry.kind })),
    };
  }

  return {
    async listMembers(workspace) {
      const [members, depts, deptMap] = await Promise.all([
        repository.members(workspace),
        repository.departments(workspace, { includeArchived: false }),
        repository.allMemberDepartments(workspace),
      ]);
      const displayPaths = buildDisplayPathMap(depts);
      return members.map((member) => {
        const assigned = deptMap.get(member.userId);
        return toScimUser({
          ...member,
          ...(assigned?.primaryDepartmentId ? { primaryDepartmentId: assigned.primaryDepartmentId } : {}),
        }, displayPaths);
      });
    },
    async getMember(workspace, userId) {
      const member = await repository.member(workspace, userId);
      return member ? enrichMember(workspace, member) : undefined;
    },
    async findMemberByEmail(workspace, email) {
      const target = email.trim().toLowerCase();
      const member = (await repository.members(workspace)).find((entry) => entry.email?.toLowerCase() === target);
      return member ? enrichMember(workspace, member) : undefined;
    },
    async upsertMember(context, input, now) {
      const depthLimit = await depthLimitOf(context.workspace);
      const outcome = await repository.atomically(async (store) => {
        const current = await store.member(context.workspace, input.userId);
        const nextRole = input.role ?? current?.role ?? "member";
        const nextState = input.state ?? current?.state ?? "active";
        if (current && nextState === "suspended") {
          await assertCanDeactivate(store, context.workspace, current);
        }
        const wasSeat = current ? consumesSeat(current.role, current.state) : false;
        const willBeSeat = consumesSeat(nextRole, nextState);
        if (!wasSeat && willBeSeat && seats) {
          await seats.assertSeatAvailable(store, context.workspace, 1);
        }
        await store.putMember(context.workspace, input.userId, nextRole, nextState, current?.source ?? input.source, current?.joinedAt ?? now);

        const profileUpdate: { title?: string | null; managerId?: string | null; employeeId?: string | null; costCenter?: string | null; employeeType?: string | null } = {};
        if (input.title !== undefined) profileUpdate.title = input.title;
        if (input.employeeId !== undefined) profileUpdate.employeeId = input.employeeId;
        if (input.costCenter !== undefined) profileUpdate.costCenter = input.costCenter;
        if (input.employeeType !== undefined) profileUpdate.employeeType = input.employeeType;
        if (input.managerId !== undefined) {
          if (input.managerId !== null) await checkManagerNoCycle(store, context.workspace, input.userId, input.managerId);
          profileUpdate.managerId = input.managerId;
        }
        if (Object.keys(profileUpdate).length > 0) {
          await store.updateMemberProfile(context.workspace, input.userId, profileUpdate);
        }

        const touchedDeptIds = new Set<string>();
        const existingDepts = await store.memberDepartments(context.workspace, input.userId);
        let nextPrimary = existingDepts.primaryDepartmentId;
        if (input.departmentPath !== undefined) {
          if (input.departmentPath === null || input.departmentPath.trim() === "" || input.departmentPath.trim() === "/") {
            if (existingDepts.primaryDepartmentId) touchedDeptIds.add(existingDepts.primaryDepartmentId);
            nextPrimary = null;
            await store.setMemberDepartments(context.workspace, input.userId, null, existingDepts.secondaryDepartmentIds, now);
          } else {
            const segments = normalizeDepartmentPathInput(input.departmentPath);
            if (!segments) throw new WorkspaceError("invalid_input", `Invalid department path "${input.departmentPath}".`);
            const { departmentId, createdDepartments } = await ensureDepartmentPath(store, context.workspace, segments, depthLimit, now, input.createDepartments !== false);
            for (const created of createdDepartments) {
              touchedDeptIds.add(created.id);
              await events?.publish(context, departmentEvents.created.type, {
                departmentId: created.id, parentId: created.parentId, name: created.name, path: created.path, sortOrder: created.sortOrder, version: created.version,
              }, { subject: created.id });
            }
            if (existingDepts.primaryDepartmentId) touchedDeptIds.add(existingDepts.primaryDepartmentId);
            if (departmentId) touchedDeptIds.add(departmentId);
            nextPrimary = departmentId;
            const secondary = existingDepts.secondaryDepartmentIds.filter((id) => id !== departmentId);
            await store.setMemberDepartments(context.workspace, input.userId, departmentId, secondary, now);
          }
        }
        if (current && nextState !== current.state) {
          if (nextPrimary) touchedDeptIds.add(nextPrimary);
          for (const secId of existingDepts.secondaryDepartmentIds) touchedDeptIds.add(secId);
        }

        if (touchedDeptIds.size > 0) {
          await syncDepartmentGroups(store, context.workspace, touchedDeptIds, now);
        }
        await syncDynamicGroups(store, context.workspace, now);

        let notifyKeys: string[] = [];
        if (existingDepts.primaryDepartmentId !== nextPrimary && configuration) {
          const policyDeptIds = new Set<string>();
          if (existingDepts.primaryDepartmentId) {
            const oldDept = await store.department(context.workspace, existingDepts.primaryDepartmentId);
            if (oldDept) for (const id of ancestorIdsOf(oldDept.path)) policyDeptIds.add(id);
          }
          if (nextPrimary) {
            const newDept = await store.department(context.workspace, nextPrimary);
            if (newDept) for (const id of ancestorIdsOf(newDept.path)) policyDeptIds.add(id);
          }
          notifyKeys = await configuration.departmentSettingKeys(context.workspace, [...policyDeptIds]);
        }

        if (!current) {
          await memberNews(context, "organization.member.joined", { userId: input.userId, role: nextRole, source: input.source });
        } else {
          await memberNews(context, "organization.member.changed", {
            userId: input.userId,
            ...(nextRole !== current.role ? { role: nextRole } : {}),
            ...(nextState !== current.state ? { state: nextState } : {}),
            ...(existingDepts.primaryDepartmentId !== nextPrimary ? { primaryDepartmentId: nextPrimary, previousPrimaryDepartmentId: existingDepts.primaryDepartmentId } : {}),
          });
        }
        return {
          touchedDeptIds: [...touchedDeptIds],
          notifyKeys,
          standingChanged: !current || nextRole !== current.role || nextState !== current.state,
        };
      });
      if (outcome.standingChanged) adminPrivileges?.invalidate(context.workspace);
      if (outcome.notifyKeys.length) configuration?.notifyChanged(context.workspace, outcome.notifyKeys);
      if (outcome.touchedDeptIds.length) {
        await syncLinkedChatSpaces({ repository, chatSpaces, context, touchedDepartmentIds: outcome.touchedDeptIds, log });
      }
      return (await this.getMember(context.workspace, input.userId))!;
    },
    async deactivateMember(context, userId, now) {
      const touchedDeptIds = await repository.atomically(async (store) => {
        const current = await store.member(context.workspace, userId);
        if (!current) throw new WorkspaceError("not_found", "User not found in this organization.");
        await assertCanDeactivate(store, context.workspace, current);
        const touched = new Set<string>();
        if (current.state !== "suspended") {
          const memberDepts = await store.memberDepartments(context.workspace, userId);
          if (memberDepts.primaryDepartmentId) touched.add(memberDepts.primaryDepartmentId);
          for (const secId of memberDepts.secondaryDepartmentIds) touched.add(secId);
          await store.putMember(context.workspace, userId, current.role, "suspended", current.source, current.joinedAt);
          if (touched.size > 0) {
            await syncDepartmentGroups(store, context.workspace, touched, now);
          }
          await syncDynamicGroups(store, context.workspace, now);
          await memberNews(context, "organization.member.changed", { userId, state: "suspended" });
        }
        return [...touched];
      });
      if (touchedDeptIds.length) {
        await syncLinkedChatSpaces({ repository, chatSpaces, context, touchedDepartmentIds: touchedDeptIds, log });
      }
      adminPrivileges?.invalidate(context.workspace);
      return (await this.getMember(context.workspace, userId))!;
    },
    async listGroups(workspace) {
      const groups = await repository.groups(workspace);
      const result: ScimGroupRecord[] = [];
      for (const group of groups) {
        const enriched = await enrichGroup(workspace, group.id);
        if (enriched) result.push(enriched);
      }
      return result;
    },
    getGroup: (workspace, groupId) => enrichGroup(workspace, groupId),
    async findGroupByName(workspace, name) {
      const target = name.trim().toLowerCase();
      const found = (await repository.groups(workspace)).find((group) => group.name.toLowerCase() === target);
      return found ? enrichGroup(workspace, found.id) : undefined;
    },
    async createGroup(workspace, input, now) {
      const id = randomUUID();
      await repository.atomically(async (store) => {
        await store.putGroup({ id, workspace, name: input.name.trim(), ...(input.description ? { description: input.description } : {}), createdAt: now });
        for (const memberId of new Set(input.memberIds ?? [])) {
          if (!await store.member(workspace, memberId)) {
            throw new WorkspaceError("invalid_input", `User "${memberId}" is not a member of this organization.`);
          }
          await store.addGroupMember(workspace, id, "user", memberId);
        }
        await syncDynamicGroups(store, workspace, now);
      });
      return (await enrichGroup(workspace, id))!;
    },
    async updateGroup(workspace, groupId, input) {
      await repository.atomically(async (store) => {
        const existing = await store.group(workspace, groupId);
        if (!existing) throw new WorkspaceError("not_found", "Group not found in this organization.");
        assertGroupNotDepartmentManaged(existing);
        assertGroupNotDynamicManaged(existing);
        if (input.memberIds !== undefined) {
          await assertGroupNotItLocked(workspace, groupId, store);
        }
        await store.putGroup({
          id: existing.id,
          workspace,
          policyOnly: existing.policyOnly,
          name: input.name?.trim() || existing.name,
          ...(existing.email ? { email: existing.email } : {}),
          ...(input.description !== undefined ? { description: input.description } : existing.description ? { description: existing.description } : {}),
          createdAt: existing.createdAt,
          ...(existing.kind ? { kind: existing.kind } : {}),
          ...(existing.departmentId !== undefined ? { departmentId: existing.departmentId } : {}),
          ...(existing.includeDescendants !== undefined ? { includeDescendants: existing.includeDescendants } : {}),
        });
        if (input.memberIds !== undefined) {
          const current = (await store.groupMembers(workspace, groupId)).filter((entry) => entry.kind === "user");
          const next = new Set(input.memberIds);
          for (const memberId of next) {
            if (!await store.member(workspace, memberId)) {
              throw new WorkspaceError("invalid_input", `User "${memberId}" is not a member of this organization.`);
            }
          }
          for (const entry of current) {
            if (!next.has(entry.id)) await store.removeGroupMember(workspace, groupId, "user", entry.id);
          }
          const existingSet = new Set(current.map((entry) => entry.id));
          for (const memberId of next) {
            if (!existingSet.has(memberId)) await store.addGroupMember(workspace, groupId, "user", memberId);
          }
          await syncDynamicGroups(store, workspace);
        }
      });
      adminPrivileges?.invalidate(workspace);
      return (await enrichGroup(workspace, groupId))!;
    },
    async patchGroupMembers(workspace, groupId, input) {
      await repository.atomically(async (store) => {
        const existing = await store.group(workspace, groupId);
        if (!existing) throw new WorkspaceError("not_found", "Group not found in this organization.");
        assertGroupNotDepartmentManaged(existing);
        assertGroupNotDynamicManaged(existing);
        await assertGroupNotItLocked(workspace, groupId, store);
        if (input.replace !== undefined) {
          const current = (await store.groupMembers(workspace, groupId)).filter((entry) => entry.kind === "user");
          for (const entry of current) await store.removeGroupMember(workspace, groupId, "user", entry.id);
          for (const memberId of new Set(input.replace)) {
            if (!await store.member(workspace, memberId)) {
              throw new WorkspaceError("invalid_input", `User "${memberId}" is not a member of this organization.`);
            }
            await store.addGroupMember(workspace, groupId, "user", memberId);
          }
        }
        for (const memberId of new Set(input.add ?? [])) {
          if (!await store.member(workspace, memberId)) {
            throw new WorkspaceError("invalid_input", `User "${memberId}" is not a member of this organization.`);
          }
          await store.addGroupMember(workspace, groupId, "user", memberId);
        }
        for (const memberId of new Set(input.remove ?? [])) {
          await store.removeGroupMember(workspace, groupId, "user", memberId);
        }
        await syncDynamicGroups(store, workspace);
      });
      adminPrivileges?.invalidate(workspace);
      return (await enrichGroup(workspace, groupId))!;
    },
    async deleteGroup(workspace, groupId) {
      const deleted = await repository.atomically(async (store) => {
        const existing = await store.group(workspace, groupId);
        if (!existing) return false;
        assertGroupNotDepartmentManaged(existing);
        assertGroupNotDynamicManaged(existing);
        await assertGroupNotItLocked(workspace, groupId, store);
        await store.removeGroup(workspace, groupId);
        await syncDynamicGroups(store, workspace);
        return true;
      });
      if (deleted) adminPrivileges?.invalidate(workspace);
      return deleted;
    },
  };
}
