import { randomUUID } from "node:crypto";
import {
  ADMIN_ROLE_ASSIGNMENT_RESOURCE,
  ADMIN_ROLE_DESCRIPTION_MAX,
  ADMIN_ROLE_NAME_MAX,
  ADMIN_ROLE_RESOURCE,
  adminRoleCapabilities,
  adminRoleEvents,
  isPrebuiltAdminRoleId,
  type AdminRole,
  type AdminRoleAssignment,
  type AdminRoleScopeKind,
} from "@open-workspace/core/admin-roles";
import type { CapabilityDefinition } from "@open-workspace/core/capability";
import type { ExecutionContext } from "@open-workspace/core/context";
import type { AdminScopeTarget } from "@open-workspace/core/departments";
import { WorkspaceError } from "@open-workspace/core/errors";
import {
  type AdminPrivilegeService,
  type AdminRoleDirectory,
  type AdminRoleRepository,
} from "@open-workspace/server-core/admin-roles";
import { noteAudit } from "@open-workspace/server-core/audit";
import type { Capability } from "@open-workspace/server-core/capabilities";
import type { Events } from "@open-workspace/server-core/events";
import type { Memberships } from "@open-workspace/server-core/memberships";

/*
 * Administrator privilege catalog, prebuilt/custom admin roles, and scoped role assignments
 * (BP57 Step A; decision 0076; ROL-BP-001 to ROL-BP-004).
 */

type TxDirectory = AdminRoleRepository & AdminRoleDirectory & {
  group?(workspace: string, id: string): Promise<{ id: string; kind?: string } | undefined>;
  groupSettings?(workspace: string, id: string): Promise<{ joinPolicy?: string } | undefined>;
  groupMembers?(workspace: string, id: string): Promise<{ kind: string; id: string }[]>;
  department?(workspace: string, id: string): Promise<{ id: string; state: string } | undefined>;
};

function isTxDirectory(tx: AdminRoleRepository): tx is TxDirectory {
  const candidate = tx as Partial<AdminRoleDirectory>;
  return typeof candidate.member === "function"
    && typeof candidate.members === "function"
    && typeof candidate.groups === "function"
    && typeof candidate.groupsOf === "function"
    && typeof candidate.departments === "function"
    && typeof candidate.allMemberDepartments === "function";
}

async function txGroupTreeAdminRoleIneligibility(
  tx: TxDirectory,
  workspace: string,
  groupId: string,
): Promise<"automatic_group" | "self_join" | undefined> {
  const visited = new Set<string>();
  const queue: string[] = [groupId];
  while (queue.length > 0) {
    const current = queue.shift()!;
    if (visited.has(current)) continue;
    visited.add(current);
    if (tx.group) {
      const found = await tx.group(workspace, current);
      if (found && found.kind && found.kind !== "standard") return "automatic_group";
    }
    if (tx.groupSettings) {
      const settings = await tx.groupSettings(workspace, current);
      if (settings && settings.joinPolicy && settings.joinPolicy !== "invited_only") return "self_join";
    }
    if (tx.groupMembers) {
      const members = await tx.groupMembers(workspace, current);
      for (const member of members) {
        if (member.kind === "group" && !visited.has(member.id)) queue.push(member.id);
      }
    }
  }
  return undefined;
}

function normalizeTargets(raw: readonly { departmentId: string; includeDescendants?: boolean }[] | undefined): AdminScopeTarget[] {
  const byDept = new Map<string, AdminScopeTarget>();
  for (const item of raw ?? []) {
    const departmentId = item.departmentId.trim();
    if (!departmentId) continue;
    const includeDescendants = item.includeDescendants ?? true;
    const existing = byDept.get(departmentId);
    if (!existing || (includeDescendants && !existing.includeDescendants)) {
      byDept.set(departmentId, { departmentId, includeDescendants });
    }
  }
  return [...byDept.values()];
}

