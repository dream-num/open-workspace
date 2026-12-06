import { randomUUID } from "node:crypto";
import type { CapabilityDefinition } from "@open-workspace/core/capability";
import type { ExecutionContext } from "@open-workspace/core/context";
import {
  CSV_IMPORT_MAX_BYTES,
  CSV_IMPORT_MAX_ROWS,
  isFormulaInjectionRisk,
  parseCsvTable,
} from "@open-workspace/core/csv-import";
import { ancestorIdsOf, formatDepartmentPath, type Department } from "@open-workspace/core/departments";
import { WorkspaceError } from "@open-workspace/core/errors";
import {
  CURRENCY_CODE_PATTERN,
  ORG_ROLE_DESCRIPTION_MAX,
  ORG_ROLE_NAME_MAX,
  ORG_ROLE_REASON_MAX,
  ORGANIZATION_ROLE_RESOURCE,
  orgRoleCapabilities,
  orgRoleEvents,
  organizationRoleScopes,
  type ApprovalLimit,
  type OrgRoleCsvImportResult,
  type OrgRoleCsvImportRowResult,
  type OrganizationRole,
  type OrganizationRoleAttributes,
  type OrganizationRoleConflict,
  type OrganizationRoleHolder,
  type OrganizationRoleScope,
  type ResolvedRoleHolder,
  type ResolvedRoleHolders,
} from "@open-workspace/core/org-roles";
import { administers, type Member } from "@open-workspace/core/organization";
import { noteAudit } from "@open-workspace/server-core/audit";
import type { Capability } from "@open-workspace/server-core/capabilities";
import type { Events } from "@open-workspace/server-core/events";
import type { OrganizationRolesPort } from "@open-workspace/server-core/org-roles";
import type { OrganizationRepository } from "./repository.ts";
import { normalizeDepartmentPathInput } from "./scim-directory.ts";

/*
 * Functional organization roles, department holders with Workday-style nearest-ancestor inheritance
 * and organization-root default fallback, optional DoA approval limits, Separation of Duties (SoD),
 * and CSV import (BP57 Step B; decision 0076; ROL-BP-005 to ROL-BP-007).
 */

function requireDirectoryMember(context: ExecutionContext, allowAutomationService = false) {
  if (allowAutomationService && context.actor.kind === "service" && context.channel === "automation") return;
  if (context.role === "guest") throw new WorkspaceError("forbidden", "Guests do not see the organization's directory.");
}

function requireAdmin(context: ExecutionContext) {
  if (!administers(context.role) && !context.scopes.includes("admin")) {
    throw new WorkspaceError("forbidden", "Only the organization's administrators or members holding organization.roles.manage may manage organization roles.");
  }
}

function validateApprovalLimit(raw: ApprovalLimit | null | undefined): ApprovalLimit | undefined {
  if (raw === undefined || raw === null) return undefined;
  const amount = Number(raw.amount);
  const currency = typeof raw.currency === "string" ? raw.currency.trim().toUpperCase() : "";
  if (!Number.isFinite(amount) || amount < 0) {
    throw new WorkspaceError("invalid_input", "Approval limit amount must be a finite number greater than or equal to 0.");
  }
  if (!CURRENCY_CODE_PATTERN.test(currency)) {
    throw new WorkspaceError("invalid_input", "Approval limit currency must be a 3-letter uppercase ISO currency code (such as USD or CNY).");
  }
  return { amount, currency };
}

function buildDepartmentDisplayPaths(departments: readonly Department[]): Map<string, string> {
  const byId = new Map(departments.map((d) => [d.id, d]));
  const paths = new Map<string, string>();
  for (const dept of departments) {
    const names = ancestorIdsOf(dept.path).map((id) => byId.get(id)?.name ?? id);
    paths.set(dept.id, formatDepartmentPath(names));
  }
  return paths;
}

