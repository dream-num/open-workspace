import { randomUUID } from "node:crypto";
import type { ConfigDefinition } from "@open-workspace/core/configuration";
import type { ExecutionContext } from "@open-workspace/core/context";
import {
  ancestorIdsOf, DEFAULT_DEPARTMENT_DEPTH_LIMIT, departmentCapabilities, departmentDepth, departmentEvents,
  departmentIdPath, departmentSettingKeys, directoryVisibilities, formatDepartmentPath, isDescendantPath,
  mapScimDepartmentPath, mapScimEnterpriseUser, MAX_DEPARTMENT_DEPTH_LIMIT, MIN_DEPARTMENT_DEPTH_LIMIT,
  normalizeDepartmentCode, normalizeDepartmentName, parseDepartmentPath, PROFILE_FIELD_MAX,
  type CsvDepartmentImportResult, type Department, type DepartmentHead, type DepartmentMember,
  type DirectoryVisibility, type MemberDepartments, type MemberProfileFields, type OrgChartDepartmentRef,
  type OrgChartPerson, type OrgChartView, type ScimEnterpriseUserInput,
} from "@open-workspace/core/departments";
import { WorkspaceError } from "@open-workspace/core/errors";
import { administers, type Member } from "@open-workspace/core/organization";
import { scimSettingKeys } from "@open-workspace/core/scim";
import { noteAudit, type AuditRepository } from "@open-workspace/server-core/audit";
import type { Capability } from "@open-workspace/server-core/capabilities";
import type { DepartmentChatSpaces } from "@open-workspace/server-core/chat-posts";
import type { ConfigurationService } from "@open-workspace/server-core/config/service";
import type { Events } from "@open-workspace/server-core/events";
import { isScimProvisioning, type AccountProvisioning } from "@open-workspace/server-core/scim";
import {
  activeAdminScopesFor, coveredDepartmentIds, isOrgAdmin, matchDepartmentAdmin, matchDepartmentMoveAdmin,
  privilegesOnDepartment, requireOrgOrDepartmentAdmin, requireOrgOrMemberAdmin,
} from "./admin-scopes.ts";
import { applyScimEnterpriseUser as applyScimEnterpriseUserImpl, runCsvDepartmentImport } from "./department-import.ts";
import {
  activeDepartmentMemberIds, auditDepartmentGroupSync, departmentDirectGroupId, departmentSubtreeGroupId, syncDepartmentGroups,
  syncLinkedChatSpaces, type SyncedDepartmentGroup,
} from "./department-sync.ts";
import { syncDynamicGroups } from "./dynamic-groups.ts";
import type { MemberNews } from "./index.ts";
import { checkAllOrgRoleSod } from "./org-roles.ts";
import type { OrganizationRepository } from "./repository.ts";

export { parseDepartmentPath, mapScimDepartmentPath, mapScimEnterpriseUser };
export { syncDepartmentGroups, syncLinkedChatSpaces, departmentSubtreeGroupId, departmentDirectGroupId };
export { applyScimEnterpriseUserImpl as applyScimEnterpriseUser };

/*
 * Departments (BP51 Step A & Step B; decision 0074; DEP-001 to DEP-021, DEP-025, DEP-028, DEP-029):
 * manages the rooted department tree inside one organization, department heads, primary and secondary
 * department membership, member profile fields (title, manager, employeeId, costCenter), delegated
 * department administration, directory visibility, and OWASP-safe directory CSV export.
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
}, {
  key: departmentSettingKeys.directoryVisibility,
  version: 1,
  type: "enum",
  options: [...directoryVisibilities],
  optionLabels: {
    everyone: "Everyone in the organization",
    own_and_descendants: "Own departments and sub-departments only",
    selected_departments: "Selected departments only",
  },
  label: "Department directory visibility",
  description: "Controls which departments members can browse in the directory UI, API, MCP and exports. Configurable per organization, department or group exception (DEP-021).",
  translations: {
    "zh-CN": {
      label: "通讯录部门可见范围",
      description: "控制成员在通讯录界面、API、MCP 和导出中可见的部门范围。支持按组织、部门或安全组例外配置。",
      options: {
        everyone: "组织内所有部门",
        own_and_descendants: "仅本人所在部门及下级部门",
        selected_departments: "仅指定的部门",
      },
    },
  },
  default: "everyone",
  scopes: ["organization", "department", "group"],
  effect: "live",
}, {
  key: departmentSettingKeys.directoryVisibleDepartments,
  version: 1,
  type: "list",
  label: "Visible departments in directory",
  description: "Department IDs (including their sub-departments) visible to members when Department directory visibility is set to Selected departments only.",
  translations: {
    "zh-CN": {
      label: "通讯录指定可见部门",
      description: "当“通讯录部门可见范围”设为“仅指定的部门”时，成员可见的部门 ID 列表（含其下级部门）。",
    },
  },
  default: [],
  scopes: ["organization", "department", "group"],
  effect: "live",
}];

function requireMember(context: ExecutionContext) {
  if (context.role === "guest") throw new WorkspaceError("forbidden", "Guests do not see the organization's directory.");
}

function cleanOptionalText(value: string | null | undefined, label: string): string | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (trimmed.length > PROFILE_FIELD_MAX) throw new WorkspaceError("invalid_input", `${label} must be at most ${PROFILE_FIELD_MAX} characters.`);
  return trimmed;
}

function csvCell(value: string | number | undefined | null): string {
  let text = value === undefined || value === null ? "" : String(value);
  if (/^[=+\-@\t\r]/.test(text)) text = `'${text}`;
  return /[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
}

function displayPathsOf(
  departments: readonly Department[],
  visible?: ReadonlySet<string>,
): Map<string, ReturnType<typeof formatDepartmentPath>> {
  const byId = new Map(departments.map((department) => [department.id, department]));
  const result = new Map<string, ReturnType<typeof formatDepartmentPath>>();
  for (const department of departments) {
    if (visible && !visible.has(department.id)) continue;
    const names = ancestorIdsOf(department.path)
      .filter((id) => !visible || visible.has(id))
      .map((id) => byId.get(id)?.name ?? id);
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
    ...(department.state === "active" ? {
      groupId: departmentSubtreeGroupId(department.id),
      directGroupId: departmentDirectGroupId(department.id),
    } : {}),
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

/**
 * Resolves which department ids the caller may see under `organization.directoryVisibility` (DEP-021, DAT-09).
 * Returns `undefined` when all departments are visible (organization admins, or `everyone`).
 */
