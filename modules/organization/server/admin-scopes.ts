import { randomUUID } from "node:crypto";
import { DEPARTMENT_ADMIN_ROLE_ID, prebuiltAdminRoles, type AdminRoleAssignment } from "@open-workspace/core/admin-roles";
import type { ExecutionContext } from "@open-workspace/core/context";
import {
  adminScopeCapabilities, DEFAULT_DEPARTMENT_ADMIN_ROLE, delegatableAdminPrivileges, departmentEvents, isDescendantPath,
  type AdminScope, type AdminScopeTarget, type DelegatableAdminPrivilege, type Department,
} from "@open-workspace/core/departments";
import { WorkspaceError } from "@open-workspace/core/errors";
import { administers } from "@open-workspace/core/organization";
import { isUnrestrictedOrgAdmin, type AdminPrivilegeService } from "@open-workspace/server-core/admin-roles";
import { noteAudit } from "@open-workspace/server-core/audit";
import type { Capability } from "@open-workspace/server-core/capabilities";
import type { Events } from "@open-workspace/server-core/events";
import type { OrganizationRepository } from "./repository.ts";

/*
 * Delegated department administration (BP51 Step B; decision 0074; DEP-019, DEP-020, DAT-06):
 * binds active members or groups to scoped IT privileges over `{ departmentId, includeDescendants }`
 * department subtrees. Every check reads live repository state so revocation, suspension or moving
 * a department takes effect immediately (well within the 5-second bound). Organization administrators
 * are never within a department administrator's reach, and sub-delegation can never widen scope or
 * escalate privileges.
 */

export interface MatchedAdminScope {
  scopeId: string;
  role: string;
  departmentId: string;
  includeDescendants: boolean;
}

const VALID_PRIVILEGES = new Set<string>(delegatableAdminPrivileges);

/** Whether `context` holds full organization-level or deployment-level administration. */
export function isOrgAdmin(context: ExecutionContext): boolean {
  return administers(context.role) || context.scopes.includes("admin");
}

const prebuiltById = new Map<string, readonly string[]>(prebuiltAdminRoles.map((r) => [r.id, r.privileges]));

/** Active delegated scopes currently held by `userId` in `workspace` (directly or via groups, preferring BP57 assignments over legacy scopes). */
export async function activeAdminScopesFor(
  store: OrganizationRepository,
  workspace: string,
  userId: string,
): Promise<AdminScope[]> {
  const member = await store.member(workspace, userId);
  if (!member || member.state !== "active" || member.role === "guest") return [];
  const groups = new Set(await store.groupsOf(workspace, userId));
  return (await departmentAdminScopes(store, workspace)).filter(scope =>
    scope.principalKind === "user" ? scope.principalId === userId : groups.has(scope.principalId));
}

/** Resolve role overrides and legacy rows the same way for both a caller and a department's administrator list. */
export async function departmentAdminScopes(store: OrganizationRepository, workspace: string): Promise<AdminScope[]> {
  const assignments = await store.adminRoleAssignments(workspace);
  const allScopes = await store.adminScopes(workspace);
  const customRoles = await store.adminRoles(workspace);
  const customById = new Map(customRoles.map((r) => [r.id, r.privileges]));
  // Prefer workspace_admin_role_assignments as the source of truth; track every assignment id so stale
  // legacy workspace_admin_scopes rows can never override narrowed or reassigned BP57 assignments.
  const seenAssignmentIds = new Set<string>();
  const byId = new Map<string, AdminScope>();
  for (const assignment of assignments) {
    seenAssignmentIds.add(assignment.id);
    if (assignment.scopeKind !== "department" || !assignment.scopes.length) continue;
    const rawPrivs = assignment.privilegesOverride?.length
      ? assignment.privilegesOverride
      : (prebuiltById.get(assignment.roleId) ?? customById.get(assignment.roleId) ?? []);
    const delegatable = rawPrivs.filter((p): p is DelegatableAdminPrivilege => VALID_PRIVILEGES.has(p));
    if (!delegatable.length) continue;
    byId.set(assignment.id, {
      id: assignment.id,
      workspaceId: assignment.workspaceId,
      principalKind: assignment.principalKind,
      principalId: assignment.principalId,
      ...(assignment.principalName ? { principalName: assignment.principalName } : {}),
      ...(assignment.principalEmail ? { principalEmail: assignment.principalEmail } : {}),
      role: assignment.roleId,
      scopes: assignment.scopes,
      privileges: delegatable,
      createdAt: assignment.createdAt,
      createdBy: assignment.createdBy,
      updatedAt: assignment.updatedAt,
      version: assignment.version,
    });
  }
  for (const scope of allScopes) {
    if (seenAssignmentIds.has(scope.id)) continue;
    byId.set(scope.id, scope);
  }
  return [...byId.values()];
}