/** Pure Workday-style resolver for `(role, departmentId)` over active departments, holders, and active non-guest members. */
export function resolveRoleHoldersPure(params: {
  role: OrganizationRole;
  departmentId: string | null;
  departments: readonly Department[];
  holders: readonly OrganizationRoleHolder[];
  membersById: ReadonlyMap<string, Member>;
  displayPaths: ReadonlyMap<string, string>;
}): ResolvedRoleHolders {
  const { role, departmentId, departments, holders, membersById, displayPaths } = params;
  const deptById = new Map(departments.filter((d) => d.state === "active").map((d) => [d.id, d]));
  const activeHolders = holders.filter((h) => {
    if (h.roleId !== role.id) return false;
    const m = membersById.get(h.userId);
    if (!m || m.state !== "active" || m.role === "guest") return false;
    if (h.departmentId !== null && !deptById.has(h.departmentId)) return false;
    return true;
  });

  const toResolved = (list: readonly OrganizationRoleHolder[]): ResolvedRoleHolder[] =>
    list
      .map((h): ResolvedRoleHolder => {
        const m = membersById.get(h.userId)!;
        return {
          userId: h.userId,
          name: m.name,
          ...(m.email ? { email: m.email } : {}),
          assignmentId: h.id,
          assignedDepartmentId: h.departmentId,
          assignedDepartmentPath: h.departmentId ? (displayPaths.get(h.departmentId) ?? h.departmentId) : "/",
          scope: h.scope,
        };
      })
      .sort((a, b) => a.name.localeCompare(b.name, "en", { sensitivity: "base" }) || a.userId.localeCompare(b.userId));

  if (departmentId !== null) {
    const target = deptById.get(departmentId);
    if (!target) {
      return {
        role,
        departmentId,
        source: "none",
        matchedDepartmentId: null,
        ...(role.approvalLimit ? { approvalLimit: role.approvalLimit } : {}),
        holders: [],
      };
    }
    // 1. Direct holders at `departmentId` (either department_only or department_and_below).
    const direct = activeHolders.filter((h) => h.departmentId === departmentId);
    if (direct.length > 0) {
      return {
        role,
        departmentId,
        source: "direct",
        matchedDepartmentId: departmentId,
        matchedDepartmentPath: displayPaths.get(departmentId) ?? departmentId,
        ...(role.approvalLimit ? { approvalLimit: role.approvalLimit } : {}),
        holders: toResolved(direct),
      };
    }
    // 2. Nearest ancestor with holders marked `department_and_below`.
    const ancestors = ancestorIdsOf(target.path).slice(0, -1).reverse();
    for (const ancId of ancestors) {
      const inherited = activeHolders.filter((h) => h.departmentId === ancId && h.scope === "department_and_below");
      if (inherited.length > 0) {
        return {
          role,
          departmentId,
          source: "inherited",
          matchedDepartmentId: ancId,
          matchedDepartmentPath: displayPaths.get(ancId) ?? ancId,
          ...(role.approvalLimit ? { approvalLimit: role.approvalLimit } : {}),
          holders: toResolved(inherited),
        };
      }
    }
  }

  // 3. Fallback to organization root default (`departmentId: null`).
  const root = activeHolders.filter((h) => h.departmentId === null);
  if (root.length > 0) {
    return {
      role,
      departmentId,
      source: "root_default",
      matchedDepartmentId: null,
      matchedDepartmentPath: "/",
      ...(role.approvalLimit ? { approvalLimit: role.approvalLimit } : {}),
      holders: toResolved(root),
    };
  }

  return {
    role,
    departmentId,
    source: "none",
    matchedDepartmentId: null,
    ...(role.approvalLimit ? { approvalLimit: role.approvalLimit } : {}),
    holders: [],
  };
}

/**
 * Checks whether `candidateHolders` produces any Separation of Duties overlap for `userId` between
 * `roleA` and `roleB` at any active department or the organization root (`ROL-BP-006`).
 * Returns a human-readable violation description, or `undefined` when clean.
 */
export function findSodViolationForPair(params: {
  userId: string;
  roleA: OrganizationRole;
  roleB: OrganizationRole;
  reason?: string;
  departments: readonly Department[];
  holders: readonly OrganizationRoleHolder[];
  membersById: ReadonlyMap<string, Member>;
  displayPaths: ReadonlyMap<string, string>;
}): string | undefined {
  const { userId, roleA, roleB, reason, departments, holders, membersById, displayPaths } = params;
  const userA = holders.filter((h) => h.userId === userId && h.roleId === roleA.id);
  const userB = holders.filter((h) => h.userId === userId && h.roleId === roleB.id);
  if (!userA.length || !userB.length) return undefined;

  const suffix = reason ? ` (${reason})` : "";
  // 1. Direct same-department or same-root assignment overlap.
  for (const a of userA) {
    for (const b of userB) {
      if (a.departmentId === b.departmentId) {
        const where = a.departmentId ? (displayPaths.get(a.departmentId) ?? a.departmentId) : "organization root (/)";
        return `Separation of duties conflict: this person cannot hold both "${roleA.name}" and "${roleB.name}" in ${where}${suffix}.`;
      }
    }
  }

  // 2. Effective resolved overlap across every active department plus organization root.
  const activeDepts = departments.filter((d) => d.state === "active");
  const places: (string | null)[] = [null, ...activeDepts.map((d) => d.id)];
  for (const deptId of places) {
    const resA = resolveRoleHoldersPure({ role: roleA, departmentId: deptId, departments: activeDepts, holders, membersById, displayPaths });
    if (!resA.holders.some((h) => h.userId === userId)) continue;
    const resB = resolveRoleHoldersPure({ role: roleB, departmentId: deptId, departments: activeDepts, holders, membersById, displayPaths });
    if (resB.holders.some((h) => h.userId === userId)) {
      const where = deptId ? (displayPaths.get(deptId) ?? deptId) : "organization root (/)";
      return `Separation of duties conflict: this person would effectively hold both "${roleA.name}" and "${roleB.name}" in ${where}${suffix}.`;
    }
  }
  return undefined;
}