export function adminRoleServiceCapabilities(options: {
  privileges?: AdminPrivilegeService;
  repository?: AdminRoleRepository;
  memberships?: Memberships;
  events?: Events;
  now?: () => number;
}): Capability[] {
  const { privileges, repository, memberships, events } = options;
  const now = options.now ?? Date.now;
  const requireService = (): { service: AdminPrivilegeService; store: AdminRoleRepository } => {
    if (!privileges || !repository) {
      throw new WorkspaceError("not_configured", "Admin roles require the privilege service and organization store.");
    }
    return { service: privileges, store: repository };
  };
  const runTx = <T,>(store: AdminRoleRepository, work: (tx: AdminRoleRepository) => Promise<T>): Promise<T> =>
    store.atomically ? store.atomically(work) : work(store);

  const make = <Input,>(
    definition: CapabilityDefinition,
    run: (input: Input, context: ExecutionContext) => unknown,
  ): Capability => ({ definition, run: run as Capability["run"] });

  return [
    make<{ module?: string; departmentScopableOnly?: boolean }>(
      adminRoleCapabilities.privilegesList,
      async (input) => {
        const { service } = requireService();
        let entries = service.catalog().filter((entry) => !entry.deploymentOnly);
        if (input.module?.trim()) {
          const mod = input.module.trim().toLowerCase();
          entries = entries.filter((entry) => entry.module.toLowerCase() === mod);
        }
        if (input.departmentScopableOnly) {
          entries = entries.filter((entry) => entry.departmentScopable);
        }
        return { privileges: entries };
      },
    ),

    make<Record<string, never>>(
      adminRoleCapabilities.list,
      async (_input, context) => {
        const { service } = requireService();
        return { roles: await service.listRoles(context.workspace) };
      },
    ),

    make<{ id: string }>(
      adminRoleCapabilities.get,
      async ({ id }, context) => {
        const { service } = requireService();
        const found = await service.getRole(context.workspace, id);
        if (!found) throw new WorkspaceError("not_found", "There is no such administrator role in this organization.");
        return found;
      },
    ),

    make<{ name: string; description?: string; privileges: string[] }>(
      adminRoleCapabilities.create,
      async (input, context) => {
        const { service, store } = requireService();
        const name = input.name.trim();
        if (!name || name.length > ADMIN_ROLE_NAME_MAX) {
          throw new WorkspaceError("invalid_input", `Role name must be between 1 and ${ADMIN_ROLE_NAME_MAX} characters.`);
        }
        const description = (input.description ?? "").trim();
        if (description.length > ADMIN_ROLE_DESCRIPTION_MAX) {
          throw new WorkspaceError("invalid_input", `Role description must be at most ${ADMIN_ROLE_DESCRIPTION_MAX} characters.`);
        }
        const uniquePrivs = [...new Set(input.privileges.map((p) => p.trim()).filter(Boolean))];
        const timestamp = now();
        const result = await runTx(store, async (tx) => {
          const txService = isTxDirectory(tx) ? service.withStore(tx) : service;
          await txService.assertCanAuthorRole(context, uniquePrivs);

          const existingRoles = await txService.listRoles(context.workspace);
          if (existingRoles.some((r) => r.name.toLowerCase() === name.toLowerCase())) {
            throw new WorkspaceError("conflict", `An administrator role named "${name}" already exists.`);
          }

          const departmentScopable = uniquePrivs.every((id) => txService.privilege(id)?.departmentScopable === true);
          const created: AdminRole = {
            id: randomUUID(),
            workspaceId: context.workspace,
            name,
            description,
            prebuilt: false,
            privileges: uniquePrivs,
            departmentScopable,
            createdAt: timestamp,
            createdBy: context.actor.id,
            updatedAt: timestamp,
            version: 1,
          };
          const saved = await tx.createAdminRole(created);
          const hydrated: AdminRole = { ...saved, prebuilt: false, departmentScopable };
          await events?.publish(context, adminRoleEvents.roleChanged.type, {
            action: "created",
            roleId: hydrated.id,
            name: hydrated.name,
            privileges: hydrated.privileges,
            version: hydrated.version,
          }, { subject: hydrated.id });
          return hydrated;
        });
        service.invalidate(context.workspace);
        noteAudit(context, {
          service: "admin",
          resource: { workspace: context.workspace, type: ADMIN_ROLE_RESOURCE, id: result.id },
        });
        return result;
      },
    ),

    make<{ id: string; name?: string; description?: string; privileges?: string[]; expectedVersion?: number }>(
      adminRoleCapabilities.update,
      async (input, context) => {
        const { service, store } = requireService();
        if (isPrebuiltAdminRoleId(input.id)) {
          throw new WorkspaceError("forbidden", "Prebuilt administrator roles are read-only and cannot be modified.");
        }
        const result = await runTx(store, async (tx) => {
          const txService = isTxDirectory(tx) ? service.withStore(tx) : service;
          const existing = await tx.adminRole(context.workspace, input.id);
          if (!existing) throw new WorkspaceError("not_found", "There is no such custom administrator role in this organization.");
          if (input.expectedVersion !== undefined && existing.version !== input.expectedVersion) {
            throw new WorkspaceError("conflict", "That admin role was changed by someone else. Read it again and retry.");
          }

          // Caller must hold both the role's existing privileges and any newly added privileges.
          const nextPrivileges = input.privileges
            ? [...new Set(input.privileges.map((p) => p.trim()).filter(Boolean))]
            : existing.privileges;
          await txService.assertCanAuthorRole(context, existing.privileges);
          await txService.assertCanAuthorRole(context, nextPrivileges);

          const nextName = input.name !== undefined ? input.name.trim() : existing.name;
          if (!nextName || nextName.length > ADMIN_ROLE_NAME_MAX) {
            throw new WorkspaceError("invalid_input", `Role name must be between 1 and ${ADMIN_ROLE_NAME_MAX} characters.`);
          }
          const nextDescription = input.description !== undefined ? input.description.trim() : existing.description;
          if (nextDescription.length > ADMIN_ROLE_DESCRIPTION_MAX) {
            throw new WorkspaceError("invalid_input", `Role description must be at most ${ADMIN_ROLE_DESCRIPTION_MAX} characters.`);
          }

          const allRoles = await txService.listRoles(context.workspace);
          if (allRoles.some((r) => r.id !== existing.id && r.name.toLowerCase() === nextName.toLowerCase())) {
            throw new WorkspaceError("conflict", `An administrator role named "${nextName}" already exists.`);
          }

          const departmentScopable = nextPrivileges.every((id) => txService.privilege(id)?.departmentScopable === true);
          const roleAssignments = (await tx.adminRoleAssignments(context.workspace)).filter((a) => a.roleId === existing.id);
          if (!departmentScopable && roleAssignments.some((a) => a.scopeKind === "department")) {
            throw new WorkspaceError("conflict", "This custom role has department-scoped assignments and cannot include organization-only privileges.");
          }
          // Caller must hold admin.roles.manage, existing privileges, and new privileges at every existing assignment's scope (ROL-BP-004).
          for (const assignment of roleAssignments) {
            await txService.assertCanGrant(context, ["admin.roles.manage"], assignment.scopeKind, assignment.scopes);
            await txService.assertCanManageAssignment(context, assignment);
            await txService.assertCanGrant(context, nextPrivileges, assignment.scopeKind, assignment.scopes);
          }

          const updated: AdminRole = {
            ...existing,
            name: nextName,
            description: nextDescription,
            privileges: nextPrivileges,
            departmentScopable,
            updatedAt: now(),
            version: existing.version + 1,
          };
          const saved = await tx.updateAdminRole(updated, input.expectedVersion);
          const hydrated: AdminRole = { ...saved, prebuilt: false, departmentScopable };
          await events?.publish(context, adminRoleEvents.roleChanged.type, {
            action: "updated",
            roleId: hydrated.id,
            name: hydrated.name,
            privileges: hydrated.privileges,
            version: hydrated.version,
          }, { subject: hydrated.id });
          return hydrated;
        });
        service.invalidate(context.workspace);
        noteAudit(context, {
          service: "admin",
          resource: { workspace: context.workspace, type: ADMIN_ROLE_RESOURCE, id: result.id },
        });
        return result;
      },
    ),

    make<{ id: string }>(
      adminRoleCapabilities.delete,
      async ({ id }, context) => {
        const { service, store } = requireService();
        if (isPrebuiltAdminRoleId(id)) {
          throw new WorkspaceError("forbidden", "Prebuilt administrator roles are read-only and cannot be deleted.");
        }
        const { deleted, revokedAssignments } = await runTx(store, async (tx) => {
          const txService = isTxDirectory(tx) ? service.withStore(tx) : service;
          const existing = await tx.adminRole(context.workspace, id);
          if (!existing) throw new WorkspaceError("not_found", "There is no such custom administrator role in this organization.");
          await txService.assertCanAuthorRole(context, existing.privileges);
          // Deleting a role revokes all its assignments; caller must hold admin.roles.manage and every assignment's privileges at its scope.
          const roleAssignments = (await tx.adminRoleAssignments(context.workspace)).filter((a) => a.roleId === existing.id);
          for (const assignment of roleAssignments) {
            await txService.assertCanGrant(context, ["admin.roles.manage"], assignment.scopeKind, assignment.scopes);
            await txService.assertCanManageAssignment(context, assignment);
          }
          const outcome = await tx.deleteAdminRole(context.workspace, id);
          if (outcome.deleted) {
            await events?.publish(context, adminRoleEvents.roleChanged.type, {
              action: "deleted",
              roleId: id,
              name: existing.name,
              privileges: existing.privileges,
              version: existing.version,
            }, { subject: id });
          }
          return outcome;
        });
        if (!deleted) throw new WorkspaceError("not_found", "There is no such custom administrator role in this organization.");
        service.invalidate(context.workspace);
        noteAudit(context, {
          service: "admin",
          resource: { workspace: context.workspace, type: ADMIN_ROLE_RESOURCE, id },
        });
        return { deleted: id, revokedAssignments };
      },
    ),

    make<{ roleId?: string; principalId?: string; departmentId?: string; mine?: boolean }>(
      adminRoleCapabilities.assignmentList,
      async (input, context) => {
        const { service } = requireService();
        if (input.mine) {
          return { assignments: await service.assignmentsForUser(context.workspace, context.actor.id) };
        }
        let assignments = await service.filterVisibleAssignments(context, await service.listAssignments(context.workspace));
        if (input.roleId) assignments = assignments.filter((a) => a.roleId === input.roleId);
        if (input.principalId) assignments = assignments.filter((a) => a.principalId === input.principalId);
        if (input.departmentId) {
          assignments = assignments.filter((a) => a.scopes.some((s) => s.departmentId === input.departmentId));
        }
        return { assignments };
      },
    ),

    make<{
      id?: string;
      roleId: string;
      principalKind: "user" | "group";
      principalId: string;
      scopeKind: AdminRoleScopeKind;
      scopes?: { departmentId: string; includeDescendants?: boolean }[];
      expectedVersion?: number;
    }>(
      adminRoleCapabilities.assignmentAssign,
      async (input, context) => {
        const { service, store } = requireService();
        const scopes = input.scopeKind === "department" ? normalizeTargets(input.scopes) : [];
        if (input.scopeKind === "department" && !scopes.length) {
          throw new WorkspaceError("invalid_input", "Select at least one department for a department-scoped role assignment.");
        }

        const timestamp = now();
        const enriched = await runTx(store, async (tx) => {
          const txDir = isTxDirectory(tx) ? tx : undefined;
          const txService = txDir ? service.withStore(txDir) : service;
          const role = await txService.getRole(context.workspace, input.roleId);
          if (!role) throw new WorkspaceError("not_found", "There is no such administrator role in this organization.");

          // Validate assignee exists and is eligible (active non-guest member or invited-only organization group) inside the transaction.
          if (input.principalKind === "user") {
            const member = txDir
              ? await txDir.member(context.workspace, input.principalId)
              : await memberships?.membership?.(context.workspace, input.principalId);
            if (!member) throw new WorkspaceError("not_found", "That user is not a member of this organization.");
            if (member.state !== "active") throw new WorkspaceError("conflict", "Cannot assign an admin role to a suspended member.");
            if (member.role === "guest") throw new WorkspaceError("forbidden", "Guests cannot hold administrator roles.");
          } else {
            if (txDir?.group) {
              if (!(await txDir.group(context.workspace, input.principalId))) {
                throw new WorkspaceError("not_found", "There is no such group in this organization.");
              }
              const ineligible = await txGroupTreeAdminRoleIneligibility(txDir, context.workspace, input.principalId);
              if (ineligible === "automatic_group") {
                throw new WorkspaceError(
                  "conflict",
                  "Cannot assign an administrator role to an automatic or non-standard group (such as a department group or dynamic group), or a group nesting one.",
                );
              }
              if (ineligible === "self_join") {
                throw new WorkspaceError(
                  "conflict",
                  "Cannot assign an administrator role to a group (or nested group) that allows self-joining or join requests. Set its join policy to invited_only first.",
                );
              }
            } else {
              if (memberships?.groupExists && !(await memberships.groupExists(context.workspace, input.principalId))) {
                throw new WorkspaceError("not_found", "There is no such group in this organization.");
              }
              if (memberships?.groupAllowsSelfJoin && (await memberships.groupAllowsSelfJoin(context.workspace, input.principalId))) {
                throw new WorkspaceError(
                  "conflict",
                  "Cannot assign an administrator role to a group (or nested group) that allows self-joining or join requests. Set its join policy to invited_only first.",
                );
              }
            }
          }

          if (input.scopeKind === "department") {
            if (txDir?.department) {
              for (const target of scopes) {
                const dept = await txDir.department(context.workspace, target.departmentId);
                if (!dept || dept.state !== "active") {
                  throw new WorkspaceError("not_found", `Department "${target.departmentId}" does not exist or is archived.`);
                }
              }
            } else if (memberships?.departmentExists) {
              for (const target of scopes) {
                if (!(await memberships.departmentExists(context.workspace, target.departmentId))) {
                  throw new WorkspaceError("not_found", `Department "${target.departmentId}" does not exist or is archived.`);
                }
              }
            }
          }

          const existing = input.id ? await tx.adminRoleAssignment(context.workspace, input.id) : undefined;
          if (input.id && !existing) {
            throw new WorkspaceError("not_found", "There is no such administrator role assignment in this organization.");
          }
          if (existing) {
            if (input.expectedVersion !== undefined && existing.version !== input.expectedVersion) {
              throw new WorkspaceError("conflict", "That admin role assignment was changed by someone else. Read it again and retry.");
            }
            await txService.assertCanGrant(context, ["admin.roles.manage"], existing.scopeKind, existing.scopes);
            await txService.assertCanManageAssignment(context, existing);
          }

          // Enforce privilege & scope ceiling for both admin.roles.manage itself and the target role's privileges (ROL-BP-004).
          await txService.assertCanGrant(context, ["admin.roles.manage"], input.scopeKind, scopes);
          await txService.assertCanGrant(context, role.privileges, input.scopeKind, scopes);

          const assignment: AdminRoleAssignment = {
            id: existing?.id ?? randomUUID(),
            workspaceId: context.workspace,
            roleId: role.id,
            principalKind: input.principalKind,
            principalId: input.principalId,
            scopeKind: input.scopeKind,
            scopes,
            createdAt: existing?.createdAt ?? timestamp,
            createdBy: existing?.createdBy ?? context.actor.id,
            updatedAt: timestamp,
            version: existing ? existing.version + 1 : 1,
          };
          const saved = await tx.saveAdminRoleAssignment(assignment, existing ? input.expectedVersion : undefined);
          const view: AdminRoleAssignment = {
            ...saved,
            roleName: role.name,
            rolePrebuilt: role.prebuilt,
            effectivePrivileges: [...role.privileges],
          };
          await events?.publish(context, adminRoleEvents.assignmentChanged.type, {
            action: existing ? "updated" : "assigned",
            assignmentId: view.id,
            roleId: view.roleId,
            principalKind: view.principalKind,
            principalId: view.principalId,
            scopeKind: view.scopeKind,
            ...(view.scopes.length ? { scopes: view.scopes } : {}),
          }, { subject: view.id });
          return view;
        });
        service.invalidate(context.workspace);
        noteAudit(context, {
          service: "admin",
          resource: { workspace: context.workspace, type: ADMIN_ROLE_ASSIGNMENT_RESOURCE, id: enriched.id },
        });
        return enriched;
      },
    ),

    make<{ id: string }>(
      adminRoleCapabilities.assignmentRevoke,
      async ({ id }, context) => {
        const { service, store } = requireService();
        await runTx(store, async (tx) => {
          const txService = isTxDirectory(tx) ? service.withStore(tx) : service;
          const existing = await tx.adminRoleAssignment(context.workspace, id);
          if (!existing) {
            throw new WorkspaceError("not_found", "There is no such administrator role assignment in this organization.");
          }
          await txService.assertCanGrant(context, ["admin.roles.manage"], existing.scopeKind, existing.scopes);
          await txService.assertCanManageAssignment(context, existing);
          await tx.deleteAdminRoleAssignment(context.workspace, id);
          await events?.publish(context, adminRoleEvents.assignmentChanged.type, {
            action: "revoked",
            assignmentId: id,
            roleId: existing.roleId,
            principalKind: existing.principalKind,
            principalId: existing.principalId,
            scopeKind: existing.scopeKind,
            ...(existing.scopes.length ? { scopes: existing.scopes } : {}),
          }, { subject: id });
        });
        service.invalidate(context.workspace);
        noteAudit(context, {
          service: "admin",
          resource: { workspace: context.workspace, type: ADMIN_ROLE_ASSIGNMENT_RESOURCE, id },
        });
        return { revoked: id };
      },
    ),

    {
      definition: adminRoleCapabilities.me,
      availability: async (context: ExecutionContext) => (
        context.role === "guest" || context.actor.kind !== "person"
          ? { state: "not_enabled" as const, reason: "Administrative standing is only available to active organization members." }
          : { state: "ready" as const }
      ),
      run: (async (_input: Record<string, never>, context: ExecutionContext) => {
        if (context.role === "guest" || context.actor.kind !== "person") {
          throw new WorkspaceError("forbidden", "Administrative standing is only available to active organization members.");
        }
        const { service } = requireService();
        return service.myStanding(context);
      }) as Capability["run"],
    },

    make<{ privilege: string; departmentId?: string }>(
      adminRoleCapabilities.whoCan,
      async (input, context) => {
        const { service } = requireService();
        const privilege = input.privilege.trim();
        if (!privilege) {
          throw new WorkspaceError("invalid_input", "Specify a privilege id to look up.");
        }
        const departmentId = input.departmentId?.trim() || undefined;
        // Require org-wide admin/privilege for organization-wide lookup, or matching department scope for department lookup.
        const unrestricted = await service.isUnrestrictedAdmin(context);
        if (!unrestricted) {
          const scope = await service.scopeForPrivileges(context, ["admin.roles.manage", "admin.access.read", "audit.read"]);
          if (!scope) {
            throw new WorkspaceError("forbidden", "Looking up who holds an administrative privilege requires admin.roles.manage, admin.access.read, or audit.read.");
          }
          if (scope.mode === "department") {
            if (!departmentId) {
              throw new WorkspaceError("forbidden", "Department-scoped administrators must specify a departmentId within their assigned scope when calling admin.whoCan.");
            }
            const allowedDept = await service.canActOnDepartment(
              context.workspace,
              context.actor.id,
              ["admin.roles.manage", "admin.access.read", "audit.read"],
              departmentId,
            );
            if (!allowedDept) {
              throw new WorkspaceError("forbidden", "You may inspect privilege holders only for departments within your assigned scope.");
            }
          }
        }
        const result = await service.whoCan(context.workspace, privilege, departmentId ? { departmentId } : undefined);
        noteAudit(context, {
          service: "admin",
          resource: {
            workspace: context.workspace,
            type: ADMIN_ROLE_ASSIGNMENT_RESOURCE,
            id: departmentId ? `${privilege}@${departmentId}` : privilege,
          },
        });
        return result;
      },
    ),
  ];
}

export { adminRoleEvents };