/**
 * Returns every administrator role assignment (BP57 or legacy scope) attached directly to `groupId`
 * or transitively to any ancestor group that holds `groupId`. Uses sequential queries for PG transaction safety.
 */
export async function transitiveAdminAssignmentsForGroup(
  store: OrganizationRepository,
  workspace: string,
  groupId: string,
): Promise<AdminRoleAssignment[]> {
  const holding = await store.groupsHolding(workspace, groupId);
  const groupIds = new Set<string>([groupId, ...holding]);
  const assignments = await store.adminRoleAssignments(workspace);
  const seenIds = new Set<string>();
  const matched: AdminRoleAssignment[] = [];
  for (const assignment of assignments) {
    seenIds.add(assignment.id);
    if (assignment.principalKind === "group" && groupIds.has(assignment.principalId)) {
      matched.push(assignment);
    }
  }
  const legacyScopes = await store.adminScopes(workspace);
  for (const scope of legacyScopes) {
    if (seenIds.has(scope.id)) continue;
    if (scope.principalKind === "group" && groupIds.has(scope.principalId)) {
      matched.push({
        id: scope.id,
        workspaceId: scope.workspaceId,
        roleId: DEPARTMENT_ADMIN_ROLE_ID,
        principalKind: "group",
        principalId: scope.principalId,
        scopeKind: "department",
        scopes: scope.scopes,
        privilegesOverride: scope.privileges,
        createdAt: scope.createdAt,
        createdBy: scope.createdBy,
        updatedAt: scope.updatedAt,
        version: scope.version,
      });
    }
  }
  return matched;
}

/**
 * Enforces role-assignment locking on group membership mutations: if `groupId` or any ancestor holding it
 * carries an active administrator role assignment or delegated admin scope, the caller must be an unrestricted
 * organization admin or hold `admin.roles.manage` plus every privilege/scope on every transitive assignment.
 */
export async function assertCanModifyRoleAssignedGroup(
  store: OrganizationRepository,
  context: ExecutionContext,
  groupId: string,
  adminPrivileges?: AdminPrivilegeService,
): Promise<void> {
  const locked = await transitiveAdminAssignmentsForGroup(store, context.workspace, groupId);
  if (!locked.length) return;
  const scopedPrivs = adminPrivileges?.withStore(store);
  if (isUnrestrictedOrgAdmin(context) || (await scopedPrivs?.isUnrestrictedAdmin(context))) return;
  if (!scopedPrivs) {
    throw new WorkspaceError("forbidden", "This group holds administrator role assignments; only an organization owner or Super administrator can change its membership.");
  }
  const manageScope = await scopedPrivs.scopeForPrivileges(context, ["admin.roles.manage"]);
  if (!manageScope) {
    throw new WorkspaceError("forbidden", "This group holds administrator role assignments; changing its membership requires admin.roles.manage and every privilege granted to the group.");
  }
  for (const assignment of locked) {
    await scopedPrivs.assertCanGrant(context, ["admin.roles.manage"], assignment.scopeKind, assignment.scopes);
    await scopedPrivs.assertCanManageAssignment(context, assignment);
  }
}

/**
 * Inspects `groupId` and every group transitively nested inside it for conditions that disqualify a group
 * from holding an administrator role or delegated admin scope:
 *  - `"automatic_group"`: any group in the tree is non-standard (e.g. an automatic `"department"` group);
 *  - `"self_join"`: any group in the tree allows self-joining or join requests (`joinPolicy !== "invited_only"`).
 */
