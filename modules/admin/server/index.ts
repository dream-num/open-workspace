import { assignmentSchema, type DepartmentAssignment } from "@open-workspace/core/access-review";
import { adminRoleEvents, privilegeCoversSettingKey } from "@open-workspace/core/admin-roles";
import { directoryProfileSettingKeys } from "@open-workspace/core/audit-families";
import { directorySettingKeys } from "@open-workspace/core/directory-admin";
import { administrationLeftOut, type CapabilityDefinition, type JsonSchema } from "@open-workspace/core/capability";
import { departmentSettingIdSchema, envName, groupSettingIdSchema, translateSettings, type ConfigDefinition, type EffectiveSetting, type ServiceDisplay, type StoredSettingState } from "@open-workspace/core/configuration";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import { localizationSettingKeys } from "@open-workspace/core/localization-settings";
import { administers } from "@open-workspace/core/organization";
import { MINIMUM_GROUP_SIZE_SETTING_KEY, validateMinimumGroupSize } from "@open-workspace/core/privacy";
import { ADMIN_PRIVILEGES, ADMIN_ROLE_REPOSITORY, grantedAdminPrivilege, isUnrestrictedOrgAdmin, type AdminPrivilegeService } from "@open-workspace/server-core/admin-roles";
import { CAPABILITIES, type Capability } from "@open-workspace/server-core/capabilities";
import { CONFIGURATION, placesOf, type ChangeRequest, type ConfigContext, type ConfigurationService } from "@open-workspace/server-core/config/service";
import { INSTALLED_INTERFACES } from "@open-workspace/server-core/config/interface";
import { AUDIT_LOG, noteAudit } from "@open-workspace/server-core/audit";
import { EVENTS, type Events } from "@open-workspace/server-core/events";
import { IDENTITY } from "@open-workspace/server-core/identity";
import { MEMBERSHIPS, type Memberships } from "@open-workspace/server-core/memberships";
import { MODELS } from "@open-workspace/server-core/models";
import { LOCALIZATION, type LocalizationService } from "@open-workspace/server-core/localization";
import { PLATFORM_API, SERVICE_LABELS, type ServerModule } from "@open-workspace/server-core/module";
import { MONITORING_HEALTH } from "@open-workspace/server-core/monitoring";
import { MINIMUM_GROUP_SIZE } from "@open-workspace/server-core/privacy";
import { SERVER_SKILLS } from "@open-workspace/server-core/server-skills";
import { TASKS } from "@open-workspace/server-core/tasks";
import { INDEXING_CONTROLS } from "@open-workspace/server-core/knowledge";
import { BLOB_STORAGE } from "@open-workspace/server-core/storage";
import { BRAND_AREA, brandChanged, brandService } from "./brand.ts";
import { ADMIN_INTERFACE_RESOURCE, appearanceChanged, interfaceChanged, interfaceService, interfaceSetupStep } from "./interface.ts";
import { indexingCapabilities } from "./indexing.ts";
import { workCapabilities } from "./work.ts";
import { accessCapabilities } from "./access.ts";
import { ACCESS_REASONS } from "@open-workspace/server-core/access-reasons";
import { AUTHORIZATION, type Placement } from "@open-workspace/server-core/authorization";
import { REGION_POLICY } from "@open-workspace/server-core/region";
import { SETUP, SETUP_PROBES, SETUP_REPOSITORY } from "@open-workspace/server-core/setup";
import { platformSteps, setupStepChanged } from "@open-workspace/core/setup";
import { dataExportEvents } from "@open-workspace/core/data-export";
import { exportImportEvents } from "@open-workspace/core/export-import";
import { retentionEvents } from "@open-workspace/core/retention";
import { storageEvents } from "@open-workspace/core/storage-quota";
import { securityAlertEvents } from "@open-workspace/core/admin-reports";
import { ADMIN_EMERGENCY_STOP_RESOURCE, aiopsEvents } from "@open-workspace/core/aiops";
import {
  AIOPS_AUTOMATION_HEALTH_PORT,
  AIOPS_BACKUP_STATUS_PORT,
  AIOPS_MODELS_HEALTH_PORT,
  AIOPS_REPOSITORY,
  AIOPS_SIGNAL_INGESTION_PORT,
} from "@open-workspace/server-core/aiops";
import { NOTIFICATIONS } from "@open-workspace/server-core/notifications";
import { DATA_EXPORT_AREA, DATA_EXPORT_REPOSITORY, DATA_EXPORTERS } from "@open-workspace/server-core/data-export";
import { CALENDAR_IMPORT_PORT, CONTACTS_IMPORT_PORT, DRIVE_IMPORT_PORT } from "@open-workspace/server-core/export-import/ports";
import { EXPORT_IMPORT_AREA, EXPORT_IMPORT_REPOSITORY } from "@open-workspace/server-core/export-import/repository";
import { RETENTION_PORT } from "@open-workspace/server-core/retention";
import { STORAGE_QUOTA_PORT } from "@open-workspace/server-core/storage-quota";
import { SECURITY_ALERT_REPOSITORY } from "@open-workspace/server-core/security-alerts";
import { POSTURE_SIGNALS } from "@open-workspace/server-core/security-posture";
import { setupService } from "./setup.ts";
import { dataExportService, dataExportSettings } from "./data-export.ts";
import { exportImportService } from "./export-import.ts";
import { retentionServiceCapabilities } from "./retention.ts";
import { storageAdminCapabilities } from "./storage.ts";
import { reportCapabilities } from "./reports.ts";
import { securityAlertService } from "./alerts.ts";
import { securityPostureCapabilities } from "./posture.ts";
import { monitoringCapabilities } from "./monitoring.ts";
import { adminRoleServiceCapabilities } from "./roles.ts";
import { featureSuitesUpdatedEvent } from "@open-workspace/core/feature-suites";
import { FEATURE_SUITES } from "@open-workspace/server-core/feature-suites";
import { featureSuitesCapabilities } from "./feature-suites.ts";
import { productFeedbackSubmittedEvent } from "@open-workspace/core/product-feedback";
import { PRODUCT_FEEDBACK_REPOSITORY } from "@open-workspace/server-core/product-feedback";
import { productFeedbackCapabilities } from "./product-feedback.ts";
import { startPageCapabilities, startPagePolicyChanged } from "./start-page.ts";
import { aiopsService } from "./aiops.ts";
import settingsZhCN from "./settings.zh-CN.ts";

/*
 * Admin (ADM-01 to ADM-06): the settings of every module, as the configuration service resolves them, for the
 * people who administer the deployment. The deployment's own settings are shown as its environment set them and
 * are not changed here (ENV-03); an organization's are changed with the version they were read at (ADM-05). A
 * module's settings appear here by being declared in its manifest, with nothing to add to Admin (ADM-02, AT-39).
 *
 * These capabilities are served over HTTP to the Admin page, and to apps over MCP only where an organization opened
 * administration to them (`workspace.mcpAdministration`, ADM-06), still checked call by call. The deployment's
 * settings are shown to the deployment's administrators (the `admin` scope), and an organization's to its owners and
 * administrators as well, who change them for their organization alone (ADM-03).
 */

/** A setting as Admin shows it: its definition, the value in effect, and what the organization keeps of its own. */
export interface AdminSetting extends Omit<ConfigDefinition, "default"> {
  module: string;
  /** The module's declared display name and translations, from its own package/module metadata. */
  moduleDisplay?: ServiceDisplay;
  /** The deployment's variable for it. */
  variable: string;
  /** Not given for a secret. */
  default?: ConfigDefinition["default"];
  effective: EffectiveSetting;
  /** Present where the organization may set it. */
  own?: StoredSettingState;
}

