import { administrationLeftOut, type CapabilityDefinition, type JsonSchema } from "@open-workspace/core/capability";
import type { ConfigDefinition } from "@open-workspace/core/configuration";
import type { ExecutionContext } from "@open-workspace/core/context";
import { ancestorIdsOf, formatDepartmentPath } from "@open-workspace/core/departments";
import {
  DEFAULT_SEAT_LIMIT, DEFAULT_SEAT_WARNING_PERCENT, MAX_SEAT_LIMIT, MAX_SEAT_WARNING_PERCENT,
  MIN_SEAT_LIMIT, MIN_SEAT_WARNING_PERCENT, seatEnforcements, seatEvents, seatSettingKeys, seatStatusOf,
  seatStatuses, type SeatEnforcement, type SeatOverview,
} from "@open-workspace/core/directory-admin";
import { WorkspaceError } from "@open-workspace/core/errors";
import { administers, type MembershipState, type WorkspaceRole } from "@open-workspace/core/organization";
import type { Capability } from "@open-workspace/server-core/capabilities";
import type { ConfigurationService } from "@open-workspace/server-core/config/service";
import type { Events } from "@open-workspace/server-core/events";
import type { OrganizationRepository } from "./repository.ts";

/*
 * Business Plus 1–300 seat tenancy and license capacity management (BP38; ORG-BP-001).
 *
 * Active non-guest members (`state === "active" && role !== "guest"`) consume licensed seats.
 * Guests and suspended members do not consume licensed seats, matching Google Workspace Business Plus.
 * Enforcement supports both `hard` (blocks new seats above `organization.seatLimit`) and `soft`
 * (permits overage while reporting `over_limit` status and emitting `organization.seats.threshold`).
 */

export const seatSettings: ConfigDefinition[] = [{
  key: seatSettingKeys.limit,
  version: 1,
  type: "integer",
  label: "Organization licensed seat limit",
  description: "Maximum number of active non-guest members (1 to 300) for Business Plus tenancy. Defaults to 300 seats with no artificial lower cap.",
  translations: {
    "zh-CN": {
      label: "组织授权席位上限",
      description: "商业增强版租户允许的活跃非访客成员上限（1 至 300 席，默认 300 席）。",
    },
  },
  default: DEFAULT_SEAT_LIMIT,
  minimum: MIN_SEAT_LIMIT,
  maximum: MAX_SEAT_LIMIT,
  scopes: ["organization"],
  narrows: true,
  effect: "live",
}, {
  key: seatSettingKeys.enforcement,
  version: 1,
  type: "enum",
  options: [...seatEnforcements],
  optionLabels: {
    hard: "Hard limit (block new seats above limit)",
    soft: "Soft limit (allow overage with warning)",
  },
  label: "Seat limit enforcement mode",
  description: "Controls whether reaching the organization seat limit blocks adding or reactivating non-guest members (hard) or allows overage with capacity alerts (soft).",
  translations: {
    "zh-CN": {
      label: "席位上限执行模式",
      description: "控制达到组织席位上限时是强制阻止新增/重新激活非访客成员（强制限制），还是允许超额并告警（软性限制）。",
      options: {
        hard: "强制限制（超出上限时阻止新增席位）",
        soft: "软性限制（允许超额并显示告警）",
      },
    },
  },
  default: "hard",
  scopes: ["organization"],
  effect: "live",
}, {
  key: seatSettingKeys.warningPercent,
  version: 1,
  type: "integer",
  label: "Seat utilization warning threshold (%)",
  description: "Percentage of licensed seats used (50 to 99) at which seat capacity status transitions to warning.",
  translations: {
    "zh-CN": {
      label: "席位使用率告警阈值 (%)",
      description: "席位使用率达到该百分比（50 至 99）时，状态转为告警。",
    },
  },
  default: DEFAULT_SEAT_WARNING_PERCENT,
  minimum: MIN_SEAT_WARNING_PERCENT,
  maximum: MAX_SEAT_WARNING_PERCENT,
  scopes: ["organization"],
  effect: "live",
}];

export const consumesSeat = (role: WorkspaceRole, state: MembershipState = "active"): boolean =>
  state === "active" && role !== "guest";