export async function groupTreeAdminRoleIneligibility(
  store: OrganizationRepository,
  workspace: string,
  groupId: string,
): Promise<"automatic_group" | "self_join" | undefined> {
  const visited = new Set<string>();
  const queue: string[] = [groupId];
  while (queue.length > 0) {
    const current = queue.shift()!;
    if (visited.has(current)) continue;
    visited.add(current);
    const found = await store.group(workspace, current);
    if (found && found.kind && found.kind !== "standard") return "automatic_group";
    const settings = await store.groupSettings(workspace, current);
    if (settings && settings.joinPolicy !== "invited_only") return "self_join";
    const members = await store.groupMembers(workspace, current);
    for (const member of members) {
      if (member.kind === "group" && !visited.has(member.id)) queue.push(member.id);
    }
  }
  return undefined;
}

/**
 * Whether `groupId` or any group nested inside it is disqualified from holding administrator role assignments
 * (either allowing self-joining/join requests or containing a non-standard/automatic group).
 */
export async function groupTreeAllowsSelfJoin(
  store: OrganizationRepository,
  workspace: string,
  groupId: string,
): Promise<boolean> {
  return (await groupTreeAdminRoleIneligibility(store, workspace, groupId)) !== undefined;
}

/** Whether a single `{ departmentId, includeDescendants }` target covers `targetDept`. */
export function targetCoversDepartment(
  scopeTarget: AdminScopeTarget,
  targetDept: Department,
  departmentsById: ReadonlyMap<string, Department>,
): boolean {
  const scopeDept = departmentsById.get(scopeTarget.departmentId);
  if (!scopeDept || scopeDept.state !== "active") return false;
  return scopeTarget.includeDescendants
    ? isDescendantPath(targetDept.path, scopeDept.path)
    : targetDept.id === scopeDept.id;
}

/**
 * Whether `callerTarget` completely contains `childTarget` (for sub-delegation bounds):
 * if `childTarget` includes descendants, `callerTarget` must also include descendants on an ancestor.
 */
function targetContainsTarget(
  callerTarget: AdminScopeTarget,
  childTarget: AdminScopeTarget,
  departmentsById: ReadonlyMap<string, Department>,
): boolean {
  const childDept = departmentsById.get(childTarget.departmentId);
  if (!childDept || childDept.state !== "active") return false;
  if (!targetCoversDepartment(callerTarget, childDept, departmentsById)) return false;
  if (childTarget.includeDescendants && !callerTarget.includeDescendants) return false;
  return true;
}

/** Returns all delegatable privileges that `callerScopes` grant over `targetDept`. */
export function privilegesOnDepartment(
  callerScopes: readonly AdminScope[],
  targetDept: Department,
  departmentsById: ReadonlyMap<string, Department>,
): Set<DelegatableAdminPrivilege> {
  const held = new Set<DelegatableAdminPrivilege>();
  for (const scope of callerScopes) {
    if (scope.scopes.some((target) => targetCoversDepartment(target, targetDept, departmentsById))) {
      for (const priv of scope.privileges) held.add(priv);
    }
  }
  return held;
}

/**
 * Authorizes a delegated department administrator moving `targetDept` under `destParentId` (BP51; DEP-019, DEP-020).
 * Refuses moving top-level root departments, moving to root, moving outside a single `includeDescendants: true`
 * `departments.manage` scope covering both `targetDept.parentId` and `destParentId`, or moving under a destination
 * parent where the caller holds extra privileges not already held on `targetDept` (preventing subtree theft and
 * cross-scope privilege escalation).
 */
