import { administrationLeftOut, type CapabilityDefinition, type JsonSchema } from "@open-workspace/core/capability";
import type { ConfigDefinition } from "@open-workspace/core/configuration";
import type { ExecutionContext } from "@open-workspace/core/context";
import { ancestorIdsOf, formatDepartmentPath } from "@open-workspace/core/departments";
import { WorkspaceError } from "@open-workspace/core/errors";
import type { EventDefinition } from "@open-workspace/core/event";
import { administers, membershipStates, workspaceRoles, type WorkspaceRole } from "@open-workspace/core/organization";
import { isUnrestrictedOrgAdmin, originalWorkspaceRole, type AdminPrivilegeService } from "@open-workspace/server-core/admin-roles";
import { noteAudit } from "@open-workspace/server-core/audit";
import type { Capability } from "@open-workspace/server-core/capabilities";
import type { DepartmentChatSpaces } from "@open-workspace/server-core/chat-posts";
import type { ConfigurationService } from "@open-workspace/server-core/config/service";
import type { Events } from "@open-workspace/server-core/events";
import type { MemberDisplayInfo } from "@open-workspace/server-core/memberships";
import type { RetentionPort } from "@open-workspace/server-core/retention";
import type { AccountProvisioning } from "@open-workspace/server-core/scim";
import { syncDepartmentGroups, syncLinkedChatSpaces } from "./departments.ts";
import { requireGroupHandover } from "./responsibilities.ts";
import { syncDynamicGroups } from "./dynamic-groups.ts";
import { consumesSeat, type SeatManagement } from "./seats.ts";
import type { MemberDepartureSnapshot, OrganizationRepository } from "./repository.ts";

/*
 * Departed member archive, offboarding, rehire, permanent erasure, and departed-avatar privacy policy (OFF1;
 * OFF-001 to OFF-005).
 *
 * When a member leaves an organization via `organization.member.offboard`, their membership row transitions to
 * `departed` with a frozen profile snapshot (`name`, `email`, `picture`, `title`, primary department path) so
 * historical messages, documents, decisions and audit attributions keep clear identity without consuming a seat or
 * granting workspace access. Active sessions and OAuth tokens are revoked immediately, personal agent delegations
 * end via `organization.member.departed`, and `organization.departed.showAvatar` lets organizations hide departed
 * photos in favor of initial avatars. An un-erased departed member may be restored via `organization.member.rehire`
 * (subject to hard-mode seat limits), or permanently anonymized via `organization.member.erase` once no active
 * BP21 legal hold protects them.
 */

export const DEPARTED_SHOW_AVATAR_SETTING = "organization.departed.showAvatar";
export const FORMER_USER_FALLBACK_NAME = "Former user";

export const departedSettings: ConfigDefinition[] = [{
  key: DEPARTED_SHOW_AVATAR_SETTING,
  version: 1,
  type: "boolean",
  label: "Show last profile photo for former members",
  description: "When enabled, historical records and person cards for departed (not erased) members keep their last profile photo in grayscale. When disabled, departed members are shown with an initial-letter avatar instead.",
  translations: {
    "zh-CN": {
      label: "为已离职成员保留最后头像",
      description: "启用时，已离职（未清除个人数据）成员在历史记录和名片中会以灰度显示其最后头像；停用时仅显示姓名首字母头像。",
    },
  },
  default: true,
  scopes: ["organization"],
  effect: "live",
}];

export const departedEvents: EventDefinition[] = [{
  type: "organization.member.departed",
  version: 1,
  resource: "organization.member",
  description: "A member was offboarded and moved to the departed archive. Their sessions, tasks, and personal agent delegations stop immediately while historical attributions preserve their snapshot.",
  data: {
    type: "object",
    required: ["userId", "departedBy", "departedAt"],
    properties: {
      userId: { type: "string" },
      departedBy: { type: "string" },
      departedAt: { type: "number" },
      reason: { type: "string" },
    },
  },
}, {
  type: "organization.member.rehired",
  version: 1,
  resource: "organization.member",
  description: "An un-erased departed member was restored to active membership in the organization.",
  data: {
    type: "object",
    required: ["userId", "role", "rehiredBy", "rehiredAt"],
    properties: {
      userId: { type: "string" },
      role: { enum: [...workspaceRoles] },
      rehiredBy: { type: "string" },
      rehiredAt: { type: "number" },
    },
  },
}, {
  type: "organization.member.erased",
  version: 1,
  resource: "organization.member",
  description: "A departed member's personal snapshot data was permanently anonymized and erased.",
  data: {
    type: "object",
    required: ["userId", "erasedBy", "erasedAt"],
    properties: {
      userId: { type: "string" },
      erasedBy: { type: "string" },
      erasedAt: { type: "number" },
    },
  },
}];