const seatOverviewSchema: JsonSchema = {
  type: "object",
  required: [
    "workspace", "plan", "minSeats", "maxSeats", "limit", "enforcement", "warningPercent",
    "activeSeats", "availableSeats", "overLimitBy", "utilizationPercent", "status",
    "suspendedMembers", "guests", "pendingInvitations", "pendingSeatInvitations", "roles", "byDepartment",
  ],
  properties: {
    workspace: { type: "string" },
    plan: { enum: ["business_plus"] },
    minSeats: { type: "integer" },
    maxSeats: { type: "integer" },
    limit: { type: "integer" },
    enforcement: { enum: [...seatEnforcements] },
    warningPercent: { type: "integer" },
    activeSeats: { type: "integer" },
    availableSeats: { type: "integer" },
    overLimitBy: { type: "integer" },
    utilizationPercent: { type: "integer" },
    status: { enum: [...seatStatuses] },
    suspendedMembers: { type: "integer" },
    guests: { type: "integer" },
    pendingInvitations: { type: "integer" },
    pendingSeatInvitations: { type: "integer" },
    roles: {
      type: "object",
      required: ["owners", "admins", "members", "guests"],
      properties: {
        owners: { type: "integer" },
        admins: { type: "integer" },
        members: { type: "integer" },
        guests: { type: "integer" },
      },
    },
    byDepartment: {
      type: "array",
      items: {
        type: "object",
        required: ["departmentId", "name", "activeSeats"],
        properties: {
          departmentId: { type: ["string", "null"] },
          name: { type: "string" },
          activeSeats: { type: "integer" },
        },
      },
    },
  },
};

export interface SeatPolicyConfig {
  limit: number;
  enforcement: SeatEnforcement;
  warningPercent: number;
}