const query = { version: 1, module: "admin", channels: ["http", "cli"], leftOut: administrationLeftOut, openWorld: false, requires: { scopes: ["read"] }, execution: "inline", administrative: true } as const;
const anything: JsonSchema = {};
const effectiveSchema: JsonSchema = {
  type: "object", required: ["key", "source"],
  properties: {
    key: { type: "string" }, value: anything, set: { type: "boolean" }, source: { type: "string" },
    sourceDepartment: { type: "string" }, sourceGroups: { type: "array", items: { type: "string" } },
    sourceGroupRank: { type: "integer" }, locked: { type: "object" }, pending: { type: "boolean" },
  },
};
const ownSchema: JsonSchema = {
  type: "object", required: ["version"],
  properties: { value: anything, set: { type: "boolean" }, version: { type: "integer" }, lock: { type: "string" }, changedBy: { type: "string" }, changedAt: { type: "number" } },
};
const serviceDisplaySchema: JsonSchema = {
  type: "object", required: ["name"],
  properties: { name: { type: "string" }, translations: { type: "object", additionalProperties: { type: "string" } } },
};
const settingTranslationSchema: JsonSchema = {
  type: "object",
  properties: { label: { type: "string" }, description: { type: "string" }, options: { type: "object", additionalProperties: { type: "string" } } },
};
const settingSchema: JsonSchema = {
  type: "object", required: ["key", "module", "label", "description", "type", "scopes", "effect", "variable", "effective"],
  properties: {
    key: { type: "string" }, module: { type: "string" }, moduleDisplay: serviceDisplaySchema, label: { type: "string" }, description: { type: "string" }, type: { type: "string" },
    variable: { type: "string" }, scopes: { type: "array", items: { type: "string" } }, effect: { type: "string" }, narrows: { type: "boolean" }, floor: { type: "boolean" },
    options: { type: "array", items: { type: "string" } }, optionLabels: { type: "object", additionalProperties: { type: "string" } },
    translations: { type: "object", additionalProperties: settingTranslationSchema },
    minimum: { type: "number" }, maximum: { type: "number" }, default: anything, version: { type: "integer" },
    repeatInterval: { type: "object", properties: { fallbackMinutes: { type: "string" } }, required: ["fallbackMinutes"] },
    effective: effectiveSchema, own: ownSchema,
  },
};
const changeInput: JsonSchema & { type: "object" } = {
  type: "object", required: ["key", "expectedVersion"], additionalProperties: false,
  properties: {
    key: { type: "string", description: "The setting, such as files.maxUploadMegabytes." },
    value: { description: "The new value; left out, the own value is removed and the setting inherits again." },
    lock: { type: ["string", "null"], description: "A reason locks the setting for layers below; null lifts the lock." },
    expectedVersion: { type: "integer", minimum: 0, description: "The version of the setting at this scope when it was read: 0 when it had none." },
    departmentId: departmentSettingIdSchema,
    groupId: groupSettingIdSchema,
    expectedWorkspace: { type: "string", minLength: 1, maxLength: 128, description: "The organization shown when the setting was read." },
  },
};

const exceptionOrderSchema: JsonSchema = {
  type: "object", required: ["key", "groupIds", "version"], additionalProperties: false,
  properties: {
    key: { type: "string" },
    groupIds: { type: "array", items: { type: "string" } },
    version: { type: "integer", minimum: 0 },
    updatedBy: { type: "string" },
    updatedAt: { type: "number" },
  },
};

const definitions: CapabilityDefinition[] = [{
  ...query, id: "admin.setting.list", kind: "query", effect: "none", idempotent: true,
  acts: [{ act: "read", resource: "admin.setting" }],
  description: "Lists settings of the deployment's modules with their effective values, provenance and locks. `deployment` shows deployment values; `organization` shows the organization's; `department` (with departmentId) shows a department's settings for organization or scoped department administrators; `group` (with groupId) shows IT policy exceptions on a group; `user` shows the caller's own effective department and group policies.",
  input: {
    type: "object", required: ["scope"], additionalProperties: false,
    properties: {
      scope: { enum: ["deployment", "organization", "department", "group", "user"] },
      departmentId: departmentSettingIdSchema,
      groupId: groupSettingIdSchema,
    },
  },
  output: { type: "array", items: settingSchema },
}, {
  ...query, id: "admin.setting.member", kind: "query", effect: "none", idempotent: true,
  acts: [{ act: "read", resource: "admin.setting" }],
  description: "Shows an active member's policy sources and optionally previews a department transfer. Organization administrators only.",
  input: {
    type: "object", required: ["userId"], additionalProperties: false,
    properties: { userId: { type: "string", minLength: 1 }, assignment: assignmentSchema },
  },
  output: { type: "object", required: ["settings", "names", "groups"], properties: {
    settings: { type: "array", items: { type: "object" } }, names: { type: "object" },
    groups: { type: "array", items: { type: "string" } }, nextGroups: { type: "array", items: { type: "string" } },
  } },
}, {
  ...query, id: "admin.setting.preview", kind: "query", effect: "none", idempotent: true,
  acts: [{ act: "read", resource: "admin.setting" }],
  description: "Checks a change of an organization, department or group setting as admin.setting.change would, and answers with the value that would be in effect, without keeping anything.",
  input: { ...changeInput, properties: { ...changeInput.properties as Record<string, JsonSchema>, includeImpact: { type: "boolean" } } },
  output: { ...effectiveSchema, properties: { ...effectiveSchema.properties as Record<string, JsonSchema>, impact: { type: "object" } } },
}, {
  ...query, id: "admin.setting.change", kind: "command", effect: "write", idempotent: false,
  acts: [{ act: "change", resource: "workspace.setting" }],
  description: "Changes an organization setting, a department setting (for organization or scoped department administrators), or an IT group policy exception (for organization administrators on any group, or scoped department administrators holding settings.department on in-scope department groups). Refused when someone saved since `expectedVersion`, when a safety floor would be loosened, or when a higher layer locked the setting.",
  input: changeInput, output: { type: "object", required: ["own", "effective"], properties: { own: ownSchema, effective: effectiveSchema } },
}, {
  ...query, id: "admin.setting.history", kind: "query", effect: "none", idempotent: true,
  acts: [{ act: "read", resource: "admin.setting" }],
  description: "The change history of an organization, department or group setting, newest first, with who made each change.",
  input: {
    type: "object", required: ["key"], additionalProperties: false,
    properties: { key: { type: "string" }, departmentId: departmentSettingIdSchema, groupId: groupSettingIdSchema },
  },
  output: { type: "array", items: ownSchema },
}, {
  ...query, id: "admin.setting.exception.order.get", kind: "query", effect: "none", idempotent: true,
  acts: [{ act: "read", resource: "admin.setting" }],
  description: "Reads the administrator-defined group exception precedence order (`config.exception.order`) for one setting in the caller's organization (decision 0074, DEP-015).",
  input: { type: "object", required: ["key"], additionalProperties: false, properties: { key: { type: "string" } } },
  output: exceptionOrderSchema,
}, {
  ...query, id: "admin.setting.exception.order.set", kind: "command", effect: "write", idempotent: true,
  acts: [{ act: "change", resource: "workspace.setting" }],
  description: "Sets the administrator-defined group exception precedence order (`config.exception.order`) for one setting in the caller's organization. Earlier group IDs win when a member belongs to multiple groups with exceptions (decision 0074, DEP-015).",
  input: {
    type: "object", required: ["key", "groupIds"], additionalProperties: false,
    properties: {
      key: { type: "string" },
      groupIds: { type: "array", items: { type: "string", minLength: 1 } },
      expectedVersion: { type: "integer", minimum: 0 },
      expectedWorkspace: { type: "string", minLength: 1, maxLength: 128 },
    },
  },
  output: exceptionOrderSchema,
}];