const adminBase = {
  version: 1,
  module: "organization",
  execution: "inline",
  openWorld: false,
  channels: ["http", "cli"],
  leftOut: administrationLeftOut,
  administrative: true,
} as const;

const formerMemberSchema: JsonSchema = {
  type: "object",
  required: ["userId", "name", "role", "state", "source", "joinedAt", "erased"],
  properties: {
    userId: { type: "string" },
    name: { type: "string" },
    email: { type: "string" },
    picture: { type: "string" },
    role: { enum: [...workspaceRoles] },
    state: { enum: [...membershipStates] },
    source: { type: "string" },
    joinedAt: { type: "number" },
    title: { type: "string" },
    departmentPath: { type: "string" },
    departedAt: { type: "number" },
    departedBy: { type: "string" },
    erased: { type: "boolean" },
    erasedAt: { type: "number" },
  },
};

export interface DepartedMembersOptions {
  duties?: import("@open-workspace/server-core/memberships").MemberDuties[];
  repository: OrganizationRepository;
  configuration?: ConfigurationService;
  events?: Events;
  seats?: SeatManagement;
  provisioning?: () => AccountProvisioning | undefined;
  retention?: () => RetentionPort | undefined;
  chatSpaces?: () => DepartmentChatSpaces | undefined;
  adminPrivileges?: AdminPrivilegeService;
  now?: () => number;
  log?: (error: unknown) => void;
}

