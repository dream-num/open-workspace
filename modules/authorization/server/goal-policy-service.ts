import type { CapabilityDefinition } from "@open-workspace/core/capability";
import type { ExecutionContext } from "@open-workspace/core/context";
import {
  DECISION_GOAL_CAPABILITIES,
  DECISION_GOAL_EVENTS,
  GOAL_INITIATION_MODES,
  GOAL_INITIATION_POLICY_RESOURCE_TYPE,
  goalInitiationPolicySchema,
  type GoalInitiationMode,
  type GoalInitiationPolicy,
} from "@open-workspace/core/decision-goals";
import { WorkspaceError } from "@open-workspace/core/errors";
import type { EventDefinition } from "@open-workspace/core/event";
import { isUnrestrictedOrgAdmin, type AdminPrivilegeService } from "@open-workspace/server-core/admin-roles";
import type { Capability } from "@open-workspace/server-core/capabilities";
import type { GoalInitiationPolicyPort } from "@open-workspace/server-core/decisions";
import type { Events } from "@open-workspace/server-core/events";
import type { Memberships } from "@open-workspace/server-core/memberships";
import { DECISION_RIGHTS_MANAGE_PRIVILEGE } from "./decision-rights-service.ts";
import {
  materializeGoalInitiationPolicy,
  type GoalInitiationPolicyRepository,
} from "./goal-policy-repository.ts";

/*
 * Decision Goal Initiation Policy Service (ADR 0117, ADR 0076).
 *
 * Lets organization administrators configure who may initiate Decision Goals:
 *   - `everyone`: all active organization members (never guests);
 *   - `scoped`: any combination of groups, departments, and individual members
 *     (organization owners/administrators holding the manage privilege may always initiate).
 */

export const goalPolicyEvents: EventDefinition[] = [
  {
    type: DECISION_GOAL_EVENTS.policyUpdated,
    version: 1,
    description: "An organization's Decision Goal initiation policy changed (everyone vs scoped groups, departments, and users).",
    resource: GOAL_INITIATION_POLICY_RESOURCE_TYPE,
    data: {
      type: "object",
      additionalProperties: false,
      required: ["mode", "version"],
      properties: {
        mode: { type: "string", enum: [...GOAL_INITIATION_MODES] },
        version: { type: "integer" },
        groupCount: { type: "integer" },
        departmentCount: { type: "integer" },
        userCount: { type: "integer" },
      },
    },
  },
];