export function createSeatManagement(options: {
  repository: OrganizationRepository;
  configuration?: ConfigurationService;
  events?: Events;
}) {
  const { repository, configuration, events } = options;

  async function policyOf(workspace: string): Promise<SeatPolicyConfig> {
    const at = { organization: workspace };
    const [rawLimit, rawEnforcement, rawWarning] = await Promise.all([
      configuration?.value<number>(seatSettingKeys.limit, at).catch(() => undefined),
      configuration?.value<string>(seatSettingKeys.enforcement, at).catch(() => undefined),
      configuration?.value<number>(seatSettingKeys.warningPercent, at).catch(() => undefined),
    ]);
    const limit = typeof rawLimit === "number" && Number.isInteger(rawLimit)
      ? Math.min(MAX_SEAT_LIMIT, Math.max(MIN_SEAT_LIMIT, rawLimit))
      : DEFAULT_SEAT_LIMIT;
    const enforcement: SeatEnforcement = rawEnforcement === "soft" ? "soft" : "hard";
    const warningPercent = typeof rawWarning === "number" && Number.isInteger(rawWarning)
      ? Math.min(MAX_SEAT_WARNING_PERCENT, Math.max(MIN_SEAT_WARNING_PERCENT, rawWarning))
      : DEFAULT_SEAT_WARNING_PERCENT;
    return { limit, enforcement, warningPercent };
  }

  async function overview(workspace: string, store: OrganizationRepository = repository): Promise<SeatOverview> {
    const now = Date.now();
    const [policy, members, invitations, departments, memberDepts] = await Promise.all([
      policyOf(workspace),
      store.members(workspace),
      store.invitations(workspace),
      store.departments(workspace, { includeArchived: false }),
      store.allMemberDepartments(workspace),
    ]);
    let owners = 0;
    let admins = 0;
    let regularMembers = 0;
    let guests = 0;
    let suspendedMembers = 0;
    const deptCounts = new Map<string | null, number>();

    for (const member of members) {
      if (member.state === "suspended") {
        suspendedMembers += 1;
        continue;
      }
      if (member.state !== "active") continue;
      if (member.role === "owner") owners += 1;
      else if (member.role === "admin") admins += 1;
      else if (member.role === "member") regularMembers += 1;
      else guests += 1;

      if (consumesSeat(member.role, member.state)) {
        const primaryDept = memberDepts.get(member.userId)?.primaryDepartmentId ?? null;
        deptCounts.set(primaryDept, (deptCounts.get(primaryDept) ?? 0) + 1);
      }
    }

    const activeSeats = owners + admins + regularMembers;
    const activeInvitations = invitations.filter((inv) => inv.expiresAt > now);
    const pendingSeatInvitations = activeInvitations.filter((inv) => inv.role !== "guest").length;
    const availableSeats = Math.max(0, policy.limit - activeSeats);
    const overLimitBy = Math.max(0, activeSeats - policy.limit);
    const utilizationPercent = policy.limit > 0 ? Math.round((activeSeats / policy.limit) * 100) : 100;
    const status = seatStatusOf(activeSeats, policy.limit, policy.warningPercent);

    const deptById = new Map(departments.map((d) => [d.id, d]));
    const byDepartment = [...deptCounts.entries()]
      .map(([departmentId, count]) => {
        if (!departmentId) return { departmentId: null, name: "Unassigned", activeSeats: count };
        const dept = deptById.get(departmentId);
        const displayName = dept
          ? formatDepartmentPath(ancestorIdsOf(dept.path).map((id) => deptById.get(id)?.name ?? id))
          : departmentId;
        return { departmentId, name: displayName, activeSeats: count };
      })
      .sort((left, right) => right.activeSeats - left.activeSeats || left.name.localeCompare(right.name))
      .slice(0, 20);

    return {
      workspace,
      plan: "business_plus",
      minSeats: MIN_SEAT_LIMIT,
      maxSeats: MAX_SEAT_LIMIT,
      limit: policy.limit,
      enforcement: policy.enforcement,
      warningPercent: policy.warningPercent,
      activeSeats,
      availableSeats,
      overLimitBy,
      utilizationPercent,
      status,
      suspendedMembers,
      guests,
      pendingInvitations: activeInvitations.length,
      pendingSeatInvitations,
      roles: { owners, admins, members: regularMembers, guests },
      byDepartment,
    };
  }

  /**
   * Enforces the organization's seat limit before adding/activating `addingSeats` active non-guest members.
   * When `includePendingInvitations` is true (used when creating invitations), pending non-guest invitations
   * are counted against the hard limit so administrators cannot over-invite past capacity.
   */
  async function assertSeatAvailable(
    store: OrganizationRepository,
    workspace: string,
    addingSeats: number,
    opts?: { includePendingInvitations?: boolean; ignoreInvitationEmail?: string },
  ): Promise<{ policy: SeatPolicyConfig; projectedSeats: number; status: ReturnType<typeof seatStatusOf> }> {
    const policy = await policyOf(workspace);
    if (addingSeats <= 0) {
      return { policy, projectedSeats: 0, status: "ok" };
    }
    const members = await store.members(workspace);
    const activeSeats = members.filter((m) => consumesSeat(m.role, m.state)).length;
    let reserved = 0;
    if (opts?.includePendingInvitations) {
      const now = Date.now();
      const ignore = opts.ignoreInvitationEmail?.toLowerCase();
      const pending = await store.invitations(workspace);
      reserved = pending.filter((inv) => inv.expiresAt > now && inv.role !== "guest" && inv.email.toLowerCase() !== ignore).length;
    }
    const projectedSeats = activeSeats + reserved + addingSeats;
    const status = seatStatusOf(projectedSeats, policy.limit, policy.warningPercent);
    if (policy.enforcement === "hard" && projectedSeats > policy.limit) {
      throw new WorkspaceError(
        "conflict",
        `Organization seat limit reached (${activeSeats}/${policy.limit} active licensed seats${reserved > 0 ? `, ${reserved} pending invitations` : ""}). Suspend or remove unused members, or raise the seat limit in Admin › Account › Account settings.`,
        {
          detail: { activeSeats, reserved, addingSeats, limit: policy.limit, enforcement: policy.enforcement },
          hint: "Inspect current seat utilization with `organization.seats.get` or raise the limit (up to 300 seats) with `organization.seats.update`.",
          hintCapabilities: ["organization.seats.get", "organization.seats.update"],
        },
      );
    }
    return { policy, projectedSeats, status };
  }

  async function notifyThresholdIfNeeded(context: ExecutionContext, workspace: string): Promise<void> {
    if (!events) return;
    const stats = await overview(workspace);
    if (stats.status !== "ok") {
      await events.publish(context, seatEvents[1].type, {
        activeSeats: stats.activeSeats,
        limit: stats.limit,
        status: stats.status,
      }, { subject: workspace }).catch(() => undefined);
    }
  }

  const capabilities: Capability[] = [{
    definition: {
      id: "organization.seats.get",
      version: 1,
      module: "organization",
      kind: "query",
      effect: "none",
      idempotent: true,
      openWorld: false,
      execution: "inline",
      channels: ["http", "mcp", "cli", "automation"],
      requires: { scopes: ["read"] },
      acts: [{ act: "read", resource: "organization.organization" }],
      description: "Reads the organization's Business Plus seat capacity and utilization (1 to 300 licensed seats): active licensed seats, available seats, enforcement mode (hard or soft), warning threshold, status, suspended members, guests, pending invitations, role counts and department breakdown.",
      input: { type: "object", additionalProperties: false, properties: {} },
      output: seatOverviewSchema,
    } satisfies CapabilityDefinition,
    run: async (_input, context) => {
      if (context.role === "guest") throw new WorkspaceError("forbidden", "Guests cannot read organization seat utilization.");
      return overview(context.workspace);
    },
  }, {
    definition: {
      id: "organization.seats.update",
      version: 1,
      module: "organization",
      kind: "command",
      effect: "write",
      idempotent: true,
      openWorld: false,
      execution: "inline",
      channels: ["http", "cli"],
      leftOut: administrationLeftOut,
      administrative: true,
      requires: { scopes: ["write"] },
      acts: [{ act: "set_policy", resource: "organization.organization" }],
      description: "Updates the organization's licensed seat limit (1 to 300), enforcement mode (hard or soft) and warning threshold percentage. For organization administrators. Answers with the updated seat utilization overview.",
      input: {
        type: "object",
        additionalProperties: false,
        properties: {
          limit: { type: "integer", minimum: MIN_SEAT_LIMIT, maximum: MAX_SEAT_LIMIT, description: "Configured licensed seat limit (1 to 300)." },
          enforcement: { enum: [...seatEnforcements], description: "hard blocks adding seats past the limit; soft allows overage with a warning." },
          warningPercent: { type: "integer", minimum: MIN_SEAT_WARNING_PERCENT, maximum: MAX_SEAT_WARNING_PERCENT, description: "Utilization percentage threshold for warning status (50 to 99)." },
        },
      },
      output: seatOverviewSchema,
    } satisfies CapabilityDefinition,
    run: async (rawInput, context) => {
      if (!administers(context.role) && !context.scopes.includes("admin")) {
        throw new WorkspaceError("forbidden", "Only organization administrators can update seat capacity settings.");
      }
      if (!configuration) throw new WorkspaceError("not_configured", "Configuration service is unavailable.");
      const input = rawInput as { limit?: number; enforcement?: SeatEnforcement; warningPercent?: number };
      const changes: Record<string, number | string> = {};
      if (input.limit !== undefined) {
        if (!Number.isInteger(input.limit) || input.limit < MIN_SEAT_LIMIT || input.limit > MAX_SEAT_LIMIT) {
          throw new WorkspaceError("invalid_input", `Seat limit must be an integer between ${MIN_SEAT_LIMIT} and ${MAX_SEAT_LIMIT}.`);
        }
        changes[seatSettingKeys.limit] = input.limit;
      }
      if (input.enforcement !== undefined) {
        if (!seatEnforcements.includes(input.enforcement)) {
          throw new WorkspaceError("invalid_input", `Seat enforcement must be one of: ${seatEnforcements.join(", ")}.`);
        }
        changes[seatSettingKeys.enforcement] = input.enforcement;
      }
      if (input.warningPercent !== undefined) {
        if (!Number.isInteger(input.warningPercent) || input.warningPercent < MIN_SEAT_WARNING_PERCENT || input.warningPercent > MAX_SEAT_WARNING_PERCENT) {
          throw new WorkspaceError("invalid_input", `Warning threshold must be an integer between ${MIN_SEAT_WARNING_PERCENT} and ${MAX_SEAT_WARNING_PERCENT}.`);
        }
        changes[seatSettingKeys.warningPercent] = input.warningPercent;
      }
      if (Object.keys(changes).length === 0) {
        throw new WorkspaceError("invalid_input", "Specify at least one seat setting to update: limit, enforcement, or warningPercent.");
      }
      const at = { organization: context.workspace };
      const requests = await Promise.all(
        Object.entries(changes).map(async ([key, value]) => {
          const current = await configuration.stored(key, "organization", at);
          return { key, value, expectedVersion: current.version, actor: context.actor.id };
        }),
      );
      await configuration.changeMany("organization", at, requests, context);
      const updated = await overview(context.workspace);
      await events?.publish(context, seatEvents[0].type, {
        limit: updated.limit,
        enforcement: updated.enforcement,
        warningPercent: updated.warningPercent,
      }, { subject: context.workspace });
      return updated;
    },
  }];

  return { policyOf, overview, assertSeatAvailable, notifyThresholdIfNeeded, capabilities };
}

export type SeatManagement = ReturnType<typeof createSeatManagement>;
