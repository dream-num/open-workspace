import { randomUUID } from "node:crypto";
import type { ConfigDefinition } from "@open-workspace/core/configuration";
import type { ExecutionContext } from "@open-workspace/core/context";
import {
  ancestorIdsOf, DEFAULT_DEPARTMENT_DEPTH_LIMIT, departmentCapabilities, departmentDepth, departmentEvents,
  departmentIdPath, departmentSettingKeys, formatDepartmentPath, isDescendantPath, MAX_DEPARTMENT_DEPTH_LIMIT,
  MIN_DEPARTMENT_DEPTH_LIMIT, normalizeDepartmentCode, normalizeDepartmentName, PROFILE_FIELD_MAX,
  type Department, type DepartmentHead, type DepartmentMember, type MemberDepartments, type MemberProfileFields,
} from "@open-workspace/core/departments";
import { WorkspaceError } from "@open-workspace/core/errors";
import { administers, type Member } from "@open-workspace/core/organization";
import type { Capability } from "@open-workspace/server-core/capabilities";
import type { ConfigurationService } from "@open-workspace/server-core/config/service";
import type { Events } from "@open-workspace/server-core/events";
import type { MemberNews } from "./index.ts";
import type { OrganizationRepository } from "./repository.ts";

/*
 * Departments (BP51 Step A; decision 0074; DEP-001 to DEP-012, DEP-025, DEP-028, DEP-029):
 * manages the rooted department tree inside one organization, department heads, primary and secondary
 * department membership, and member profile fields (title, manager, employeeId, costCenter).
 */

export const departmentSettings: ConfigDefinition[] = [{
  key: departmentSettingKeys.depthLimit,
  version: 1,
  type: "integer",
  label: "Department tree depth limit",
  description: "Maximum depth allowed for the organization's department tree (1 to 50). Defaults to 15 (Feishu's limit). Creating or moving a department so that any node in its subtree would exceed this depth is refused.",
  translations: {
    "zh-CN": {
      label: "部门树最大层级",
      description: "本组织部门树允许的最大层级深度（1 至 50，默认 15 层，与飞书一致）。创建或移动部门时，若子树任意节点超过此限制将被拒绝。",
    },
  },
  default: DEFAULT_DEPARTMENT_DEPTH_LIMIT,
  minimum: MIN_DEPARTMENT_DEPTH_LIMIT,
  maximum: MAX_DEPARTMENT_DEPTH_LIMIT,
  scopes: ["organization"],
  effect: "live",
}];

function requireMember(context: ExecutionContext) {
  if (context.role === "guest") throw new WorkspaceError("forbidden", "Guests do not see the organization's directory.");
}

function requireAdmin(context: ExecutionContext) {
  if (!administers(context.role) && !context.scopes.includes("admin")) {
    throw new WorkspaceError("forbidden", "Only the organization's administrators can manage departments.");
  }
}

function cleanOptionalText(value: string | null | undefined, label: string): string | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (trimmed.length > PROFILE_FIELD_MAX) throw new WorkspaceError("invalid_input", `${label} must be at most ${PROFILE_FIELD_MAX} characters.`);
  return trimmed;
}

function displayPathsOf(departments: readonly Department[]): Map<string, ReturnType<typeof formatDepartmentPath>> {
  const byId = new Map(departments.map((department) => [department.id, department]));
  const result = new Map<string, ReturnType<typeof formatDepartmentPath>>();
  for (const department of departments) {
    const names = ancestorIdsOf(department.path).map((id) => byId.get(id)?.name ?? id);
    result.set(department.id, formatDepartmentPath(names));
  }
  return result;
}

function enrichDepartments(all: readonly Department[], subset: readonly Department[], heads: readonly DepartmentHead[]): Department[] {
  const displayPaths = displayPathsOf(all);
  const headsByDepartment = new Map<string, DepartmentHead[]>();
  for (const head of heads) {
    const list = headsByDepartment.get(head.departmentId);
    if (list) list.push(head);
    else headsByDepartment.set(head.departmentId, [head]);
  }
  return subset.map((department) => ({
    ...department,
    displayPath: displayPaths.get(department.id),
    heads: headsByDepartment.get(department.id) ?? [],
  }));
}