export async function matchDepartmentMoveAdmin(
  store: OrganizationRepository,
  workspace: string,
  userId: string,
  targetDept: Department,
  destParentId: string | null,
): Promise<MatchedAdminScope | undefined> {
  if (targetDept.state !== "active" || !targetDept.parentId || !destParentId) return undefined;
  const callerScopes = await activeAdminScopesFor(store, workspace, userId);
  if (!callerScopes.length) return undefined;
  const allDepts = await store.departments(workspace, { includeArchived: true });
  const byId = new Map(allDepts.map((dept) => [dept.id, dept]));
  const srcParent = byId.get(targetDept.parentId);
  const dstParent = byId.get(destParentId);
  if (!srcParent || srcParent.state !== "active" || !dstParent || dstParent.state !== "active") return undefined;

  // Prevent cross-scope privilege escalation: every privilege held on destination must already be held on target.
  const srcPrivs = privilegesOnDepartment(callerScopes, targetDept, byId);
  const dstPrivs = privilegesOnDepartment(callerScopes, dstParent, byId);
  for (const priv of dstPrivs) {
    if (!srcPrivs.has(priv)) return undefined;
  }

  // Require a single active `departments.manage` scope with `includeDescendants: true` covering both parents.
  for (const scope of callerScopes) {
    if (!scope.privileges.includes("departments.manage")) continue;
    for (const target of scope.scopes) {
      if (!target.includeDescendants) continue;
      if (targetCoversDepartment(target, srcParent, byId) && targetCoversDepartment(target, dstParent, byId)) {
        return {
          scopeId: scope.id,
          role: scope.role,
          departmentId: target.departmentId,
          includeDescendants: true,
        };
      }
    }
  }
  return undefined;
}

/** Finds a matching active scope granting `privilege` over an active `departmentId`, or undefined. */
export async function matchDepartmentAdmin(
  store: OrganizationRepository,
  workspace: string,
  userId: string,
  departmentId: string,
  privilege: DelegatableAdminPrivilege,
  options?: { requireDescendants?: boolean },
): Promise<MatchedAdminScope | undefined> {
  const scopes = (await activeAdminScopesFor(store, workspace, userId))
    .filter((scope) => scope.privileges.includes(privilege));
  if (!scopes.length) return undefined;
  const allDepts = await store.departments(workspace, { includeArchived: true });
  const byId = new Map(allDepts.map((dept) => [dept.id, dept]));
  const targetDept = byId.get(departmentId);
  if (!targetDept || targetDept.state !== "active") return undefined;
  for (const scope of scopes) {
    for (const target of scope.scopes) {
      if (options?.requireDescendants && !target.includeDescendants) continue;
      if (targetCoversDepartment(target, targetDept, byId)) {
        return {
          scopeId: scope.id,
          role: scope.role,
          departmentId: target.departmentId,
          includeDescendants: target.includeDescendants,
        };
      }
    }
  }
  return undefined;
}

/**
 * Finds a matching active scope granting `privilege` over `targetUserId` via their primary department.
 * Organization owners and administrators are NEVER within a department administrator's reach (DEP-020).
 */
export async function matchMemberAdmin(
  store: OrganizationRepository,
  workspace: string,
  userId: string,
  targetUserId: string,
  privilege: DelegatableAdminPrivilege,
): Promise<MatchedAdminScope | undefined> {
  const targetMember = await store.member(workspace, targetUserId);
  if (!targetMember || administers(targetMember.role)) return undefined;
  const memberDepts = await store.memberDepartments(workspace, targetUserId);
  if (!memberDepts.primaryDepartmentId) return undefined;
  return matchDepartmentAdmin(store, workspace, userId, memberDepts.primaryDepartmentId, privilege);
}

/** Returns all active department ids covered by `scopes` (optionally restricted to those carrying `privilege`). */
export function coveredDepartmentIds(
  scopes: readonly AdminScope[],
  allDepartments: readonly Department[],
  privilege?: DelegatableAdminPrivilege,
): Set<string> {
  const active = allDepartments.filter((dept) => dept.state === "active");
  const byId = new Map(active.map((dept) => [dept.id, dept]));
  const covered = new Set<string>();
  for (const scope of scopes) {
    if (privilege && !scope.privileges.includes(privilege)) continue;
    for (const target of scope.scopes) {
      const root = byId.get(target.departmentId);
      if (!root) continue;
      if (!target.includeDescendants) {
        covered.add(root.id);
        continue;
      }
      for (const dept of active) {
        if (isDescendantPath(dept.path, root.path)) covered.add(dept.id);
      }
    }
  }
  return covered;
}

/**
 * Returns user ids of non-admin members whose primary department falls within `userId`'s delegated scopes
 * carrying `privilege`, or `undefined` if `userId` holds no scope with that privilege.
 */
