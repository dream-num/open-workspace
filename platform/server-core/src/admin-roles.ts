import {
  DEPARTMENT_ADMIN_ROLE_ID,
  SUPER_ADMIN_ROLE_ID,
  isPrebuiltAdminRoleId,
  prebuiltAdminRoles,
  privilegeCoversCapability,
  privilegeCoversSettingKey,
  type AdminMeResult,
  type AdminMeRoleEntry,
  type AdminPrivilegeCatalogEntry,
  type AdminPrivilegeDefinition,
  type AdminRole,
  type AdminRoleAssignment,
  type AdminRoleScopeKind,
  type AdminWhoCanHolder,
  type AdminWhoCanResult,
} from "@open-workspace/core/admin-roles";
import type { CapabilityDefinition } from "@open-workspace/core/capability";
import type { ExecutionContext } from "@open-workspace/core/context";
import { isDescendantPath, type AdminScopeTarget, type Department } from "@open-workspace/core/departments";
import { WorkspaceError } from "@open-workspace/core/errors";
import { administers, type MembershipState, type WorkspaceRole } from "@open-workspace/core/organization";
import { createCache, noticeTopics, type Cache, type Notices } from "./bus/notices.ts";
import { token, type ModuleManifest } from "./module.ts";

/*
 * Privilege catalog, prebuilt/custom admin roles, scoped role assignments, and central pipeline
 * authorization (BP57 Step A; decision 0076; ROL-BP-001 to ROL-BP-004).
 *
 * Every server module declares its administrative privileges in its manifest. The platform itself
 * declares privileges for `workspace.*` capabilities below. Revocations and role edits invalidate
 * the local cache immediately and publish `noticeTopics.permissions` across cluster nodes, with a
 * 5-second hard TTL cap (`ROL-BP-004`).
 */

/** Maximum cache lifetime for admin role snapshots so revocations always take effect within 5 seconds. */
export const ADMIN_PRIVILEGE_CACHE_TTL_MS = 5_000;

/** Platform-owned privileges for `workspace.*` capabilities registered directly by `apps/api/src/server.ts`. */
export const platformAdminPrivileges: readonly AdminPrivilegeDefinition[] = [
  {
    id: "workspace.services.manage",
    module: "workspace",
    name: "Workspace services",
    description: "Turns optional workspace modules on or off for the organization.",
    acts: ["turn"],
    resourceKinds: ["workspace.module"],
    departmentScopable: false,
  },
  {
    id: "workspace.deployment.manage",
    module: "workspace",
    name: "Deployment & cluster",
    description: "Manages cluster nodes, join tokens, and public HTTPS enrollment for the deployment.",
    acts: ["enable", "read", "remove_member", "create", "revoke", "edit"],
    resourceKinds: ["workspace.cluster", "workspace.node", "workspace.token", "workspace.deployment"],
    departmentScopable: false,
    deploymentOnly: true,
  },
];

/** Persistent store for custom admin roles and scoped role assignments (implemented by `platform/database`). */
export interface AdminRoleRepository {
  atomically?<T>(work: (store: AdminRoleRepository) => Promise<T>): Promise<T>;
  adminRoles(workspace: string): Promise<AdminRole[]>;
  adminRole(workspace: string, id: string): Promise<AdminRole | undefined>;
  createAdminRole(role: AdminRole): Promise<AdminRole>;
  updateAdminRole(role: AdminRole, expectedVersion?: number): Promise<AdminRole>;
  deleteAdminRole(workspace: string, id: string): Promise<{ deleted: boolean; revokedAssignments: number }>;
  adminRoleAssignments(workspace: string): Promise<AdminRoleAssignment[]>;
  adminRoleAssignment(workspace: string, id: string): Promise<AdminRoleAssignment | undefined>;
  saveAdminRoleAssignment(assignment: AdminRoleAssignment, expectedVersion?: number): Promise<AdminRoleAssignment>;
  deleteAdminRoleAssignment(workspace: string, id: string): Promise<boolean>;
}

/** Minimal directory reader needed by the central privilege evaluator (keeps `server-core` independent of `modules/organization`). */
export interface AdminRoleDirectory {
  member(workspace: string, userId: string): Promise<{ userId: string; role: WorkspaceRole; state: MembershipState } | undefined>;
  members(workspace: string): Promise<{ userId: string; role: WorkspaceRole; state: MembershipState; name?: string; email?: string }[]>;
  groups(workspace: string): Promise<{ id: string; name: string; email?: string; kind?: string; departmentId?: string; includeDescendants?: boolean }[]>;
  group?(workspace: string, id: string): Promise<{ id: string; name?: string; kind?: string; departmentId?: string; includeDescendants?: boolean } | undefined>;
  groupsOf(workspace: string, userId: string): Promise<string[]>;
  departments(workspace: string, options?: { includeArchived?: boolean }): Promise<Department[]>;
  allMemberDepartments(workspace: string): Promise<Map<string, { primaryDepartmentId: string | null; secondaryDepartmentIds: string[] }>>;
}

export const ADMIN_ROLE_REPOSITORY = token<AdminRoleRepository>(
  "workspace.admin-role-repository",
  "storage for custom admin roles and scoped admin role assignments",
);

/** Decision returned by the central admin privilege evaluator in the capability pipeline. */
export type AdminPrivilegeDecision =
  | { mode: "bypass" }
  | {
      mode: "organization";
      privilegeId: string;
      roleId: string;
      roleName: string;
      assignmentId?: string;
      /** Setting prefixes allowed when authorized via a scoped-prefix org role (undefined = all settings). */
      settingPrefixes?: readonly string[];
    }
  | {
      mode: "department";
      privilegeId: string;
      roleId: string;
      roleName: string;
      assignmentId: string;
      targets: AdminScopeTarget[];
      matchedTarget?: AdminScopeTarget;
      /** Setting prefixes covered by this department-scoped authorization (e.g. `["chat."]` or `["*"]`). */
      settingPrefixes?: readonly string[];
    }
  | {
      mode: "denied";
      reason: string;
    };

export type GrantedAdminPrivilege = Extract<AdminPrivilegeDecision, { mode: "organization" | "department" }>;

const adminPrivilegeSymbol = Symbol("grantedAdminPrivilege");
const originalRoleSymbol = Symbol("originalWorkspaceRole");
type WithAdminPrivilege = ExecutionContext & {
  [adminPrivilegeSymbol]?: GrantedAdminPrivilege;
  [originalRoleSymbol]?: WorkspaceRole | undefined;
};

/** Returns the server-verified admin privilege decision attached by the capability pipeline, if any. */
export function grantedAdminPrivilege(context: ExecutionContext): GrantedAdminPrivilege | undefined {
  return (context as WithAdminPrivilege)[adminPrivilegeSymbol];
}

/**
 * Returns the caller's true underlying workspace role before any temporary pipeline elevation
 * from an organization-wide BP57 admin role assignment.
 */
export function originalWorkspaceRole(context: ExecutionContext): WorkspaceRole | undefined {
  const marked = context as WithAdminPrivilege;
  return originalRoleSymbol in marked ? marked[originalRoleSymbol] : context.role;
}

/**
 * True only for unrestricted organization administrators (system, deployment admin, true owner,
 * baseline org `admin` membership, or an org-wide `Super administrator` assignment) — never for a
 * member elevated by a narrowed BP57 role such as `User management`, `Groups`, or `Help desk`.
 */
export function isUnrestrictedOrgAdmin(context: ExecutionContext): boolean {
  if (context.actor?.kind === "system") return true;
  if (context.delegation && !context.delegation.administer) return false;
  if (context.scopes?.includes("admin")) return true;
  const trueRole = originalWorkspaceRole(context);
  if (administers(trueRole)) return true;
  const grant = grantedAdminPrivilege(context);
  return Boolean(grant && grant.mode === "organization" && grant.roleId === SUPER_ADMIN_ROLE_ID);
}