export async function visibleDepartmentIdsFor(
  store: OrganizationRepository,
  configuration: ConfigurationService | undefined,
  context: ExecutionContext,
  departments?: readonly Department[] | Promise<readonly Department[]>,
): Promise<Set<string> | undefined> {
  if (isOrgAdmin(context)) return undefined;
  const visibility = (await configuration?.value<DirectoryVisibility>(
    departmentSettingKeys.directoryVisibility,
    { organization: context.workspace, user: context.actor.id },
  )) ?? "everyone";
  if (visibility === "everyone") return undefined;

  // Unrestricted directories need no tree for visibility. When the caller is already
  // loading it for display, reuse that snapshot for restricted subtrees.
  const allDepartments = await (departments ?? store.departments(context.workspace, { includeArchived: true }));
  const byId = new Map(allDepartments.map((dept) => [dept.id, dept]));
  const visible = new Set<string>();
  const addSubtree = (rootId: string) => {
    const root = byId.get(rootId);
    if (!root) return;
    for (const dept of allDepartments) {
      if (isDescendantPath(dept.path, root.path)) visible.add(dept.id);
    }
  };

  // Delegated department admins always see departments within their active admin scopes.
  const myScopes = await activeAdminScopesFor(store, context.workspace, context.actor.id);
  for (const id of coveredDepartmentIds(myScopes, allDepartments)) visible.add(id);

  if (visibility === "own_and_descendants") {
    const mine = await store.memberDepartments(context.workspace, context.actor.id);
    if (mine.primaryDepartmentId) addSubtree(mine.primaryDepartmentId);
    for (const sec of mine.secondaryDepartmentIds) addSubtree(sec);
    return visible;
  }

  if (visibility === "selected_departments") {
    const chosen = (await configuration?.value<string[]>(
      departmentSettingKeys.directoryVisibleDepartments,
      { organization: context.workspace, user: context.actor.id },
    )) ?? [];
    for (const deptId of chosen) addSubtree(deptId);
    return visible;
  }

  return visible;
}