export async function scopedMemberIdsFor(
  store: OrganizationRepository,
  workspace: string,
  userId: string,
  privilege: DelegatableAdminPrivilege,
): Promise<string[] | undefined> {
  const scopes = (await activeAdminScopesFor(store, workspace, userId))
    .filter((scope) => scope.privileges.includes(privilege));
  if (!scopes.length) return undefined;
  const allDepts = await store.departments(workspace, { includeArchived: false });
  const allMembers = await store.members(workspace);
  const memberDeptMap = await store.allMemberDepartments(workspace);
  const covered = coveredDepartmentIds(scopes, allDepts, privilege);
  const result: string[] = [];
  for (const member of allMembers) {
    if (administers(member.role)) continue;
    const primary = memberDeptMap.get(member.userId)?.primaryDepartmentId;
    if (primary && covered.has(primary)) result.push(member.userId);
  }
  return result.sort();
}

/**
 * Verifies that `context` is either an organization administrator or holds delegated `privilege` over `departmentId`.
 * When authorized by a delegated scope, records the matched scope in the audit log (`DEP-020`).
 */
export async function requireOrgOrDepartmentAdmin(
  store: OrganizationRepository,
  context: ExecutionContext,
  departmentId: string | null,
  privilege: DelegatableAdminPrivilege,
  deniedMessage: string,
): Promise<MatchedAdminScope | undefined> {
  if (isOrgAdmin(context)) return undefined;
  if (!departmentId) throw new WorkspaceError("forbidden", deniedMessage);
  const matched = await matchDepartmentAdmin(store, context.workspace, context.actor.id, departmentId, privilege);
  if (!matched) throw new WorkspaceError("forbidden", deniedMessage);
  noteAudit(context, { adminScope: matched });
  return matched;
}

/**
 * Verifies that `context` is either an organization administrator or holds delegated `privilege` over `targetUserId`.
 * Organization administrators are never within a department administrator's reach (`DEP-020`).
 */
export async function requireOrgOrMemberAdmin(
  store: OrganizationRepository,
  context: ExecutionContext,
  targetUserId: string,
  privilege: DelegatableAdminPrivilege,
  deniedMessage: string,
): Promise<MatchedAdminScope | undefined> {
  if (isOrgAdmin(context)) return undefined;
  const matched = await matchMemberAdmin(store, context.workspace, context.actor.id, targetUserId, privilege);
  if (!matched) throw new WorkspaceError("forbidden", deniedMessage);
  noteAudit(context, { adminScope: matched });
  return matched;
}

function normalizeTargets(rawTargets: readonly { departmentId: string; includeDescendants?: boolean }[]): AdminScopeTarget[] {
  const byDept = new Map<string, AdminScopeTarget>();
  for (const item of rawTargets) {
    const departmentId = item.departmentId.trim();
    if (!departmentId) continue;
    const includeDescendants = item.includeDescendants ?? false;
    const existing = byDept.get(departmentId);
    if (!existing) {
      byDept.set(departmentId, { departmentId, includeDescendants });
    } else if (includeDescendants && !existing.includeDescendants) {
      byDept.set(departmentId, { departmentId, includeDescendants: true });
    }
  }
  return [...byDept.values()];
}

function normalizePrivileges(rawPrivileges?: readonly string[]): DelegatableAdminPrivilege[] {
  if (!rawPrivileges?.length) throw new WorkspaceError("invalid_input", "Choose at least one department privilege.");
  const unique: DelegatableAdminPrivilege[] = [];
  const seen = new Set<string>();
  for (const priv of rawPrivileges) {
    if (!VALID_PRIVILEGES.has(priv)) {
      throw new WorkspaceError("invalid_input", `Unknown delegatable admin privilege: ${priv}.`);
    }
    if (!seen.has(priv)) {
      seen.add(priv);
      unique.push(priv as DelegatableAdminPrivilege);
    }
  }
  return unique;
}