/** Attaches a server-verified admin privilege decision to a context. Elevates `role` to `"admin"` ONLY for org-wide grants. */
export function withAdminPrivilege<C extends ExecutionContext>(context: C, decision: GrantedAdminPrivilege): C {
  const marked = context as WithAdminPrivilege;
  const origRole = originalRoleSymbol in marked ? marked[originalRoleSymbol] : context.role;
  const next = decision.mode === "organization"
    ? { ...context, role: origRole === "owner" ? "owner" as const : "admin" as const }
    : { ...context };
  return Object.assign(next, {
    [adminPrivilegeSymbol]: decision,
    [originalRoleSymbol]: origRole,
  });
}

/**
 * Strips any outer call's privilege marker AND restores the caller's original `context.role`
 * so nested capability calls evaluate their own authorization cleanly without inheriting elevation.
 */
export function stripAdminPrivilege<C extends ExecutionContext>(context: C): C {
  const marked = context as WithAdminPrivilege;
  if (!(adminPrivilegeSymbol in marked) && !(originalRoleSymbol in marked)) return context;
  const copy = { ...context } as C & WithAdminPrivilege;
  if (originalRoleSymbol in marked) {
    const origRole = marked[originalRoleSymbol];
    if (origRole === undefined) delete copy.role;
    else copy.role = origRole;
    delete copy[originalRoleSymbol];
  }
  delete copy[adminPrivilegeSymbol];
  return copy;
}

export interface AdminPrivilegeService {
  /** Normalized catalog of every declared administrative privilege across all modules and the platform. */
  catalog(): AdminPrivilegeCatalogEntry[];
  /** Looks up one privilege by id. */
  privilege(id: string): AdminPrivilegeCatalogEntry | undefined;
  /** Lists all eight prebuilt roles plus the organization's custom roles. */
  listRoles(workspace: string): Promise<AdminRole[]>;
  /** Looks up one prebuilt or custom role by id. */
  getRole(workspace: string, id: string): Promise<AdminRole | undefined>;
  /** Lists all scoped admin role assignments in `workspace`, enriched with role and principal display details. */
  listAssignments(workspace: string): Promise<AdminRoleAssignment[]>;
  /** Lists role assignments applying to `userId` (direct or via groups) in `workspace`. Set `includeInactive` when inspecting a suspended target for privilege protection. */
  assignmentsForUser(workspace: string, userId: string, options?: { includeInactive?: boolean }): Promise<AdminRoleAssignment[]>;
  /** Evaluates whether `context` holds a declared privilege covering `definition` (and `input`). */
  evaluate(
    context: ExecutionContext,
    definition: CapabilityDefinition,
    input?: unknown,
    options?: { recheckingTask?: boolean },
  ): Promise<AdminPrivilegeDecision>;
  /**
   * Enforces the privilege ceiling when creating or updating a custom role (`ROL-BP-004`):
   * nobody may include a privilege in a custom role that they do not hold themselves.
   */
  assertCanAuthorRole(context: ExecutionContext, requiredPrivileges: readonly string[]): Promise<void>;
  /**
   * Enforces the privilege and scope ceiling (`ROL-BP-004`): nobody may assign to another user/group
   * any privilege or department/organization scope they do not hold themselves.
   */
  assertCanGrant(
    context: ExecutionContext,
    requiredPrivileges: readonly string[],
    scopeKind: AdminRoleScopeKind,
    scopes: readonly AdminScopeTarget[],
  ): Promise<void>;
  /** Enforces that `context` may update or revoke `assignment` without exceeding their own privilege/scope ceiling. */
  assertCanManageAssignment(context: ExecutionContext, assignment: AdminRoleAssignment): Promise<void>;
  /**
   * True when `context` is an unrestricted organization administrator (system, deployment admin,
   * true owner/admin membership, or holder of an active org-wide `Super administrator` assignment).
   */
  isUnrestrictedAdmin(context: ExecutionContext): Promise<boolean>;
  /**
   * Filters `assignments` to those visible to `context`: all assignments for org-wide admins, or
   * only self + strictly-within-scope department assignments for department-scoped admins.
   */
  filterVisibleAssignments(context: ExecutionContext, assignments: readonly AdminRoleAssignment[]): Promise<AdminRoleAssignment[]>;
  /**
   * Returns all member user ids whose primary department is `departmentId` or any active descendant,
   * or `undefined` if `departmentId` does not exist or is archived.
   */
  departmentMemberIds(workspace: string, departmentId: string): Promise<string[] | undefined>;
  /**
   * Returns `"organization"` when `context` holds any of `privilegeIds` org-wide,
   * the active department targets when held at department scope, or `undefined` when not held.
   */
  scopeForPrivileges(
    context: ExecutionContext,
    privilegeIds: readonly string[],
  ): Promise<{ mode: "organization" } | { mode: "department"; targets: AdminScopeTarget[] } | undefined>;
  /**
   * Returns active setting prefixes governed by `context`'s privileges on `departmentId` (when specified) or org-wide.
   * Returns `["*"]` for unrestricted org/department settings access, or specific prefixes such as `["chat."]`.
   */
  settingPrefixesFor(
    context: ExecutionContext,
    target: { scope: "organization" } | { scope: "department"; departmentId: string; requireDescendants?: boolean },
  ): Promise<string[]>;
  /**
   * Returns non-admin member user ids whose primary department falls inside `userId`'s department-scoped
   * assignments carrying any of `privilegeIds` (optionally narrowed to `departmentId` subtree).
   * Returns `undefined` when `userId` holds none of those privileges at department scope.
   */
  scopedMemberIdsForPrivilege(
    workspace: string,
    userId: string,
    privilegeIds: readonly string[],
    departmentId?: string,
  ): Promise<string[] | undefined>;
  /**
   * Returns true iff `userId` holds any of `privilegeIds` organization-wide or over the active department `departmentId`
   * (requiring an `includeDescendants: true` scope when `options.requireDescendants` is set).
   */
  canActOnDepartment(
    workspace: string,
    userId: string,
    privilegeIds: readonly string[],
    departmentId: string,
    options?: { requireDescendants?: boolean },
  ): Promise<boolean>;
  /**
   * Returns the set of active department IDs covered by `userId`'s department-scoped assignments carrying
   * any of `privilegeIds`, or `undefined` when `userId` holds none at department scope.
   */
  activeScopedDepartmentIds(
    workspace: string,
    userId: string,
    privilegeIds: readonly string[],
  ): Promise<Set<string> | undefined>;
  /** Immediately drops cached role/assignment snapshots for `workspace` (or all) and notifies cluster nodes. */
  invalidate(workspace?: string): void;
  /** Returns the signed-in caller's effective administrative standing (`admin.me`, SR-I.2 / Part O.1). */
  myStanding(context: ExecutionContext): Promise<AdminMeResult>;
  /** Returns any organization member's effective administrative standing (used by `admin.me` and Access Review). */
  standingForUser(workspace: string, userId: string): Promise<AdminMeResult | undefined>;
  /**
   * Lists every active person holding `privilege` in `workspace` (organization-wide or over `options.departmentId`),
   * with full explanation of whether held via baseline owner/admin role, direct assignment, or group assignment (`admin.whoCan`, Part O.6).
   */
  whoCan(workspace: string, privilege: string, options?: { departmentId?: string }): Promise<AdminWhoCanResult>;
  /**
   * Returns a transaction-bound view reading live sequential state directly from `store`
   * (preventing SQLite nested-transaction errors and PostgreSQL cross-client reads inside `atomically`).
   */
  withStore(store: AdminRoleRepository & AdminRoleDirectory): AdminPrivilegeService;
  close(): void;
}

export const ADMIN_PRIVILEGES = token<AdminPrivilegeService>(
  "workspace.admin-privileges",
  "declared privilege catalog, admin roles, scoped assignments, and central privilege evaluation",
);