/** Validates a candidate holder assignment against all SoD conflict rules in the workspace. */
export function checkCandidateHolderSod(params: {
  candidate: OrganizationRoleHolder;
  rolesById: ReadonlyMap<string, OrganizationRole>;
  conflicts: readonly OrganizationRoleConflict[];
  departments: readonly Department[];
  existingHolders: readonly OrganizationRoleHolder[];
  membersById: ReadonlyMap<string, Member>;
  displayPaths: ReadonlyMap<string, string>;
}): string | undefined {
  const { candidate, rolesById, conflicts, departments, existingHolders, membersById, displayPaths } = params;
  const relevantConflicts = conflicts.filter((c) => c.roleAId === candidate.roleId || c.roleBId === candidate.roleId);
  if (!relevantConflicts.length) return undefined;

  // Build candidate holders list (replacing any existing assignment for the same role+dept+user).
  const nextHolders = existingHolders.filter((h) =>
    !(h.roleId === candidate.roleId && h.departmentId === candidate.departmentId && h.userId === candidate.userId),
  );
  nextHolders.push(candidate);

  for (const conflict of relevantConflicts) {
    const roleA = rolesById.get(conflict.roleAId);
    const roleB = rolesById.get(conflict.roleBId);
    if (!roleA || !roleB) continue;
    const violation = findSodViolationForPair({
      userId: candidate.userId,
      roleA,
      roleB,
      reason: conflict.reason,
      departments,
      holders: nextHolders,
      membersById,
      displayPaths,
    });
    if (violation) return violation;
  }
  return undefined;
}

function columnIndex(headers: readonly string[], aliases: readonly string[]): number {
  for (const alias of aliases) {
    const idx = headers.indexOf(alias);
    if (idx !== -1) return idx;
  }
  return -1;
}