function dedupeIds(ids: readonly string[] | undefined): string[] {
  if (!ids?.length) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of ids) {
    const trimmed = typeof raw === "string" ? raw.trim() : "";
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

export function createGoalInitiationPolicyService(deps: {
  repository: GoalInitiationPolicyRepository;
  memberships?: Memberships;
  adminPrivileges?: () => AdminPrivilegeService | undefined;
  events?: Events;
  now?: () => number;
}): {
  port: GoalInitiationPolicyPort;
  capabilities: Capability[];
} {
  const { repository, memberships, adminPrivileges, events } = deps;
  const now = deps.now ?? Date.now;

  async function requireAdminManage(context: ExecutionContext): Promise<void> {
    if (context.actor.kind !== "person" && context.actor.kind !== "service") {
      throw new WorkspaceError("forbidden", "Only organization administrators can update Decision Goal initiation policies.");
    }
    if (context.role === "owner" || context.role === "admin" || isUnrestrictedOrgAdmin(context)) return;
    const priv = adminPrivileges?.();
    if (priv) {
      const assignments = await priv.assignmentsForUser(context.workspace, context.actor.id);
      const hasOrgPrivilege = assignments.some(
        (a) => a.scopeKind === "organization" && (a.effectivePrivileges ?? []).includes(DECISION_RIGHTS_MANAGE_PRIVILEGE),
      );
      if (hasOrgPrivilege) return;
    }
    throw new WorkspaceError("forbidden", "Updating the Decision Goal initiation policy requires decision-rights administration permission.");
  }

  const port: GoalInitiationPolicyPort = {
    async getPolicy(context) {
      if (context.role === "guest") {
        throw new WorkspaceError("forbidden", "Guests cannot read organization Decision Goal policies.");
      }
      const stored = await repository.get(context.workspace);
      return materializeGoalInitiationPolicy(context.workspace, stored);
    },

    async setPolicy(context, input) {
      await requireAdminManage(context);
      const mode: GoalInitiationMode = input.mode === "scoped" ? "scoped" : "everyone";
      const groupIds = mode === "scoped" ? dedupeIds(input.groupIds) : [];
      const departmentIds = mode === "scoped" ? dedupeIds(input.departmentIds) : [];
      const userIds = mode === "scoped" ? dedupeIds(input.userIds) : [];

      if (mode === "scoped" && memberships) {
        for (const groupId of groupIds) {
          if (memberships.groupExists && !await memberships.groupExists(context.workspace, groupId)) {
            throw new WorkspaceError("invalid_input", `Group "${groupId}" does not belong to this organization.`);
          }
        }
        for (const deptId of departmentIds) {
          if (memberships.departmentExists && !await memberships.departmentExists(context.workspace, deptId)) {
            throw new WorkspaceError("invalid_input", `Department "${deptId}" does not belong to this organization.`);
          }
        }
        for (const userId of userIds) {
          if (memberships.membership) {
            const member = await memberships.membership(context.workspace, userId);
            if (!member || member.state !== "active" || member.role === "guest") {
              throw new WorkspaceError("invalid_input", `User "${userId}" is not an active organization member.`);
            }
          }
        }
      }

      let saved;
      try {
        saved = await repository.put({
          workspaceId: context.workspace,
          mode,
          groupIdsJson: JSON.stringify(groupIds),
          departmentIdsJson: JSON.stringify(departmentIds),
          userIdsJson: JSON.stringify(userIds),
          updatedBy: context.actor.id,
          updatedAt: now(),
          version: input.expectedVersion ?? 0,
        }, input.expectedVersion);
      } catch (error) {
        if (error instanceof Error && error.message.startsWith("GOAL_POLICY_VERSION_CONFLICT")) {
          throw new WorkspaceError("conflict", "The Decision Goal initiation policy changed since you loaded it. Refresh and try again.");
        }
        throw error;
      }

      const policy = materializeGoalInitiationPolicy(context.workspace, saved);
      await events?.publish(context, DECISION_GOAL_EVENTS.policyUpdated, {
        mode: policy.mode,
        version: policy.version,
        groupCount: policy.groupIds.length,
        departmentCount: policy.departmentIds.length,
        userCount: policy.userIds.length,
      }, { subject: context.workspace });
      return policy;
    },

    async canInitiateGoal(context) {
      if (context.actor.kind === "service") {
        return { allowed: false, mode: "scoped", reason: "Only signed-in organization members may initiate a Decision Goal." };
      }
      if (context.role === "guest") {
        return { allowed: false, mode: "scoped", reason: "Guests cannot initiate Decision Goals." };
      }
      const policy = materializeGoalInitiationPolicy(context.workspace, await repository.get(context.workspace));
      if (policy.mode === "everyone") {
        return { allowed: true, mode: "everyone" };
      }
      // Organization owners/admins can always initiate so an organization can never lock itself out.
      if (context.role === "owner" || context.role === "admin") {
        return { allowed: true, mode: "scoped" };
      }
      const userId = context.actor.id;
      if (policy.userIds.includes(userId)) {
        return { allowed: true, mode: "scoped" };
      }
      if (policy.groupIds.length > 0 && memberships) {
        const userGroups = await memberships.groupsOf(context.workspace, userId).catch(() => []);
        if (userGroups.some((g) => policy.groupIds.includes(g))) {
          return { allowed: true, mode: "scoped" };
        }
      }
      if (policy.departmentIds.length > 0 && memberships?.departmentChain) {
        const chain = await memberships.departmentChain(context.workspace, { user: userId }).catch(() => []);
        if (chain.some((d) => policy.departmentIds.includes(d))) {
          return { allowed: true, mode: "scoped" };
        }
      }
      return {
        allowed: false,
        mode: "scoped",
        reason: "Initiating Decision Goals is restricted by your organization administrator to selected groups, departments, or members.",
      };
    },
  };

  const allChannels = ["http", "mcp", "cli", "automation"] as const;

  const capabilities: Capability[] = [
    {
      definition: {
        id: DECISION_GOAL_CAPABILITIES.policyGet,
        module: "authorization",
        version: 1,
        kind: "query",
        effect: "none",
        execution: "inline",
        openWorld: false,
        idempotent: true,
        channels: allChannels,
        requires: { scopes: ["read"] },
        acts: [{ act: "read", resource: GOAL_INITIATION_POLICY_RESOURCE_TYPE }],
        description: "Reads who may initiate Decision Goals in this organization (everyone or specific groups, departments, and individual users).",
        input: { type: "object", additionalProperties: false, properties: {} },
        output: {
          type: "object",
          required: ["policy", "canInitiateGoal"],
          properties: {
            policy: goalInitiationPolicySchema,
            canInitiateGoal: { type: "boolean" },
            reason: { type: "string" },
          },
        },
      } satisfies CapabilityDefinition,
      async run(_input, context): Promise<{ policy: GoalInitiationPolicy; canInitiateGoal: boolean; reason?: string }> {
        const [policy, check] = await Promise.all([port.getPolicy(context), port.canInitiateGoal(context)]);
        return { policy, canInitiateGoal: check.allowed, ...(check.reason ? { reason: check.reason } : {}) };
      },
    },
    {
      definition: {
        id: DECISION_GOAL_CAPABILITIES.policySet,
        module: "authorization",
        version: 1,
        kind: "command",
        effect: "write",
        execution: "inline",
        openWorld: false,
        idempotent: true,
        administrative: true,
        audited: true,
        channels: allChannels,
        requires: { scopes: ["write"] },
        acts: [{ act: "edit", resource: GOAL_INITIATION_POLICY_RESOURCE_TYPE }],
        description: "Configures who may initiate Decision Goals in this organization: either `everyone` (all members) or `scoped` (selected groups, departments, and individual users).",
        input: {
          type: "object",
          additionalProperties: false,
          required: ["mode"],
          properties: {
            mode: { type: "string", enum: [...GOAL_INITIATION_MODES] },
            groupIds: { type: "array", maxItems: 200, items: { type: "string", minLength: 1 } },
            departmentIds: { type: "array", maxItems: 200, items: { type: "string", minLength: 1 } },
            userIds: { type: "array", maxItems: 500, items: { type: "string", minLength: 1 } },
            expectedVersion: { type: "integer", minimum: 0 },
          },
        },
        output: {
          type: "object",
          required: ["policy"],
          properties: { policy: goalInitiationPolicySchema },
        },
      } satisfies CapabilityDefinition,
      async run(input: { mode: GoalInitiationMode; groupIds?: string[]; departmentIds?: string[]; userIds?: string[]; expectedVersion?: number }, context) {
        const policy = await port.setPolicy(context, input);
        return { policy };
      },
    },
  ];

  return { port, capabilities };
}