async function validateHeads(store: OrganizationRepository, workspace: string, headIds: readonly string[]): Promise<string[]> {
  const unique: string[] = [];
  const seen = new Set<string>();
  for (const raw of headIds) {
    const id = raw.trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const member = await store.member(workspace, id);
    if (!member || member.state !== "active" || member.role === "guest") {
      throw new WorkspaceError("invalid_input", "Department heads must be active non-guest members of this organization.");
    }
    unique.push(id);
  }
  return unique;
}

export function createDepartments(options: {
  repository: OrganizationRepository;
  configuration?: ConfigurationService;
  events?: Events;
  memberNews?: MemberNews;
  now?: () => number;
}): { capabilities: Capability[] } {
  const { repository, configuration, events, memberNews } = options;
  const clock = options.now ?? Date.now;

  async function depthLimit(workspace: string): Promise<number> {
    if (!configuration) return DEFAULT_DEPARTMENT_DEPTH_LIMIT;
    const configured = await configuration.value<number>(departmentSettingKeys.depthLimit, { organization: workspace });
    return typeof configured === "number" && Number.isInteger(configured) && configured >= MIN_DEPARTMENT_DEPTH_LIMIT
      ? configured
      : DEFAULT_DEPARTMENT_DEPTH_LIMIT;
  }

  async function hydrateOne(store: OrganizationRepository, workspace: string, id: string): Promise<Department> {
    const [all, heads] = await Promise.all([
      store.departments(workspace, { includeArchived: true }),
      store.departmentHeads(workspace, id),
    ]);
    const target = all.find((entry) => entry.id === id);
    if (!target) throw new WorkspaceError("not_found", "There is no such department in this organization.");
    return enrichDepartments(all, [target], heads)[0];
  }

  const capabilities: Capability[] = [
    {
      definition: departmentCapabilities.list,
      async run(rawInput, context): Promise<{ departments: Department[] }> {
        requireMember(context);
        const input = rawInput as { parentId?: string | null; search?: string; includeArchived?: boolean };
        const [all, heads] = await Promise.all([
          repository.departments(context.workspace, { includeArchived: true }),
          repository.departmentHeads(context.workspace),
        ]);
        const enriched = enrichDepartments(all, all, heads);
        let filtered = input.includeArchived === true ? enriched : enriched.filter((entry) => entry.state === "active");
        if ("parentId" in input && input.parentId !== undefined) {
          filtered = filtered.filter((entry) => entry.parentId === input.parentId);
        }
        const query = typeof input.search === "string" ? input.search.trim().toLowerCase() : "";
        if (query) {
          filtered = filtered.filter((entry) =>
            entry.name.toLowerCase().includes(query)
            || (entry.code?.toLowerCase().includes(query) ?? false)
            || (entry.displayPath?.toLowerCase().includes(query) ?? false),
          );
        }
        return { departments: filtered };
      },
    },
    {
      definition: departmentCapabilities.get,
      async run(rawInput, context): Promise<Department> {
        requireMember(context);
        const { id } = rawInput as { id: string };
        return hydrateOne(repository, context.workspace, id);
      },
    },
    {
      definition: departmentCapabilities.create,
      async run(rawInput, context): Promise<Department> {
        requireAdmin(context);
        const input = rawInput as { name: string; parentId?: string | null; code?: string | null; sortOrder?: number; headIds?: string[] };
        const cleanName = normalizeDepartmentName(input.name);
        if (!cleanName) throw new WorkspaceError("invalid_input", "A valid department name without '/' or control characters is required.");
        let cleanCode: string | undefined;
        if (input.code !== undefined && input.code !== null && input.code !== "") {
          cleanCode = normalizeDepartmentCode(input.code);
          if (!cleanCode) throw new WorkspaceError("invalid_input", "A department code must contain no spaces, '/' or control characters.");
        }
        const parentId = input.parentId ?? null;
        const sortOrder = input.sortOrder ?? 0;
        const limit = await depthLimit(context.workspace);
        const now = clock();

        return repository.atomically(async (store) => {
          const all = await store.departments(context.workspace, { includeArchived: true });
          const parent = parentId ? all.find((entry) => entry.id === parentId) : undefined;
          if (parentId !== null) {
            if (!parent) throw new WorkspaceError("not_found", "The parent department does not exist in this organization.");
            if (parent.state !== "active") throw new WorkspaceError("conflict", "Cannot create a sub-department under an archived department.");
          }
          const nextDepth = (parent ? departmentDepth(parent.path) : 0) + 1;
          if (nextDepth > limit) {
            throw new WorkspaceError("conflict", `Creating this department would exceed the organization's department depth limit of ${limit}.`);
          }
          const duplicateSibling = all.find((entry) =>
            entry.state === "active" && entry.parentId === parentId && entry.name.toLowerCase() === cleanName.toLowerCase(),
          );
          if (duplicateSibling) {
            throw new WorkspaceError("conflict", "A department with that name already exists under the same parent.");
          }
          if (cleanCode && all.some((entry) => entry.code === cleanCode)) {
            throw new WorkspaceError("conflict", "Another department in this organization already uses that code.");
          }
          const heads = input.headIds ? await validateHeads(store, context.workspace, input.headIds) : [];
          const id = randomUUID();
          const path = departmentIdPath(parent?.path, id);
          await store.createDepartment({
            id, workspaceId: context.workspace, parentId, name: cleanName,
            ...(cleanCode ? { code: cleanCode } : {}),
            sortOrder, path, state: "active", createdAt: now, updatedAt: now, version: 1,
          });
          if (heads.length) await store.setDepartmentHeads(context.workspace, id, heads);
          await events?.publish(context, departmentEvents.created.type, {
            departmentId: id, parentId, name: cleanName, ...(cleanCode ? { code: cleanCode } : {}),
            path, sortOrder, version: 1,
          }, { subject: id });
          return hydrateOne(store, context.workspace, id);
        });
      },
    },
    {
      definition: departmentCapabilities.update,
      async run(rawInput, context): Promise<Department> {
        requireAdmin(context);
        const input = rawInput as { id: string; name?: string; code?: string | null; sortOrder?: number; headIds?: string[]; expectedVersion?: number };
        const now = clock();

        return repository.atomically(async (store) => {
          const all = await store.departments(context.workspace, { includeArchived: true });
          const target = all.find((entry) => entry.id === input.id);
          if (!target) throw new WorkspaceError("not_found", "There is no such department in this organization.");
          if (target.state !== "active") throw new WorkspaceError("conflict", "Archived departments cannot be edited.");
          if (input.expectedVersion !== undefined && target.version !== input.expectedVersion) {
            throw new WorkspaceError("precondition_failed", "This department changed since you read it. Reload and try again.");
          }

          let nextName = target.name;
          let nextCode = target.code;
          let nextSortOrder = target.sortOrder;
          const fields: ("name" | "code" | "sortOrder" | "heads")[] = [];

          if (input.name !== undefined) {
            const cleanName = normalizeDepartmentName(input.name);
            if (!cleanName) throw new WorkspaceError("invalid_input", "A valid department name without '/' or control characters is required.");
            if (cleanName !== target.name) {
              const duplicate = all.find((entry) =>
                entry.id !== target.id && entry.state === "active" && entry.parentId === target.parentId
                && entry.name.toLowerCase() === cleanName.toLowerCase(),
              );
              if (duplicate) throw new WorkspaceError("conflict", "A department with that name already exists under the same parent.");
              nextName = cleanName;
              fields.push("name");
            }
          }

          if ("code" in input && input.code !== undefined) {
            let cleanCode: string | undefined;
            if (input.code !== null && input.code !== "") {
              cleanCode = normalizeDepartmentCode(input.code);
              if (!cleanCode) throw new WorkspaceError("invalid_input", "A department code must contain no spaces, '/' or control characters.");
            }
            if (cleanCode !== target.code) {
              if (cleanCode && all.some((entry) => entry.id !== target.id && entry.code === cleanCode)) {
                throw new WorkspaceError("conflict", "Another department in this organization already uses that code.");
              }
              nextCode = cleanCode;
              fields.push("code");
            }
          }

          if (input.sortOrder !== undefined && input.sortOrder !== target.sortOrder) {
            nextSortOrder = input.sortOrder;
            fields.push("sortOrder");
          }

          let nextHeadIds: string[] | undefined;
          if (input.headIds !== undefined) {
            nextHeadIds = await validateHeads(store, context.workspace, input.headIds);
            const currentHeads = (await store.departmentHeads(context.workspace, target.id)).map((head) => head.memberId);
            if (nextHeadIds.join("\u0000") !== currentHeads.join("\u0000")) {
              fields.push("heads");
            }
          }

          if (fields.length) {
            const nextVersion = target.version + 1;
            await store.updateDepartment(context.workspace, target.id, {
              name: nextName, code: nextCode, sortOrder: nextSortOrder, state: target.state, updatedAt: now, version: nextVersion,
            });
            if (fields.includes("heads") && nextHeadIds) {
              await store.setDepartmentHeads(context.workspace, target.id, nextHeadIds);
            }
            await events?.publish(context, departmentEvents.changed.type, {
              departmentId: target.id,
              fields,
              ...(fields.includes("name") ? { name: nextName } : {}),
              ...(fields.includes("code") ? { code: nextCode ?? null } : {}),
              ...(fields.includes("sortOrder") ? { sortOrder: nextSortOrder } : {}),
              ...(fields.includes("heads") && nextHeadIds ? { headIds: nextHeadIds } : {}),
              version: nextVersion,
            }, { subject: target.id });
          }

          return hydrateOne(store, context.workspace, target.id);
        });
      },
    },
    {
      definition: departmentCapabilities.move,
      async run(rawInput, context): Promise<Department> {
        requireAdmin(context);
        const input = rawInput as { id: string; parentId: string | null; sortOrder?: number; expectedVersion?: number };
        const limit = await depthLimit(context.workspace);
        const now = clock();

        return repository.atomically(async (store) => {
          const all = await store.departments(context.workspace, { includeArchived: true });
          const target = all.find((entry) => entry.id === input.id);
          if (!target) throw new WorkspaceError("not_found", "There is no such department in this organization.");
          if (target.state !== "active") throw new WorkspaceError("conflict", "Archived departments cannot be moved.");
          if (input.expectedVersion !== undefined && target.version !== input.expectedVersion) {
            throw new WorkspaceError("precondition_failed", "This department changed since you read it. Reload and try again.");
          }

          const newParent = input.parentId ? all.find((entry) => entry.id === input.parentId) : undefined;
          if (input.parentId !== null) {
            if (!newParent) throw new WorkspaceError("not_found", "The destination parent department does not exist in this organization.");
            if (newParent.state !== "active") throw new WorkspaceError("conflict", "Cannot move a department under an archived department.");
            if (newParent.id === target.id || isDescendantPath(newParent.path, target.path)) {
              throw new WorkspaceError("conflict", "Cannot move a department under itself or one of its sub-departments.");
            }
          }

          const subtree = await store.departmentSubtree(context.workspace, target.path);
          const baseDepth = departmentDepth(target.path);
          const maxOffset = subtree.reduce((max, entry) => Math.max(max, departmentDepth(entry.path) - baseDepth), 0);
          const newRootDepth = (newParent ? departmentDepth(newParent.path) : 0) + 1;
          if (newRootDepth + maxOffset > limit) {
            throw new WorkspaceError("conflict", `Moving this department would exceed the organization's department depth limit of ${limit}.`);
          }

          if (target.parentId !== input.parentId) {
            const collision = all.find((entry) =>
              entry.id !== target.id && entry.state === "active" && entry.parentId === input.parentId
              && entry.name.toLowerCase() === target.name.toLowerCase(),
            );
            if (collision) {
              throw new WorkspaceError("conflict", "A department with that name already exists under the destination parent.");
            }
          }

          const nextSortOrder = input.sortOrder ?? target.sortOrder;
          if (target.parentId === input.parentId && nextSortOrder === target.sortOrder) {
            return hydrateOne(store, context.workspace, target.id);
          }

          const newPath = departmentIdPath(newParent?.path, target.id);
          let affectedIds: string[];
          if (newPath === target.path) {
            await store.updateDepartment(context.workspace, target.id, {
              name: target.name, code: target.code, sortOrder: nextSortOrder, state: target.state, updatedAt: now, version: target.version + 1,
            });
            affectedIds = [target.id];
          } else {
            affectedIds = await store.moveDepartmentSubtree(
              context.workspace, target.id, input.parentId, nextSortOrder, target.path, newPath, now,
            );
          }
          await events?.publish(context, departmentEvents.moved.type, {
            departmentId: target.id,
            previousParentId: target.parentId,
            parentId: input.parentId,
            previousPath: target.path,
            path: newPath,
            affectedDepartmentIds: affectedIds,
            version: target.version + 1,
          }, { subject: target.id });
          return hydrateOne(store, context.workspace, target.id);
        });
      },
    },
    {
      definition: departmentCapabilities.archive,
      async run(rawInput, context): Promise<Department> {
        requireAdmin(context);
        const input = rawInput as { id: string; expectedVersion?: number };
        const now = clock();

        return repository.atomically(async (store) => {
          const all = await store.departments(context.workspace, { includeArchived: true });
          const target = all.find((entry) => entry.id === input.id);
          if (!target) throw new WorkspaceError("not_found", "There is no such department in this organization.");
          if (input.expectedVersion !== undefined && target.version !== input.expectedVersion) {
            throw new WorkspaceError("precondition_failed", "This department changed since you read it. Reload and try again.");
          }
          if (target.state === "archived") return hydrateOne(store, context.workspace, target.id);

          const hasActiveChildren = all.some((entry) => entry.state === "active" && entry.parentId === target.id);
          if (hasActiveChildren) {
            throw new WorkspaceError("conflict", "Cannot archive a department while it still has active sub-departments. Move or archive them first.");
          }
          const memberCount = await store.departmentMemberCount(context.workspace, target.id);
          if (memberCount > 0) {
            throw new WorkspaceError("conflict", "Cannot archive a department while it still has assigned members. Reassign its members first.");
          }

          const nextVersion = target.version + 1;
          await store.updateDepartment(context.workspace, target.id, {
            name: target.name, code: target.code, sortOrder: target.sortOrder, state: "archived", updatedAt: now, version: nextVersion,
          });
          await events?.publish(context, departmentEvents.archived.type, {
            departmentId: target.id, parentId: target.parentId, path: target.path, version: nextVersion,
          }, { subject: target.id });
          return hydrateOne(store, context.workspace, target.id);
        });
      },
    },
    {
      definition: departmentCapabilities.members,
      async run(rawInput, context): Promise<{ departmentId: string; includeDescendants: boolean; members: DepartmentMember[] }> {
        requireMember(context);
        const input = rawInput as { id: string; includeDescendants?: boolean };
        const includeDescendants = input.includeDescendants ?? true;
        const [all, target] = await Promise.all([
          repository.departments(context.workspace, { includeArchived: true }),
          repository.department(context.workspace, input.id),
        ]);
        if (!target) throw new WorkspaceError("not_found", "There is no such department in this organization.");
        const displayPaths = displayPathsOf(all);
        const members = (await repository.departmentMembers(context.workspace, input.id, includeDescendants)).map((entry) => ({
          ...entry,
          ...(displayPaths.has(entry.departmentId) ? { departmentPath: displayPaths.get(entry.departmentId) } : {}),
        }));
        return { departmentId: input.id, includeDescendants, members };
      },
    },
    {
      definition: departmentCapabilities.setMemberDepartments,
      async run(rawInput, context): Promise<MemberDepartments> {
        requireAdmin(context);
        const input = rawInput as { userId: string; primaryDepartmentId: string | null; secondaryDepartmentIds?: string[] };
        const primaryDepartmentId = input.primaryDepartmentId;
        const secondary: string[] = [];
        const seen = new Set<string>();
        for (const raw of input.secondaryDepartmentIds ?? []) {
          const trimmed = raw.trim();
          if (!trimmed || seen.has(trimmed)) continue;
          seen.add(trimmed);
          secondary.push(trimmed);
        }
        if (primaryDepartmentId === null && secondary.length > 0) {
          throw new WorkspaceError("invalid_input", "A member with secondary departments must have a primary department.");
        }
        if (primaryDepartmentId !== null && secondary.includes(primaryDepartmentId)) {
          throw new WorkspaceError("invalid_input", "A department cannot be assigned as both primary and secondary for the same member.");
        }
        const now = clock();

        return repository.atomically(async (store) => {
          const member = await store.member(context.workspace, input.userId);
          if (!member) throw new WorkspaceError("not_found", "That person is not a member of this organization.");
          if (primaryDepartmentId !== null && (member.state !== "active" || member.role === "guest")) {
            throw new WorkspaceError("invalid_input", "Only active non-guest members can be assigned to departments.");
          }

          const referenced = primaryDepartmentId !== null ? [primaryDepartmentId, ...secondary] : [];
          for (const deptId of referenced) {
            const dept = await store.department(context.workspace, deptId);
            if (!dept) throw new WorkspaceError("not_found", `Department ${deptId} does not exist in this organization.`);
            if (dept.state !== "active") throw new WorkspaceError("conflict", `Department ${dept.name} is archived and cannot accept members.`);
          }

          const before = await store.memberDepartments(context.workspace, input.userId);
          await store.setMemberDepartments(context.workspace, input.userId, primaryDepartmentId, secondary, now);
          await memberNews?.(context, "organization.member.changed", {
            userId: input.userId,
            primaryDepartmentId,
            previousPrimaryDepartmentId: before.primaryDepartmentId,
            secondaryDepartmentIds: secondary,
            previousSecondaryDepartmentIds: before.secondaryDepartmentIds,
          });
          return { userId: input.userId, primaryDepartmentId, secondaryDepartmentIds: secondary };
        });
      },
    },
    {
      definition: departmentCapabilities.updateMemberProfile,
      async run(rawInput, context): Promise<Member> {
        requireAdmin(context);
        const input = rawInput as unknown as { userId: string } & MemberProfileFields;
        const patch: MemberProfileFields = {};
        if ("title" in input && input.title !== undefined) patch.title = cleanOptionalText(input.title, "Title");
        if ("employeeId" in input && input.employeeId !== undefined) patch.employeeId = cleanOptionalText(input.employeeId, "Employee id");
        if ("costCenter" in input && input.costCenter !== undefined) patch.costCenter = cleanOptionalText(input.costCenter, "Cost center");
        if ("managerId" in input && input.managerId !== undefined) {
          patch.managerId = input.managerId === null || input.managerId.trim() === "" ? null : input.managerId.trim();
        }

        return repository.atomically(async (store) => {
          const target = await store.member(context.workspace, input.userId);
          if (!target) throw new WorkspaceError("not_found", "That person is not a member of this organization.");

          if ("managerId" in patch && patch.managerId !== null && patch.managerId !== undefined) {
            if (patch.managerId === input.userId) {
              throw new WorkspaceError("conflict", "A member cannot be assigned as their own manager.");
            }
            const allMembers = await store.members(context.workspace);
            const byId = new Map(allMembers.map((entry) => [entry.userId, entry]));
            const manager = byId.get(patch.managerId);
            if (!manager) {
              throw new WorkspaceError("not_found", "The chosen manager is not a member of this organization.");
            }
            if (manager.state !== "active" || manager.role === "guest") {
              throw new WorkspaceError("invalid_input", "A manager must be an active non-guest member of this organization.");
            }
            // Walk up the reporting chain from the proposed manager to ensure no cycle reaches target.
            const visited = new Set<string>([input.userId]);
            let cursor: string | undefined = manager.userId;
            while (cursor) {
              if (visited.has(cursor)) {
                throw new WorkspaceError("conflict", "Assigning this manager would create a reporting cycle.");
              }
              visited.add(cursor);
              cursor = byId.get(cursor)?.managerId;
            }
          }

          if (Object.keys(patch).length > 0) {
            await store.updateMemberProfile(context.workspace, input.userId, patch);
            await memberNews?.(context, "organization.member.changed", {
              userId: input.userId,
              ...("title" in patch ? { title: patch.title } : {}),
              ...("managerId" in patch ? { managerId: patch.managerId } : {}),
              ...("employeeId" in patch ? { employeeId: patch.employeeId } : {}),
              ...("costCenter" in patch ? { costCenter: patch.costCenter } : {}),
            });
          }

          const updated = (await store.member(context.workspace, input.userId))!;
          const memberships = await store.memberDepartments(context.workspace, input.userId);
          return {
            ...updated,
            ...(memberships.primaryDepartmentId ? { primaryDepartmentId: memberships.primaryDepartmentId } : {}),
            ...(memberships.secondaryDepartmentIds.length ? { secondaryDepartmentIds: memberships.secondaryDepartmentIds } : {}),
          };
        });
      },
    },
  ];

  return { capabilities };
}