function describe(configuration: ConfigurationService, definition: ConfigDefinition, effective: EffectiveSetting, own?: StoredSettingState, labels?: Readonly<Record<string, ServiceDisplay>>): AdminSetting {
  const { default: fallback, ...rest } = definition;
  const module = definition.key.split(".")[0];
  const moduleDisplay = labels?.[module];
  return {
    ...rest, module, ...(moduleDisplay ? { moduleDisplay } : {}), variable: envName(definition),
    ...(definition.type === "secret" || fallback === undefined ? {} : { default: fallback }),
    effective, ...(own ? { own } : {}),
  };
}

/** Who may look at and change which settings: the deployment's administrators all, an organization's its own. */
function allowed(context: ExecutionContext, scope: "deployment" | "organization") {
  if (context.scopes.includes("admin")) return;
  if (scope === "organization" && administers(context.role)) return;
  throw new WorkspaceError("forbidden", scope === "deployment" ? "Only the deployment's administrators see its settings." : "Only the organization's administrators change its settings.");
}

const departmentSettingChanged = {
  type: "admin.department.setting.changed", version: 1, resource: "organization.department",
  description: "An administrator changed a department setting or its lock.",
  data: {
    type: "object" as const, required: ["departmentId", "key", "version"], additionalProperties: false,
    properties: { departmentId: departmentSettingIdSchema, key: { type: "string" }, version: { type: "integer" } },
  },
};

const groupSettingChanged = {
  type: "admin.group.setting.changed", version: 1, resource: "organization.group",
  description: "An organization administrator changed an IT policy exception on a group or its lock.",
  data: { type: "object" as const, required: ["groupId", "key", "version"], additionalProperties: false,
    properties: { groupId: groupSettingIdSchema, key: { type: "string" }, version: { type: "integer" } } },
};

const groupExceptionOrderChanged = {
  type: "admin.group.exception.order.changed", version: 1, resource: "workspace.setting",
  description: "An organization administrator changed the group exception precedence order for a setting.",
  data: {
    type: "object" as const, required: ["key", "groupIds", "version"], additionalProperties: false,
    properties: { key: { type: "string" }, groupIds: { type: "array", items: { type: "string" } }, version: { type: "integer" } },
  },
};