/** Verifies a delegated department admin can manage every `(target, privilege)` pair in a sub-delegation request. */
function authorizeSubDelegation(
  callerScopes: readonly AdminScope[],
  requestedTargets: readonly AdminScopeTarget[],
  requestedPrivileges: readonly DelegatableAdminPrivilege[],
  departmentsById: ReadonlyMap<string, Department>,
): MatchedAdminScope | undefined {
  const managing = callerScopes.filter((scope) => scope.privileges.includes("adminscopes.manage"));
  if (!managing.length) return undefined;
  let firstMatch: MatchedAdminScope | undefined;
  for (const wantedTarget of requestedTargets) {
    // Every requested privilege must be covered by a caller scope that contains `wantedTarget`.
    for (const wantedPrivilege of requestedPrivileges) {
      let covered = false;
      for (const scope of managing) {
        if (!scope.privileges.includes(wantedPrivilege)) continue;
        for (const callerTarget of scope.scopes) {
          if (targetContainsTarget(callerTarget, wantedTarget, departmentsById)) {
            covered = true;
            firstMatch ??= {
              scopeId: scope.id,
              role: scope.role,
              departmentId: callerTarget.departmentId,
              includeDescendants: callerTarget.includeDescendants,
            };
            break;
          }
        }
        if (covered) break;
      }
      if (!covered) return undefined;
    }
  }
  return firstMatch;
}