function titleCaseSegment(segment: string): string {
  return segment
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/^./, (char) => char.toUpperCase());
}

/** Derives a clean display name when a privilege omits `name`. */
export function normalizePrivilegeCatalog(manifests: readonly ModuleManifest[]): AdminPrivilegeCatalogEntry[] {
  const entries: AdminPrivilegeCatalogEntry[] = [];
  const seen = new Set<string>();
  const add = (moduleId: string, privilege: AdminPrivilegeDefinition) => {
    if (seen.has(privilege.id)) return;
    seen.add(privilege.id);
    const mod = privilege.module ?? moduleId;
    const parts = privilege.id.split(".");
    const fallbackName = parts.map(titleCaseSegment).join(" ");
    entries.push({
      ...privilege,
      module: mod,
      name: privilege.name?.trim() || fallbackName,
    });
  };
  for (const privilege of platformAdminPrivileges) add("workspace", privilege);
  for (const manifest of manifests) {
    for (const privilege of manifest.privileges ?? []) add(manifest.id, privilege);
  }
  return entries.sort((a, b) => a.module.localeCompare(b.module) || a.id.localeCompare(b.id));
}

function targetCoversDepartment(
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

const SETTING_CAPABILITIES = new Set([
  "admin.setting.list",
  "admin.setting.preview",
  "admin.setting.change",
  "admin.setting.history",
  "admin.context.explainSetting",
]);

/** Incident capabilities whose handler enforces strict per-incident `requiredPrivilege` authorization (Part O.6). */
const INCIDENT_SCOPED_CAPABILITIES = new Set([
  "admin.incident.list",
  "admin.incident.get",
  "admin.incident.acknowledge",
  "admin.incident.assign",
  "admin.incident.resolve",
  "admin.incident.diagnose",
  "admin.incident.remediate",
]);

/** Capabilities that require an explicit `departmentId` when called under a department-scoped privilege. */
const DEPARTMENT_REQUIRED_FOR_SCOPED = new Set([
  "admin.setting.preview",
  "admin.setting.change",
  "admin.setting.history",
  "admin.context.explainSetting",
  "chat.policy.get",
  "chat.policy.update",
]);

/** Capabilities whose `departmentId` input field (when provided) must fall inside the caller's scoped targets. */
const DEPARTMENT_FIELD_CHECKED = new Set([
  "admin.setting.list",
  "admin.setting.preview",
  "admin.setting.change",
  "admin.setting.history",
  "admin.context.explainSetting",
  "chat.policy.get",
  "chat.policy.update",
  "admin.audit.list",
  "admin.audit.export",
  "admin.report.activity",
  "admin.report.apps",
  "admin.report.trends",
  "admin.whoCan",
]);

interface WorkspaceSnapshot {
  rolesById: Map<string, AdminRole>;
  customRoles: AdminRole[];
  assignments: AdminRoleAssignment[];
}

export function createAdminPrivilegeService(options: {
  manifests: readonly ModuleManifest[];
  repository: AdminRoleRepository;
  directory: AdminRoleDirectory;
  notices: Notices;
  now?: () => number;
}): AdminPrivilegeService {
  const { repository, directory, notices } = options;
  const catalogEntries = normalizePrivilegeCatalog(options.manifests);
  const catalogById = new Map(catalogEntries.map((entry) => [entry.id, entry]));
  const orgPrivilegeIds = catalogEntries.filter((entry) => !entry.deploymentOnly).map((entry) => entry.id);

  function materializePrebuiltRoles(): AdminRole[] {
    return prebuiltAdminRoles.map((role) => {
      const resolvedPrivileges = role.allPrivileges
        ? [...orgPrivilegeIds]
        : role.privileges.filter((id) => catalogById.has(id) && !catalogById.get(id)!.deploymentOnly);
      return {
        id: role.id,
        name: role.name,
        description: role.description,
        prebuilt: true,
        ...(role.allPrivileges ? { allPrivileges: true } : {}),
        privileges: resolvedPrivileges,
        departmentScopable: role.departmentScopable,
        version: 1,
      };
    });
  }

  const prebuiltList = materializePrebuiltRoles();
  const prebuiltById = new Map(prebuiltList.map((role) => [role.id, role]));

  function computeDepartmentScopable(privileges: readonly string[]): boolean {
    return privileges.length > 0 && privileges.every((id) => catalogById.get(id)?.departmentScopable === true);
  }

  function hydrateCustomRole(role: AdminRole): AdminRole {
    return {
      ...role,
      prebuilt: false,
      departmentScopable: computeDepartmentScopable(role.privileges),
    };
  }

  async function loadSnapshot(repo: AdminRoleRepository, workspace: string): Promise<WorkspaceSnapshot> {
    // Sequential queries so callers bound to a single PostgreSQL transaction client never pipeline concurrently.
    const rawRoles = await repo.adminRoles(workspace);
    const assignments = await repo.adminRoleAssignments(workspace);
    const customRoles = rawRoles.map(hydrateCustomRole);
    const rolesById = new Map<string, AdminRole>(prebuiltById);
    for (const role of customRoles) rolesById.set(role.id, role);
    return { rolesById, customRoles, assignments };
  }

  const cache: Cache<WorkspaceSnapshot> = createCache({
    notices,
    topic: noticeTopics.permissions,
    ttlMs: ADMIN_PRIVILEGE_CACHE_TTL_MS,
    now: options.now,
    keysOf: (key) => key === "*" ? "all" : [key],
    load: (workspace) => loadSnapshot(repository, workspace),
  });

  function buildService(
    dir: AdminRoleDirectory,
    getSnapshot: (workspace: string) => Promise<WorkspaceSnapshot>,
  ): AdminPrivilegeService {
    async function loadDepartments(workspace: string): Promise<{ departmentsById: Map<string, Department>; activeDepartments: Department[] }> {
      const departments = await dir.departments(workspace, { includeArchived: true });
      return {
        departmentsById: new Map(departments.map((dept) => [dept.id, dept])),
        activeDepartments: departments.filter((dept) => dept.state === "active"),
      };
    }

    function resolveAssignmentPrivileges(
      assignment: AdminRoleAssignment,
      rolesById: ReadonlyMap<string, AdminRole>,
    ): { role: AdminRole | undefined; privileges: string[] } {
      const role = rolesById.get(assignment.roleId);
      if (assignment.privilegesOverride && assignment.privilegesOverride.length > 0) {
        return {
          role,
          privileges: assignment.privilegesOverride.filter((id) => catalogById.has(id) && !catalogById.get(id)!.deploymentOnly),
        };
      }
      if (!role) return { role: undefined, privileges: [] };
      return {
        role,
        privileges: role.privileges.filter((id) => catalogById.has(id) && !catalogById.get(id)!.deploymentOnly),
      };
    }

    async function activeUserAssignments(
      workspace: string,
      userId: string,
      snapshot: WorkspaceSnapshot,
      lookupOptions?: { includeInactive?: boolean },
    ): Promise<{ assignment: AdminRoleAssignment; role: AdminRole | undefined; privileges: string[] }[]> {
      const member = await dir.member(workspace, userId);
      if (!member) return [];
      if (!lookupOptions?.includeInactive && (member.state !== "active" || member.role === "guest")) return [];
      const groups = await dir.groupsOf(workspace, userId);
      const groupSet = new Set(groups);
      const matched: { assignment: AdminRoleAssignment; role: AdminRole | undefined; privileges: string[] }[] = [];
      for (const assignment of snapshot.assignments) {
        const applies = (assignment.principalKind === "user" && assignment.principalId === userId)
          || (assignment.principalKind === "group" && groupSet.has(assignment.principalId));
        if (!applies) continue;
        const resolved = resolveAssignmentPrivileges(assignment, snapshot.rolesById);
        if (resolved.privileges.length > 0) matched.push({ assignment, ...resolved });
      }
      return matched;
    }

    function privilegeMatchesCall(
      priv: AdminPrivilegeCatalogEntry,
      definition: CapabilityDefinition,
      inputRecord: Record<string, unknown>,
    ): boolean {
      if (SETTING_CAPABILITIES.has(definition.id)) {
        if (definition.id === "admin.setting.list") {
          return privilegeCoversCapability(priv, definition) || Boolean(priv.settingPrefixes?.length);
        }
        const key = typeof inputRecord.key === "string" ? inputRecord.key : "";
        if (!key) return privilegeCoversCapability(priv, definition);
        if (priv.settingPrefixes?.length) return privilegeCoversSettingKey(priv, key);
        return privilegeCoversCapability(priv, definition);
      }
      return privilegeCoversCapability(priv, definition);
    }

    function collectCoveredPrefixes(privileges: readonly AdminPrivilegeCatalogEntry[]): string[] | undefined {
      const prefixes = new Set<string>();
      for (const priv of privileges) {
        for (const prefix of priv.settingPrefixes ?? []) prefixes.add(prefix);
      }
      return prefixes.size > 0 ? [...prefixes] : undefined;
    }

    function normalizeTargetList(targets: readonly AdminScopeTarget[]): AdminScopeTarget[] {
      const map = new Map<string, AdminScopeTarget>();
      for (const target of targets) {
        const existing = map.get(target.departmentId);
        if (!existing || (target.includeDescendants && !existing.includeDescendants)) {
          map.set(target.departmentId, { departmentId: target.departmentId, includeDescendants: target.includeDescendants });
        }
      }
      return [...map.values()];
    }

    function firstMatchingTarget(
      targets: readonly AdminScopeTarget[],
      departmentId: string,
      departmentsById: ReadonlyMap<string, Department>,
    ): AdminScopeTarget | undefined {
      const targetDept = departmentsById.get(departmentId);
      if (!targetDept || targetDept.state !== "active") return undefined;
      return targets.find((target) => targetCoversDepartment(target, targetDept, departmentsById));
    }

    async function isCallerUnrestricted(context: ExecutionContext): Promise<boolean> {
      if (isUnrestrictedOrgAdmin(context)) return true;
      if (context.actor.kind === "service") return false;
      if (context.delegation && !context.delegation.administer) return false;
      const snapshot = await getSnapshot(context.workspace);
      const active = await activeUserAssignments(context.workspace, context.actor.id, snapshot);
      return active.some((entry) => entry.assignment.scopeKind === "organization" && entry.role?.allPrivileges === true);
    }

    const service: AdminPrivilegeService = {
      catalog: () => catalogEntries.map((entry) => ({ ...entry })),
      privilege: (id) => catalogById.get(id),

      async listRoles(workspace) {
        const snapshot = await getSnapshot(workspace);
        return [...prebuiltList, ...snapshot.customRoles];
      },

      async getRole(workspace, id) {
        if (isPrebuiltAdminRoleId(id)) return prebuiltById.get(id);
        const snapshot = await getSnapshot(workspace);
        return snapshot.rolesById.get(id);
      },

      async listAssignments(workspace) {
        const snapshot = await getSnapshot(workspace);
        const members = await dir.members(workspace);
        const groups = await dir.groups(workspace);
        const membersById = new Map(members.map((m) => [m.userId, m]));
        const groupsById = new Map(groups.map((g) => [g.id, g]));
        return snapshot.assignments.map((assignment) => {
          const { role, privileges } = resolveAssignmentPrivileges(assignment, snapshot.rolesById);
          const principal = assignment.principalKind === "user"
            ? membersById.get(assignment.principalId)
            : groupsById.get(assignment.principalId);
          return {
            ...assignment,
            ...(role ? { roleName: role.name, rolePrebuilt: role.prebuilt } : {}),
            ...(principal?.name ? { principalName: principal.name } : {}),
            ...(principal?.email ? { principalEmail: principal.email } : {}),
            effectivePrivileges: privileges,
          };
        });
      },

      async assignmentsForUser(workspace, userId, lookupOptions) {
        const snapshot = await getSnapshot(workspace);
        const matched = await activeUserAssignments(workspace, userId, snapshot, lookupOptions);
        return matched.map(({ assignment, role, privileges }) => ({
          ...assignment,
          ...(role ? { roleName: role.name, rolePrebuilt: role.prebuilt } : {}),
          effectivePrivileges: privileges,
        }));
      },

      async evaluate(context, definition, input, evalOptions) {
        if (!definition.administrative) return { mode: "bypass" };
        if (context.actor.kind === "system" || context.setup) return { mode: "bypass" };
        const inputRecord = input && typeof input === "object" && !Array.isArray(input)
          ? (input as Record<string, unknown>)
          : {};
        // Self-service exceptions explicitly permitted for non-admin members on admin-tagged queries.
        if (definition.id === "admin.setting.list" && inputRecord.scope === "user") return { mode: "bypass" };
        if (definition.id === "admin.role.assignment.list" && inputRecord.mine === true) return { mode: "bypass" };
        // `drive.samples.ensure` validates its empty-object schema first, returns an existing personal sample set
        // (with `checklistUpdates: "paused"`) to a demoted former admin, and delegates new provisioning auth to `admin.setup.get`.
        if (definition.id === "drive.samples.ensure") return { mode: "bypass" };

        // Delegated OAuth/MCP apps must explicitly carry the `administer` permission to invoke administrative capabilities.
        if (context.delegation && !context.delegation.administer) {
          return { mode: "denied", reason: "Only the organization's administrators may perform this action; this connected app was not granted the administer permission." };
        }

        if (context.scopes.includes("admin")) {
          return { mode: "organization", privilegeId: "*", roleId: "deployment:admin", roleName: "Deployment administrator" };
        }
        const trueRole = originalWorkspaceRole(context);
        if (trueRole === "owner") {
          return { mode: "organization", privilegeId: "*", roleId: "owner", roleName: "Owner" };
        }
        if (trueRole === "admin") {
          // Existing `admin` members map automatically to the prebuilt `Super administrator` role (ROL-BP-002, ROL-BP-004).
          const superRole = prebuiltById.get(SUPER_ADMIN_ROLE_ID)!;
          const matchedPriv = superRole.privileges
            .map((id) => catalogById.get(id))
            .find((priv): priv is AdminPrivilegeCatalogEntry => Boolean(priv && privilegeMatchesCall(priv, definition, inputRecord)));
          return {
            mode: "organization",
            privilegeId: matchedPriv?.id ?? "*",
            roleId: SUPER_ADMIN_ROLE_ID,
            roleName: superRole.name,
          };
        }

        if (context.actor.kind === "service") {
          return { mode: "denied", reason: "Only the organization's administrators or members holding the required administrative privilege may perform this action." };
        }

        const snapshot = await getSnapshot(context.workspace);
        const active = await activeUserAssignments(context.workspace, context.actor.id, snapshot);
        if (!active.length) {
          return { mode: "denied", reason: "Only the organization's administrators or members holding the required administrative privilege may perform this action." };
        }

        // 1. Check organization-wide role assignments first.
        const orgMatchingPrivs: AdminPrivilegeCatalogEntry[] = [];
        let orgFirstMatch: { priv: AdminPrivilegeCatalogEntry; assignment: AdminRoleAssignment; role: AdminRole | undefined } | undefined;
        for (const entry of active) {
          if (entry.assignment.scopeKind !== "organization") continue;
          for (const privId of entry.privileges) {
            const priv = catalogById.get(privId);
            if (!priv || !privilegeMatchesCall(priv, definition, inputRecord)) continue;
            orgMatchingPrivs.push(priv);
            orgFirstMatch ??= { priv, assignment: entry.assignment, role: entry.role };
          }
        }
        if (orgFirstMatch) {
          const hasFullSettings = orgMatchingPrivs.some((p) => p.id === "admin.settings.manage" || p.settingPrefixes?.includes("*"));
          return {
            mode: "organization",
            privilegeId: orgFirstMatch.priv.id,
            roleId: orgFirstMatch.assignment.roleId,
            roleName: orgFirstMatch.role?.name ?? orgFirstMatch.assignment.roleId,
            assignmentId: orgFirstMatch.assignment.id,
            ...(SETTING_CAPABILITIES.has(definition.id) && !hasFullSettings
              ? { settingPrefixes: collectCoveredPrefixes(orgMatchingPrivs) }
              : {}),
          };
        }

        // Part O.6: Any org-wide specialist administrator (e.g. a holder of `mail.policy.manage`)
        // may enter incident capabilities; the incident handler strictly filters and checks `incident.requiredPrivilege`.
        if (INCIDENT_SCOPED_CAPABILITIES.has(definition.id)) {
          const orgEntry = active.find((entry) => entry.assignment.scopeKind === "organization" && entry.privileges.length > 0);
          if (orgEntry) {
            return {
              mode: "organization",
              privilegeId: orgEntry.privileges[0],
              roleId: orgEntry.assignment.roleId,
              roleName: orgEntry.role?.name ?? orgEntry.assignment.roleId,
              assignmentId: orgEntry.assignment.id,
            };
          }
        }

        // 2. Check department-scoped role assignments (only privileges explicitly marked `departmentScopable: true`).
        const deptTargets: AdminScopeTarget[] = [];
        const deptMatchingPrivs: AdminPrivilegeCatalogEntry[] = [];
        let deptFirstMatch: { priv: AdminPrivilegeCatalogEntry; assignment: AdminRoleAssignment; role: AdminRole | undefined } | undefined;
        for (const entry of active) {
          if (entry.assignment.scopeKind !== "department" || !entry.assignment.scopes.length) continue;
          for (const privId of entry.privileges) {
            const priv = catalogById.get(privId);
            if (!priv || !priv.departmentScopable || !privilegeMatchesCall(priv, definition, inputRecord)) continue;
            deptMatchingPrivs.push(priv);
            deptFirstMatch ??= { priv, assignment: entry.assignment, role: entry.role };
            deptTargets.push(...entry.assignment.scopes);
          }
        }
        if (!deptFirstMatch) {
          return { mode: "denied", reason: "You do not hold an administrative privilege covering this action." };
        }

        const normalizedTargets = normalizeTargetList(deptTargets);
        let matchedTarget: AdminScopeTarget | undefined;

        if (!evalOptions?.recheckingTask) {
          if (definition.id === "admin.setting.exception.order.get" || definition.id === "admin.setting.exception.order.set") {
            return { mode: "denied", reason: "Your administrative privilege is scoped to departments and cannot manage organization group exception precedence." };
          }
          const rawGroupId = typeof inputRecord.groupId === "string" ? inputRecord.groupId.trim() : "";
          const hasSettingsDepartment = deptMatchingPrivs.some((p) => p.id === "settings.department");
          if (definition.id === "admin.setting.list") {
            const requestedScope = typeof inputRecord.scope === "string" ? inputRecord.scope : "";
            if (requestedScope !== "department" && !(requestedScope === "group" && rawGroupId && hasSettingsDepartment)) {
              return { mode: "denied", reason: "Your administrative privilege is scoped to specific departments and cannot read organization-wide settings." };
            }
          }
          if (definition.id === "admin.context.explainSetting") {
            const requestedScope = typeof inputRecord.scope === "string" ? inputRecord.scope : "";
            if (requestedScope && requestedScope !== "department") {
              return { mode: "denied", reason: "Your administrative privilege is scoped to specific departments and cannot inspect organization, group, or user settings." };
            }
            if (typeof inputRecord.userId === "string" && inputRecord.userId.trim()) {
              return { mode: "denied", reason: "Your administrative privilege is scoped to specific departments and cannot inspect individual user settings." };
            }
          }
          let groupDepartmentMatched = false;
          if (SETTING_CAPABILITIES.has(definition.id) && rawGroupId) {
            if (!hasSettingsDepartment) {
              return { mode: "denied", reason: "Your administrative privilege is scoped to departments and cannot modify group policy exceptions." };
            }
            const group = dir.group
              ? await dir.group(context.workspace, rawGroupId)
              : (await dir.groups(context.workspace)).find((g) => g.id === rawGroupId);
            if (!group || group.kind !== "department" || !group.departmentId) {
              return { mode: "denied", reason: "Your administrative privilege is scoped to departments and can only manage policy exceptions on department groups inside your assigned scope." };
            }
            const { departmentsById } = await loadDepartments(context.workspace);
            const settingsDeptTargets: AdminScopeTarget[] = [];
            for (const entry of active) {
              if (entry.assignment.scopeKind !== "department" || !entry.assignment.scopes.length) continue;
              if (entry.privileges.includes("settings.department")) {
                settingsDeptTargets.push(...entry.assignment.scopes);
              }
            }
            const requiredGroupTarget: AdminScopeTarget = {
              departmentId: group.departmentId,
              includeDescendants: Boolean(group.includeDescendants),
            };
            matchedTarget = normalizeTargetList(settingsDeptTargets).find((candidate) =>
              targetContainsTarget(candidate, requiredGroupTarget, departmentsById),
            );
            if (!matchedTarget) {
              return { mode: "denied", reason: "This department group is outside your assigned administrative scope." };
            }
            groupDepartmentMatched = true;
          }
          const rawDeptId = typeof inputRecord.departmentId === "string" ? inputRecord.departmentId.trim() : "";
          if (DEPARTMENT_REQUIRED_FOR_SCOPED.has(definition.id) && !rawDeptId && !groupDepartmentMatched) {
            return { mode: "denied", reason: "Your administrative privilege is scoped to specific departments and cannot change organization-wide settings." };
          }
          if (DEPARTMENT_FIELD_CHECKED.has(definition.id) && rawDeptId) {
            const { departmentsById } = await loadDepartments(context.workspace);
            matchedTarget = firstMatchingTarget(normalizedTargets, rawDeptId, departmentsById);
            if (!matchedTarget) {
              return { mode: "denied", reason: "This department is outside your assigned administrative scope." };
            }
          }
        }

        return {
          mode: "department",
          privilegeId: deptFirstMatch.priv.id,
          roleId: deptFirstMatch.assignment.roleId,
          roleName: deptFirstMatch.role?.name ?? deptFirstMatch.assignment.roleId,
          assignmentId: deptFirstMatch.assignment.id,
          targets: normalizedTargets,
          ...(matchedTarget ? { matchedTarget } : {}),
          ...(SETTING_CAPABILITIES.has(definition.id)
            ? { settingPrefixes: collectCoveredPrefixes(deptMatchingPrivs) }
            : {}),
        };
      },

      async assertCanAuthorRole(context, requiredPrivileges) {
        if (!requiredPrivileges.length) {
          throw new WorkspaceError("invalid_input", "Select at least one declared administrative privilege.");
        }
        for (const privId of requiredPrivileges) {
          const entry = catalogById.get(privId);
          if (!entry) throw new WorkspaceError("invalid_input", `Unknown administrative privilege: ${privId}.`);
          if (entry.deploymentOnly) {
            throw new WorkspaceError("forbidden", `The deployment-only privilege "${privId}" cannot be delegated through organization admin roles.`);
          }
        }
        if (await isCallerUnrestricted(context)) return;

        const snapshot = await getSnapshot(context.workspace);
        const active = await activeUserAssignments(context.workspace, context.actor.id, snapshot);
        const heldPrivs = new Set<string>();
        for (const entry of active) {
          for (const privId of entry.privileges) {
            if (entry.assignment.scopeKind === "organization" || catalogById.get(privId)?.departmentScopable) {
              heldPrivs.add(privId);
            }
          }
        }
        for (const privId of requiredPrivileges) {
          if (!heldPrivs.has(privId)) {
            throw new WorkspaceError("forbidden", `You cannot include privilege "${privId}" in a custom role because you do not hold it yourself.`);
          }
        }
      },

      async assertCanGrant(context, requiredPrivileges, scopeKind, scopes) {
        if (!requiredPrivileges.length) {
          throw new WorkspaceError("invalid_input", "Select at least one declared administrative privilege.");
        }
        for (const privId of requiredPrivileges) {
          const entry = catalogById.get(privId);
          if (!entry) throw new WorkspaceError("invalid_input", `Unknown administrative privilege: ${privId}.`);
          if (entry.deploymentOnly) {
            throw new WorkspaceError("forbidden", `The deployment-only privilege "${privId}" cannot be delegated through organization admin roles.`);
          }
          if (scopeKind === "department" && !entry.departmentScopable) {
            throw new WorkspaceError("invalid_input", `Privilege "${privId}" applies organization-wide and cannot be scoped to departments.`);
          }
        }
        if (scopeKind === "department" && scopes.length === 0) {
          throw new WorkspaceError("invalid_input", "A department-scoped role assignment requires at least one department target.");
        }
        if (scopeKind === "organization" && scopes.length > 0) {
          throw new WorkspaceError("invalid_input", "An organization-wide role assignment must not specify department targets.");
        }

        if (await isCallerUnrestricted(context)) return;

        const snapshot = await getSnapshot(context.workspace);
        const active = await activeUserAssignments(context.workspace, context.actor.id, snapshot);
        const callerOrgPrivs = new Set<string>();
        const callerDeptTargetsByPriv = new Map<string, AdminScopeTarget[]>();
        for (const entry of active) {
          if (entry.assignment.scopeKind === "organization") {
            for (const privId of entry.privileges) callerOrgPrivs.add(privId);
          } else if (entry.assignment.scopeKind === "department") {
            for (const privId of entry.privileges) {
              if (!catalogById.get(privId)?.departmentScopable) continue;
              const list = callerDeptTargetsByPriv.get(privId) ?? [];
              list.push(...entry.assignment.scopes);
              callerDeptTargetsByPriv.set(privId, list);
            }
          }
        }

        const { departmentsById } = scopeKind === "department" ? await loadDepartments(context.workspace) : { departmentsById: new Map<string, Department>() };
        for (const privId of requiredPrivileges) {
          if (callerOrgPrivs.has(privId)) continue;
          if (scopeKind === "organization") {
            throw new WorkspaceError("forbidden", `You cannot grant privilege "${privId}" organization-wide because you do not hold it organization-wide.`);
          }
          const heldTargets = callerDeptTargetsByPriv.get(privId) ?? [];
          const allCovered = scopes.every((requested) =>
            heldTargets.some((held) => targetContainsTarget(held, requested, departmentsById)),
          );
          if (!allCovered) {
            throw new WorkspaceError("forbidden", `You cannot grant privilege "${privId}" outside your own department scope.`);
          }
        }
      },

      async assertCanManageAssignment(context, assignment) {
        if (await isCallerUnrestricted(context)) return;
        const snapshot = await getSnapshot(context.workspace);
        const { privileges } = resolveAssignmentPrivileges(assignment, snapshot.rolesById);
        if (!privileges.length) {
          throw new WorkspaceError("forbidden", "Only an organization owner or Super administrator can manage assignments with unresolved privileges.");
        }
        await service.assertCanGrant(context, privileges, assignment.scopeKind, assignment.scopes);
      },

      isUnrestrictedAdmin: (context) => isCallerUnrestricted(context),

      async filterVisibleAssignments(context, assignments) {
        if (await isCallerUnrestricted(context)) return [...assignments];
        const manageScope = await service.scopeForPrivileges(context, ["admin.roles.manage", "adminscopes.manage"]);
        if (manageScope?.mode === "organization") return [...assignments];
        if (!manageScope || manageScope.mode !== "department") {
          return assignments.filter((a) => a.principalKind === "user" && a.principalId === context.actor.id);
        }
        const { departmentsById } = await loadDepartments(context.workspace);
        const callerGroups = new Set(await dir.groupsOf(context.workspace, context.actor.id));
        return assignments.filter((a) => {
          if ((a.principalKind === "user" && a.principalId === context.actor.id)
            || (a.principalKind === "group" && callerGroups.has(a.principalId))) {
            return true;
          }
          if (a.scopeKind !== "department" || !a.scopes.length) return false;
          return a.scopes.every((target) =>
            manageScope.targets.some((held) => targetContainsTarget(held, target, departmentsById)),
          );
        });
      },

      async departmentMemberIds(workspace, departmentId) {
        const { departmentsById, activeDepartments } = await loadDepartments(workspace);
        const root = departmentsById.get(departmentId);
        if (!root || root.state !== "active") return undefined;
        const covered = new Set<string>();
        for (const dept of activeDepartments) {
          if (isDescendantPath(dept.path, root.path)) covered.add(dept.id);
        }
        const memberDeptMap = await dir.allMemberDepartments(workspace);
        const result: string[] = [];
        for (const [userId, info] of memberDeptMap) {
          if (info.primaryDepartmentId && covered.has(info.primaryDepartmentId)) result.push(userId);
        }
        return result.sort();
      },

      async canActOnDepartment(workspace, userId, privilegeIds, departmentId, options) {
        const wanted = new Set(privilegeIds);
        const { departmentsById } = await loadDepartments(workspace);
        const requested = departmentsById.get(departmentId);
        if (!requested || requested.state !== "active") return false;
        const member = await dir.member(workspace, userId);
        if (!member || member.state !== "active" || member.role === "guest") return false;
        if (administers(member.role)) return true;
        const snapshot = await getSnapshot(workspace);
        const active = await activeUserAssignments(workspace, userId, snapshot);
        const requestedTarget: AdminScopeTarget = {
          departmentId,
          includeDescendants: Boolean(options?.requireDescendants),
        };
        for (const entry of active) {
          if (entry.assignment.scopeKind === "organization") {
            if (entry.privileges.some((id) => wanted.has(id))) return true;
          } else if (entry.assignment.scopeKind === "department") {
            const hasScopable = entry.privileges.some((id) => wanted.has(id) && catalogById.get(id)?.departmentScopable);
            if (!hasScopable) continue;
            const activeScopes = entry.assignment.scopes.filter((t) => departmentsById.get(t.departmentId)?.state === "active");
            if (activeScopes.some((t) => targetContainsTarget(t, requestedTarget, departmentsById))) return true;
          }
        }
        return false;
      },

      async activeScopedDepartmentIds(workspace, userId, privilegeIds) {
        const wanted = new Set(privilegeIds);
        const snapshot = await getSnapshot(workspace);
        const active = await activeUserAssignments(workspace, userId, snapshot);
        const targets: AdminScopeTarget[] = [];
        for (const entry of active) {
          if (entry.assignment.scopeKind !== "department") continue;
          const hasMatch = entry.privileges.some((id) => wanted.has(id) && catalogById.get(id)?.departmentScopable);
          if (hasMatch) targets.push(...entry.assignment.scopes);
        }
        if (!targets.length) return undefined;
        const { departmentsById, activeDepartments } = await loadDepartments(workspace);
        const covered = new Set<string>();
        for (const target of targets) {
          const root = departmentsById.get(target.departmentId);
          if (!root || root.state !== "active") continue;
          if (!target.includeDescendants) {
            covered.add(root.id);
            continue;
          }
          for (const dept of activeDepartments) {
            if (isDescendantPath(dept.path, root.path)) covered.add(dept.id);
          }
        }
        return covered;
      },

      async scopeForPrivileges(context, privilegeIds) {
        if (context.delegation && !context.delegation.administer) {
          return undefined;
        }
        if (await isCallerUnrestricted(context)) {
          return { mode: "organization" };
        }
        const wanted = new Set(privilegeIds);
        const snapshot = await getSnapshot(context.workspace);
        const active = await activeUserAssignments(context.workspace, context.actor.id, snapshot);
        const deptTargets: AdminScopeTarget[] = [];
        for (const entry of active) {
          const matches = entry.privileges.some((id) => wanted.has(id));
          if (!matches) continue;
          if (entry.assignment.scopeKind === "organization") return { mode: "organization" };
          if (entry.assignment.scopeKind === "department" && entry.privileges.some((id) => wanted.has(id) && catalogById.get(id)?.departmentScopable)) {
            deptTargets.push(...entry.assignment.scopes);
          }
        }
        if (deptTargets.length > 0) {
          const { departmentsById } = await loadDepartments(context.workspace);
          const activeTargets = deptTargets.filter((t) => departmentsById.get(t.departmentId)?.state === "active");
          if (activeTargets.length > 0) return { mode: "department", targets: normalizeTargetList(activeTargets) };
        }
        return undefined;
      },

      async settingPrefixesFor(context, target) {
        if (context.delegation && !context.delegation.administer) {
          return [];
        }
        if (await isCallerUnrestricted(context)) {
          return ["*"];
        }
        const snapshot = await getSnapshot(context.workspace);
        const active = await activeUserAssignments(context.workspace, context.actor.id, snapshot);
        const departmentsById = target.scope === "department" ? (await loadDepartments(context.workspace)).departmentsById : undefined;
        const prefixes = new Set<string>();
        for (const entry of active) {
          if (entry.assignment.scopeKind === "organization") {
            for (const privId of entry.privileges) {
              const priv = catalogById.get(privId);
              if (!priv) continue;
              if (priv.id === "admin.settings.manage") prefixes.add("*");
              for (const p of priv.settingPrefixes ?? []) prefixes.add(p);
            }
          } else if (target.scope === "department" && entry.assignment.scopeKind === "department") {
            const requestedTarget: AdminScopeTarget = {
              departmentId: target.departmentId,
              includeDescendants: Boolean(target.requireDescendants),
            };
            const matched = entry.assignment.scopes.find((candidate) => targetContainsTarget(candidate, requestedTarget, departmentsById!));
            if (!matched) continue;
            for (const privId of entry.privileges) {
              const priv = catalogById.get(privId);
              if (!priv?.departmentScopable) continue;
              for (const p of priv.settingPrefixes ?? []) prefixes.add(p);
            }
          }
        }
        return [...prefixes];
      },

      async scopedMemberIdsForPrivilege(workspace, userId, privilegeIds, departmentId) {
        const wanted = new Set(privilegeIds);
        const snapshot = await getSnapshot(workspace);
        const active = await activeUserAssignments(workspace, userId, snapshot);
        const targets: AdminScopeTarget[] = [];
        for (const entry of active) {
          if (entry.assignment.scopeKind !== "department") continue;
          const hasMatch = entry.privileges.some((id) => wanted.has(id) && catalogById.get(id)?.departmentScopable);
          if (hasMatch) targets.push(...entry.assignment.scopes);
        }
        if (!targets.length) return undefined;

        const { departmentsById, activeDepartments } = await loadDepartments(workspace);
        const covered = new Set<string>();
        for (const target of targets) {
          const root = departmentsById.get(target.departmentId);
          if (!root || root.state !== "active") continue;
          if (!target.includeDescendants) {
            covered.add(root.id);
            continue;
          }
          for (const dept of activeDepartments) {
            if (isDescendantPath(dept.path, root.path)) covered.add(dept.id);
          }
        }

        let filterSet = covered;
        if (departmentId) {
          const requested = departmentsById.get(departmentId);
          if (!requested || requested.state !== "active" || !covered.has(requested.id)) return [];
          filterSet = new Set<string>();
          for (const dept of activeDepartments) {
            if (isDescendantPath(dept.path, requested.path) && covered.has(dept.id)) filterSet.add(dept.id);
          }
        }

        const allMembers = await dir.members(workspace);
        const memberDeptMap = await dir.allMemberDepartments(workspace);
        const result: string[] = [];
        for (const member of allMembers) {
          if (administers(member.role)) continue;
          const primary = memberDeptMap.get(member.userId)?.primaryDepartmentId;
          if (primary && filterSet.has(primary)) result.push(member.userId);
        }
        return result.sort();
      },

      invalidate(workspace) {
        if (workspace) {
          cache.drop(workspace);
          notices.notify(noticeTopics.permissions, workspace);
        } else {
          cache.drop();
          notices.notify(noticeTopics.permissions, "*");
        }
      },

      async standingForUser(workspace, userId) {
        const member = await dir.member(workspace, userId);
        if (!member) return undefined;
        const snapshot = await getSnapshot(workspace);
        const active = await activeUserAssignments(workspace, userId, snapshot);
        const groups = active.some((entry) => entry.assignment.principalKind === "group")
          ? await dir.groups(workspace)
          : [];
        const groupsById = new Map(groups.map((g) => [g.id, g]));

        const roles: AdminMeRoleEntry[] = [];
        const orgWide = new Set<string>();
        const deptScopesByPriv = new Map<string, AdminScopeTarget[]>();
        let unrestricted = false;

        if (member.state === "active" && member.role === "owner") {
          unrestricted = true;
          for (const id of orgPrivilegeIds) orgWide.add(id);
          roles.push({
            roleId: "owner",
            roleName: "Owner",
            prebuilt: true,
            source: "workspace_role",
            scopeKind: "organization",
            scopes: [],
            privileges: [...orgPrivilegeIds].sort(),
          });
        } else if (member.state === "active" && member.role === "admin") {
          unrestricted = true;
          const superRole = prebuiltById.get(SUPER_ADMIN_ROLE_ID)!;
          for (const id of superRole.privileges) orgWide.add(id);
          roles.push({
            roleId: SUPER_ADMIN_ROLE_ID,
            roleName: superRole.name,
            prebuilt: true,
            source: "workspace_role",
            scopeKind: "organization",
            scopes: [],
            privileges: [...superRole.privileges].sort(),
          });
        }

        const { departmentsById } = active.some((entry) => entry.assignment.scopeKind === "department")
          ? await loadDepartments(workspace)
          : { departmentsById: new Map<string, Department>() };

        for (const entry of active) {
          const roleName = entry.role?.name ?? entry.assignment.roleId;
          const prebuilt = entry.role?.prebuilt ?? isPrebuiltAdminRoleId(entry.assignment.roleId);
          const viaGroup = entry.assignment.principalKind === "group"
            ? groupsById.get(entry.assignment.principalId)
            : undefined;
          const activeScopes = entry.assignment.scopeKind === "department"
            ? entry.assignment.scopes.filter((s) => departmentsById.get(s.departmentId)?.state === "active")
            : [];
          if (entry.assignment.scopeKind === "department" && activeScopes.length === 0) continue;
          if (entry.assignment.scopeKind === "organization") {
            if (entry.role?.allPrivileges === true) unrestricted = true;
            for (const privId of entry.privileges) orgWide.add(privId);
          } else if (entry.assignment.scopeKind === "department") {
            for (const privId of entry.privileges) {
              if (!catalogById.get(privId)?.departmentScopable) continue;
              const list = deptScopesByPriv.get(privId) ?? [];
              list.push(...activeScopes);
              deptScopesByPriv.set(privId, list);
            }
          }
          roles.push({
            assignmentId: entry.assignment.id,
            roleId: entry.assignment.roleId,
            roleName,
            prebuilt,
            source: entry.assignment.principalKind === "user" ? "direct" : "group",
            ...(viaGroup ? { viaGroupId: viaGroup.id, viaGroupName: viaGroup.name } : {}),
            scopeKind: entry.assignment.scopeKind,
            scopes: activeScopes.map((s) => ({ ...s })),
            privileges: [...entry.privileges].sort(),
          });
        }

        const departmentScopes: { privilege: string; scopes: AdminScopeTarget[] }[] = [];
        const allPrivs = new Set<string>(orgWide);
        for (const [privilege, targets] of [...deptScopesByPriv.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
          allPrivs.add(privilege);
          if (!orgWide.has(privilege)) {
            departmentScopes.push({ privilege, scopes: normalizeTargetList(targets) });
          }
        }
        const orgWidePrivileges = [...orgWide].sort();
        const privileges = [...allPrivs].sort();
        return {
          workspace,
          userId,
          workspaceRole: member.role,
          isUnrestrictedAdmin: unrestricted,
          hasAnyAdminAccess: unrestricted || privileges.length > 0,
          orgWidePrivileges,
          privileges,
          departmentScopes,
          roles,
        };
      },

      async myStanding(context) {
        // Non-administering delegated app tokens must NEVER report administrative standing or privileges.
        if (context.delegation && !context.delegation.administer) {
          return {
            workspace: context.workspace,
            userId: context.actor.id,
            workspaceRole: originalWorkspaceRole(context) ?? "member",
            isUnrestrictedAdmin: false,
            hasAnyAdminAccess: false,
            orgWidePrivileges: [],
            privileges: [],
            departmentScopes: [],
            roles: [],
          };
        }
        if (context.actor.kind === "system" || context.scopes.includes("admin")) {
          const allPrivs = [...orgPrivilegeIds].sort();
          return {
            workspace: context.workspace,
            userId: context.actor.id,
            workspaceRole: originalWorkspaceRole(context) ?? "admin",
            isUnrestrictedAdmin: true,
            hasAnyAdminAccess: true,
            orgWidePrivileges: allPrivs,
            privileges: allPrivs,
            departmentScopes: [],
            roles: [{
              roleId: context.actor.kind === "system" ? "system" : "deployment:admin",
              roleName: context.actor.kind === "system" ? "System" : "Deployment administrator",
              prebuilt: true,
              source: "workspace_role",
              scopeKind: "organization",
              scopes: [],
              privileges: allPrivs,
            }],
          };
        }
        if (context.actor.kind === "service") {
          return {
            workspace: context.workspace,
            userId: context.actor.id,
            workspaceRole: originalWorkspaceRole(context) ?? "member",
            isUnrestrictedAdmin: false,
            hasAnyAdminAccess: false,
            orgWidePrivileges: [],
            privileges: [],
            departmentScopes: [],
            roles: [],
          };
        }
        const standing = await service.standingForUser(context.workspace, context.actor.id);
        if (!standing) {
          return {
            workspace: context.workspace,
            userId: context.actor.id,
            workspaceRole: originalWorkspaceRole(context) ?? "guest",
            isUnrestrictedAdmin: false,
            hasAnyAdminAccess: false,
            orgWidePrivileges: [],
            privileges: [],
            departmentScopes: [],
            roles: [],
          };
        }
        return standing;
      },

      async whoCan(workspace, privilegeId, whoOptions) {
        const priv = catalogById.get(privilegeId);
        if (!priv) {
          throw new WorkspaceError("invalid_input", `Unknown administrative privilege: ${privilegeId}.`);
        }
        const departmentId = whoOptions?.departmentId?.trim() || undefined;
        const { departmentsById } = await loadDepartments(workspace);
        if (departmentId) {
          const dept = departmentsById.get(departmentId);
          if (!dept || dept.state !== "active") {
            throw new WorkspaceError("not_found", `Department not found: ${departmentId}.`);
          }
        }

        const snapshot = await getSnapshot(workspace);
        const allMembers = await dir.members(workspace);
        const matchingAssignments: {
          assignment: AdminRoleAssignment;
          role: AdminRole | undefined;
          privileges: string[];
          effectiveScopes: AdminScopeTarget[];
        }[] = [];
        let needsGroups = false;
        for (const assignment of snapshot.assignments) {
          const resolved = resolveAssignmentPrivileges(assignment, snapshot.rolesById);
          if (!resolved.privileges.includes(privilegeId)) continue;
          let effectiveScopes: AdminScopeTarget[] = [];
          if (assignment.scopeKind === "department") {
            if (!priv.departmentScopable) continue;
            const activeTargets = assignment.scopes.filter((t) => departmentsById.get(t.departmentId)?.state === "active");
            if (activeTargets.length === 0) continue;
            if (departmentId) {
              const matchedTargets = activeTargets.filter((t) => Boolean(firstMatchingTarget([t], departmentId, departmentsById)));
              if (matchedTargets.length === 0) continue;
              effectiveScopes = matchedTargets;
            } else {
              effectiveScopes = activeTargets;
            }
          }
          matchingAssignments.push({ assignment, ...resolved, effectiveScopes });
          if (assignment.principalKind === "group") needsGroups = true;
        }

        const groups = needsGroups ? await dir.groups(workspace) : [];
        const groupsById = new Map(groups.map((g) => [g.id, g]));
        const holders: AdminWhoCanHolder[] = [];

        for (const member of allMembers) {
          if (member.state !== "active" || member.role === "guest") continue;
          const via: AdminWhoCanHolder["via"] = [];
          let hasOrgWide = false;
          const deptTargets: AdminScopeTarget[] = [];

          if (!priv.deploymentOnly && administers(member.role)) {
            hasOrgWide = true;
            via.push({
              source: "workspace_role",
              roleId: member.role === "owner" ? "owner" : SUPER_ADMIN_ROLE_ID,
              roleName: member.role === "owner" ? "Owner" : prebuiltById.get(SUPER_ADMIN_ROLE_ID)!.name,
            });
          }

          let userGroups: Set<string> | undefined;
          for (const entry of matchingAssignments) {
            if (entry.assignment.principalKind === "user") {
              if (entry.assignment.principalId !== member.userId) continue;
            } else {
              if (!userGroups) {
                userGroups = new Set(await dir.groupsOf(workspace, member.userId));
              }
              if (!userGroups.has(entry.assignment.principalId)) continue;
            }
            if (entry.assignment.scopeKind === "organization") {
              hasOrgWide = true;
            } else {
              deptTargets.push(...entry.effectiveScopes);
            }
            const group = entry.assignment.principalKind === "group"
              ? groupsById.get(entry.assignment.principalId)
              : undefined;
            via.push({
              source: entry.assignment.principalKind === "user" ? "direct" : "group",
              roleId: entry.assignment.roleId,
              roleName: entry.role?.name ?? entry.assignment.roleId,
              assignmentId: entry.assignment.id,
              ...(group ? { groupId: group.id, groupName: group.name } : {}),
            });
          }

          if (via.length > 0) {
            holders.push({
              userId: member.userId,
              name: member.name ?? member.userId,
              ...(member.email ? { email: member.email } : {}),
              workspaceRole: member.role,
              scopeKind: hasOrgWide ? "organization" : "department",
              scopes: hasOrgWide ? [] : normalizeTargetList(deptTargets),
              via,
            });
          }
        }

        holders.sort((a, b) => a.name.localeCompare(b.name) || a.userId.localeCompare(b.userId));
        return {
          workspace,
          privilege: privilegeId,
          ...(departmentId ? { departmentId } : {}),
          holders,
        };
      },

      withStore(txStore) {
        return buildService(txStore, (workspace) => loadSnapshot(txStore, workspace));
      },

      close() {
        cache.close();
      },
    };

    return service;
  }

  return buildService(directory, (workspace) => cache.get(workspace));
}

export { DEPARTMENT_ADMIN_ROLE_ID, SUPER_ADMIN_ROLE_ID };