export function createOrganizationRoles(options: {
  repository: OrganizationRepository;
  events?: Events;
  now?: () => number;
}): {
  capabilities: Capability[];
  port: OrganizationRolesPort;
} {
  const { repository, events } = options;
  const clock = options.now ?? Date.now;

  async function resolveHoldersInternal(
    store: OrganizationRepository,
    workspace: string,
    roleId: string,
    departmentId: string | null,
  ): Promise<ResolvedRoleHolders | undefined> {
    const role = await store.orgRole(workspace, roleId);
    if (!role) return undefined;
    const departments = await store.departments(workspace, { includeArchived: false });
    const holders = await store.orgRoleHolders(workspace, { roleId });
    const members = await store.members(workspace);
    const membersById = new Map(members.map((m) => [m.userId, m]));
    const displayPaths = buildDepartmentDisplayPaths(departments);
    return resolveRoleHoldersPure({ role, departmentId, departments, holders, membersById, displayPaths });
  }

  const port: OrganizationRolesPort = {
    async roleExists(workspace, roleId) {
      return Boolean(await repository.orgRole(workspace, roleId));
    },
    async roleNames(workspace, roleIds) {
      if (!roleIds.length) return new Map();
      const wanted = new Set(roleIds);
      const roles = await repository.orgRoles(workspace);
      return new Map(roles.filter((r) => wanted.has(r.id)).map((r) => [r.id, r.name]));
    },
    async rolesHeldBy(workspace, userId) {
      const member = await repository.member(workspace, userId);
      if (!member || member.state !== "active" || member.role === "guest") return [];
      const [holders, activeDepts] = await Promise.all([
        repository.orgRoleHolders(workspace, { userId }),
        repository.departments(workspace, { includeArchived: false }),
      ]);
      const activeDeptIds = new Set(activeDepts.map((d) => d.id));
      const ids = new Set<string>();
      for (const h of holders) {
        if (h.departmentId === null || activeDeptIds.has(h.departmentId)) {
          ids.add(h.roleId);
        }
      }
      return [...ids].sort();
    },
    getRole: (workspace, roleId) => repository.orgRole(workspace, roleId),
    listRoles: (workspace) => repository.orgRoles(workspace),
    resolveHolders: (workspace, roleId, departmentId) => resolveHoldersInternal(repository, workspace, roleId, departmentId),
    async holdsRole(workspace, userId, roleId, departmentId) {
      if (departmentId === undefined) {
        const held = await port.rolesHeldBy(workspace, userId);
        return held.includes(roleId);
      }
      const resolved = await resolveHoldersInternal(repository, workspace, roleId, departmentId);
      return Boolean(resolved?.holders.some((h) => h.userId === userId));
    },
    async conflictsBetween(workspace, roleAId, roleBId) {
      const [a, b] = roleAId < roleBId ? [roleAId, roleBId] : [roleBId, roleAId];
      const list = await repository.orgRoleConflicts(workspace);
      return list.find((c) => c.roleAId === a && c.roleBId === b);
    },
  };

  const make = <Input,>(
    definition: CapabilityDefinition,
    run: (input: Input, context: ExecutionContext) => unknown,
  ): Capability => ({ definition, run: run as Capability["run"] });

  const capabilities: Capability[] = [
    make<{ search?: string }>(orgRoleCapabilities.list, async (input, context) => {
      requireDirectoryMember(context);
      let roles = await repository.orgRoles(context.workspace);
      const needle = input.search?.trim().toLowerCase();
      if (needle) {
        roles = roles.filter((r) => r.name.toLowerCase().includes(needle) || r.description.toLowerCase().includes(needle));
      }
      return { roles };
    }),

    make<{ id: string }>(orgRoleCapabilities.get, async ({ id }, context) => {
      requireDirectoryMember(context);
      const role = await repository.orgRole(context.workspace, id);
      if (!role) throw new WorkspaceError("not_found", "There is no such organization role in this organization.");
      return role;
    }),

    make<{ roleId: string; departmentId?: string | null; userId?: string }>(orgRoleCapabilities.resolve, async (input, context) => {
      requireDirectoryMember(context, true);
      let departmentId: string | null = input.departmentId ?? null;
      if (input.departmentId === undefined && input.userId) {
        const memberDepts = await repository.memberDepartments(context.workspace, input.userId);
        departmentId = memberDepts.primaryDepartmentId;
      }
      if (departmentId !== null) {
        const dept = await repository.department(context.workspace, departmentId);
        if (!dept || dept.state !== "active") {
          throw new WorkspaceError("not_found", "That department does not exist or is archived.");
        }
      }
      const resolved = await resolveHoldersInternal(repository, context.workspace, input.roleId, departmentId);
      if (!resolved) throw new WorkspaceError("not_found", "There is no such organization role in this organization.");
      return resolved;
    }),

    make<{ name: string; description?: string; approvalLimit?: ApprovalLimit | null; attributes?: OrganizationRoleAttributes }>(
      orgRoleCapabilities.create,
      async (input, context) => {
        requireAdmin(context);
        const name = input.name.trim();
        if (!name || name.length > ORG_ROLE_NAME_MAX) {
          throw new WorkspaceError("invalid_input", `Role name must be between 1 and ${ORG_ROLE_NAME_MAX} characters.`);
        }
        const description = (input.description ?? "").trim();
        if (description.length > ORG_ROLE_DESCRIPTION_MAX) {
          throw new WorkspaceError("invalid_input", `Role description must be at most ${ORG_ROLE_DESCRIPTION_MAX} characters.`);
        }
        const approvalLimit = validateApprovalLimit(input.approvalLimit);
        const attributes: OrganizationRoleAttributes = { ...(input.attributes ?? {}) };
        if (approvalLimit) attributes.approvalLimit = approvalLimit;
        else delete attributes.approvalLimit;

        const existing = await repository.orgRoleByName(context.workspace, name);
        if (existing) throw new WorkspaceError("conflict", `An organization role named "${name}" already exists.`);

        const timestamp = clock();
        const role: OrganizationRole = {
          id: randomUUID(),
          workspaceId: context.workspace,
          name,
          description,
          ...(approvalLimit ? { approvalLimit } : {}),
          ...(Object.keys(attributes).length ? { attributes } : {}),
          createdAt: timestamp,
          createdBy: context.actor.id,
          updatedAt: timestamp,
          version: 1,
        };
        const saved = await repository.createOrgRole(role);
        noteAudit(context, {
          service: "organization",
          resource: { workspace: context.workspace, type: ORGANIZATION_ROLE_RESOURCE, id: saved.id },
        });
        await events?.publish(context, orgRoleEvents.roleChanged.type, {
          action: "created",
          roleId: saved.id,
          name: saved.name,
          ...(saved.approvalLimit ? { approvalLimit: saved.approvalLimit } : {}),
          version: saved.version,
        }, { subject: saved.id });
        return saved;
      },
    ),

    make<{
      id: string;
      name?: string;
      description?: string;
      approvalLimit?: ApprovalLimit | null;
      attributes?: OrganizationRoleAttributes;
      expectedVersion?: number;
    }>(orgRoleCapabilities.update, async (input, context) => {
      requireAdmin(context);
      const existing = await repository.orgRole(context.workspace, input.id);
      if (!existing) throw new WorkspaceError("not_found", "There is no such organization role in this organization.");
      if (input.expectedVersion !== undefined && existing.version !== input.expectedVersion) {
        throw new WorkspaceError("conflict", "That organization role was changed by someone else. Read it again and retry.");
      }

      const nextName = input.name !== undefined ? input.name.trim() : existing.name;
      if (!nextName || nextName.length > ORG_ROLE_NAME_MAX) {
        throw new WorkspaceError("invalid_input", `Role name must be between 1 and ${ORG_ROLE_NAME_MAX} characters.`);
      }
      const nextDesc = input.description !== undefined ? input.description.trim() : existing.description;
      if (nextDesc.length > ORG_ROLE_DESCRIPTION_MAX) {
        throw new WorkspaceError("invalid_input", `Role description must be at most ${ORG_ROLE_DESCRIPTION_MAX} characters.`);
      }
      const dup = await repository.orgRoleByName(context.workspace, nextName);
      if (dup && dup.id !== existing.id) {
        throw new WorkspaceError("conflict", `An organization role named "${nextName}" already exists.`);
      }

      const nextLimit = input.approvalLimit === undefined
        ? existing.approvalLimit
        : validateApprovalLimit(input.approvalLimit);
      const nextAttrs: OrganizationRoleAttributes = input.attributes !== undefined
        ? { ...input.attributes }
        : { ...(existing.attributes ?? {}) };
      if (nextLimit) nextAttrs.approvalLimit = nextLimit;
      else delete nextAttrs.approvalLimit;

      const updated: OrganizationRole = {
        ...existing,
        name: nextName,
        description: nextDesc,
        ...(nextLimit ? { approvalLimit: nextLimit } : {}),
        ...(Object.keys(nextAttrs).length ? { attributes: nextAttrs } : {}),
        updatedAt: clock(),
        version: existing.version + 1,
      };
      if (!nextLimit) delete updated.approvalLimit;
      if (!Object.keys(nextAttrs).length) delete updated.attributes;

      const saved = await repository.updateOrgRole(updated, input.expectedVersion);
      noteAudit(context, {
        service: "organization",
        resource: { workspace: context.workspace, type: ORGANIZATION_ROLE_RESOURCE, id: saved.id },
      });
      await events?.publish(context, orgRoleEvents.roleChanged.type, {
        action: "updated",
        roleId: saved.id,
        name: saved.name,
        ...(saved.approvalLimit ? { approvalLimit: saved.approvalLimit } : {}),
        version: saved.version,
      }, { subject: saved.id });
      return saved;
    }),

    make<{ id: string }>(orgRoleCapabilities.delete, async ({ id }, context) => {
      requireAdmin(context);
      const existing = await repository.orgRole(context.workspace, id);
      if (!existing) throw new WorkspaceError("not_found", "There is no such organization role in this organization.");
      await repository.deleteOrgRole(context.workspace, id);
      noteAudit(context, {
        service: "organization",
        resource: { workspace: context.workspace, type: ORGANIZATION_ROLE_RESOURCE, id },
      });
      await events?.publish(context, orgRoleEvents.roleChanged.type, {
        action: "deleted",
        roleId: id,
        name: existing.name,
        version: existing.version,
      }, { subject: id });
      return { deleted: id };
    }),

    make<{ roleId?: string; departmentId?: string | null; userId?: string }>(
      orgRoleCapabilities.holderList,
      async (input, context) => {
        requireAdmin(context);
        const [holders, departments] = await Promise.all([
          repository.orgRoleHolders(context.workspace, {
            ...(input.roleId !== undefined ? { roleId: input.roleId } : {}),
            ...(input.departmentId !== undefined ? { departmentId: input.departmentId } : {}),
            ...(input.userId !== undefined ? { userId: input.userId } : {}),
          }),
          repository.departments(context.workspace, { includeArchived: true }),
        ]);
        const displayPaths = buildDepartmentDisplayPaths(departments);
        return {
          holders: holders.map((h) => ({
            ...h,
            departmentPath: h.departmentId ? (displayPaths.get(h.departmentId) ?? h.departmentId) : "/",
          })),
        };
      },
    ),

    make<{ roleId: string; userId: string; departmentId?: string | null; scope?: OrganizationRoleScope }>(
      orgRoleCapabilities.holderAssign,
      async (input, context) => {
        requireAdmin(context);
        const departmentId = input.departmentId ?? null;
        const scope: OrganizationRoleScope = departmentId === null
          ? "department_and_below"
          : (input.scope ?? "department_and_below");
        const timestamp = clock();

        return repository.atomically(async (store) => {
          const role = await store.orgRole(context.workspace, input.roleId);
          if (!role) throw new WorkspaceError("not_found", "There is no such organization role in this organization.");

          const member = await store.member(context.workspace, input.userId);
          if (!member) throw new WorkspaceError("not_found", "That person is not a member of this organization.");
          if (member.state !== "active") throw new WorkspaceError("conflict", "Cannot assign an organization role to a suspended member.");
          if (member.role === "guest") throw new WorkspaceError("forbidden", "Guests cannot hold organization roles.");

          if (departmentId !== null) {
            const dept = await store.department(context.workspace, departmentId);
            if (!dept) throw new WorkspaceError("not_found", "There is no such department in this organization.");
            if (dept.state !== "active") throw new WorkspaceError("conflict", "Cannot assign a role holder to an archived department.");
          }

          // Enforce Separation of Duties (SoD) against all conflict rules and effective department coverage.
          const allRoles = await store.orgRoles(context.workspace);
          const conflicts = await store.orgRoleConflicts(context.workspace);
          const departments = await store.departments(context.workspace, { includeArchived: false });
          const existingHolders = await store.orgRoleHolders(context.workspace);
          const allMembers = await store.members(context.workspace);
          const rolesById = new Map(allRoles.map((r) => [r.id, r]));
          const membersById = new Map(allMembers.map((m) => [m.userId, m]));
          const displayPaths = buildDepartmentDisplayPaths(departments);

          const candidate: OrganizationRoleHolder = {
            id: randomUUID(),
            workspaceId: context.workspace,
            roleId: input.roleId,
            departmentId,
            userId: input.userId,
            scope,
            createdAt: timestamp,
            createdBy: context.actor.id,
            updatedAt: timestamp,
          };
          const sodViolation = checkCandidateHolderSod({
            candidate,
            rolesById,
            conflicts,
            departments,
            existingHolders,
            membersById,
            displayPaths,
          });
          if (sodViolation) throw new WorkspaceError("conflict", sodViolation);

          const saved = await store.putOrgRoleHolder(candidate);
          const enriched: OrganizationRoleHolder = {
            ...saved,
            departmentPath: saved.departmentId ? (displayPaths.get(saved.departmentId) ?? saved.departmentId) : "/",
          };
          noteAudit(context, {
            service: "organization",
            resource: { workspace: context.workspace, type: ORGANIZATION_ROLE_RESOURCE, id: role.id },
          });
          await events?.publish(context, orgRoleEvents.holderChanged.type, {
            action: "assigned",
            assignmentId: enriched.id,
            roleId: enriched.roleId,
            departmentId: enriched.departmentId,
            userId: enriched.userId,
            scope: enriched.scope,
          }, { subject: enriched.roleId });
          return enriched;
        });
      },
    ),

    make<{ id: string }>(orgRoleCapabilities.holderRemove, async ({ id }, context) => {
      requireAdmin(context);
      const existing = await repository.orgRoleHolder(context.workspace, id);
      if (!existing) throw new WorkspaceError("not_found", "There is no such organization role holder assignment.");
      await repository.removeOrgRoleHolder(context.workspace, id);
      noteAudit(context, {
        service: "organization",
        resource: { workspace: context.workspace, type: ORGANIZATION_ROLE_RESOURCE, id: existing.roleId },
      });
      await events?.publish(context, orgRoleEvents.holderChanged.type, {
        action: "removed",
        assignmentId: existing.id,
        roleId: existing.roleId,
        departmentId: existing.departmentId,
        userId: existing.userId,
        scope: existing.scope,
      }, { subject: existing.roleId });
      return { removed: id };
    }),

    make<Record<string, never>>(orgRoleCapabilities.conflictList, async (_input, context) => {
      requireAdmin(context);
      return { conflicts: await repository.orgRoleConflicts(context.workspace) };
    }),

    make<{ roleAId: string; roleBId: string; reason?: string }>(
      orgRoleCapabilities.conflictAdd,
      async (input, context) => {
        requireAdmin(context);
        if (input.roleAId === input.roleBId) {
          throw new WorkspaceError("invalid_input", "A separation of duties conflict requires two distinct organization roles.");
        }
        const reason = (input.reason ?? "").trim();
        if (reason.length > ORG_ROLE_REASON_MAX) {
          throw new WorkspaceError("invalid_input", `Conflict reason must be at most ${ORG_ROLE_REASON_MAX} characters.`);
        }
        const [roleAId, roleBId] = input.roleAId < input.roleBId ? [input.roleAId, input.roleBId] : [input.roleBId, input.roleAId];
        const timestamp = clock();

        return repository.atomically(async (store) => {
          const roleA = await store.orgRole(context.workspace, roleAId);
          const roleB = await store.orgRole(context.workspace, roleBId);
          if (!roleA || !roleB) {
            throw new WorkspaceError("not_found", "Both conflicting organization roles must exist in this organization.");
          }

          // Refuse creating a conflict pair if any existing active holder already violates it.
          const departments = await store.departments(context.workspace, { includeArchived: false });
          const holders = await store.orgRoleHolders(context.workspace);
          const members = await store.members(context.workspace);
          const membersById = new Map(members.map((m) => [m.userId, m]));
          const displayPaths = buildDepartmentDisplayPaths(departments);
          const candidateUsers = new Set(holders.filter((h) => h.roleId === roleAId || h.roleId === roleBId).map((h) => h.userId));
          for (const userId of candidateUsers) {
            const violation = findSodViolationForPair({
              userId,
              roleA,
              roleB,
              reason,
              departments,
              holders,
              membersById,
              displayPaths,
            });
            if (violation) {
              const who = membersById.get(userId)?.name ?? userId;
              throw new WorkspaceError("conflict", `Cannot add conflict rule because ${who} already violates it: ${violation}`);
            }
          }

          const saved = await store.putOrgRoleConflict({
            id: randomUUID(),
            workspaceId: context.workspace,
            roleAId,
            roleBId,
            reason,
            createdAt: timestamp,
            createdBy: context.actor.id,
          });
          noteAudit(context, {
            service: "organization",
            resource: { workspace: context.workspace, type: ORGANIZATION_ROLE_RESOURCE, id: saved.id },
          });
          await events?.publish(context, orgRoleEvents.conflictChanged.type, {
            action: "added",
            conflictId: saved.id,
            roleAId: saved.roleAId,
            roleBId: saved.roleBId,
          }, { subject: saved.id });
          return saved;
        });
      },
    ),

    make<{ id: string }>(orgRoleCapabilities.conflictRemove, async ({ id }, context) => {
      requireAdmin(context);
      const existing = await repository.orgRoleConflict(context.workspace, id);
      if (!existing) throw new WorkspaceError("not_found", "There is no such separation of duties conflict rule.");
      await repository.removeOrgRoleConflict(context.workspace, id);
      noteAudit(context, {
        service: "organization",
        resource: { workspace: context.workspace, type: ORGANIZATION_ROLE_RESOURCE, id },
      });
      await events?.publish(context, orgRoleEvents.conflictChanged.type, {
        action: "removed",
        conflictId: existing.id,
        roleAId: existing.roleAId,
        roleBId: existing.roleBId,
      }, { subject: existing.id });
      return { removed: id };
    }),

    make<{ csv: string; dryRun?: boolean }>(orgRoleCapabilities.importCsv, async (input, context): Promise<OrgRoleCsvImportResult> => {
      requireAdmin(context);
      const csvBytes = Buffer.byteLength(input.csv ?? "", "utf8");
      if (csvBytes === 0) throw new WorkspaceError("invalid_input", "CSV content cannot be empty.");
      if (csvBytes > CSV_IMPORT_MAX_BYTES) {
        throw new WorkspaceError("invalid_input", `CSV content exceeds the maximum size of ${CSV_IMPORT_MAX_BYTES} bytes.`);
      }
      const parsed = parseCsvTable(input.csv);
      if ("error" in parsed) throw new WorkspaceError("invalid_input", parsed.error);
      if (parsed.rows.length > CSV_IMPORT_MAX_ROWS) {
        throw new WorkspaceError("invalid_input", `CSV contains ${parsed.rows.length} rows, exceeding the maximum of ${CSV_IMPORT_MAX_ROWS} rows.`);
      }

      const roleCol = columnIndex(parsed.headers, ["role", "role_name", "organization_role"]);
      const emailCol = columnIndex(parsed.headers, ["email", "user_email", "member_email"]);
      if (roleCol === -1 || emailCol === -1) {
        throw new WorkspaceError("invalid_input", "CSV header must include both 'role' and 'email' columns.");
      }
      const deptCol = columnIndex(parsed.headers, ["department_path", "department", "org_unit", "ou"]);
      const scopeCol = columnIndex(parsed.headers, ["scope", "inheritance"]);
      const dryRun = input.dryRun !== false;

      const timestamp = clock();
      return repository.atomically(async (store) => {
        const allRoles = await store.orgRoles(context.workspace);
        const conflicts = await store.orgRoleConflicts(context.workspace);
        const departments = await store.departments(context.workspace, { includeArchived: false });
        const existingHolders = await store.orgRoleHolders(context.workspace);
        const members = await store.members(context.workspace);

        const rolesById = new Map(allRoles.map((r) => [r.id, r]));
        const roleByName = new Map(allRoles.map((r) => [r.name.toLowerCase(), r]));
        const membersById = new Map(members.map((m) => [m.userId, m]));
        const memberByEmail = new Map(members.filter((m) => m.email).map((m) => [m.email!.toLowerCase(), m]));
        const displayPaths = buildDepartmentDisplayPaths(departments);
        const deptByPath = new Map<string, Department>();
        for (const dept of departments) {
          const display = displayPaths.get(dept.id);
          if (display) deptByPath.set(display.toLowerCase(), dept);
        }

        // Accumulate simulated holders as valid rows are accepted so intra-CSV SoD conflicts are caught too!
        const workingHolders: OrganizationRoleHolder[] = [...existingHolders];
        const rows: OrgRoleCsvImportRowResult[] = [];
        let assigned = 0;
        let unchanged = 0;
        let errors = 0;
        const toApply: OrganizationRoleHolder[] = [];

        for (let i = 0; i < parsed.rows.length; i++) {
          const rowNum = i + 2;
          const cells = parsed.rows[i];
          const rawRole = (cells[roleCol] ?? "").trim();
          const rawEmail = (cells[emailCol] ?? "").trim();
          const rawDept = deptCol === -1 ? "" : (cells[deptCol] ?? "").trim();
          const rawScope = scopeCol === -1 ? "" : (cells[scopeCol] ?? "").trim().toLowerCase();

          let scope: OrganizationRoleScope = "department_and_below";
          if (rawScope) {
            if ((organizationRoleScopes as readonly string[]).includes(rawScope)) {
              scope = rawScope as OrganizationRoleScope;
            } else {
              rows.push({ row: rowNum, role: rawRole, email: rawEmail, departmentPath: rawDept || "/", scope, action: "error", error: `Invalid scope "${rawScope}". Use department_only or department_and_below.` });
              errors++;
              continue;
            }
          }

          if (isFormulaInjectionRisk(rawRole) || isFormulaInjectionRisk(rawEmail) || isFormulaInjectionRisk(rawDept)) {
            rows.push({ row: rowNum, role: rawRole, email: rawEmail, departmentPath: rawDept || "/", scope, action: "error", error: "Field starts with a disallowed spreadsheet formula character." });
            errors++;
            continue;
          }

          const role = roleByName.get(rawRole.toLowerCase());
          if (!role) {
            rows.push({ row: rowNum, role: rawRole, email: rawEmail, departmentPath: rawDept || "/", scope, action: "error", error: `Unknown organization role "${rawRole}".` });
            errors++;
            continue;
          }

          const member = memberByEmail.get(rawEmail.toLowerCase());
          if (!member || member.state !== "active" || member.role === "guest") {
            rows.push({ row: rowNum, role: role.name, email: rawEmail, departmentPath: rawDept || "/", scope, action: "error", error: `No active non-guest member found for "${rawEmail}".` });
            errors++;
            continue;
          }

          let departmentId: string | null = null;
          let normalizedDisplay = "/";
          if (rawDept && rawDept !== "/") {
            const segments = normalizeDepartmentPathInput(rawDept);
            if (!segments?.length) {
              rows.push({ row: rowNum, role: role.name, email: rawEmail, departmentPath: rawDept, scope, action: "error", error: `Invalid department path "${rawDept}".` });
              errors++;
              continue;
            }
            const display = formatDepartmentPath(segments);
            const dept = deptByPath.get(display.toLowerCase());
            if (!dept) {
              rows.push({ row: rowNum, role: role.name, email: rawEmail, departmentPath: display, scope, action: "error", error: `Unknown department "${display}".` });
              errors++;
              continue;
            }
            departmentId = dept.id;
            normalizedDisplay = display;
          } else {
            scope = "department_and_below";
          }

          const existing = workingHolders.find((h) => h.roleId === role.id && h.departmentId === departmentId && h.userId === member.userId);
          if (existing && existing.scope === scope) {
            rows.push({ row: rowNum, role: role.name, email: member.email ?? rawEmail, departmentPath: normalizedDisplay, scope, action: "unchanged" });
            unchanged++;
            continue;
          }

          const candidate: OrganizationRoleHolder = {
            id: existing?.id ?? randomUUID(),
            workspaceId: context.workspace,
            roleId: role.id,
            departmentId,
            userId: member.userId,
            scope,
            createdAt: existing?.createdAt ?? timestamp,
            createdBy: existing?.createdBy ?? context.actor.id,
            updatedAt: timestamp,
          };
          const sodViolation = checkCandidateHolderSod({
            candidate,
            rolesById,
            conflicts,
            departments,
            existingHolders: workingHolders,
            membersById,
            displayPaths,
          });
          if (sodViolation) {
            rows.push({ row: rowNum, role: role.name, email: member.email ?? rawEmail, departmentPath: normalizedDisplay, scope, action: "error", error: sodViolation });
            errors++;
            continue;
          }

          // Update working set so subsequent CSV rows see this assignment for SoD checks.
          const idx = workingHolders.findIndex((h) => h.roleId === role.id && h.departmentId === departmentId && h.userId === member.userId);
          if (idx >= 0) workingHolders[idx] = candidate;
          else workingHolders.push(candidate);

          toApply.push(candidate);
          rows.push({ row: rowNum, role: role.name, email: member.email ?? rawEmail, departmentPath: normalizedDisplay, scope, action: "assign" });
          assigned++;
        }

        if (!dryRun && toApply.length > 0) {
          for (const holder of toApply) {
            const saved = await store.putOrgRoleHolder(holder);
            await events?.publish(context, orgRoleEvents.holderChanged.type, {
              action: "assigned",
              assignmentId: saved.id,
              roleId: saved.roleId,
              departmentId: saved.departmentId,
              userId: saved.userId,
              scope: saved.scope,
            }, { subject: saved.roleId });
          }
          noteAudit(context, {
            service: "organization",
            resource: { workspace: context.workspace, type: ORGANIZATION_ROLE_RESOURCE, id: context.workspace },
          });
        }

        return { dryRun, totalRows: parsed.rows.length, assigned, unchanged, errors, rows };
      });
    }),
  ];

  return { capabilities, port };
}
