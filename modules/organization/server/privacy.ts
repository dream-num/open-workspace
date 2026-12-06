import type { ConfigDefinition } from "@open-workspace/core/configuration";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import {
  DEFAULT_MINIMUM_GROUP_SIZE,
  HARD_FLOOR_MINIMUM_GROUP_SIZE,
  MAX_MINIMUM_GROUP_SIZE,
  MINIMUM_GROUP_SIZE_SETTING_KEY,
  privacyCapabilities,
  privacyEvents,
  validateMinimumGroupSize,
  type OrganizationPrivacySettings,
} from "@open-workspace/core/privacy";
import { isUnrestrictedOrgAdmin, type AdminPrivilegeService } from "@open-workspace/server-core/admin-roles";
import { noteAudit } from "@open-workspace/server-core/audit";
import type { Capability } from "@open-workspace/server-core/capabilities";
import type { ConfigurationService } from "@open-workspace/server-core/config/service";
import type { Events } from "@open-workspace/server-core/events";
import type { MinimumGroupSizeService } from "@open-workspace/server-core/privacy";

/*
 * Part S.1 — Minimum group size (`organization.privacy.minimumGroupSize`).
 * Default 10, hard floor 5 (after Microsoft Viva Insights). Requires `organization.privacy.manage`
 * (or unrestricted org admin / Super administrator / Security admin). Every change is audited.
 */

export const privacySettings: ConfigDefinition[] = [{
  key: MINIMUM_GROUP_SIZE_SETTING_KEY,
  version: 1,
  type: "integer",
  minimum: HARD_FLOOR_MINIMUM_GROUP_SIZE,
  maximum: MAX_MINIMUM_GROUP_SIZE,
  default: DEFAULT_MINIMUM_GROUP_SIZE,
  scopes: ["organization"],
  effect: "live",
  label: "Minimum group size for people reports",
  description: `Minimum number of people required in any cohort before dashboards or reports display aggregate metrics (default ${DEFAULT_MINIMUM_GROUP_SIZE}, hard floor ${HARD_FLOOR_MINIMUM_GROUP_SIZE}).`,
  translations: {
    "zh-CN": {
      label: "人员统计报告最小群体人数",
      description: `在任何人员看板或统计报告显示聚合指标前所需的最小群体人数（默认 ${DEFAULT_MINIMUM_GROUP_SIZE}，硬性下限 ${HARD_FLOOR_MINIMUM_GROUP_SIZE}）。`,
    },
  },
}];

export function createPrivacySettings(options: {
  configuration?: ConfigurationService;
  events?: Events;
  adminPrivileges?: AdminPrivilegeService;
}) {
  const { configuration, events, adminPrivileges } = options;

  async function readMinimumGroupSize(workspace: string): Promise<number> {
    const raw = await configuration?.value<number>(MINIMUM_GROUP_SIZE_SETTING_KEY, { organization: workspace }).catch(() => undefined);
    const checked = validateMinimumGroupSize(raw);
    return checked.ok ? checked.value : DEFAULT_MINIMUM_GROUP_SIZE;
  }

  async function assertCanManagePrivacy(context: ExecutionContext): Promise<void> {
    if (isUnrestrictedOrgAdmin(context)) return;
    if (adminPrivileges) {
      const scope = await adminPrivileges.scopeForPrivileges(context, ["organization.privacy.manage"]);
      if (scope?.mode === "organization") return;
    }
    throw new WorkspaceError("forbidden", "Only administrators holding the organization.privacy.manage privilege (such as Super administrator or Security) can change privacy thresholds.");
  }

  async function assertCanReadPrivacy(context: ExecutionContext): Promise<void> {
    if (isUnrestrictedOrgAdmin(context)) return;
    if (adminPrivileges) {
      const scope = await adminPrivileges.scopeForPrivileges(context, ["organization.privacy.manage", "admin.reports.read", "audit.read"]);
      if (scope) return;
    }
    throw new WorkspaceError("forbidden", "Only authorized organization administrators can read privacy threshold settings.");
  }

  const port: MinimumGroupSizeService = {
    getMinimumGroupSize: readMinimumGroupSize,
  };

  const buildResult = (workspace: string, minimumGroupSize: number): OrganizationPrivacySettings => ({
    workspace,
    minimumGroupSize,
    defaultMinimumGroupSize: DEFAULT_MINIMUM_GROUP_SIZE,
    hardFloor: HARD_FLOOR_MINIMUM_GROUP_SIZE,
  });

  const capabilities: Capability[] = [
    {
      definition: privacyCapabilities.get,
      run: async (_input, context) => {
        await assertCanReadPrivacy(context);
        return buildResult(context.workspace, await readMinimumGroupSize(context.workspace));
      },
    },
    {
      definition: privacyCapabilities.update,
      run: async (rawInput, context) => {
        await assertCanManagePrivacy(context);
        if (!configuration) throw new WorkspaceError("not_configured", "Configuration service is unavailable.");
        const { minimumGroupSize } = rawInput as { minimumGroupSize: unknown };
        const checked = validateMinimumGroupSize(minimumGroupSize);
        if (!checked.ok) {
          throw new WorkspaceError("invalid_input", checked.error);
        }
        const previous = await readMinimumGroupSize(context.workspace);
        const at = { organization: context.workspace };
        const current = await configuration.stored(MINIMUM_GROUP_SIZE_SETTING_KEY, "organization", at);
        await configuration.changeMany(
          "organization",
          at,
          [{ key: MINIMUM_GROUP_SIZE_SETTING_KEY, value: checked.value, expectedVersion: current.version, actor: context.actor.id }],
          context,
        );
        noteAudit(context, {
          service: "organization",
          resource: { workspace: context.workspace, type: "organization.privacy", id: MINIMUM_GROUP_SIZE_SETTING_KEY },
        });
        await events?.publish(context, privacyEvents.changed.type, {
          minimumGroupSize: checked.value,
          previousMinimumGroupSize: previous,
        }, { subject: context.workspace });
        return buildResult(context.workspace, checked.value);
      },
    },
  ];

  return { port, capabilities };
}