export function createDepartments(options: {
  repository: OrganizationRepository;
  configuration?: ConfigurationService;
  events?: Events;
  audit?: AuditRepository;
  memberNews?: MemberNews;
  chatSpaces?: () => DepartmentChatSpaces | undefined;
  provisioning?: () => AccountProvisioning | undefined;
  log?: (error: unknown) => void;
  now?: () => number;
}): {
  capabilities: Capability[];
  applyScimEnterpriseUser: (
    context: ExecutionContext,
    userId: string,
    input: ScimEnterpriseUserInput | Record<string, unknown>,
  ) => Promise<{ primaryDepartmentId: string | null; managerId: string | null; title?: string; employeeId?: string; costCenter?: string }>;
} {
  const { repository, configuration, events, audit, memberNews, chatSpaces, provisioning, log } = options;
  const clock = options.now ?? Date.now;

  async function isDepartmentTreeScimOwned(context: ExecutionContext): Promise<boolean> {
    if (context.actor.kind === "system" || isScimProvisioning(context) || !configuration) return false;
    const owned = await configuration.value<boolean>(scimSettingKeys.ownsDepartmentTree, { organization: context.workspace });
    if (!owned) return false;
    const prov = provisioning?.();
    if (prov?.hasActiveScimConnection) {
      return prov.hasActiveScimConnection(context.workspace, clock());
    }
    return true;
  }

  function assertManualDepartmentEditAllowed(scimOwned: boolean): void {
    if (scimOwned) {
      throw new WorkspaceError("conflict", "Department tree is managed by SCIM provisioning.");
    }
  }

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
        const tree = repository.departments(context.workspace, { includeArchived: true });
        const [all, heads, visible] = await Promise.all([
          tree, repository.departmentHeads(context.workspace),
          visibleDepartmentIdsFor(repository, configuration, context, tree),
        ]);
        const visibleAll = visible ? all.filter((entry) => visible.has(entry.id)) : all;
        const enriched = enrichDepartments(all, visibleAll, heads);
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
        const all = await repository.departments(context.workspace, { includeArchived: true });
        const visible = await visibleDepartmentIdsFor(repository, configuration, context, all);
        if (visible && !visible.has(id)) {
          throw new WorkspaceError("not_found", "There is no such department in this organization.");
        }
        return hydrateOne(repository, context.workspace, id);
      },
    },
    {
      definition: departmentCapabilities.create,
      async run(rawInput, context): Promise<Department> {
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
        const scimOwned = await isDepartmentTreeScimOwned(context);
        const now = clock();

        return repository.atomically(async (store) => {
          if (!isOrgAdmin(context)) {
            const matched = parentId
              ? await matchDepartmentAdmin(store, context.workspace, context.actor.id, parentId, "departments.manage", { requireDescendants: true })
              : undefined;
            if (!matched) {
              throw new WorkspaceError("forbidden", "Only organization administrators or department administrators with descending departments.manage over the parent department can create sub-departments.");
            }
            noteAudit(context, { adminScope: matched });
          }
          assertManualDepartmentEditAllowed(scimOwned);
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
          const synced = await syncDepartmentGroups(store, context.workspace, [id], now);
          await events?.publish(context, departmentEvents.created.type, {
            departmentId: id, parentId, name: cleanName, ...(cleanCode ? { code: cleanCode } : {}),
            path, sortOrder, version: 1,
          }, { subject: id });
          noteAudit(context, {
            service: "organization",
            resource: { workspace: context.workspace, type: "organization.department", id },
            profileChange: { departmentId: id, changeKind: "department_structure", fields: ["name", ...(cleanCode ? ["code"] : []), ...(heads.length ? ["heads"] : [])], source: "admin" },
          });
          const created = await hydrateOne(store, context.workspace, id);
          return { created, synced };
        }).then(async ({ created, synced }) => {
          await auditDepartmentGroupSync(audit, context, synced, now);
          return created;
        });
      },
    },
    {
      definition: departmentCapabilities.update,
      async run(rawInput, context): Promise<Department> {
        const input = rawInput as { id: string; name?: string; code?: string | null; sortOrder?: number; headIds?: string[]; expectedVersion?: number };
        const scimOwned = await isDepartmentTreeScimOwned(context);
        const now = clock();

        const updated = await repository.atomically(async (store) => {
          await requireOrgOrDepartmentAdmin(
            store, context, input.id, "departments.manage",
            "Only organization administrators or department administrators with departments.manage over this department can update it.",
          );
          assertManualDepartmentEditAllowed(scimOwned);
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
            if (fields.includes("name")) {
              const subtree = await store.departmentSubtree(context.workspace, target.path);
              await syncDepartmentGroups(store, context.workspace, subtree.map((entry) => entry.id), now);
              await syncDynamicGroups(store, context.workspace, now);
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

          return { department: await hydrateOne(store, context.workspace, target.id), syncSpace: fields.includes("name") || fields.includes("heads") };
        });
        if (updated.syncSpace) {
          await syncLinkedChatSpaces({ repository, chatSpaces, context, touchedDepartmentIds: [input.id], log });
        }
        return updated.department;
      },
    },
    {
      definition: departmentCapabilities.move,
      async run(rawInput, context): Promise<Department> {
        const input = rawInput as { id: string; parentId: string | null; sortOrder?: number; expectedVersion?: number };
        const limit = await depthLimit(context.workspace);
        const scimOwned = await isDepartmentTreeScimOwned(context);
        const now = clock();
        let notifyKeys: string[] = [];
        let touchedForSpaces: string[] = [];

        const moved = await repository.atomically(async (store) => {
          const all = await store.departments(context.workspace, { includeArchived: true });
          const target = all.find((entry) => entry.id === input.id);
          if (!isOrgAdmin(context)) {
            const matched = target
              ? await matchDepartmentMoveAdmin(store, context.workspace, context.actor.id, target, input.parentId)
              : undefined;
            if (!matched) {
              throw new WorkspaceError("forbidden", "Department administrators can only move sub-departments between locations covered by a single descending scope without widening privileges.");
            }
            noteAudit(context, { adminScope: matched });
          }
          assertManualDepartmentEditAllowed(scimOwned);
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
            // Re-evaluate all organization role SoD conflict rules over the post-move department tree before mutating.
            const orgConflicts = await store.orgRoleConflicts(context.workspace);
            if (orgConflicts.length > 0) {
              const orgRoles = await store.orgRoles(context.workspace);
              const orgHolders = await store.orgRoleHolders(context.workspace);
              const allMembers = await store.members(context.workspace);
              const projectedDepartments = all.map((entry) => {
                if (!isDescendantPath(entry.path, target.path)) return entry;
                const suffix = entry.path.slice(target.path.length);
                return {
                  ...entry,
                  parentId: entry.id === target.id ? input.parentId : entry.parentId,
                  path: `${newPath}${suffix}`,
                };
              });
              const sodViolation = checkAllOrgRoleSod({
                roles: orgRoles,
                conflicts: orgConflicts,
                departments: projectedDepartments,
                holders: orgHolders,
                membersById: new Map(allMembers.map((m) => [m.userId, m])),
              });
              if (sodViolation) throw new WorkspaceError("conflict", sodViolation);
            }
            affectedIds = await store.moveDepartmentSubtree(
              context.workspace, target.id, input.parentId, nextSortOrder, target.path, newPath, now,
            );
            const syncIds = [...new Set([...affectedIds, ...ancestorIdsOf(target.path), ...ancestorIdsOf(newPath)])];
            touchedForSpaces = syncIds;
            await syncDepartmentGroups(store, context.workspace, syncIds, now);
            await syncDynamicGroups(store, context.workspace, now);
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

          if (newPath !== target.path && configuration) {
            const ancestorDiff = [...new Set([...ancestorIdsOf(target.path), ...ancestorIdsOf(newPath)])].filter((id) => id !== target.id);
            const affectedSettings = await configuration.departmentSettingKeys(context.workspace, ancestorDiff);
            if (affectedSettings.length) {
              notifyKeys = affectedSettings;
              const subtreeMembers = await store.departmentMembers(context.workspace, target.id, true);
              const affectedUsers = [...new Set(subtreeMembers.filter((m) => m.isPrimary).map((m) => m.memberId))].sort();
              await events?.publish(context, departmentEvents.policyChanged.type, {
                reason: "department_moved",
                departmentId: target.id,
                affectedUserIds: affectedUsers,
                affectedSettings,
              }, { subject: target.id });
            }
          }

          return hydrateOne(store, context.workspace, target.id);
        });
        if (notifyKeys.length) configuration?.notifyChanged(context.workspace, notifyKeys);
        if (touchedForSpaces.length) {
          await syncLinkedChatSpaces({ repository, chatSpaces, context, touchedDepartmentIds: touchedForSpaces, log });
        }
        return moved;
      },
    },
    {
      definition: departmentCapabilities.archive,
      async run(rawInput, context): Promise<Department> {
        const input = rawInput as { id: string; expectedVersion?: number };
        const scimOwned = await isDepartmentTreeScimOwned(context);
        const now = clock();

        return repository.atomically(async (store) => {
          await requireOrgOrDepartmentAdmin(
            store, context, input.id, "departments.manage",
            "Only organization administrators or department administrators with departments.manage over this department can archive it.",
          );
          assertManualDepartmentEditAllowed(scimOwned);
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
          if (target.chatSpaceId) {
            await store.setDepartmentChatSpace(context.workspace, target.id, null, target.chatSpaceIncludeDescendants ?? true, now, nextVersion);
          }
          await syncDepartmentGroups(store, context.workspace, [target.id], now);
          await syncDynamicGroups(store, context.workspace, now);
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
        const tree = repository.departments(context.workspace, { includeArchived: true });
        const [all, visible] = await Promise.all([tree, visibleDepartmentIdsFor(repository, configuration, context, tree)]);
        const target = all.find(dept => dept.id === input.id);
        if (!target || (visible && !visible.has(target.id))) {
          throw new WorkspaceError("not_found", "There is no such department in this organization.");
        }
        const displayPaths = displayPathsOf(all);
        const members = (await repository.departmentMembers(context.workspace, input.id, includeDescendants))
          .filter((entry) => !visible || visible.has(entry.departmentId))
          .map((entry) => ({
            ...entry,
            ...(displayPaths.has(entry.departmentId) ? { departmentPath: displayPaths.get(entry.departmentId) } : {}),
          }));
        return { departmentId: input.id, includeDescendants, members };
      },
    },
    {
      definition: departmentCapabilities.setMemberDepartments,
      async run(rawInput, context): Promise<MemberDepartments> {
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
        let notifyKeys: string[] = [];
        let touchedForSpaces: string[] = [];

        const result = await repository.atomically(async (store) => {
          const member = await store.member(context.workspace, input.userId);
          if (!member) throw new WorkspaceError("not_found", "That person is not a member of this organization.");
          if (primaryDepartmentId !== null && (member.state !== "active" || member.role === "guest")) {
            throw new WorkspaceError("invalid_input", "Only active non-guest members can be assigned to departments.");
          }

          if (!isOrgAdmin(context)) {
            if (administers(member.role)) {
              throw new WorkspaceError("forbidden", "Department administrators cannot manage organization administrators.");
            }
            const beforeDepts = await store.memberDepartments(context.workspace, input.userId);
            const currentMatch = beforeDepts.primaryDepartmentId
              ? await matchDepartmentAdmin(store, context.workspace, context.actor.id, beforeDepts.primaryDepartmentId, "departments.membership")
              : undefined;
            if (!currentMatch) {
              throw new WorkspaceError("forbidden", "You may only manage department memberships for members inside your department scope.");
            }
            if (!primaryDepartmentId) {
              throw new WorkspaceError("forbidden", "Department administrators cannot remove a member from all departments.");
            }
            const nextPrimaryMatch = await matchDepartmentAdmin(store, context.workspace, context.actor.id, primaryDepartmentId, "departments.membership");
            if (!nextPrimaryMatch) {
              throw new WorkspaceError("forbidden", "You cannot move a member's primary department outside your department scope.");
            }
            // Prevent cross-scope privilege escalation when moving a member to a different primary department.
            if (beforeDepts.primaryDepartmentId && beforeDepts.primaryDepartmentId !== primaryDepartmentId) {
              const [callerScopes, allDepts] = await Promise.all([
                activeAdminScopesFor(store, context.workspace, context.actor.id),
                store.departments(context.workspace, { includeArchived: true }),
              ]);
              const byId = new Map(allDepts.map((dept) => [dept.id, dept]));
              const oldDept = byId.get(beforeDepts.primaryDepartmentId);
              const newDept = byId.get(primaryDepartmentId);
              if (!oldDept || !newDept) {
                throw new WorkspaceError("forbidden", "You cannot move a member's primary department outside your department scope.");
              }
              const oldPrivs = privilegesOnDepartment(callerScopes, oldDept, byId);
              const newPrivs = privilegesOnDepartment(callerScopes, newDept, byId);
              for (const priv of newPrivs) {
                if (!oldPrivs.has(priv)) {
                  throw new WorkspaceError("forbidden", "You cannot move a member to a department where you hold broader administrative privileges than their current department.");
                }
              }
            }
            for (const secId of secondary) {
              if (!beforeDepts.secondaryDepartmentIds.includes(secId)) {
                const secMatch = await matchDepartmentAdmin(store, context.workspace, context.actor.id, secId, "departments.membership");
                if (!secMatch) {
                  throw new WorkspaceError("forbidden", "You cannot add a member to a secondary department outside your department scope.");
                }
              }
            }
            for (const oldSecId of beforeDepts.secondaryDepartmentIds) {
              if (!secondary.includes(oldSecId)) {
                const secMatch = await matchDepartmentAdmin(store, context.workspace, context.actor.id, oldSecId, "departments.membership");
                if (!secMatch) {
                  throw new WorkspaceError("forbidden", "You cannot remove a member from a secondary department outside your department scope.");
                }
              }
            }
            noteAudit(context, { adminScope: currentMatch });
          }

          const referenced = primaryDepartmentId !== null ? [primaryDepartmentId, ...secondary] : [];
          for (const deptId of referenced) {
            const dept = await store.department(context.workspace, deptId);
            if (!dept) throw new WorkspaceError("not_found", `Department ${deptId} does not exist in this organization.`);
            if (dept.state !== "active") throw new WorkspaceError("conflict", `Department ${dept.name} is archived and cannot accept members.`);
          }

          const before = await store.memberDepartments(context.workspace, input.userId);
          await store.setMemberDepartments(context.workspace, input.userId, primaryDepartmentId, secondary, now);
          const touched = [...new Set([
            ...(before.primaryDepartmentId ? [before.primaryDepartmentId] : []),
            ...before.secondaryDepartmentIds,
            ...(primaryDepartmentId ? [primaryDepartmentId] : []),
            ...secondary,
          ])];
          touchedForSpaces = touched;
          let syncedGroups: SyncedDepartmentGroup[] = [];
          if (touched.length) {
            syncedGroups = await syncDepartmentGroups(store, context.workspace, touched, now);
          }
          await syncDynamicGroups(store, context.workspace, now);
          noteAudit(context, {
            service: "organization",
            resource: { workspace: context.workspace, type: "organization.member", id: input.userId },
            profileChange: {
              targetUserId: input.userId,
              ...(primaryDepartmentId ? { departmentId: primaryDepartmentId } : {}),
              changeKind: "departments",
              fields: ["primaryDepartmentId", "secondaryDepartmentIds"],
              source: "admin",
            },
          });
          await memberNews?.(context, "organization.member.changed", {
            userId: input.userId,
            primaryDepartmentId,
            previousPrimaryDepartmentId: before.primaryDepartmentId,
            secondaryDepartmentIds: secondary,
            previousSecondaryDepartmentIds: before.secondaryDepartmentIds,
          });

          if (before.primaryDepartmentId !== primaryDepartmentId && configuration) {
            const deptIds = new Set<string>();
            if (before.primaryDepartmentId) {
              const oldDept = await store.department(context.workspace, before.primaryDepartmentId);
              if (oldDept) for (const id of ancestorIdsOf(oldDept.path)) deptIds.add(id);
            }
            if (primaryDepartmentId) {
              const newDept = await store.department(context.workspace, primaryDepartmentId);
              if (newDept) for (const id of ancestorIdsOf(newDept.path)) deptIds.add(id);
            }
            const affectedSettings = await configuration.departmentSettingKeys(context.workspace, [...deptIds]);
            if (affectedSettings.length) {
              notifyKeys = affectedSettings;
              await events?.publish(context, departmentEvents.policyChanged.type, {
                reason: "member_moved",
                departmentId: primaryDepartmentId,
                affectedUserIds: [input.userId],
                affectedSettings,
              }, { subject: primaryDepartmentId ?? before.primaryDepartmentId ?? input.userId });
            }
          }

          return { result: { userId: input.userId, primaryDepartmentId, secondaryDepartmentIds: secondary }, syncedGroups };
        });
        if (notifyKeys.length) configuration?.notifyChanged(context.workspace, notifyKeys);
        await auditDepartmentGroupSync(audit, context, result.syncedGroups, now);
        if (touchedForSpaces.length) {
          await syncLinkedChatSpaces({ repository, chatSpaces, context, touchedDepartmentIds: touchedForSpaces, log });
        }
        return result.result;
      },
    },
    {
      definition: departmentCapabilities.updateMemberProfile,
      async run(rawInput, context): Promise<Member> {
        const input = rawInput as unknown as { userId: string } & MemberProfileFields;
        const patch: MemberProfileFields = {};
        if ("title" in input && input.title !== undefined) patch.title = cleanOptionalText(input.title, "Title");
        if ("employeeId" in input && input.employeeId !== undefined) patch.employeeId = cleanOptionalText(input.employeeId, "Employee id");
        if ("costCenter" in input && input.costCenter !== undefined) patch.costCenter = cleanOptionalText(input.costCenter, "Cost center");
        if ("employeeType" in input && input.employeeType !== undefined) patch.employeeType = cleanOptionalText(input.employeeType, "Employee type");
        if ("managerId" in input && input.managerId !== undefined) {
          patch.managerId = input.managerId === null || input.managerId.trim() === "" ? null : input.managerId.trim();
        }

        return repository.atomically(async (store) => {
          const target = await store.member(context.workspace, input.userId);
          if (!target) throw new WorkspaceError("not_found", "That person is not a member of this organization.");
          await requireOrgOrMemberAdmin(
            store, context, input.userId, "people.manage",
            "Only organization administrators or department administrators with people.manage over this member's primary department can update their profile.",
          );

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
            await syncDynamicGroups(store, context.workspace, clock());
            const changedFields = Object.keys(patch);
            noteAudit(context, {
              service: "organization",
              resource: { workspace: context.workspace, type: "organization.member", id: input.userId },
              profileChange: {
                targetUserId: input.userId,
                changeKind: "managerId" in patch ? "manager" : "profile_fields",
                fields: changedFields,
                source: "admin",
              },
            });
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
    {
      definition: departmentCapabilities.exportDirectory,
      async run(rawInput, context): Promise<{ csv: string; columns: string[]; includeDepartments: boolean; rowCount: number }> {
        requireMember(context);
        const input = rawInput as { departmentId?: string; includeDescendants?: boolean };
        const includeDescendants = input.includeDescendants ?? true;
        const [allDepts, allMembers, memberDeptMap] = await Promise.all([
          repository.departments(context.workspace, { includeArchived: true }),
          repository.members(context.workspace),
          repository.allMemberDepartments(context.workspace),
        ]);
        const visible = await visibleDepartmentIdsFor(repository, configuration, context, allDepts);
        const displayPaths = displayPathsOf(allDepts);
        const deptById = new Map(allDepts.map((dept) => [dept.id, dept]));

        let filterMemberIds: Set<string> | undefined;
        if (input.departmentId) {
          const target = deptById.get(input.departmentId);
          if (!target || (visible && !visible.has(target.id))) {
            throw new WorkspaceError("not_found", "There is no such department in this organization.");
          }
          const deptMembers = (await repository.departmentMembers(context.workspace, target.id, includeDescendants))
            .filter((entry) => !visible || visible.has(entry.departmentId));
          filterMemberIds = new Set(deptMembers.map((entry) => entry.memberId));
        }

        const activeMembers = allMembers
          .filter((member) => member.state === "active" && member.role !== "guest" && (!filterMemberIds || filterMemberIds.has(member.userId)));

        // Include department columns only when the caller can see at least one department (or sees all).
        const includeDepartments = visible === undefined || visible.size > 0;
        const columns = includeDepartments
          ? ["user_id", "name", "email", "title", "primary_department", "primary_department_path", "secondary_departments"]
          : ["user_id", "name", "email", "title"];

        const rows = activeMembers.map((member) => {
          const baseRow = [member.userId, member.name, member.email ?? "", member.title ?? ""];
          if (!includeDepartments) return baseRow.map(csvCell).join(",");
          const dm = memberDeptMap.get(member.userId);
          const primaryId = dm?.primaryDepartmentId && (!visible || visible.has(dm.primaryDepartmentId)) ? dm.primaryDepartmentId : undefined;
          const primaryName = primaryId ? deptById.get(primaryId)?.name ?? "" : "";
          const primaryPath = primaryId ? displayPaths.get(primaryId) ?? "" : "";
          const secondaryPaths = (dm?.secondaryDepartmentIds ?? [])
            .filter((id) => !visible || visible.has(id))
            .map((id) => displayPaths.get(id) ?? deptById.get(id)?.name ?? id)
            .join("; ");
          return [...baseRow, primaryName, primaryPath, secondaryPaths].map(csvCell).join(",");
        });

        const csv = [columns.join(","), ...rows].join("\r\n") + "\r\n";
        noteAudit(context, {
          service: "organization",
          resource: { workspace: context.workspace, type: "organization.directory", id: input.departmentId ?? "all" },
          profileChange: {
            ...(input.departmentId ? { departmentId: input.departmentId } : {}),
            changeKind: "directory_export",
            source: "admin",
            affectedCount: activeMembers.length,
          },
        });
        return { csv, columns, includeDepartments, rowCount: activeMembers.length };
      },
    },
    {
      definition: departmentCapabilities.orgChart,
      async run(rawInput, context): Promise<OrgChartView> {
        requireMember(context);
        const input = rawInput as { userId?: string; departmentId?: string };
        const [allDepts, allHeads, allMembers, memberDeptMap] = await Promise.all([
          repository.departments(context.workspace, { includeArchived: true }),
          repository.departmentHeads(context.workspace),
          repository.members(context.workspace),
          repository.allMemberDepartments(context.workspace),
        ]);
        const visible = await visibleDepartmentIdsFor(repository, configuration, context, allDepts);
        const displayPaths = displayPathsOf(allDepts, visible);
        const deptById = new Map(allDepts.map((dept) => [dept.id, dept]));

        if (input.departmentId) {
          const targetDept = deptById.get(input.departmentId);
          if (!targetDept || targetDept.state !== "active" || (visible && !visible.has(targetDept.id))) {
            throw new WorkspaceError("not_found", "There is no such department in this organization.");
          }
        }

        const allActiveMembers = allMembers.filter((member) => member.state === "active" && member.role !== "guest");
        // Under restricted directoryVisibility, restrict the org chart population strictly to members belonging
        // (primary or secondary) to at least one visible department plus the caller themselves (DEP-021, DEP-024).
        let visibleMemberIds: Set<string> | undefined;
        if (visible !== undefined) {
          visibleMemberIds = new Set<string>();
          if (allActiveMembers.some((member) => member.userId === context.actor.id)) {
            visibleMemberIds.add(context.actor.id);
          }
          for (const member of allActiveMembers) {
            const dm = memberDeptMap.get(member.userId);
            if (!dm) continue;
            const inVisible = (dm.primaryDepartmentId !== null && visible.has(dm.primaryDepartmentId))
              || dm.secondaryDepartmentIds.some((deptId) => visible.has(deptId));
            if (inVisible) visibleMemberIds.add(member.userId);
          }
        }

        const activeMembers = visibleMemberIds
          ? allActiveMembers.filter((member) => visibleMemberIds.has(member.userId))
          : allActiveMembers;
        const memberById = new Map(activeMembers.map((member) => [member.userId, member]));

        // Compute direct reports map strictly across visible active members of this workspace.
        const directReportsByManager = new Map<string, Member[]>();
        for (const member of activeMembers) {
          if (member.managerId && memberById.has(member.managerId)) {
            const list = directReportsByManager.get(member.managerId);
            if (list) list.push(member);
            else directReportsByManager.set(member.managerId, [member]);
          }
        }
        for (const list of directReportsByManager.values()) {
          list.sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base" }) || a.userId.localeCompare(b.userId));
        }

        const headUserIds = new Set<string>();
        const headsByDept = new Map<string, DepartmentHead[]>();
        for (const head of allHeads) {
          if (visible && !visible.has(head.departmentId)) continue;
          if (!memberById.has(head.memberId)) continue;
          headUserIds.add(head.memberId);
          const list = headsByDept.get(head.departmentId);
          if (list) list.push(head);
          else headsByDept.set(head.departmentId, [head]);
        }

        const deptRef = (deptId: string): OrgChartDepartmentRef | undefined => {
          if (visible && !visible.has(deptId)) return undefined;
          const dept = deptById.get(deptId);
          if (!dept || dept.state !== "active") return undefined;
          return {
            id: dept.id,
            name: dept.name,
            ...(displayPaths.has(dept.id) ? { displayPath: displayPaths.get(dept.id) } : {}),
          };
        };

        const toOrgPerson = (member: Member): OrgChartPerson => {
          const dm = memberDeptMap.get(member.userId);
          const primary = dm?.primaryDepartmentId ? deptRef(dm.primaryDepartmentId) : undefined;
          const secondary = (dm?.secondaryDepartmentIds ?? [])
            .map(deptRef)
            .filter((entry): entry is OrgChartDepartmentRef => Boolean(entry));
          return {
            userId: member.userId,
            name: member.name,
            ...(member.email ? { email: member.email } : {}),
            ...(member.picture ? { picture: member.picture } : {}),
            ...(member.title ? { title: member.title } : {}),
            managerId: member.managerId && memberById.has(member.managerId) ? member.managerId : null,
            ...(member.employeeId ? { employeeId: member.employeeId } : {}),
            ...(member.costCenter ? { costCenter: member.costCenter } : {}),
            directReportCount: directReportsByManager.get(member.userId)?.length ?? 0,
            ...(primary ? { primaryDepartment: primary } : {}),
            ...(secondary.length ? { secondaryDepartments: secondary } : {}),
            ...(headUserIds.has(member.userId) ? { isDepartmentHead: true } : {}),
          };
        };

        let scopedMemberIds: Set<string> | undefined;
        if (input.departmentId) {
          const deptMembers = (await repository.departmentMembers(context.workspace, input.departmentId, true))
            .filter((entry) => (!visible || visible.has(entry.departmentId)) && memberById.has(entry.memberId));
          scopedMemberIds = new Set(deptMembers.map((entry) => entry.memberId));
        }

        // Determine focus person: explicit userId (must be in visibleMemberIds -> else 404), or department head/root, or caller.
        let focusMember: Member | undefined;
        if (input.userId) {
          focusMember = memberById.get(input.userId);
          if (!focusMember) throw new WorkspaceError("not_found", "That person is not an active member of this organization.");
        } else if (input.departmentId) {
          const deptHeads = (headsByDept.get(input.departmentId) ?? [])
            .map((h) => memberById.get(h.memberId))
            .filter((m): m is Member => Boolean(m));
          focusMember = deptHeads[0]
            ?? activeMembers.find((m) => scopedMemberIds!.has(m.userId) && (!m.managerId || !scopedMemberIds!.has(m.managerId)))
            ?? activeMembers.find((m) => scopedMemberIds!.has(m.userId));
        } else {
          focusMember = memberById.get(context.actor.id) ?? activeMembers[0];
        }

        // Walk upward strictly within visibleMemberIds; stop immediately at any hidden manager.
        const managers: OrgChartPerson[] = [];
        if (focusMember) {
          const seen = new Set<string>([focusMember.userId]);
          let cursor = focusMember.managerId;
          while (cursor && !seen.has(cursor)) {
            seen.add(cursor);
            const mgr = memberById.get(cursor);
            if (!mgr) break;
            managers.unshift(toOrgPerson(mgr));
            cursor = mgr.managerId;
          }
        }

        const peers: OrgChartPerson[] = focusMember && focusMember.managerId && memberById.has(focusMember.managerId)
          ? (directReportsByManager.get(focusMember.managerId) ?? [])
              .filter((m) => m.userId !== focusMember!.userId)
              .map(toOrgPerson)
          : [];

        const directReports: OrgChartPerson[] = focusMember
          ? (directReportsByManager.get(focusMember.userId) ?? []).map(toOrgPerson)
          : [];

        const roots = activeMembers
          .filter((member) => {
            if (scopedMemberIds) {
              return scopedMemberIds.has(member.userId) && (!member.managerId || !scopedMemberIds.has(member.managerId));
            }
            return !member.managerId || !memberById.has(member.managerId);
          })
          .sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base" }) || a.userId.localeCompare(b.userId))
          .map(toOrgPerson);

        const activeDeptId = input.departmentId
          ?? (focusMember ? memberDeptMap.get(focusMember.userId)?.primaryDepartmentId ?? undefined : undefined);
        const visibleDeptRef = activeDeptId ? deptRef(activeDeptId) : undefined;
        const department = visibleDeptRef ? {
          ...visibleDeptRef,
          heads: (headsByDept.get(visibleDeptRef.id) ?? [])
            .map((h) => memberById.get(h.memberId))
            .filter((m): m is Member => Boolean(m))
            .map(toOrgPerson),
        } : undefined;

        return {
          ...(focusMember ? { focus: toOrgPerson(focusMember) } : {}),
          managers,
          peers,
          directReports,
          roots,
          ...(department ? { department } : {}),
          ...(visible !== undefined ? { directoryRestricted: true } : {}),
        };
      },
    },
    {
      definition: departmentCapabilities.setChatSpace,
      async run(rawInput, context): Promise<Department> {
        const input = rawInput as { id: string; enabled: boolean; includeDescendants?: boolean; name?: string; appointHeads?: boolean; managerIds?: string[]; ownerId?: string };
        const now = clock();

        const scope = await requireOrgOrDepartmentAdmin(
          repository, context, input.id, "groups.department",
          "Only organization administrators or department administrators with groups.department over this department can manage its Chat space.",
        );
        const target = await repository.department(context.workspace, input.id);
        if (!target) throw new WorkspaceError("not_found", "There is no such department in this organization.");
        if (target.state !== "active") {
          throw new WorkspaceError("conflict", "Archived departments cannot have an active Chat space.");
        }

        const includeDescendants = input.includeDescendants ?? target.chatSpaceIncludeDescendants ?? !scope;
        if (scope && (includeDescendants || target.chatSpaceIncludeDescendants) &&
          !await matchDepartmentAdmin(repository, context.workspace, context.actor.id, target.id, "groups.department", { requireDescendants: true })) {
          throw new WorkspaceError("forbidden", "Managing a space that includes sub-departments requires access to the whole subtree.");
        }
        if (!input.enabled) {
          return repository.atomically(async (store) => {
            const current = await store.department(context.workspace, input.id);
            if (!current) throw new WorkspaceError("not_found", "There is no such department in this organization.");
            const nextVersion = current.version + 1;
            await store.setDepartmentChatSpace(context.workspace, current.id, null, includeDescendants, now, nextVersion);
            await events?.publish(context, departmentEvents.changed.type, {
              departmentId: current.id, fields: ["chatSpace"], chatSpaceId: null, version: nextVersion,
            }, { subject: current.id });
            return hydrateOne(store, context.workspace, current.id);
          });
        }

        const port = chatSpaces?.();
        if (!port || !await port.available(context.workspace).catch(() => false)) {
          throw new WorkspaceError("precondition_failed", "Chat is not configured for this organization. Configure a Chat homeserver before enabling department Chat spaces.");
        }

        const [memberIds, heads] = await Promise.all([
          activeDepartmentMemberIds(repository, context.workspace, target.id, includeDescendants),
          input.appointHeads ? repository.departmentHeads(context.workspace, target.id) : [],
        ]);
        const managers = new Set(input.managerIds ?? []);
        if ((input.ownerId && !memberIds.includes(input.ownerId)) || [...managers].some(id => !memberIds.includes(id))) {
          throw new WorkspaceError("invalid_input", "Select only active members of the department space.");
        }
        for (const head of heads) if (memberIds.includes(head.memberId)) managers.add(head.memberId);
        const spaceName = input.name?.trim() || target.name;
        const ensured = await port.ensureSpace(context, {
          departmentId: target.id,
          name: spaceName,
          description: `Department space for ${target.name}`,
          ...(target.chatSpaceId ? { existingSpaceId: target.chatSpaceId } : {}),
          memberIds,
          ownerId: input.ownerId,
          managerIds: [...managers],
        });

        return repository.atomically(async (store) => {
          const current = await store.department(context.workspace, input.id);
          if (!current) throw new WorkspaceError("not_found", "There is no such department in this organization.");
          const nextVersion = current.version + 1;
          await store.setDepartmentChatSpace(context.workspace, current.id, ensured.spaceId, includeDescendants, now, nextVersion);
          await events?.publish(context, departmentEvents.changed.type, {
            departmentId: current.id, fields: ["chatSpace"], chatSpaceId: ensured.spaceId, version: nextVersion,
          }, { subject: current.id });
          return hydrateOne(store, context.workspace, current.id);
        });
      },
    },
    {
      definition: departmentCapabilities.importCsv,
      async run(rawInput, context): Promise<CsvDepartmentImportResult> {
        const input = rawInput as { csv: string; dryRun?: boolean };
        const dryRun = input.dryRun ?? true;
        if (!isOrgAdmin(context)) {
          const scopes = await activeAdminScopesFor(repository, context.workspace, context.actor.id);
          if (!scopes.length) {
            throw new WorkspaceError("forbidden", "Only organization administrators or delegated department administrators can import departments.");
          }
        }
        const scimOwned = await isDepartmentTreeScimOwned(context);
        const imported = await runCsvDepartmentImport({
          repository,
          configuration,
          events,
          memberNews,
          chatSpaces,
          depthLimit,
          now: clock,
          log,
          context,
          csv: input.csv,
          dryRun,
          scimOwned,
        });
        noteAudit(context, {
          service: "organization",
          resource: { workspace: context.workspace, type: "organization.department", id: "csv-import" },
          profileChange: {
            changeKind: "csv_import",
            source: "csv",
            affectedCount: imported.summary.departmentsCreated + imported.summary.departmentsUpdated + imported.summary.membersUpdated,
          },
        });
        return imported;
      },
    },
  ];

  const applyScim = (
    context: ExecutionContext,
    userId: string,
    input: ScimEnterpriseUserInput | Record<string, unknown>,
  ) => applyScimEnterpriseUserImpl({
    repository,
    configuration,
    events,
    memberNews,
    chatSpaces,
    depthLimit,
    now: clock,
    log,
    context,
    userId,
    input,
  });

  return { capabilities, applyScimEnterpriseUser: applyScim };
}