export function createAdminScopes(options: {
  repository: OrganizationRepository;
  events?: Events;
  adminPrivileges?: AdminPrivilegeService;
  now?: () => number;
}): { capabilities: Capability[] } {
  const { repository, events, adminPrivileges } = options;
  const clock = options.now ?? Date.now;

  const capabilities: Capability[] = [
    {
      definition: adminScopeCapabilities.list,
      async run(rawInput, context): Promise<{ scopes: AdminScope[] }> {
        if (context.role === "guest") throw new WorkspaceError("forbidden", "Guests cannot read administrative scopes.");
        const input = rawInput as { departmentId?: string; principalId?: string; mine?: boolean };
        if (input.mine) {
          let mine = await activeAdminScopesFor(repository, context.workspace, context.actor.id);
          if (input.departmentId) {
            const depts = await repository.departments(context.workspace, { includeArchived: true });
            const byId = new Map(depts.map((d) => [d.id, d]));
            const target = byId.get(input.departmentId);
            mine = target ? mine.filter((scope) => scope.scopes.some((t) => targetCoversDepartment(t, target, byId))) : [];
          }
          return { scopes: mine };
        }

        const [allScopes, allDepts] = await Promise.all([
          repository.adminScopes(context.workspace),
          repository.departments(context.workspace, { includeArchived: true }),
        ]);
        const byId = new Map(allDepts.map((d) => [d.id, d]));

        let visible: AdminScope[];
        const management = await adminPrivileges?.scopeForPrivileges(context, ["adminscopes.manage"]);
        if (isUnrestrictedOrgAdmin(context) || management?.mode === "organization") {
          visible = allScopes;
        } else {
          const mine = await activeAdminScopesFor(repository, context.workspace, context.actor.id);
          if (!mine.length) throw new WorkspaceError("forbidden", "Only organization or delegated department administrators can list admin scopes.");
          const myIds = new Set(mine.map((s) => s.id));
          const managing = mine.filter((s) => s.privileges.includes("adminscopes.manage"));
          visible = allScopes.filter((scope) => {
            if (myIds.has(scope.id)) return true;
            if (!managing.length) return false;
            return scope.scopes.every((target) =>
              managing.some((callerScope) => callerScope.scopes.some((ct) => targetContainsTarget(ct, target, byId))),
            );
          });
        }

        if (input.principalId) {
          visible = visible.filter((scope) => scope.principalId === input.principalId);
        }
        if (input.departmentId) {
          const target = byId.get(input.departmentId);
          visible = target ? visible.filter((scope) => scope.scopes.some((t) => targetCoversDepartment(t, target, byId))) : [];
        }
        return { scopes: visible };
      },
    },
    {
      definition: adminScopeCapabilities.assign,
      async run(rawInput, context): Promise<AdminScope> {
        const input = rawInput as {
          id?: string;
          principalKind: "user" | "group";
          principalId: string;
          role?: string;
          scopes: { departmentId: string; includeDescendants?: boolean }[];
          privileges?: string[];
          expectedVersion?: number;
        };
        const targets = normalizeTargets(input.scopes ?? []);
        if (!targets.length) throw new WorkspaceError("invalid_input", "At least one department target is required.");
        const privileges = normalizePrivileges(input.privileges);
        const roleName = (input.role ?? DEFAULT_DEPARTMENT_ADMIN_ROLE).trim();
        if (!roleName || roleName.length > 80) throw new WorkspaceError("invalid_input", "Role name must be between 1 and 80 characters.");
        const now = clock();

        return repository.atomically(async (store) => {
          const txPrivs = adminPrivileges?.withStore(store);
          const fullAdmin = isUnrestrictedOrgAdmin(context) || Boolean(await txPrivs?.isUnrestrictedAdmin(context));
          const allDepts = await store.departments(context.workspace, { includeArchived: true });
          const byId = new Map(allDepts.map((d) => [d.id, d]));

          for (const target of targets) {
            const dept = byId.get(target.departmentId);
            if (!dept) throw new WorkspaceError("not_found", `Department ${target.departmentId} does not exist in this organization.`);
            if (dept.state !== "active") throw new WorkspaceError("conflict", `Department ${dept.name} is archived and cannot be assigned an admin scope.`);
          }

          if (input.principalKind === "user") {
            const member = await store.member(context.workspace, input.principalId);
            if (!member || member.state !== "active" || member.role === "guest") {
              throw new WorkspaceError("invalid_input", "Delegated department administrators must be active non-guest members of this organization.");
            }
            if (!fullAdmin && administers(member.role)) {
              throw new WorkspaceError("forbidden", "Department administrators cannot modify or assign scopes for organization administrators.");
            }
          } else {
            const group = await store.group(context.workspace, input.principalId);
            if (!group) throw new WorkspaceError("not_found", "That group does not exist in this organization.");
            const ineligible = await groupTreeAdminRoleIneligibility(store, context.workspace, input.principalId);
            if (ineligible === "automatic_group") {
              throw new WorkspaceError(
                "conflict",
                "Cannot assign an administrator scope to an automatic or non-standard group (such as a department group), or a group nesting one.",
              );
            }
            if (ineligible === "self_join") {
              throw new WorkspaceError(
                "conflict",
                "Cannot assign an administrator scope to a group (or nested group) that allows self-joining or join requests. Set its join policy to invited_only first.",
              );
            }
          }

          const existing = input.id ? await store.adminScope(context.workspace, input.id) : undefined;
          if (input.id && !existing) throw new WorkspaceError("not_found", "There is no such admin scope in this organization.");
          if (existing && input.expectedVersion !== undefined && existing.version !== input.expectedVersion) {
            throw new WorkspaceError("precondition_failed", "This admin scope changed since you read it. Reload and try again.");
          }

          if (!fullAdmin) {
            if (existing && existing.principalKind === "user") {
              const existingMember = await store.member(context.workspace, existing.principalId);
              if (existingMember && administers(existingMember.role)) {
                throw new WorkspaceError("forbidden", "Department administrators cannot modify admin scopes belonging to organization administrators.");
              }
            }
            if (txPrivs) {
              await txPrivs.assertCanGrant(context, ["adminscopes.manage"], "department", targets);
              await txPrivs.assertCanGrant(context, privileges, "department", targets);
              if (existing) {
                await txPrivs.assertCanGrant(context, ["adminscopes.manage"], "department", existing.scopes);
                await txPrivs.assertCanGrant(context, existing.privileges, "department", existing.scopes);
              }
              const callerScopes = await activeAdminScopesFor(store, context.workspace, context.actor.id);
              const matched = authorizeSubDelegation(callerScopes, targets, privileges, byId);
              if (matched) noteAudit(context, { adminScope: matched });
            } else {
              const callerScopes = await activeAdminScopesFor(store, context.workspace, context.actor.id);
              const matched = authorizeSubDelegation(callerScopes, targets, privileges, byId);
              if (!matched) {
                throw new WorkspaceError("forbidden", "You may only delegate privileges you hold within your own department scope.");
              }
              if (existing) {
                const canModifyExisting = authorizeSubDelegation(callerScopes, existing.scopes, existing.privileges, byId);
                if (!canModifyExisting) {
                  throw new WorkspaceError("forbidden", "You cannot modify an admin scope that extends outside your own department scope or privileges.");
                }
              }
              noteAudit(context, { adminScope: matched });
            }
          }

          const id = existing?.id ?? randomUUID();
          const version = existing ? existing.version + 1 : 1;
          await store.putAdminScope({
            id,
            workspaceId: context.workspace,
            principalKind: input.principalKind,
            principalId: input.principalId,
            role: roleName,
            scopes: targets,
            privileges,
            createdAt: existing?.createdAt ?? now,
            createdBy: existing?.createdBy ?? context.actor.id,
            updatedAt: now,
            version,
          });
          await store.saveAdminRoleAssignment({
            id,
            workspaceId: context.workspace,
            roleId: DEPARTMENT_ADMIN_ROLE_ID,
            principalKind: input.principalKind,
            principalId: input.principalId,
            scopeKind: "department",
            scopes: targets,
            privilegesOverride: privileges,
            createdAt: existing?.createdAt ?? now,
            createdBy: existing?.createdBy ?? context.actor.id,
            updatedAt: now,
            version,
          });
          await events?.publish(context, departmentEvents.adminScopeChanged.type, {
            action: existing ? "updated" : "assigned",
            scopeId: id,
            principalKind: input.principalKind,
            principalId: input.principalId,
            role: roleName,
            scopes: targets,
            privileges,
            version,
          }, { subject: id });
          const saved = (await store.adminScope(context.workspace, id))!;
          adminPrivileges?.invalidate(context.workspace);
          return saved;
        });
      },
    },
    {
      definition: adminScopeCapabilities.revoke,
      async run(rawInput, context): Promise<{ revoked: string }> {
        const { id } = rawInput as { id: string };
        return repository.atomically(async (store) => {
          const txPrivs = adminPrivileges?.withStore(store);
          const fullAdmin = isUnrestrictedOrgAdmin(context) || Boolean(await txPrivs?.isUnrestrictedAdmin(context));
          const existing = await store.adminScope(context.workspace, id);
          if (!existing) throw new WorkspaceError("not_found", "There is no such admin scope in this organization.");

          if (!fullAdmin) {
            if (existing.principalKind === "user") {
              const existingMember = await store.member(context.workspace, existing.principalId);
              if (existingMember && administers(existingMember.role)) {
                throw new WorkspaceError("forbidden", "Department administrators cannot revoke admin scopes belonging to organization administrators.");
              }
            }
            if (txPrivs) {
              await txPrivs.assertCanGrant(context, ["adminscopes.manage"], "department", existing.scopes);
              await txPrivs.assertCanGrant(context, existing.privileges, "department", existing.scopes);
              const callerScopes = await activeAdminScopesFor(store, context.workspace, context.actor.id);
              const allDepts = await store.departments(context.workspace, { includeArchived: true });
              const byId = new Map(allDepts.map((d) => [d.id, d]));
              const matched = authorizeSubDelegation(callerScopes, existing.scopes, existing.privileges, byId);
              if (matched) noteAudit(context, { adminScope: matched });
            } else {
              const callerScopes = await activeAdminScopesFor(store, context.workspace, context.actor.id);
              const allDepts = await store.departments(context.workspace, { includeArchived: true });
              const byId = new Map(allDepts.map((d) => [d.id, d]));
              const matched = authorizeSubDelegation(callerScopes, existing.scopes, existing.privileges, byId);
              if (!matched) {
                throw new WorkspaceError("forbidden", "You may only revoke admin scopes whose departments and privileges fall within your own scope.");
              }
              noteAudit(context, { adminScope: matched });
            }
          }

          await store.removeAdminScope(context.workspace, id);
          await store.deleteAdminRoleAssignment(context.workspace, id);
          await events?.publish(context, departmentEvents.adminScopeChanged.type, {
            action: "revoked",
            scopeId: existing.id,
            principalKind: existing.principalKind,
            principalId: existing.principalId,
            role: existing.role,
            scopes: existing.scopes,
            privileges: existing.privileges,
            version: existing.version + 1,
          }, { subject: existing.id });
          adminPrivileges?.invalidate(context.workspace);
          return { revoked: id };
        });
      },
    },
  ];

  return { capabilities };
}