export function adminCapabilities(configuration: ConfigurationService, localization?: LocalizationService, memberships?: Memberships, events?: Events, labels?: Readonly<Record<string, ServiceDisplay>>, adminPrivileges?: AdminPrivilegeService): Capability[] {
  const organization = (context: ExecutionContext, expectedWorkspace?: string) => {
    allowed(context, "organization");
    if (expectedWorkspace !== undefined && expectedWorkspace !== context.workspace) {
      throw new WorkspaceError("conflict", "The active organization changed. Reload the page before saving settings.");
    }
    return placesOf(context.workspace);
  };
  const request = (input: { value?: unknown; lock?: string | null; expectedVersion: number }, context: ExecutionContext): ChangeRequest =>
    ({ value: input.value, lock: input.lock, expectedVersion: input.expectedVersion, actor: context.actor.id });
  async function authorizeDepartment(context: ExecutionContext, id: string, settingKey?: string, transaction = false) {
    const check = async () => {
      if (!memberships) throw new WorkspaceError("not_configured", "Department settings need the organization directory.");
      const role = (await memberships.of(context.actor.id)).find((member) => member.id === context.workspace)?.role;
      const grant = grantedAdminPrivilege(context);
      const isBaselineOrgAdmin = context.scopes.includes("admin") || (administers(context.role) && administers(role));
      if (!isBaselineOrgAdmin && (!role || role === "guest")) {
        throw new WorkspaceError("forbidden", "You may administer settings only for your assigned departments.");
      }
      if (isBaselineOrgAdmin || (grant?.mode === "organization" && (!settingKey || !grant.settingPrefixes || privilegeCoversSettingKey({ settingPrefixes: grant.settingPrefixes }, settingKey)))) {
        if (!await memberships.departmentExists?.(context.workspace, id)) throw new WorkspaceError("not_found", "This department is unavailable.");
        return undefined;
      }
      // Check BP57 department-scoped privilege (e.g. chat.policy.manage covering chat.* or settings.department covering *).
      if (grant?.mode === "department") {
        const prefixes = await adminPrivileges?.settingPrefixesFor(context, { scope: "department", departmentId: id }) ?? [];
        const allowedByPrefix = settingKey
          ? privilegeCoversSettingKey({ settingPrefixes: prefixes }, settingKey)
          : prefixes.length > 0;
        if (allowedByPrefix) {
          if (!await memberships.departmentExists?.(context.workspace, id)) throw new WorkspaceError("not_found", "This department is unavailable.");
          return grant.matchedTarget
            ? { scopeId: grant.assignmentId, role: grant.roleId, departmentId: grant.matchedTarget.departmentId, includeDescendants: grant.matchedTarget.includeDescendants }
            : undefined;
        }
      }
      // Fallback for unit tests running without the central privilege evaluator registered.
      const matched = await memberships.checkDepartmentAdmin?.(context.workspace, context.actor.id, id, "settings.department");
      if (!matched) throw new WorkspaceError("forbidden", "You may administer settings only for your assigned departments.");
      if (!await memberships.departmentExists?.(context.workspace, id)) throw new WorkspaceError("not_found", "This department is unavailable.");
      return matched;
    };
    return transaction && memberships?.withTransactionReads ? memberships.withTransactionReads(check) : check();
  }
  async function authorizeGroup(context: ExecutionContext, id: string, settingKey?: string, transaction = false) {
    const check = async () => {
      if (!memberships) throw new WorkspaceError("not_configured", "Group exceptions need the organization directory.");
      const role = (await memberships.of(context.actor.id)).find((member) => member.id === context.workspace)?.role;
      const grant = grantedAdminPrivilege(context);
      const isBaselineOrgAdmin = context.scopes.includes("admin") || (administers(context.role) && administers(role));
      if (!isBaselineOrgAdmin && (!role || role === "guest")) {
        throw new WorkspaceError("forbidden", "Only organization administrators or scoped department administrators can manage IT policy exceptions on groups.");
      }
      const group = memberships.groupInfo
        ? await memberships.groupInfo(context.workspace, id)
        : (await memberships.groupExists?.(context.workspace, id)) ? { id, kind: "standard" as const } : undefined;
      if (isBaselineOrgAdmin || (grant?.mode === "organization" && (!settingKey || !grant.settingPrefixes || privilegeCoversSettingKey({ settingPrefixes: grant.settingPrefixes }, settingKey)))) {
        if (!group) throw new WorkspaceError("not_found", "This group is unavailable.");
        return { group, adminScope: undefined };
      }
      if (group?.kind === "department" && group.departmentId) {
        const requireDescendants = Boolean(group.includeDescendants);
        const hasSettingsDept = adminPrivileges
          ? await adminPrivileges.canActOnDepartment(context.workspace, context.actor.id, ["settings.department"], group.departmentId, { requireDescendants })
          : false;
        const matched = await memberships.checkDepartmentAdmin?.(context.workspace, context.actor.id, group.departmentId, "settings.department", { requireDescendants });
        if (hasSettingsDept || matched) {
          if (!await memberships.departmentExists?.(context.workspace, group.departmentId)) {
            throw new WorkspaceError("not_found", "This department is unavailable.");
          }
          const adminScope = matched ?? (grant?.mode === "department" && grant.matchedTarget
            ? { scopeId: grant.assignmentId, role: grant.roleId, departmentId: grant.matchedTarget.departmentId, includeDescendants: grant.matchedTarget.includeDescendants }
            : undefined);
          return { group, adminScope };
        }
      }
      throw new WorkspaceError("forbidden", "Only organization administrators can manage IT policy exceptions on non-department groups or groups outside your department scope.");
    };
    return transaction && memberships?.withTransactionReads ? memberships.withTransactionReads(check) : check();
  }
  type Target = { departmentId?: string; groupId?: string; expectedWorkspace?: string; key?: string };
  async function target(input: Target, context: ExecutionContext) {
    if (input.departmentId !== undefined && input.groupId !== undefined) {
      throw new WorkspaceError("invalid_input", "Specify either departmentId or groupId, not both.");
    }
    if (input.departmentId !== undefined) {
      if (input.expectedWorkspace && input.expectedWorkspace !== context.workspace) throw new WorkspaceError("conflict", "The active organization changed.");
      const adminScope = await authorizeDepartment(context, input.departmentId, input.key);
      return { scope: "department" as const, at: { organization: context.workspace, department: input.departmentId }, adminScope, group: undefined };
    }
    if (input.groupId !== undefined) {
      if (input.expectedWorkspace && input.expectedWorkspace !== context.workspace) throw new WorkspaceError("conflict", "The active organization changed.");
      const { group, adminScope } = await authorizeGroup(context, input.groupId, input.key);
      const at: ConfigContext = {
        organization: context.workspace,
        group: input.groupId,
        ...(group.kind === "department" && group.departmentId ? { department: group.departmentId } : {}),
      };
      return { scope: "group" as const, at, adminScope, group };
    }
    return { scope: "organization" as const, at: organization(context, input.expectedWorkspace), adminScope: undefined, group: undefined };
  }
  const settable = (key: string, scope: "organization" | "department" | "group") => {
    const definition = configuration.definition(key);
    if (!definition) throw new WorkspaceError("not_found", `${key} is not a setting of this server.`);
    if (scope === "department" && !definition.scopes.includes("department")) throw new WorkspaceError("forbidden", "This setting cannot be configured per department.");
    if (scope === "group" && !definition.scopes.includes("group")) throw new WorkspaceError("forbidden", "This setting does not support IT group exceptions.");
    return definition;
  };
  const effective = (key: string, at: ConfigContext) => key === localizationSettingKeys.uiLocale && localization && !at.department && !at.group
    ? localization.defaultLanguage(at.organization) : configuration.resolve(key, at);
  type Change = Target & { key: string; value?: unknown; lock?: string | null; expectedVersion: number; expectedWorkspace?: string };
  const run: Record<string, (input: never, context: ExecutionContext) => unknown> = {
    "admin.setting.list": async (input: Target & { scope: "deployment" | "organization" | "department" | "group" | "user" }, context: ExecutionContext) => {
      const { scope, departmentId, groupId } = input;
      if ((scope === "department") !== (departmentId !== undefined)) throw new WorkspaceError("invalid_input", "Department scope requires a department ID and only that scope accepts one.");
      if ((scope === "group") !== (groupId !== undefined)) throw new WorkspaceError("invalid_input", "Group scope requires a group ID and only that scope accepts one.");
      if (scope === "deployment") allowed(context, scope);
      if (scope === "user" && (!context.role || context.role === "guest")) throw new WorkspaceError("forbidden", "Only members see their own effective policies.");
      const resolvedTarget = scope === "deployment" || scope === "user" ? undefined : await target(input, context);
      const at = scope === "deployment" ? {} : scope === "user" ? placesOf(context.workspace, context.actor.id) : resolvedTarget!.at;
      const grant = grantedAdminPrivilege(context);
      let allowedPrefixes: string[] | undefined;
      if (adminPrivileges && grant?.assignmentId && (scope === "organization" || scope === "department" || scope === "group")) {
        const prefixTarget = scope === "department"
          ? { scope: "department" as const, departmentId: departmentId! }
          : scope === "group" && grant.mode === "department" && resolvedTarget?.group?.departmentId
            ? { scope: "department" as const, departmentId: resolvedTarget.group.departmentId, requireDescendants: Boolean(resolvedTarget.group.includeDescendants) }
            : { scope: "organization" as const };
        const resolved = await adminPrivileges.settingPrefixesFor(context, prefixTarget);
        if (!resolved.includes("*")) allowedPrefixes = resolved;
      }
      const shown = configuration.definitions().filter((definition) => {
        const scopeMatches = scope === "department" ? definition.scopes.includes("department")
          : scope === "group" ? definition.scopes.includes("group")
          : scope === "user" ? (definition.scopes.includes("department") || definition.scopes.includes("group"))
          : context.scopes.includes("admin") || definition.scopes.includes("organization");
        if (!scopeMatches) return false;
        if (allowedPrefixes) return privilegeCoversSettingKey({ settingPrefixes: allowedPrefixes }, definition.key);
        return true;
      });
      return Promise.all(shown.map(async (definition) => describe(configuration, definition, await effective(definition.key, at),
        (scope === "organization" || scope === "department" || scope === "group") && definition.scopes.includes(scope)
          ? await configuration.stored(definition.key, scope, at) : undefined, labels)));
    },
    "admin.setting.member": async ({ userId, assignment }: { userId: string; assignment?: DepartmentAssignment }, context: ExecutionContext) => {
      const workspace = context.workspace;
      if (!isUnrestrictedOrgAdmin(context)) throw new WorkspaceError("forbidden", "Only organization administrators can inspect member policies.");
      if (!configuration.inspectMember || !memberships?.memberProfiles) throw new WorkspaceError("not_configured", "Member policies require the organization directory.");
      const members = await memberships.memberProfiles(workspace, [userId]);
      if (!members.has(userId)) throw new WorkspaceError("not_found", "Select an active organization member.");
      const at = placesOf(workspace, userId);
      const groups = await memberships.groupsOf(workspace, userId);
      const departments = await memberships.departmentChain?.(workspace, { user: userId }) ?? [];
      const next = assignment ? await memberships.previewDepartments?.(workspace, userId, assignment) : undefined;
      if (assignment && !next) throw new WorkspaceError("not_configured", "Transfer previews are unavailable.");
      const names = new Map(await memberships.groupNames?.(workspace, [...new Set([...groups, ...next?.groups ?? []])]));
      for (const dept of await memberships.listDepartments?.(workspace) ?? []) names.set(dept.id, dept.displayPath);
      const settings = [];
      for (const def of configuration.definitions()) {
        if (def.type === "secret" || !(def.scopes.includes("department") || def.scopes.includes("group"))) continue;
        const current = await configuration.inspectMember(def.key, at, { groups, departments });
        const proposed = next ? await configuration.inspectMember(def.key, at, next) : undefined;
        settings.push({ key: def.key, label: def.label, translations: def.translations, floor: def.floor,
          ...current, ...(proposed ? { next: proposed.effective } : {}) });
      }
      return { groups, names: Object.fromEntries(names), settings, ...(next ? { nextGroups: next.groups } : {}) };
    },
    "admin.setting.preview": async (input: Change & { includeImpact?: boolean }, context: ExecutionContext) => {
      const { scope, at } = await target(input, context);
      settable(input.key, scope);
      if (input.key === MINIMUM_GROUP_SIZE_SETTING_KEY) {
        if (!isUnrestrictedOrgAdmin(context)) {
          const privScope = await adminPrivileges?.scopeForPrivileges(context, ["organization.privacy.manage"]);
          if (privScope?.mode !== "organization") {
            throw new WorkspaceError("forbidden", "Changing the minimum group size requires the organization.privacy.manage privilege.");
          }
        }
        if (input.value !== undefined) {
          const checked = validateMinimumGroupSize(input.value);
          if (!checked.ok) throw new WorkspaceError("invalid_input", checked.error);
        }
      }
      if (input.key === directorySettingKeys.editableFields && Array.isArray(input.value) && memberships?.dynamicGroupReferencedFields) {
        const referenced = await memberships.dynamicGroupReferencedFields(context.workspace);
        for (const field of input.value) {
          if (typeof field === "string" && (field === "title" || field === "location") && referenced.attributes.includes(field)) {
            throw new WorkspaceError(
              "conflict",
              `Field "${field}" is used by an active dynamic group rule and cannot be made self-editable.`,
            );
          }
        }
      }
      const change = request(input, context);
      const preview = await configuration.preview(input.key, scope, at, change);
      if (!input.includeImpact || !isUnrestrictedOrgAdmin(context) || !memberships?.memberProfiles
          || configuration.definition(input.key)?.type === "secret") return preview;
      const people = await memberships.memberProfiles(context.workspace);
      let evaluated = 0;
      let changed = 0;
      const sample = [];
      for (const person of people.values()) {
        if (input.groupId && !(await memberships.groupsOf(context.workspace, person.userId)).includes(input.groupId)) continue;
        if (input.departmentId && !(await memberships.departmentChain?.(context.workspace, { user: person.userId }))?.includes(input.departmentId)) continue;
        evaluated++;
        const member = placesOf(context.workspace, person.userId);
        const before = await configuration.resolve(input.key, member);
        const after = await configuration.preview(input.key, scope, at, change, member);
        if (JSON.stringify([before.value, before.locked]) === JSON.stringify([after.value, after.locked])) continue;
        changed++;
        if (sample.length < 10) sample.push({ name: person.name, before, after });
      }
      return { ...preview, impact: { evaluated, changed, sample } };
    },
    "admin.setting.change": async (input: Change, context: ExecutionContext) => {
      const { scope, at, adminScope } = await target(input, context);
      settable(input.key, scope);
      if (input.key === MINIMUM_GROUP_SIZE_SETTING_KEY) {
        if (!isUnrestrictedOrgAdmin(context)) {
          const privScope = await adminPrivileges?.scopeForPrivileges(context, ["organization.privacy.manage"]);
          if (privScope?.mode !== "organization") {
            throw new WorkspaceError("forbidden", "Changing the minimum group size requires the organization.privacy.manage privilege.");
          }
        }
        if (input.value !== undefined) {
          const checked = validateMinimumGroupSize(input.value);
          if (!checked.ok) throw new WorkspaceError("invalid_input", checked.error);
        }
      }
      if (input.key === directorySettingKeys.editableFields && Array.isArray(input.value) && memberships?.dynamicGroupReferencedFields) {
        const referenced = await memberships.dynamicGroupReferencedFields(context.workspace);
        for (const field of input.value) {
          if (typeof field === "string" && (field === "title" || field === "location") && referenced.attributes.includes(field)) {
            throw new WorkspaceError(
              "conflict",
              `Field "${field}" is used by an active dynamic group rule and cannot be made self-editable.`,
            );
          }
        }
      }
      const change = request(input, context);
      if (scope === "department") {
        if (!context.scopes.includes("write")) throw new WorkspaceError("forbidden", "Changing department policy requires write access.");
        const departmentId = input.departmentId!;
        change.authorizeWrite = async () => {
          const matched = await authorizeDepartment(context, departmentId, input.key, true);
          if (matched) noteAudit(context, { adminScope: matched });
        };
        change.afterWrite = async ({ version }) => {
          await events?.publish(context, departmentSettingChanged.type, { departmentId, key: input.key, version }, { subject: departmentId });
        };
        if (adminScope) noteAudit(context, { adminScope });
      } else if (scope === "group") {
        if (!context.scopes.includes("write")) throw new WorkspaceError("forbidden", "Changing group policy exceptions requires write access.");
        const groupId = input.groupId!;
        change.authorizeWrite = async () => {
          const { adminScope: matched } = await authorizeGroup(context, groupId, input.key, true);
          if (matched) noteAudit(context, { adminScope: matched });
        };
        change.afterWrite = async ({ version }) => {
          await events?.publish(context, groupSettingChanged.type, { groupId, key: input.key, version }, { subject: groupId });
        };
        if (adminScope) noteAudit(context, { adminScope });
      }
      const own = await configuration.change(input.key, scope, at, change, context);
      if ((directoryProfileSettingKeys as readonly string[]).includes(input.key)) {
        noteAudit(context, {
          service: "organization",
          resource: { workspace: context.workspace, type: "organization.directory", id: input.key },
          profileChange: {
            changeKind: "directory_visibility",
            fields: [input.key],
            source: "admin",
            ...(input.departmentId ? { departmentId: input.departmentId } : {}),
          },
        });
      }
      if (input.key === MINIMUM_GROUP_SIZE_SETTING_KEY) {
        noteAudit(context, {
          service: "organization",
          resource: { workspace: context.workspace, type: "organization.privacy", id: MINIMUM_GROUP_SIZE_SETTING_KEY },
        });
      }
      return { own, effective: await effective(input.key, at) };
    },
    "admin.setting.history": async (input: Target & { key: string }, context: ExecutionContext) => {
      const { scope, at } = await target(input, context);
      settable(input.key, scope);
      return configuration.history(input.key, scope, at);
    },
    "admin.setting.exception.order.get": async (input: { key: string }, context: ExecutionContext) => {
      organization(context);
      return configuration.exceptionOrder(context.workspace, input.key);
    },
    "admin.setting.exception.order.set": async (input: { key: string; groupIds: string[]; expectedVersion?: number; expectedWorkspace?: string }, context: ExecutionContext) => {
      organization(context, input.expectedWorkspace);
      if (!context.scopes.includes("write")) throw new WorkspaceError("forbidden", "Changing group exception order requires write access.");
      if (memberships?.groupExists) {
        for (const groupId of input.groupIds) {
          if (!await memberships.groupExists(context.workspace, groupId)) {
            throw new WorkspaceError("not_found", `Group ${groupId} does not exist in this organization.`);
          }
        }
      }
      return configuration.setExceptionOrder(context.workspace, input.key, {
        groupIds: input.groupIds,
        expectedVersion: input.expectedVersion,
        actor: context.actor.id,
        afterWrite: async (saved) => {
          await events?.publish(context, groupExceptionOrderChanged.type, { key: saved.key, groupIds: saved.groupIds, version: saved.version }, { subject: saved.key });
        },
      });
    },
  };
  return definitions.map((definition) => ({ definition, run: run[definition.id] as Capability["run"] }));
}