export function createDepartedMembers(options: DepartedMembersOptions) {
  const { repository, configuration, events } = options;
  const now = options.now ?? Date.now;

  const requireOrgAdmin = (context: ExecutionContext, message: string) => {
    if (!administers(context.role) && !context.scopes.includes("admin")) {
      throw new WorkspaceError("forbidden", message);
    }
  };

  const isFullAdmin = async (context: ExecutionContext, store?: OrganizationRepository): Promise<boolean> => {
    const privs = store ? options.adminPrivileges?.withStore(store) : options.adminPrivileges;
    return isUnrestrictedOrgAdmin(context) || Boolean(await privs?.isUnrestrictedAdmin(context));
  };

  async function showAvatar(workspace: string): Promise<boolean> {
    if (!configuration) return true;
    const raw = await configuration.value<boolean>(DEPARTED_SHOW_AVATAR_SETTING, { organization: workspace }).catch(() => undefined);
    return raw !== false;
  }

  async function directory(workspace: string, userIds: string[], departments: boolean) {
    const unique = [...new Set(userIds.filter(Boolean))];
    const map = new Map<string, MemberDisplayInfo>();
    const roles = new Map<string, WorkspaceRole>();
    if (!unique.length) return { displays: map, roles };

    const records = await repository.memberSnapshots(workspace, unique);
    const keepAvatar = records.some(record => record.state === "departed") && await showAvatar(workspace);

    const nonDepartedIds = records.filter((r) => r.state !== "departed").map((r) => r.userId);
    let activeDeptPaths: Map<string, string> | undefined;
    if (departments && nonDepartedIds.length > 0) {
      const [memberDepts, allDepts] = await Promise.all([
        repository.allMemberDepartments(workspace, nonDepartedIds),
        repository.departments(workspace, { includeArchived: true }),
      ]);
      const byDeptId = new Map(allDepts.map((d) => [d.id, d]));
      activeDeptPaths = new Map();
      for (const userId of nonDepartedIds) {
        const primaryId = memberDepts.get(userId)?.primaryDepartmentId;
        if (!primaryId) continue;
        const dept = byDeptId.get(primaryId);
        if (!dept) continue;
        const path = formatDepartmentPath(ancestorIdsOf(dept.path).map((id) => byDeptId.get(id)?.name ?? id));
        activeDeptPaths.set(userId, path);
      }
    }

    for (const record of records) {
      if (record.erased || record.erasedAt !== undefined) {
        map.set(record.userId, {
          userId: record.userId,
          name: FORMER_USER_FALLBACK_NAME,
          state: "erased",
          ...(record.departedAt !== undefined ? { departedAt: record.departedAt } : {}),
        });
        continue;
      }
      if (record.state === "departed") {
        map.set(record.userId, {
          userId: record.userId,
          name: record.name || FORMER_USER_FALLBACK_NAME,
          ...(record.email ? { email: record.email } : {}),
          ...(keepAvatar && record.picture ? { picture: record.picture } : {}),
          state: "departed",
          ...(record.departedAt !== undefined ? { departedAt: record.departedAt } : {}),
          ...(record.title ? { title: record.title } : {}),
          ...(record.departmentPath ? { departmentPath: record.departmentPath } : {}),
        });
        continue;
      }
      if (record.state === "active") roles.set(record.userId, record.role);
      const deptPath = activeDeptPaths?.get(record.userId);
      map.set(record.userId, {
        userId: record.userId,
        name: record.name,
        ...(record.email ? { email: record.email } : {}),
        ...(record.picture ? { picture: record.picture } : {}),
        state: record.state,
        ...(record.title ? { title: record.title } : {}),
        ...(deptPath ? { departmentPath: deptPath } : {}),
      });
    }
    return { displays: map, roles };
  }

  async function memberDisplay(workspace: string, userIds: string[]) {
    return (await directory(workspace, userIds, true)).displays;
  }
  const memberLabels = (workspace: string, userIds: string[]) => directory(workspace, userIds, false);

  const capabilities: Capability[] = [{
    definition: {
      ...adminBase,
      id: "organization.member.offboard",
      kind: "command",
      effect: "write",
      idempotent: false,
      requires: { scopes: ["write"] },
      acts: [{ act: "remove_member", resource: "organization.member" }],
      description: "Marks an active or suspended member as departed, captures their profile and primary department snapshot for historical attribution, revokes active sessions and OAuth tokens, stops personal agent delegations, and frees their licensed seat. Refuses the sole active owner and already-departed members.",
      input: {
        type: "object",
        required: ["userId"],
        additionalProperties: false,
        properties: {
          userId: { type: "string", minLength: 1, description: "The user id of the member to mark as departed." },
          reason: { type: "string", maxLength: 500, description: "Optional offboarding note recorded in the departure event." },
        },
      },
      output: formerMemberSchema,
    } satisfies CapabilityDefinition,
    run: async (rawInput, context) => {
      requireOrgAdmin(context, "Only the organization's administrators can offboard members.");
      const input = rawInput as { userId: string; reason?: string };
      const target = typeof input.userId === "string" ? input.userId.trim() : "";
      if (!target) throw new WorkspaceError("invalid_input", "A userId is required.");
      const reason = typeof input.reason === "string" && input.reason.trim() ? input.reason.trim() : undefined;
      const at = now();
      let touchedDepts: string[] = [];

      const departed = await repository.atomically(async (store) => {
        const current = await store.member(context.workspace, target);
        if (!current) throw new WorkspaceError("not_found", "That person is not a member of this organization.");
        if (current.state === "departed") throw new WorkspaceError("conflict", "That member is already marked as departed.");

        const isOwnerCaller = originalWorkspaceRole(context) === "owner" || context.scopes.includes("admin");
        if (current.role === "owner" && !isOwnerCaller) {
          throw new WorkspaceError("forbidden", "Only an owner can mark an owner as departed.");
        }
        const fullAdmin = await isFullAdmin(context, store);
        if (current.role === "admin" && !fullAdmin) {
          throw new WorkspaceError("forbidden", "Only an organization owner or Super administrator can mark an organization administrator as departed.");
        }
        if (current.role === "owner" && current.state === "active" && await store.owners(context.workspace) <= 1) {
          throw new WorkspaceError("conflict", "An organization keeps at least one owner. Make someone else an owner first.");
        }

        const depts = await store.memberDepartments(context.workspace, target);
        touchedDepts = [...new Set([...(depts.primaryDepartmentId ? [depts.primaryDepartmentId] : []), ...depts.secondaryDepartmentIds])];
        let departmentPath: string | undefined;
        if (depts.primaryDepartmentId) {
          const allDepts = await store.departments(context.workspace, { includeArchived: true });
          const byId = new Map(allDepts.map((d) => [d.id, d]));
          const primary = byId.get(depts.primaryDepartmentId);
          if (primary) {
            departmentPath = formatDepartmentPath(ancestorIdsOf(primary.path).map((id) => byId.get(id)?.name ?? id));
          }
        }

        const snapshot: MemberDepartureSnapshot = {
          name: current.name,
          ...(current.email ? { email: current.email } : {}),
          ...(current.picture ? { picture: current.picture } : {}),
          ...(current.title ? { title: current.title } : {}),
          ...(departmentPath ? { departmentPath } : {}),
        };

        await requireGroupHandover(store, context.workspace, target);
        for (const provider of options.duties ?? []) await provider.release(context, target, "leaving");
        const ok = await store.offboardMember(context.workspace, target, context.actor.id, at, snapshot);
        if (!ok) throw new WorkspaceError("conflict", "That member is already marked as departed.");

        if (touchedDepts.length) await syncDepartmentGroups(store, context.workspace, touchedDepts);
        await syncDynamicGroups(store, context.workspace);

        await events?.publish(
          context,
          "organization.member.departed",
          { userId: target, departedBy: context.actor.id, departedAt: at, ...(reason ? { reason } : {}) },
          { subject: target },
        );

        const [saved] = await store.memberSnapshots(context.workspace, [target]);
        return saved;
      });

      const provisioning = options.provisioning?.();
      if (provisioning) {
        await provisioning.revokeMemberSessions(context.workspace, target, at).catch((error) => options.log?.(error));
      }

      noteAudit(context, {
        service: "organization",
        resource: { workspace: context.workspace, type: "organization.member", id: target },
        profileChange: {
          targetUserId: target,
          changeKind: "member_role",
          fields: ["state", "departedAt"],
          source: "admin",
        },
      });

      if (touchedDepts.length) {
        await syncLinkedChatSpaces({ repository, chatSpaces: options.chatSpaces, context, touchedDepartmentIds: touchedDepts, log: options.log });
      }
      options.adminPrivileges?.invalidate(context.workspace);

      return {
        userId: departed.userId,
        name: departed.name,
        ...(departed.email ? { email: departed.email } : {}),
        ...(departed.picture ? { picture: departed.picture } : {}),
        role: departed.role,
        state: departed.state,
        source: departed.source,
        joinedAt: departed.joinedAt,
        ...(departed.title ? { title: departed.title } : {}),
        ...(departed.departmentPath ? { departmentPath: departed.departmentPath } : {}),
        ...(departed.departedAt !== undefined ? { departedAt: departed.departedAt } : {}),
        ...(departed.departedBy ? { departedBy: departed.departedBy } : {}),
        erased: Boolean(departed.erased),
      };
    },
  }, {
    definition: {
      ...adminBase,
      id: "organization.member.rehire",
      kind: "command",
      effect: "write",
      idempotent: false,
      requires: { scopes: ["write"] },
      acts: [{ act: "restore", resource: "organization.member" }],
      description: "Restores an un-erased departed member back to active membership in the organization, enforcing seat capacity in hard mode. Refuses members whose personal data has been erased.",
      input: {
        type: "object",
        required: ["userId"],
        additionalProperties: false,
        properties: {
          userId: { type: "string", minLength: 1, description: "The user id of the departed member to restore." },
          role: { enum: [...workspaceRoles], description: "Optional role to assign on restore; defaults to the member's prior role." },
        },
      },
      output: formerMemberSchema,
    } satisfies CapabilityDefinition,
    run: async (rawInput, context) => {
      requireOrgAdmin(context, "Only the organization's administrators can restore departed members.");
      const input = rawInput as { userId: string; role?: WorkspaceRole };
      const target = typeof input.userId === "string" ? input.userId.trim() : "";
      if (!target) throw new WorkspaceError("invalid_input", "A userId is required.");
      const at = now();
      let consumedSeat = false;

      const restored = await repository.atomically(async (store) => {
        const current = await store.member(context.workspace, target);
        if (!current) throw new WorkspaceError("not_found", "That person is not a member of this organization.");
        if (current.state !== "departed") throw new WorkspaceError("conflict", "Only a departed member can be restored.");
        if (current.erased || current.erasedAt !== undefined) {
          throw new WorkspaceError("conflict", "This departed member's personal data was permanently erased and cannot be restored.");
        }

        const resolvedRole = input.role ?? current.role;
        const isOwnerCaller = originalWorkspaceRole(context) === "owner" || context.scopes.includes("admin");
        if ((current.role === "owner" || resolvedRole === "owner") && !isOwnerCaller) {
          throw new WorkspaceError("forbidden", "Only an owner can restore an owner or assign the owner role.");
        }
        const fullAdmin = await isFullAdmin(context, store);
        if ((current.role === "admin" || resolvedRole === "admin") && !fullAdmin) {
          throw new WorkspaceError("forbidden", "Only an organization owner or Super administrator can restore an organization administrator or assign the admin role.");
        }

        if (consumesSeat(resolvedRole, "active") && options.seats) {
          await options.seats.assertSeatAvailable(store, context.workspace, 1);
          consumedSeat = true;
        }

        const ok = await store.rehireMember(context.workspace, target, resolvedRole);
        if (!ok) throw new WorkspaceError("conflict", "This departed member could not be restored.");

        await syncDynamicGroups(store, context.workspace);
        await events?.publish(
          context,
          "organization.member.rehired",
          { userId: target, role: resolvedRole, rehiredBy: context.actor.id, rehiredAt: at },
          { subject: target },
        );

        return (await store.member(context.workspace, target))!;
      });

      noteAudit(context, {
        service: "organization",
        resource: { workspace: context.workspace, type: "organization.member", id: target },
        profileChange: {
          targetUserId: target,
          changeKind: "member_role",
          fields: ["state", "role"],
          source: "admin",
        },
      });

      if (consumedSeat && options.seats) {
        await options.seats.notifyThresholdIfNeeded(context, context.workspace);
      }
      options.adminPrivileges?.invalidate(context.workspace);

      return {
        userId: restored.userId,
        name: restored.name,
        ...(restored.email ? { email: restored.email } : {}),
        ...(restored.picture ? { picture: restored.picture } : {}),
        role: restored.role,
        state: restored.state,
        source: restored.source,
        joinedAt: restored.joinedAt,
        ...(restored.title ? { title: restored.title } : {}),
        erased: false,
      };
    },
  }, {
    definition: {
      ...adminBase,
      id: "organization.member.erase",
      kind: "command",
      effect: "destructive",
      idempotent: false,
      requires: { scopes: ["write"] },
      acts: [{ act: "delete", resource: "organization.member" }],
      description: "Permanently anonymizes and erases a departed member's archived snapshot (name, email, photo, title, department path). Refuses active or suspended members, already-erased members, and any departed member protected by an active BP21 legal hold.",
      input: {
        type: "object",
        required: ["userId", "confirm"],
        additionalProperties: false,
        properties: {
          userId: { type: "string", minLength: 1, description: "The user id of the departed member to erase." },
          confirm: { type: "boolean", const: true, description: "Must be true to confirm permanent erasure." },
        },
      },
      output: {
        type: "object",
        required: ["userId", "erased", "erasedAt"],
        properties: {
          userId: { type: "string" },
          erased: { type: "boolean" },
          erasedAt: { type: "number" },
          departedAt: { type: "number" },
        },
      },
    } satisfies CapabilityDefinition,
    run: async (rawInput, context) => {
      requireOrgAdmin(context, "Only the organization's administrators can erase departed member data.");
      const input = rawInput as { userId: string; confirm?: boolean };
      const target = typeof input.userId === "string" ? input.userId.trim() : "";
      if (!target) throw new WorkspaceError("invalid_input", "A userId is required.");
      if (input.confirm !== true) {
        throw new WorkspaceError("invalid_input", "Confirming permanent erasure requires confirm: true.");
      }

      const existing = await repository.member(context.workspace, target);
      if (!existing) throw new WorkspaceError("not_found", "That person is not a member of this organization.");
      if (existing.state !== "departed") {
        throw new WorkspaceError("conflict", "Only a departed member can be erased. Mark the member as departed first.");
      }
      if (existing.erased || existing.erasedAt !== undefined) {
        throw new WorkspaceError("conflict", "This departed member's personal data has already been erased.");
      }

      // Fail closed on BP21 legal holds: never swallow hold lookup errors.
      const retention = options.retention?.();
      if (retention) {
        const activeHolds = await retention.listHolds(context, { state: "active" });
        const blocking = activeHolds.find((hold) => {
          const hasUsers = Boolean(hold.targetUsers && hold.targetUsers.length > 0);
          const hasResources = Boolean(hold.targetResources && hold.targetResources.length > 0);
          if (!hasUsers && !hasResources) return hold.app === "all";
          if (hasUsers && hold.targetUsers!.includes(target)) return true;
          if (hasResources && hold.targetResources!.includes(target)) return true;
          return false;
        });
        if (blocking) {
          throw new WorkspaceError(
            "conflict",
            `This departed member is protected by an active legal hold ("${blocking.name}") and cannot be erased until the hold is released.`,
          );
        }
      }

      const at = now();
      const departedAt = await repository.atomically(async (store) => {
        const current = await store.member(context.workspace, target);
        if (!current) throw new WorkspaceError("not_found", "That person is not a member of this organization.");
        if (current.state !== "departed") {
          throw new WorkspaceError("conflict", "Only a departed member can be erased. Mark the member as departed first.");
        }
        if (current.erased || current.erasedAt !== undefined) {
          throw new WorkspaceError("conflict", "This departed member's personal data has already been erased.");
        }
        const ok = await store.eraseDepartedMember(context.workspace, target, at);
        if (!ok) throw new WorkspaceError("conflict", "This departed member's personal data has already been erased.");

        await events?.publish(
          context,
          "organization.member.erased",
          { userId: target, erasedBy: context.actor.id, erasedAt: at },
          { subject: target },
        );
        return current.departedAt;
      });

      noteAudit(context, {
        service: "organization",
        resource: { workspace: context.workspace, type: "organization.member", id: target },
        profileChange: {
          targetUserId: target,
          changeKind: "member_role",
          fields: ["erasedAt"],
          source: "admin",
        },
      });

      return {
        userId: target,
        erased: true,
        erasedAt: at,
        ...(departedAt !== undefined ? { departedAt } : {}),
      };
    },
  }, {
    definition: {
      ...adminBase,
      id: "organization.member.former.list",
      kind: "query",
      effect: "none",
      idempotent: true,
      requires: { scopes: ["read"] },
      acts: [{ act: "read", resource: "organization.member" }],
      description: "Lists departed members of the organization with their archived snapshot metadata, departure date, erasure status, and the effective departed-avatar privacy policy.",
      input: {
        type: "object",
        additionalProperties: false,
        properties: {
          query: { type: "string", maxLength: 200, description: "Optional search substring matching archived name, email, title, or department path (never matches erased members)." },
          limit: { type: "integer", minimum: 1, maximum: 200, description: "Maximum number of former members to return (default 50)." },
          offset: { type: "integer", minimum: 0, description: "Number of former members to skip (default 0)." },
        },
      },
      output: {
        type: "object",
        required: ["members", "total", "showAvatar"],
        properties: {
          members: { type: "array", items: formerMemberSchema },
          total: { type: "integer", minimum: 0 },
          showAvatar: { type: "boolean" },
        },
      },
    } satisfies CapabilityDefinition,
    run: async (rawInput, context) => {
      requireOrgAdmin(context, "Only the organization's administrators can list former members.");
      const input = (rawInput ?? {}) as { query?: string; limit?: number; offset?: number };
      const limit = input.limit !== undefined ? Math.max(1, Math.min(200, Math.floor(input.limit))) : 50;
      const offset = input.offset !== undefined ? Math.max(0, Math.floor(input.offset)) : 0;
      const [{ members, total }, keepAvatar] = await Promise.all([
        repository.formerMembers(context.workspace, { query: input.query, limit, offset }),
        showAvatar(context.workspace),
      ]);
      return {
        members: members.map((m) => ({
          userId: m.userId,
          name: m.erased ? "" : m.name,
          ...(!m.erased && m.email ? { email: m.email } : {}),
          ...(!m.erased && keepAvatar && m.picture ? { picture: m.picture } : {}),
          role: m.role,
          state: m.state,
          source: m.source,
          joinedAt: m.joinedAt,
          ...(!m.erased && m.title ? { title: m.title } : {}),
          ...(!m.erased && m.departmentPath ? { departmentPath: m.departmentPath } : {}),
          ...(m.departedAt !== undefined ? { departedAt: m.departedAt } : {}),
          ...(m.departedBy ? { departedBy: m.departedBy } : {}),
          erased: Boolean(m.erased),
          ...(m.erasedAt !== undefined ? { erasedAt: m.erasedAt } : {}),
        })),
        total,
        showAvatar: keepAvatar,
      };
    },
  }];

  return { showAvatar, memberDisplay, memberLabels, capabilities };
}
