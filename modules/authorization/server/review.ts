import { higher, ORGANIZATION_ROLE_SUBJECT, type Role, type Subject } from "@open-workspace/core/access";
import {
  accessReviewCapabilities,
  AUTHORIZATION_REVIEW_RESOURCE,
  formatByPersonReviewCsv,
  formatBySubjectReviewCsv,
  type AccessReviewAdminRoleEntry,
  type AccessReviewByPersonResult,
  type AccessReviewBySubjectResult,
  type AccessReviewExportResult,
  type AccessReviewResource,
  type AccessReviewResourceEntry,
  type AccessReviewSource,
  type AccessReviewSubjectGrant,
  type AccessReviewSubjectKind,
  type AccessReviewSubjectPerson,
} from "@open-workspace/core/access-review";
import { SUPER_ADMIN_ROLE_ID } from "@open-workspace/core/admin-roles";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import { TARGET_AUDIENCE_SUBJECT } from "@open-workspace/core/groups";
import type { PartKind } from "@open-workspace/core/parts";
import { isUnrestrictedOrgAdmin, type AdminPrivilegeService } from "@open-workspace/server-core/admin-roles";
import { noteAudit } from "@open-workspace/server-core/audit";
import type { Capability } from "@open-workspace/server-core/capabilities";
import type { Memberships } from "@open-workspace/server-core/memberships";
import type { ModuleManifest } from "@open-workspace/server-core/module";
import type { OrganizationRolesPort } from "@open-workspace/server-core/org-roles";
import { appRolesForCoreRole, normalizeResourceRoleMappings } from "@open-workspace/server-core/resource-roles";
import type { AccessRepository, GrantRow } from "./repository.ts";

/*
 * Cross-app Access Review service (BP57 Step D; Part A.3.4, A.3.5; ROL-BP-AT-06):
 * - By person: expands direct grants, nested standard groups, department groups, dynamic groups,
 *   functional organization roles (with department holder scope & path), target audiences,
 *   workspace-wide `members` grants, and scoped admin roles.
 * - By subject (`group`, `organization.role`, `department`, `admin.role`): lists every grant
 *   across all apps and every active person who gains access through that subject.
 * - Audit export as OWASP formula-neutralized CSV or structured JSON.
 */

export interface AccessReviewOptions {
  repository: AccessRepository;
  memberships?: Memberships;
  orgRoles: () => OrganizationRolesPort | undefined;
  adminPrivileges: () => AdminPrivilegeService | undefined;
  manifests: readonly ModuleManifest[];
  /** The kinds of parts modules keep in other resources (decision 0095). */
  partKinds: () => readonly PartKind[];
  now?: () => number;
}