export const admin: ServerModule = {
  manifest: {
    id: "admin", version: "0.1.0", platform: PLATFORM_API, essential: true,
    requires: [CONFIGURATION, SETUP_REPOSITORY],
    provides: [SETUP, AIOPS_SIGNAL_INGESTION_PORT],
    optional: [{ ...IDENTITY, lookup: "on-use" }, { ...CAPABILITIES, lookup: "on-use" }, FEATURE_SUITES, PRODUCT_FEEDBACK_REPOSITORY, TASKS, AUDIT_LOG, EVENTS, LOCALIZATION, MEMBERSHIPS, ADMIN_PRIVILEGES, ADMIN_ROLE_REPOSITORY, MINIMUM_GROUP_SIZE, INDEXING_CONTROLS, BLOB_STORAGE, AUTHORIZATION, ACCESS_REASONS, SERVER_SKILLS, SETUP_PROBES, DATA_EXPORT_REPOSITORY, DATA_EXPORTERS, EXPORT_IMPORT_REPOSITORY, { ...DRIVE_IMPORT_PORT, lookup: "on-use" }, { ...CALENDAR_IMPORT_PORT, lookup: "on-use" }, { ...CONTACTS_IMPORT_PORT, lookup: "on-use" }, SECURITY_ALERT_REPOSITORY, AIOPS_REPOSITORY, AIOPS_BACKUP_STATUS_PORT, { ...AIOPS_AUTOMATION_HEALTH_PORT, lookup: "on-use" }, { ...AIOPS_MODELS_HEALTH_PORT, lookup: "on-use" }, { ...MODELS, lookup: "on-use" }, NOTIFICATIONS, POSTURE_SIGNALS, RETENTION_PORT, STORAGE_QUOTA_PORT, SERVICE_LABELS, MONITORING_HEALTH, REGION_POLICY, INSTALLED_INTERFACES],
    configuration: translateSettings(dataExportSettings, { "zh-CN": settingsZhCN }),
    attentionKinds: [
      {
        id: "admin.security.alert",
        defaultLevel: "P0",
        decision: true,
        defaultActions: ["admin.alert.triage"],
        p0Criteria: "High or critical security alert, credential compromise indicator, or policy breach requiring immediate administrator triage.",
        description: "A security alert requiring administrator review and triage.",
      },
      {
        id: "admin.incident",
        defaultLevel: "P0",
        decision: true,
        defaultActions: ["admin.incident.diagnose", "admin.incident.remediate", "admin.incident.resolve"],
        p0Criteria: "Active workspace service degradation, guardrail rollback, or operational incident blocking users.",
        description: "An operational incident or guardrail breach escalated to administrators.",
      },
      {
        id: "admin.patrol.prediction",
        defaultLevel: "P1",
        decision: false,
        p0Criteria: "Predicted disk exhaustion within 7 days or TLS certificate expiring within 3 days.",
        description: "An AIOps daily patrol prediction warning of approaching capacity, certificate, or operational exhaustion.",
      },
      {
        id: "admin.emergencystop",
        defaultLevel: "P0",
        decision: false,
        p0Criteria: "Always P0 when an administrator activates or lifts the organization-wide emergency stop.",
        description: "Organization-wide emergency stop activation or lift notice.",
      },
    ],
    privileges: [
      {
        id: "admin.settings.manage",
        name: "Organization settings & policy exceptions",
        description: "Reads, previews, and updates organization, department, and group policy settings and group exception precedence.",
        acts: ["read", "change"],
        resourceKinds: ["admin.setting", "workspace.setting"],
        capabilities: ["workspace.startpage.set"],
        settingPrefixes: ["*"],
        departmentScopable: false,
      },
      {
        id: "admin.roles.manage",
        name: "Admin roles & role assignments",
        description: "Lists the privilege catalog, creates and edits custom administrator roles, and assigns or revokes scoped admin roles within the caller's own privilege ceiling.",
        acts: ["read", "create", "edit", "delete", "change_role", "revoke"],
        resourceKinds: ["admin.role", "admin.role.assignment"],
        departmentScopable: true,
      },
      {
        id: "audit.read",
        name: "Audit logs",
        description: "Reads and exports workspace audit logs and cross-app access reviews organization-wide or scoped to assigned departments.",
        acts: ["read", "export"],
        resourceKinds: ["admin.audit"],
        capabilities: ["authorization.review.byPerson", "authorization.review.resource", "authorization.review.bySubject", "authorization.review.export", "admin.whoCan", "admin.role.list", "organization.privacy.get"],
        crossModule: true,
        departmentScopable: true,
      },
      {
        id: "admin.reports.read",
        name: "Admin reports & analytics",
        description: "Reads organization adoption, activity, and trend reports organization-wide or scoped to assigned departments.",
        acts: ["read"],
        resourceKinds: ["admin.report"],
        capabilities: ["organization.privacy.get", "decisions.measures.summary"],
        crossModule: true,
        departmentScopable: true,
      },
      {
        id: "admin.events.read",
        name: "Events, queues & tasks inspection",
        description: "Inspects organization events, task queues, and background tasks.",
        acts: ["read"],
        resourceKinds: ["workspace.event", "workspace.queue", "workspace.task"],
        capabilities: ["admin.emergencystop.get"],
        departmentScopable: false,
      },
      {
        id: "admin.tasks.manage",
        name: "Background tasks control",
        description: "Lists, cancels, and retries background tasks and inspects task queues.",
        acts: ["read", "cancel", "resume"],
        resourceKinds: ["workspace.task", "workspace.queue"],
        departmentScopable: false,
      },
      {
        id: "admin.security.manage",
        name: "Security alerts & posture",
        description: "Inspects security posture signals and evaluates, lists, and triages security alerts.",
        acts: ["read", "edit", "run_once"],
        resourceKinds: ["admin.alert", "admin.security.posture"],
        departmentScopable: false,
      },
      {
        id: "admin.retention.manage",
        name: "Retention rules & legal holds",
        description: "Configures data retention rules, checks retention status, and places or releases legal holds.",
        acts: ["read", "set_policy", "delete"],
        resourceKinds: ["admin.retention"],
        capabilities: [
          "decisions.governance.hold.place",
          "decisions.governance.hold.release",
          "decisions.governance.hold.list",
          "decisions.governance.retention.check",
        ],
        crossModule: true,
        departmentScopable: false,
      },
      {
        id: "admin.export.manage",
        name: "Organization data exports",
        description: "Creates, monitors, cancels, and deletes organization data exports and manages export settings.",
        acts: ["read", "export", "cancel", "delete"],
        resourceKinds: ["admin.export"],
        settingPrefixes: ["admin.export."],
        departmentScopable: false,
      },
      {
        id: "admin.access.read",
        name: "Access explanations",
        description: "Explains effective resource access for any member in the organization and discovers privilege holders.",
        acts: ["read"],
        resourceKinds: ["authorization.grant"],
        capabilities: ["admin.whoCan", "admin.role.list"],
        departmentScopable: false,
      },
      {
        id: "admin.brand.manage",
        name: "Workspace branding",
        description: "Reads and updates organization name, logos, and branding settings.",
        acts: ["read", "edit"],
        resourceKinds: ["admin.brand"],
        departmentScopable: false,
      },
      {
        id: "admin.interface.manage",
        name: "Workspace interface pack",
        description: "Reads and updates the organization's layout interface pack and default color palette.",
        acts: ["read", "edit"],
        resourceKinds: [ADMIN_INTERFACE_RESOURCE],
        departmentScopable: false,
      },
      {
        id: "admin.indexing.manage",
        name: "Search & knowledge indexing",
        description: "Controls which workspace modules and places are indexed for search and knowledge.",
        acts: ["read", "set_policy"],
        resourceKinds: ["admin.indexing"],
        departmentScopable: false,
      },
      {
        id: "admin.setup.manage",
        name: "First-run setup checklist",
        description: "Inspects, defers, dismisses, and reopens workspace setup steps.",
        acts: ["read", "edit"],
        resourceKinds: ["admin.setup"],
        departmentScopable: false,
      },
      {
        id: "admin.storage.manage",
        name: "Storage quotas & usage",
        description: "Inspects organization, user, and shared drive storage usage and configures storage limits.",
        acts: ["read", "set_policy"],
        resourceKinds: ["admin.storage"],
        departmentScopable: false,
      },
      {
        id: "admin.monitoring.read",
        name: "Deployment monitoring health",
        description: "Reads deployment-level health and monitoring status.",
        acts: ["read"],
        resourceKinds: ["workspace.deployment"],
        departmentScopable: false,
        deploymentOnly: true,
      },
      {
        id: "admin.incidents.manage",
        name: "Operational incidents & daily patrol",
        description: "Inspects, correlates, diagnoses, remediates, and resolves operational incidents and runs daily AIOps patrols.",
        acts: ["read", "create", "edit", "assign", "run_once"],
        resourceKinds: ["admin.incident", "admin.patrol"],
        capabilities: ["admin.emergencystop.get"],
        departmentScopable: false,
      },
      {
        id: "admin.emergencystop.manage",
        name: "Organization-wide emergency stop",
        description: "Reads, activates, and lifts the organization-wide emergency stop pausing all proactive Workspace Agent wakes and automatic AIOps remediations.",
        acts: ["read", "enable", "disable"],
        resourceKinds: ["admin.emergencystop"],
        departmentScopable: false,
      },
    ],
    resourceRoles: [
      { resourceKind: "admin.setting", label: "Organization or department setting", roles: [{ role: "viewer", coreRole: "viewer" }, { role: "manager", coreRole: "manager" }] },
      { resourceKind: "admin.setup", label: "First-run setup checklist", roles: [{ role: "viewer", coreRole: "viewer" }, { role: "manager", coreRole: "manager" }] },
      { resourceKind: "admin.brand", label: "Organization branding", roles: [{ role: "viewer", coreRole: "viewer" }, { role: "manager", coreRole: "manager" }] },
      { resourceKind: ADMIN_INTERFACE_RESOURCE, label: "Organization interface pack", roles: [{ role: "viewer", coreRole: "viewer" }, { role: "manager", coreRole: "manager" }] },
      { resourceKind: "admin.audit", label: "Audit log", roles: [{ role: "viewer", coreRole: "viewer" }, { role: "manager", coreRole: "manager" }] },
      { resourceKind: "admin.report", label: "Organization report", roles: [{ role: "viewer", coreRole: "viewer" }] },
      { resourceKind: "admin.alert", label: "Security alert", roles: [{ role: "viewer", coreRole: "viewer" }, { role: "editor", coreRole: "editor" }, { role: "manager", coreRole: "manager" }] },
      { resourceKind: "admin.export", label: "Organization data export", roles: [{ role: "viewer", coreRole: "viewer" }, { role: "manager", coreRole: "manager" }] },
      { resourceKind: "admin.import", label: "Archive import job", roles: [{ role: "viewer", coreRole: "viewer" }, { role: "manager", coreRole: "manager" }] },
      { resourceKind: "admin.retention", label: "Retention rule & legal hold", roles: [{ role: "viewer", coreRole: "viewer" }, { role: "manager", coreRole: "manager" }] },
      { resourceKind: "admin.security.posture", label: "Security posture", roles: [{ role: "viewer", coreRole: "viewer" }, { role: "manager", coreRole: "manager" }] },
      { resourceKind: "admin.storage", label: "Storage quota & usage", roles: [{ role: "viewer", coreRole: "viewer" }, { role: "manager", coreRole: "manager" }] },
      { resourceKind: "admin.indexing", label: "Search indexing control", roles: [{ role: "viewer", coreRole: "viewer" }, { role: "manager", coreRole: "manager" }] },
      { resourceKind: "admin.role", label: "Administrator role", roles: [{ role: "viewer", coreRole: "viewer" }, { role: "manager", coreRole: "manager" }] },
      { resourceKind: "admin.role.assignment", label: "Administrator role assignment", roles: [{ role: "viewer", coreRole: "viewer" }, { role: "manager", coreRole: "manager" }] },
      { resourceKind: "admin.incident", label: "Operational incident", roles: [{ role: "viewer", coreRole: "viewer" }, { role: "editor", coreRole: "editor" }, { role: "manager", coreRole: "manager" }] },
      { resourceKind: "admin.patrol", label: "Operational patrol run", roles: [{ role: "viewer", coreRole: "viewer" }, { role: "manager", coreRole: "manager" }] },
      { resourceKind: "admin.emergencystop", label: "Organization emergency stop", roles: [{ role: "viewer", coreRole: "viewer" }, { role: "manager", coreRole: "manager" }] },
      { resourceKind: "admin.feedback", label: "Product feedback issue", roles: [{ role: "viewer", coreRole: "viewer" }, { role: "editor", coreRole: "editor" }] },
    ],
    events: [departmentSettingChanged, groupSettingChanged, groupExceptionOrderChanged, startPagePolicyChanged, featureSuitesUpdatedEvent, productFeedbackSubmittedEvent, brandChanged, interfaceChanged, appearanceChanged, setupStepChanged, ...Object.values(adminRoleEvents), ...Object.values(dataExportEvents), ...Object.values(exportImportEvents), ...Object.values(securityAlertEvents), ...Object.values(retentionEvents), ...Object.values(storageEvents), ...Object.values(aiopsEvents)],
  },
  start(context, services) {
    // Its runbooks for administrators' agents, beside its code (AGF-018, X9): the registry is the server's, absent in a test that binds none.
    services.find(SERVER_SKILLS)?.add("admin", new URL("../skills/", import.meta.url));
    const region = services.find(REGION_POLICY);
    region?.declareProviders("admin", async () => [{
      id: "admin.audit",
      name: "Audit logs, alerts, retention and data exports store",
      kind: "database",
      region: region.homeRegion?.() ?? "local-primary",
      stores: true,
      processes: false,
      private: true,
    }]);
    const adminPrivileges = services.find(ADMIN_PRIVILEGES);
    const work = workCapabilities({ tasks: services.find(TASKS), audit: services.find(AUDIT_LOG), events: services.find(EVENTS), memberships: services.find(MEMBERSHIPS), adminPrivileges });
    // The organization's brand (U4) and interface pack (U8): settings like any other, validated and broadcast live.
    const brand = brandService({ configuration: services.get(CONFIGURATION), events: services.find(EVENTS), blobs: services.find(BLOB_STORAGE)?.area(BRAND_AREA) });
    brand.serve(context);
    const installedInterfaces = services.find(INSTALLED_INTERFACES) ?? [];
    // The first set-up's steps, as the loaded modules declare them, and each organization's state of each (FR1).
    const setup = setupService({
      repository: services.get(SETUP_REPOSITORY),
      modules: context.modules ?? [],
      extraSteps: installedInterfaces.length >= 2 ? [{ declaration: interfaceSetupStep, module: "admin" }] : [],
      probes: services.find(SETUP_PROBES),
      events: services.find(EVENTS),
      memberships: services.find(MEMBERSHIPS),
      identity: () => services.find(IDENTITY),
    });
    services.provide(SETUP, setup.setup);
    setup.serve(context.app);
    const iface = interfaceService({
      configuration: services.get(CONFIGURATION),
      installed: installedInterfaces,
      events: services.find(EVENTS),
      onChanged: (ctx) => setup.setup.done(ctx, platformSteps.interface),
    });
    // Organization data export (Takeout; BP18, ADP-050): queued on the worker, written to organization storage.
    const configuration = services.get(CONFIGURATION);
    const dataExport = dataExportService({
      repository: services.find(DATA_EXPORT_REPOSITORY),
      exporters: services.find(DATA_EXPORTERS),
      tasks: services.find(TASKS),
      blobs: services.find(BLOB_STORAGE)?.area(DATA_EXPORT_AREA),
      configuration,
      memberships: services.find(MEMBERSHIPS),
      audit: services.find(AUDIT_LOG),
      events: services.find(EVENTS),
      isOn: async (workspace, moduleId) => {
        const off = await configuration.value<string[]>("workspace.servicesOff", { organization: workspace }).catch(() => undefined);
        return !(off ?? []).includes(moduleId);
      },
    });
    dataExport.serve(context);
    // File-based export importers (BP53): dry-run preview + queued background worker execution across Drive, Calendar, Contacts.
    const exportImport = exportImportService({
      repository: services.find(EXPORT_IMPORT_REPOSITORY),
      tasks: services.find(TASKS),
      blobs: services.find(BLOB_STORAGE)?.area(EXPORT_IMPORT_AREA),
      memberships: services.find(MEMBERSHIPS),
      storageQuota: services.find(STORAGE_QUOTA_PORT),
      audit: services.find(AUDIT_LOG),
      events: services.find(EVENTS),
      drivePort: () => services.find(DRIVE_IMPORT_PORT),
      calendarPort: () => services.find(CALENDAR_IMPORT_PORT),
      contactsPort: () => services.find(CONTACTS_IMPORT_PORT),
      now: context.now,
    });
    // Organization reports (trends, app adoption, member/admin activity) and security Alert Center (BP16 + Part S.1).
    const reports = reportCapabilities({ audit: services.find(AUDIT_LOG), memberships: services.find(MEMBERSHIPS), adminPrivileges, minimumGroupSize: () => services.find(MINIMUM_GROUP_SIZE), now: context.now });
    const adminRoles = adminRoleServiceCapabilities({
      privileges: adminPrivileges,
      repository: services.find(ADMIN_ROLE_REPOSITORY),
      memberships: services.find(MEMBERSHIPS),
      events: services.find(EVENTS),
      now: context.now,
    });
    const alerts = securityAlertService({
      repository: services.find(SECURITY_ALERT_REPOSITORY),
      audit: services.find(AUDIT_LOG),
      events: services.find(EVENTS),
      memberships: services.find(MEMBERSHIPS),
      now: context.now,
    });
    const aiops = aiopsService({
      repository: services.find(AIOPS_REPOSITORY),
      adminPrivileges,
      configuration,
      events: services.find(EVENTS),
      notifications: services.find(NOTIFICATIONS),
      memberships: services.find(MEMBERSHIPS),
      monitoring: services.find(MONITORING_HEALTH),
      audit: services.find(AUDIT_LOG),
      capabilities: () => services.find(CAPABILITIES),
      tasks: services.find(TASKS),
      backupStatus: services.find(AIOPS_BACKUP_STATUS_PORT),
      automationHealth: () => services.find(AIOPS_AUTOMATION_HEALTH_PORT),
      modelsHealth: () => services.find(AIOPS_MODELS_HEALTH_PORT),
      models: () => services.find(MODELS),
      testing: Boolean(context.config.testing),
      now: context.now,
    });
    aiops.serve(context.app, context.allow);
    services.provide(AIOPS_SIGNAL_INGESTION_PORT, aiops.signalIngestionPort);
    // Active non-guest members may subscribe to live emergency-stop and interface-pack changes for their organization.
    const adminMemberships = services.find(MEMBERSHIPS);
    const registerOrgMemberLiveResource = (type: string, boundaryPrefix: string) => {
      services.find(AUTHORIZATION)?.register({
        type,
        async resolve(workspace, ids, as) {
          const placements = new Map<string, Placement>();
          if (as.workspace !== workspace || as.role === "guest") return placements;
          if (adminMemberships?.membership) {
            const member = await adminMemberships.membership(workspace, as.actor.id).catch(() => undefined);
            if (!member || member.state !== "active" || member.role === "guest") return placements;
          }
          for (const id of ids) {
            if (id !== workspace) continue;
            placements.set(id, {
              owner: "system",
              parents: [],
              boundary: { id: `${boundaryPrefix}:${workspace}`, role: "viewer" },
            });
          }
          return placements;
        },
      });
    };
    registerOrgMemberLiveResource(ADMIN_EMERGENCY_STOP_RESOURCE, "estop");
    registerOrgMemberLiveResource(ADMIN_INTERFACE_RESOURCE, "interface");
    let dailyPatrolTimer: ReturnType<typeof setInterval> | undefined;
    if (context.config.worker !== "off" && services.find(AIOPS_REPOSITORY)) {
      dailyPatrolTimer = setInterval(() => {
        void aiops.runScheduledPatrol().catch(() => {});
      }, 24 * 60 * 60_000);
      dailyPatrolTimer.unref();
    }
    const labels = services.find(SERVICE_LABELS);
    const monitoring = monitoringCapabilities(services.find(MONITORING_HEALTH));
    const posture = securityPostureCapabilities({
      configuration,
      config: context.config,
      signals: services.find(POSTURE_SIGNALS),
      retention: services.find(RETENTION_PORT),
      now: context.now,
    });
    const startPage = startPageCapabilities({
      configuration,
      memberships: services.find(MEMBERSHIPS),
      adminPrivileges,
      events: services.find(EVENTS),
      capabilities: () => services.find(CAPABILITIES),
      modules: context.modules,
    });
    const featureSuites = featureSuitesCapabilities({
      service: services.find(FEATURE_SUITES),
      events: services.find(EVENTS),
    });
    const productFeedback = productFeedbackCapabilities({
      repository: services.find(PRODUCT_FEEDBACK_REPOSITORY),
      events: services.find(EVENTS),
      memberships: services.find(MEMBERSHIPS),
      adminPrivileges,
      config: context.config,
      now: context.now,
    });
    return {
      capabilities: [...setup.capabilities, ...adminCapabilities(services.get(CONFIGURATION), services.find(LOCALIZATION), services.find(MEMBERSHIPS), services.find(EVENTS), labels, adminPrivileges), ...adminRoles, ...work, ...reports, ...alerts.capabilities, ...aiops.capabilities, ...posture, ...dataExport.capabilities, ...exportImport.capabilities, ...retentionServiceCapabilities(services.find(RETENTION_PORT)), ...storageAdminCapabilities(services.find(STORAGE_QUOTA_PORT)), ...indexingCapabilities(services.find(INDEXING_CONTROLS), labels), ...brand.capabilities, ...iface.capabilities, ...startPage, ...featureSuites, ...productFeedback, ...monitoring,
        ...accessCapabilities({ authorization: () => services.find(AUTHORIZATION), memberships: services.find(MEMBERSHIPS), audit: services.find(AUDIT_LOG), events: services.find(EVENTS), reasons: services.find(ACCESS_REASONS) })],
      close() {
        if (dailyPatrolTimer) {
          clearInterval(dailyPatrolTimer);
          dailyPatrolTimer = undefined;
        }
      },
    };
  },
};