export function createAccessReview(options: AccessReviewOptions) {
  const { repository, memberships, orgRoles, adminPrivileges, manifests, partKinds } = options;
  const clock = options.now ?? Date.now;
  const normalizedMappings = normalizeResourceRoleMappings(manifests);
  const mappingsByKind = new Map(normalizedMappings.map((m) => [m.resourceKind, m]));

  async function assertCanReview(context: ExecutionContext): Promise<void> {
    if (isUnrestrictedOrgAdmin(context)) return;
    const privs = adminPrivileges();
    if (privs) {
      const scope = await privs.scopeForPrivileges(context, ["authorization.review.read", "audit.read"]);
      if (scope?.mode === "organization") return;
    }
    throw new WorkspaceError("forbidden", "Access Review requires the authorization.review.read or organization-wide audit.read privilege.");
  }

  /** Sets on what is a part which part it is and what it is inside: the id of a part says nothing to who reads a review. */
  async function nameParts(workspace: string, listed: readonly { resource: AccessReviewResource }[]): Promise<void> {
    const byType = new Map<string, Set<string>>();
    for (const { resource } of listed) byType.set(resource.type, (byType.get(resource.type) ?? new Set()).add(resource.id));
    for (const { type, parent } of partKinds()) {
      const ids = byType.get(type);
      if (!ids) continue;
      const parts = new Map((await repository.parts(workspace, type, [...ids])).map((part) => [part.id, part]));
      for (const { resource } of listed) {
        const part = resource.type === type ? parts.get(resource.id) : undefined;
        if (part) resource.part = { name: part.name, parent: { type: parent, id: part.parent } };
      }
    }
  }

  function sanitizeFilenamePart(raw: string): string {
    return raw.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 48) || "review";
  }

  async function loadDepartmentsById(workspace: string) {
    const list = (await memberships?.listDepartments?.(workspace)) ?? [];
    return new Map(list.map((d) => [d.id, d]));
  }

  function formatScopeLabels(
    scopes: readonly { departmentId: string; includeDescendants: boolean }[],
    deptsById: ReadonlyMap<string, { id: string; name: string; displayPath: string }>,
  ): string {
    if (!scopes.length) return "Organization-wide";
    return scopes.map((s) => {
      const dept = deptsById.get(s.departmentId);
      const label = dept ? `${dept.displayPath}` : s.departmentId;
      return s.includeDescendants ? `${label} (and sub-departments)` : `${label} (department only)`;
    }).join(", ");
  }

  /**
   * Computes all groups `userId` belongs to directly or through nested groups, along with the
   * shortest readable nesting chain (from direct group up to the target ancestor group).
   */
  function expandUserGroupChains(
    userId: string,
    groups: readonly {
      id: string;
      name: string;
      kind: "standard" | "department" | "dynamic";
      departmentId?: string;
      includeDescendants?: boolean;
      ruleExpression?: string;
      directUserIds: string[];
      directChildGroupIds: string[];
    }[],
  ) {
    const byId = new Map(groups.map((g) => [g.id, g]));
    const parentsByChild = new Map<string, string[]>();
    for (const g of groups) {
      for (const childId of g.directChildGroupIds) {
        const list = parentsByChild.get(childId) ?? [];
        list.push(g.id);
        parentsByChild.set(childId, list);
      }
    }

    const reached = new Map<string, { group: (typeof groups)[number]; chain: string[] }>();
    const queue: { id: string; chain: string[] }[] = [];

    for (const g of groups) {
      if (g.directUserIds.includes(userId)) {
        const chain = [g.name];
        reached.set(g.id, { group: g, chain });
        queue.push({ id: g.id, chain });
      }
    }

    for (let i = 0; i < queue.length; i += 1) {
      const current = queue[i]!;
      for (const parentId of parentsByChild.get(current.id) ?? []) {
        if (reached.has(parentId)) continue;
        const parent = byId.get(parentId);
        if (!parent) continue;
        const nextChain = [...current.chain, parent.name];
        reached.set(parentId, { group: parent, chain: nextChain });
        queue.push({ id: parentId, chain: nextChain });
      }
    }
    return reached;
  }

  async function runByPerson(
    workspace: string,
    input: { userId: string; resourceType?: string; limit?: number },
  ): Promise<AccessReviewByPersonResult> {
    const generatedAt = clock();
    const limit = input.limit ?? 500;
    const allMembers = (await memberships?.listMembersForReview?.(workspace)) ?? [];
    const member = allMembers.find((m) => m.userId === input.userId);
    if (!member) {
      throw new WorkspaceError("not_found", `Member "${input.userId}" was not found in this organization.`);
    }

    const deptsById = await loadDepartmentsById(workspace);
    const byResource = new Map<string, { type: string; id: string; role: Role; sources: AccessReviewSource[] }>();
    const addGrant = (grant: GrantRow, source: AccessReviewSource) => {
      if (input.resourceType && grant.type !== input.resourceType) return;
      const key = `${grant.type}\u0000${grant.resource}`;
      const existing = byResource.get(key);
      if (!existing) {
        byResource.set(key, { type: grant.type, id: grant.resource, role: grant.role, sources: [source] });
      } else {
        existing.role = higher(existing.role, grant.role) ?? grant.role;
        existing.sources.push(source);
      }
    };

    if (member.state === "active") {
      // 1. Direct grants to this user
      const directGrants = await repository.grantsOf(workspace, { kind: "user", id: member.userId });
      for (const grant of directGrants) {
        addGrant(grant, {
          via: "direct",
          role: grant.role,
          subjectKind: "user",
          subjectId: member.userId,
          subjectName: member.name,
          chain: [member.name],
          explanation: `Direct ${grant.role} grant on ${grant.type} ${grant.resource}`,
          grantedBy: grant.grantedBy,
          grantedAt: grant.grantedAt,
        });
      }

      // 2. Groups: standard (including nested), department, and dynamic groups
      const groups = (await memberships?.listGroupsForReview?.(workspace)) ?? [];
      const userGroupChains = expandUserGroupChains(member.userId, groups);
      for (const [groupId, { group, chain }] of userGroupChains) {
        const groupGrants = await repository.grantsOf(workspace, { kind: "group", id: groupId });
        if (!groupGrants.length) continue;
        const dept = group.departmentId ? deptsById.get(group.departmentId) : undefined;
        const via: AccessReviewSource["via"] = group.kind === "department"
          ? "department_group"
          : group.kind === "dynamic"
            ? "dynamic_group"
            : "group";
        for (const grant of groupGrants) {
          let explanation: string;
          if (group.kind === "department") {
            const deptLabel = dept ? `${dept.name} (${dept.displayPath})` : (group.departmentId ?? group.name);
            const scopeLabel = group.includeDescendants === false ? "direct members" : "department and below";
            explanation = `Reaches ${grant.type} ${grant.resource} as ${grant.role} through department group '${group.name}' (${deptLabel}, ${scopeLabel})`;
          } else if (group.kind === "dynamic") {
            const ruleSuffix = group.ruleExpression ? ` matching rule '${group.ruleExpression}'` : "";
            explanation = `Reaches ${grant.type} ${grant.resource} as ${grant.role} through dynamic group '${group.name}'${ruleSuffix}`;
          } else if (chain.length > 1) {
            explanation = `Reaches ${grant.type} ${grant.resource} as ${grant.role} through group '${group.name}' (nested via ${chain.join(" -> ")})`;
          } else {
            explanation = `Reaches ${grant.type} ${grant.resource} as ${grant.role} through group '${group.name}'`;
          }
          addGrant(grant, {
            via,
            role: grant.role,
            subjectKind: "group",
            subjectId: group.id,
            subjectName: group.name,
            ...(group.departmentId ? { departmentId: group.departmentId } : {}),
            ...(dept ? { departmentName: dept.name, departmentPath: dept.displayPath } : {}),
            ...(group.ruleExpression ? { ruleExpression: group.ruleExpression } : {}),
            chain,
            explanation,
            grantedBy: grant.grantedBy,
            grantedAt: grant.grantedAt,
          });
        }
      }

      // 3. Functional organization roles (BP57 Step B; ROL-BP-AT-06)
      const orgRolesPort = orgRoles();
      if (orgRolesPort && member.role !== "guest") {
        const allHolders = (await orgRolesPort.listHoldersForReview?.(workspace)) ?? [];
        const myHoldings = allHolders.filter((h) => h.userId === member.userId);
        const holdingsByRole = new Map<string, typeof myHoldings>();
        for (const h of myHoldings) {
          const list = holdingsByRole.get(h.roleId) ?? [];
          list.push(h);
          holdingsByRole.set(h.roleId, list);
        }
        for (const [roleId, holdings] of holdingsByRole) {
          const roleGrants = await repository.grantsOf(workspace, { kind: ORGANIZATION_ROLE_SUBJECT, id: roleId });
          if (!roleGrants.length) continue;
          for (const grant of roleGrants) {
            for (const holding of holdings) {
              const placeLabel = holding.departmentId === null
                ? "Organization root"
                : holding.departmentName
                  ? `${holding.departmentName}${holding.departmentPath ? ` (${holding.departmentPath})` : ""}`
                  : (holding.departmentPath ?? holding.departmentId);
              const scopeSuffix = holding.departmentId !== null && holding.scope === "department_only"
                ? ", department only"
                : "";
              addGrant(grant, {
                via: "organization_role",
                role: grant.role,
                subjectKind: ORGANIZATION_ROLE_SUBJECT,
                subjectId: roleId,
                subjectName: holding.roleName,
                departmentId: holding.departmentId,
                ...(holding.departmentName ? { departmentName: holding.departmentName } : {}),
                ...(holding.departmentPath ? { departmentPath: holding.departmentPath } : {}),
                chain: [holding.roleName, placeLabel],
                explanation: `Reaches ${grant.type} ${grant.resource} as ${grant.role} through organization role '${holding.roleName}' (held at ${placeLabel}${scopeSuffix})`,
                grantedBy: grant.grantedBy,
                grantedAt: grant.grantedAt,
              });
            }
          }
        }
      }

      // 4. Preset target audiences (BP25)
      if (memberships?.audiencesOf && member.role !== "guest") {
        const audienceIds = await memberships.audiencesOf(workspace, member.userId);
        if (audienceIds.length > 0) {
          const names = (await memberships.audienceNames?.(workspace, audienceIds)) ?? new Map<string, string>();
          for (const audienceId of audienceIds) {
            const audienceGrants = await repository.grantsOf(workspace, { kind: TARGET_AUDIENCE_SUBJECT, id: audienceId });
            const audienceName = names.get(audienceId) ?? audienceId;
            for (const grant of audienceGrants) {
              addGrant(grant, {
                via: "audience",
                role: grant.role,
                subjectKind: TARGET_AUDIENCE_SUBJECT,
                subjectId: audienceId,
                subjectName: audienceName,
                chain: [audienceName],
                explanation: `Reaches ${grant.type} ${grant.resource} as ${grant.role} through target audience '${audienceName}'`,
                grantedBy: grant.grantedBy,
                grantedAt: grant.grantedAt,
              });
            }
          }
        }
      }

      // 5. Organization-wide `members` grants (active non-guest members)
      if (member.role !== "guest") {
        const membersGrants = await repository.grantsOf(workspace, { kind: "members" });
        for (const grant of membersGrants) {
          addGrant(grant, {
            via: "members",
            role: grant.role,
            subjectKind: "members",
            subjectName: "Organization members",
            chain: ["Organization members"],
            explanation: `Reaches ${grant.type} ${grant.resource} as ${grant.role} through organization-wide members grant`,
            grantedBy: grant.grantedBy,
            grantedAt: grant.grantedAt,
          });
        }
      }
    }

    const sortedResources = [...byResource.values()]
      .sort((a, b) => a.type.localeCompare(b.type) || a.id.localeCompare(b.id));
    const entries: AccessReviewResourceEntry[] = sortedResources.slice(0, limit).map((item) => ({
      resource: { type: item.type, id: item.id },
      role: item.role,
      appRoles: appRolesForCoreRole(mappingsByKind, item.type, item.role),
      sources: item.sources,
    }));
    await nameParts(workspace, entries);

    // 6. Admin roles & scoped assignments (BP57 Step A)
    const adminRoles: AccessReviewAdminRoleEntry[] = [];
    const standing = member.state === "active"
      ? await adminPrivileges()?.standingForUser(workspace, member.userId)
      : undefined;
    if (standing) {
      for (const entry of standing.roles) {
        const scopeLabel = entry.scopeKind === "organization"
          ? "organization-wide"
          : `over ${formatScopeLabels(entry.scopes, deptsById)}`;
        const sourceLabel = entry.source === "workspace_role"
          ? `via workspace role '${member.role}'`
          : entry.source === "group"
            ? `via group '${entry.viaGroupName ?? entry.viaGroupId ?? "group"}'`
            : "via direct assignment";
        adminRoles.push({
          roleId: entry.roleId,
          roleName: entry.roleName,
          prebuilt: entry.prebuilt,
          source: entry.source,
          ...(entry.viaGroupId ? { viaGroupId: entry.viaGroupId } : {}),
          ...(entry.viaGroupName ? { viaGroupName: entry.viaGroupName } : {}),
          ...(entry.assignmentId ? { assignmentId: entry.assignmentId } : {}),
          scopeKind: entry.scopeKind,
          scopes: entry.scopes,
          privileges: entry.privileges,
          explanation: `Holds admin role '${entry.roleName}' ${scopeLabel} ${sourceLabel}`,
        });
      }
    }

    return {
      workspace,
      generatedAt,
      person: {
        userId: member.userId,
        name: member.name,
        ...(member.email ? { email: member.email } : {}),
        workspaceRole: member.role,
        state: member.state,
        ...(member.primaryDepartmentPath ? { primaryDepartmentPath: member.primaryDepartmentPath } : {}),
      },
      entries,
      adminRoles,
      totalResources: sortedResources.length,
    };
  }

  async function runBySubject(
    workspace: string,
    input: { subjectKind: AccessReviewSubjectKind; subjectId: string; resourceType?: string; limit?: number },
  ): Promise<AccessReviewBySubjectResult> {
    const generatedAt = clock();
    const limit = input.limit ?? 500;
    const allMembers = (await memberships?.listMembersForReview?.(workspace)) ?? [];
    const membersById = new Map(allMembers.map((m) => [m.userId, m]));
    const deptsById = await loadDepartmentsById(workspace);

    const formatGrant = (
      grant: GrantRow,
      viaSubjectKind: string,
      viaSubjectId?: string,
      viaSubjectName?: string,
    ): AccessReviewSubjectGrant => ({
      resource: { type: grant.type, id: grant.resource },
      role: grant.role,
      appRoles: appRolesForCoreRole(mappingsByKind, grant.type, grant.role),
      viaSubjectKind,
      ...(viaSubjectId ? { viaSubjectId } : {}),
      ...(viaSubjectName ? { viaSubjectName } : {}),
      grantedBy: grant.grantedBy,
      grantedAt: grant.grantedAt,
    });

    let subjectInfo: AccessReviewBySubjectResult["subject"];
    const grants: AccessReviewSubjectGrant[] = [];
    const people: AccessReviewSubjectPerson[] = [];

    if (input.subjectKind === "group") {
      const groups = (await memberships?.listGroupsForReview?.(workspace)) ?? [];
      const target = groups.find((g) => g.id === input.subjectId);
      if (!target) throw new WorkspaceError("not_found", `Group "${input.subjectId}" was not found in this organization.`);
      const detail = target.kind === "dynamic"
        ? `Dynamic group (rule: ${target.ruleExpression ?? "none"})`
        : target.kind === "department"
          ? `Department group (${deptsById.get(target.departmentId ?? "")?.displayPath ?? target.departmentId ?? ""})`
          : "Standard group";
      subjectInfo = { kind: "group", id: target.id, name: target.name, detail };

      const directGrants = await repository.grantsOf(workspace, { kind: "group", id: target.id });
      for (const g of directGrants) {
        if (input.resourceType && g.type !== input.resourceType) continue;
        grants.push(formatGrant(g, "group", target.id, target.name));
      }

      const directSet = new Set(target.directUserIds);
      const effectiveUserIds = (await memberships?.groupMemberUsers?.(workspace, target.id)) ?? target.directUserIds;
      for (const userId of effectiveUserIds) {
        const m = membersById.get(userId);
        if (!m || m.state !== "active") continue;
        const explanation = target.kind === "dynamic"
          ? `Matched dynamic group '${target.name}' (${target.ruleExpression ?? "rule"})`
          : target.kind === "department"
            ? `Member of department group '${target.name}'`
            : directSet.has(userId)
              ? `Direct member of group '${target.name}'`
              : `Member of group '${target.name}' through nested child group`;
        people.push({
          userId: m.userId,
          name: m.name,
          ...(m.email ? { email: m.email } : {}),
          workspaceRole: m.role,
          state: m.state,
          explanation,
          ...(m.primaryDepartmentId !== undefined ? { departmentId: m.primaryDepartmentId } : {}),
          ...(m.primaryDepartmentPath ? { departmentPath: m.primaryDepartmentPath } : {}),
        });
      }
    } else if (input.subjectKind === "organization.role") {
      const orgRolesPort = orgRoles();
      const role = orgRolesPort ? await orgRolesPort.getRole(workspace, input.subjectId) : undefined;
      if (!role) throw new WorkspaceError("not_found", `Organization role "${input.subjectId}" was not found in this organization.`);
      subjectInfo = {
        kind: "organization.role",
        id: role.id,
        name: role.name,
        ...(role.description ? { detail: role.description } : {}),
      };

      const roleGrants = await repository.grantsOf(workspace, { kind: ORGANIZATION_ROLE_SUBJECT, id: role.id });
      for (const g of roleGrants) {
        if (input.resourceType && g.type !== input.resourceType) continue;
        grants.push(formatGrant(g, ORGANIZATION_ROLE_SUBJECT, role.id, role.name));
      }

      const holders = (await orgRolesPort?.listHoldersForReview?.(workspace))?.filter((h) => h.roleId === role.id) ?? [];
      for (const h of holders) {
        const m = membersById.get(h.userId);
        if (!m || m.state !== "active" || m.role === "guest") continue;
        const where = h.departmentId === null
          ? "Organization root"
          : `${h.departmentName ?? h.departmentId}${h.departmentPath ? ` (${h.departmentPath})` : ""}`;
        people.push({
          userId: m.userId,
          name: m.name,
          ...(m.email ? { email: m.email } : {}),
          workspaceRole: m.role,
          state: m.state,
          departmentId: h.departmentId,
          ...(h.departmentPath ? { departmentPath: h.departmentPath } : {}),
          explanation: `Holds organization role '${role.name}' at ${where} (${h.scope === "department_only" ? "department only" : "department and below"})`,
        });
      }
    } else if (input.subjectKind === "department") {
      const dept = deptsById.get(input.subjectId);
      if (!dept) throw new WorkspaceError("not_found", `Department "${input.subjectId}" was not found in this organization.`);
      subjectInfo = { kind: "department", id: dept.id, name: dept.name, detail: dept.displayPath };

      const groups = (await memberships?.listGroupsForReview?.(workspace)) ?? [];
      const deptGroups = groups.filter((g) => g.kind === "department" && g.departmentId === dept.id);
      for (const dg of deptGroups) {
        const dgGrants = await repository.grantsOf(workspace, { kind: "group", id: dg.id });
        for (const g of dgGrants) {
          if (input.resourceType && g.type !== input.resourceType) continue;
          grants.push(formatGrant(g, "group", dg.id, dg.name));
        }
      }

      const memberIds = (await memberships?.departmentMemberUserIds?.(workspace, dept.id, true)) ?? [];
      for (const userId of memberIds) {
        const m = membersById.get(userId);
        if (!m || m.state !== "active") continue;
        people.push({
          userId: m.userId,
          name: m.name,
          ...(m.email ? { email: m.email } : {}),
          workspaceRole: m.role,
          state: m.state,
          departmentId: m.primaryDepartmentId ?? dept.id,
          departmentPath: m.primaryDepartmentPath ?? dept.displayPath,
          explanation: `Active member of department ${dept.displayPath}`,
        });
      }
    } else {
      // `admin.role`
      const privs = adminPrivileges();
      const role = privs ? await privs.getRole(workspace, input.subjectId) : undefined;
      if (!role) throw new WorkspaceError("not_found", `Admin role "${input.subjectId}" was not found in this organization.`);
      subjectInfo = {
        kind: "admin.role",
        id: role.id,
        name: role.name,
        detail: `${role.prebuilt ? "Prebuilt" : "Custom"} admin role (${role.privileges.length} privileges)`,
      };

      const assignments = (await privs?.listAssignments(workspace))?.filter((a) => a.roleId === role.id) ?? [];
      const peopleById = new Map<string, { base: Omit<AccessReviewSubjectPerson, "explanation">; explanations: string[] }>();
      const addRolePerson = (
        m: (typeof allMembers)[number],
        explanation: string,
      ) => {
        let entry = peopleById.get(m.userId);
        if (!entry) {
          entry = {
            base: {
              userId: m.userId,
              name: m.name,
              ...(m.email ? { email: m.email } : {}),
              workspaceRole: m.role,
              state: m.state,
              ...(m.primaryDepartmentId !== undefined ? { departmentId: m.primaryDepartmentId } : {}),
              ...(m.primaryDepartmentPath ? { departmentPath: m.primaryDepartmentPath } : {}),
            },
            explanations: [],
          };
          peopleById.set(m.userId, entry);
        }
        if (!entry.explanations.includes(explanation)) {
          entry.explanations.push(explanation);
        }
      };

      if (role.id === SUPER_ADMIN_ROLE_ID) {
        for (const m of allMembers) {
          if (m.state === "active" && (m.role === "owner" || m.role === "admin")) {
            addRolePerson(m, `Holds '${role.name}' organization-wide via workspace role '${m.role}'`);
          }
        }
      }
      for (const assignment of assignments) {
        let scopeLabel: string;
        if (assignment.scopeKind === "organization") {
          scopeLabel = "organization-wide";
        } else {
          // `deptsById` contains active departments only; skip assignments whose targets are all archived.
          const activeScopes = assignment.scopes.filter((s) => deptsById.has(s.departmentId));
          if (activeScopes.length === 0) continue;
          scopeLabel = `over ${formatScopeLabels(activeScopes, deptsById)}`;
        }
        if (assignment.principalKind === "user") {
          const m = membersById.get(assignment.principalId);
          if (!m || m.state !== "active" || m.role === "guest") continue;
          addRolePerson(m, `Assigned '${role.name}' ${scopeLabel} directly`);
        } else {
          const groupUsers = (await memberships?.groupMemberUsers?.(workspace, assignment.principalId)) ?? [];
          for (const userId of groupUsers) {
            const m = membersById.get(userId);
            if (!m || m.state !== "active" || m.role === "guest") continue;
            addRolePerson(m, `Assigned '${role.name}' ${scopeLabel} via group '${assignment.principalName ?? assignment.principalId}'`);
          }
        }
      }
      for (const entry of peopleById.values()) {
        people.push({
          ...entry.base,
          explanation: entry.explanations.join("; "),
        });
      }
    }

    grants.sort((a, b) => a.resource.type.localeCompare(b.resource.type) || a.resource.id.localeCompare(b.resource.id));
    people.sort((a, b) => a.name.localeCompare(b.name) || a.userId.localeCompare(b.userId));
    const shown = grants.slice(0, limit);
    await nameParts(workspace, shown);

    return {
      workspace,
      generatedAt,
      subject: subjectInfo,
      grants: shown,
      people,
      totalGrants: grants.length,
      totalPeople: people.length,
    };
  }

  const capabilities: Capability[] = [
    {
      definition: accessReviewCapabilities.byPerson,
      run: async (rawInput, context) => {
        await assertCanReview(context);
        const input = rawInput as { userId: string; resourceType?: string; limit?: number };
        const result = await runByPerson(context.workspace, input);
        noteAudit(context, {
          service: "authorization",
          resource: { workspace: context.workspace, type: AUTHORIZATION_REVIEW_RESOURCE, id: `person:${input.userId}` },
        });
        return result;
      },
    },
    {
      definition: accessReviewCapabilities.bySubject,
      run: async (rawInput, context) => {
        await assertCanReview(context);
        const input = rawInput as { subjectKind: AccessReviewSubjectKind; subjectId: string; resourceType?: string; limit?: number };
        const result = await runBySubject(context.workspace, input);
        noteAudit(context, {
          service: "authorization",
          resource: { workspace: context.workspace, type: AUTHORIZATION_REVIEW_RESOURCE, id: `${input.subjectKind}:${input.subjectId}` },
        });
        return result;
      },
    },
    {
      definition: accessReviewCapabilities.export,
      run: async (rawInput, context): Promise<AccessReviewExportResult> => {
        await assertCanReview(context);
        const input = rawInput as {
          mode: "by_person" | "by_subject";
          format: "csv" | "json";
          userId?: string;
          subjectKind?: AccessReviewSubjectKind;
          subjectId?: string;
          resourceType?: string;
        };
        if (input.mode === "by_person") {
          if (!input.userId?.trim()) {
            throw new WorkspaceError("invalid_input", "userId is required when exporting a by_person access review.");
          }
          const data = await runByPerson(context.workspace, {
            userId: input.userId.trim(),
            ...(input.resourceType ? { resourceType: input.resourceType } : {}),
            limit: 2000,
          });
          noteAudit(context, {
            service: "authorization",
            resource: { workspace: context.workspace, type: AUTHORIZATION_REVIEW_RESOURCE, id: `export:person:${input.userId.trim()}` },
          });
          const slug = sanitizeFilenamePart(data.person.userId);
          if (input.format === "csv") {
            const { csv, rowCount } = formatByPersonReviewCsv(data);
            return { format: "csv", filename: `access-review-person-${slug}.csv`, mediaType: "text/csv; charset=utf-8", rowCount, content: csv };
          }
          return {
            format: "json",
            filename: `access-review-person-${slug}.json`,
            mediaType: "application/json; charset=utf-8",
            rowCount: data.entries.length + data.adminRoles.length,
            content: JSON.stringify(data, null, 2),
          };
        }
        if (!input.subjectKind || !input.subjectId?.trim()) {
          throw new WorkspaceError("invalid_input", "subjectKind and subjectId are required when exporting a by_subject access review.");
        }
        const data = await runBySubject(context.workspace, {
          subjectKind: input.subjectKind,
          subjectId: input.subjectId.trim(),
          ...(input.resourceType ? { resourceType: input.resourceType } : {}),
          limit: 2000,
        });
        noteAudit(context, {
          service: "authorization",
          resource: { workspace: context.workspace, type: AUTHORIZATION_REVIEW_RESOURCE, id: `export:${input.subjectKind}:${input.subjectId.trim()}` },
        });
        const slug = sanitizeFilenamePart(`${input.subjectKind}-${data.subject.id}`);
        if (input.format === "csv") {
          const { csv, rowCount } = formatBySubjectReviewCsv(data);
          return { format: "csv", filename: `access-review-subject-${slug}.csv`, mediaType: "text/csv; charset=utf-8", rowCount, content: csv };
        }
        return {
          format: "json",
          filename: `access-review-subject-${slug}.json`,
          mediaType: "application/json; charset=utf-8",
          rowCount: data.grants.length + data.people.length,
          content: JSON.stringify(data, null, 2),
        };
      },
    },
    {
      definition: accessReviewCapabilities.resourceRolesList,
      run: async (rawInput) => {
        const input = rawInput as { module?: string; resourceKind?: string };
        const mappings = normalizedMappings.filter((m) =>
          (!input.module || m.module === input.module)
          && (!input.resourceKind || m.resourceKind === input.resourceKind),
        );
        return { mappings };
      },
    },
  ];

  return { capabilities };
}
