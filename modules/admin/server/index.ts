import { administrationLeftOut, type CapabilityDefinition, type JsonSchema } from "@open-workspace/core/capability";
import { envName, groupSettingIdSchema, translateSettings, type ConfigDefinition, type EffectiveSetting, type ServiceDisplay, type StoredSettingState } from "@open-workspace/core/configuration";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import { localizationSettingKeys } from "@open-workspace/core/localization-settings";
import { administers } from "@open-workspace/core/organization";
import type { Capability } from "@open-workspace/server-core/capabilities";
import { CONFIGURATION, placesOf, type ChangeRequest, type ConfigContext, type ConfigurationService } from "@open-workspace/server-core/config/service";
import { AUDIT_LOG } from "@open-workspace/server-core/audit";
import { EVENTS, type Events } from "@open-workspace/server-core/events";
import { IDENTITY } from "@open-workspace/server-core/identity";
import { MEMBERSHIPS, type Memberships } from "@open-workspace/server-core/memberships";
import { LOCALIZATION, type LocalizationService } from "@open-workspace/server-core/localization";
import { PLATFORM_API, SERVICE_LABELS, type ServerModule } from "@open-workspace/server-core/module";
import { MONITORING_HEALTH } from "@open-workspace/server-core/monitoring";
import { SERVER_SKILLS } from "@open-workspace/server-core/server-skills";
import { TASKS } from "@open-workspace/server-core/tasks";
import { INDEXING_CONTROLS } from "@open-workspace/server-core/knowledge";
import { BLOB_STORAGE } from "@open-workspace/server-core/storage";
import { BRAND_AREA, brandChanged, brandService } from "./brand.ts";
import { indexingCapabilities } from "./indexing.ts";
import { workCapabilities } from "./work.ts";
import { accessCapabilities } from "./access.ts";
import { ACCESS_REASONS } from "@open-workspace/server-core/access-reasons";
import { AUTHORIZATION } from "@open-workspace/server-core/authorization";
import { SETUP, SETUP_PROBES, SETUP_REPOSITORY } from "@open-workspace/server-core/setup";
import { setupStepChanged } from "@open-workspace/core/setup";
import { dataExportEvents } from "@open-workspace/core/data-export";
import { retentionEvents } from "@open-workspace/core/retention";
import { storageEvents } from "@open-workspace/core/storage-quota";
import { securityAlertEvents } from "@open-workspace/core/admin-reports";
import { DATA_EXPORT_AREA, DATA_EXPORT_REPOSITORY, DATA_EXPORTERS } from "@open-workspace/server-core/data-export";
import { RETENTION_PORT } from "@open-workspace/server-core/retention";
import { STORAGE_QUOTA_PORT } from "@open-workspace/server-core/storage-quota";
import { SECURITY_ALERT_REPOSITORY } from "@open-workspace/server-core/security-alerts";
import { setupService } from "./setup.ts";
import { dataExportService, dataExportSettings } from "./data-export.ts";
import { retentionServiceCapabilities } from "./retention.ts";
import { storageAdminCapabilities } from "./storage.ts";
import { reportCapabilities } from "./reports.ts";
import { securityAlertService } from "./alerts.ts";
import { monitoringCapabilities } from "./monitoring.ts";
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
  properties: { key: { type: "string" }, value: anything, set: { type: "boolean" }, source: { type: "string" }, sourceGroups: { type: "array", items: { type: "string" } }, locked: { type: "object" }, pending: { type: "boolean" } },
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
    variable: { type: "string" }, scopes: { type: "array", items: { type: "string" } }, effect: { type: "string" }, narrows: { type: "boolean" },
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
    value: { description: "The organization's new value; left out, the organization's own value is removed and the setting inherits again." },
    lock: { type: ["string", "null"], description: "A reason locks the setting for the places below the organization; null lifts the lock." },
    expectedVersion: { type: "integer", minimum: 0, description: "The version of the organization's own value when it was read: 0 when it had none." },
    groupId: groupSettingIdSchema,
    expectedWorkspace: { type: "string", minLength: 1, maxLength: 128, description: "The organization shown when the setting was read." },
  },
};

const definitions: CapabilityDefinition[] = [{
  ...query, id: "admin.setting.list", kind: "query", effect: "none", idempotent: true,
  acts: [{ act: "read", resource: "admin.setting" }],
  description: "Lists every setting of the deployment's modules with its value in effect and where it comes from. `deployment` shows the values the deployment's environment and file set; `organization` shows them for the caller's organization, with what it keeps of its own and the version to change it against. Group administrators may request scope group and a groupId. Members may request scope user to see their own effective group policies.",
  input: { type: "object", required: ["scope"], additionalProperties: false, properties: { scope: { enum: ["deployment", "organization", "group", "user"] }, groupId: groupSettingIdSchema } },
  output: { type: "array", items: settingSchema },
}, {
  ...query, id: "admin.setting.preview", kind: "query", effect: "none", idempotent: true,
  acts: [{ act: "read", resource: "admin.setting" }],
  description: "Checks a change of an organization or named group setting as admin.setting.change would, and answers with the value that would be in effect, without keeping anything.",
  input: changeInput, output: effectiveSchema,
}, {
  ...query, id: "admin.setting.change", kind: "command", effect: "write", idempotent: false,
  acts: [{ act: "change", resource: "workspace.setting" }],
  description: "Changes the organization's own value of a setting, or a named group's value within its organization's rules, and answers with what the organization now keeps and the value in effect. The change grant covers every setting the caller can administer. Refused when someone saved since `expectedVersion`, when a limit would be loosened, or when the setting is locked or the deployment's alone.",
  input: changeInput, output: { type: "object", required: ["own", "effective"], properties: { own: ownSchema, effective: effectiveSchema } },
}, {
  ...query, id: "admin.setting.history", kind: "query", effect: "none", idempotent: true,
  acts: [{ act: "read", resource: "admin.setting" }],
  description: "The changes of the organization's or named group's own value of a setting, the newest first, with who made each.",
  input: { type: "object", required: ["key"], additionalProperties: false, properties: { key: { type: "string" }, groupId: groupSettingIdSchema } },
  output: { type: "array", items: ownSchema },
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

const groupSettingChanged = {
  type: "admin.group.setting.changed", version: 1, resource: "organization.group",
  description: "A group administrator changed a group setting or its lock.",
  data: { type: "object" as const, required: ["groupId", "key", "version"], additionalProperties: false,
    properties: { groupId: groupSettingIdSchema, key: { type: "string" }, version: { type: "integer" } } },
};

export function adminCapabilities(configuration: ConfigurationService, localization?: LocalizationService, memberships?: Memberships, events?: Events, labels?: Readonly<Record<string, ServiceDisplay>>): Capability[] {
  const organization = (context: ExecutionContext, expectedWorkspace?: string) => {
    allowed(context, "organization");
    if (expectedWorkspace !== undefined && expectedWorkspace !== context.workspace) {
      throw new WorkspaceError("conflict", "The active organization changed. Reload the page before saving settings.");
    }
    return placesOf(context.workspace);
  };
  const request = (input: { value?: unknown; lock?: string | null; expectedVersion: number }, context: ExecutionContext): ChangeRequest =>
    ({ value: input.value, lock: input.lock, expectedVersion: input.expectedVersion, actor: context.actor.id });
  async function authorizeGroup(context: ExecutionContext, id: string, transaction = false) {
    const check = async () => {
      if (!memberships) throw new WorkspaceError("not_configured", "Group administration needs the organization directory.");
      const role = (await memberships.of(context.actor.id)).find((member) => member.id === context.workspace)?.role;
      if (context.scopes.includes("admin") || (administers(context.role) && administers(role))) {
        if (!await memberships.groupExists?.(context.workspace, id)) throw new WorkspaceError("not_found", "This group is unavailable.");
        return;
      }
      if (!role || role === "guest" || !(await memberships.administeredGroups?.(context.workspace, context.actor.id))?.includes(id))
        throw new WorkspaceError("forbidden", "You may administer only your assigned groups.");
    };
    return transaction && memberships?.withTransactionReads ? memberships.withTransactionReads(check) : check();
  }
  type Target = { groupId?: string; expectedWorkspace?: string };
  async function target(input: Target, context: ExecutionContext) {
    if (input.groupId === undefined) return { scope: "organization" as const, at: organization(context, input.expectedWorkspace) };
    if (input.expectedWorkspace && input.expectedWorkspace !== context.workspace) throw new WorkspaceError("conflict", "The active organization changed.");
    await authorizeGroup(context, input.groupId);
    return { scope: "group" as const, at: { organization: context.workspace, group: input.groupId } };
  }
  const settable = (key: string, groupId?: string) => {
    const definition = configuration.definition(key);
    if (!definition) throw new WorkspaceError("not_found", `${key} is not a setting of this server.`);
    if (groupId !== undefined && !definition.scopes.includes("group")) throw new WorkspaceError("forbidden", "This setting is outside group administration.");
    return definition;
  };
  const effective = (key: string, at: ConfigContext) => key === localizationSettingKeys.uiLocale && localization
    ? localization.defaultLanguage(at.organization) : configuration.resolve(key, at);
  type Change = Target & { key: string; value?: unknown; lock?: string | null; expectedVersion: number; expectedWorkspace?: string };
  const run: Record<string, (input: never, context: ExecutionContext) => unknown> = {
    "admin.setting.list": async (input: Target & { scope: "deployment" | "organization" | "group" | "user" }, context: ExecutionContext) => {
      const { scope, groupId } = input;
      if ((scope === "group") !== (groupId !== undefined)) throw new WorkspaceError("invalid_input", "Group scope requires a group ID and only that scope accepts one.");
      if (scope === "deployment") allowed(context, scope);
      if (scope === "user" && (!context.role || context.role === "guest")) throw new WorkspaceError("forbidden", "Only members see their own group policies.");
      const at = scope === "deployment" ? {} : scope === "user" ? placesOf(context.workspace, context.actor.id) : (await target(input, context)).at;
      const shown = configuration.definitions().filter((definition) => scope === "group" || scope === "user"
        ? definition.scopes.includes("group") : context.scopes.includes("admin") || definition.scopes.includes("organization"));
      return Promise.all(shown.map(async (definition) => describe(configuration, definition, await effective(definition.key, at),
        (scope === "organization" || scope === "group") && definition.scopes.includes(scope)
          ? await configuration.stored(definition.key, scope, at) : undefined, labels)));
    },
    "admin.setting.preview": async (input: Change, context: ExecutionContext) => {
      const { scope, at } = await target(input, context);
      settable(input.key, input.groupId);
      return configuration.preview(input.key, scope, at, request(input, context));
    },
    "admin.setting.change": async (input: Change, context: ExecutionContext) => {
      const { scope, at } = await target(input, context);
      settable(input.key, input.groupId);
      const change = request(input, context);
      const groupId = input.groupId;
      if (groupId !== undefined) {
        if (!context.scopes.includes("write")) throw new WorkspaceError("forbidden", "Changing group policy requires write access.");
        change.authorizeWrite = () => authorizeGroup(context, groupId, true);
        change.afterWrite = async ({ version }) => { await events?.publish(context, groupSettingChanged.type,
          { groupId, key: input.key, version }, { subject: groupId }); };
      }
      const own = await configuration.change(input.key, scope, at, change, context);
      return { own, effective: await effective(input.key, at) };
    },
    "admin.setting.history": async (input: Target & { key: string }, context: ExecutionContext) => {
      const { scope, at } = await target(input, context);
      settable(input.key, input.groupId);
      return configuration.history(input.key, scope, at);
    },
  };
  return definitions.map((definition) => ({ definition, run: run[definition.id] as Capability["run"] }));
}

export const admin: ServerModule = {
  manifest: {
    id: "admin", version: "0.1.0", platform: PLATFORM_API, essential: true,
    requires: [CONFIGURATION, SETUP_REPOSITORY],
    provides: [SETUP],
    optional: [{ ...IDENTITY, lookup: "on-use" }, TASKS, AUDIT_LOG, EVENTS, LOCALIZATION, MEMBERSHIPS, INDEXING_CONTROLS, BLOB_STORAGE, AUTHORIZATION, ACCESS_REASONS, SERVER_SKILLS, SETUP_PROBES, DATA_EXPORT_REPOSITORY, DATA_EXPORTERS, SECURITY_ALERT_REPOSITORY, RETENTION_PORT, STORAGE_QUOTA_PORT, SERVICE_LABELS, MONITORING_HEALTH],
    configuration: translateSettings(dataExportSettings, { "zh-CN": settingsZhCN }),
    events: [groupSettingChanged, brandChanged, setupStepChanged, ...Object.values(dataExportEvents), ...Object.values(securityAlertEvents), ...Object.values(retentionEvents), ...Object.values(storageEvents)],
  },
  start(context, services) {
    // Its runbooks for administrators' agents, beside its code (AGF-018, X9): the registry is the server's, absent in a test that binds none.
    services.find(SERVER_SKILLS)?.add("admin", new URL("../skills/", import.meta.url));
    const work = workCapabilities({ tasks: services.find(TASKS), audit: services.find(AUDIT_LOG), events: services.find(EVENTS) });
    // The organization's brand (U4): settings like any other, with its images kept through the workspace's storage.
    const brand = brandService({ configuration: services.get(CONFIGURATION), events: services.find(EVENTS), blobs: services.find(BLOB_STORAGE)?.area(BRAND_AREA) });
    brand.serve(context);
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
    // The first set-up's steps, as the loaded modules declare them, and each organization's state of each (FR1).
    const setup = setupService({ repository: services.get(SETUP_REPOSITORY), modules: context.modules ?? [], probes: services.find(SETUP_PROBES), events: services.find(EVENTS),
      memberships: services.find(MEMBERSHIPS), identity: () => services.find(IDENTITY) });
    services.provide(SETUP, setup.setup);
    setup.serve(context.app);
    // Organization reports (trends, app adoption, member/admin activity) and security Alert Center (BP16).
    const reports = reportCapabilities({ audit: services.find(AUDIT_LOG), memberships: services.find(MEMBERSHIPS), now: context.now });
    const alerts = securityAlertService({
      repository: services.find(SECURITY_ALERT_REPOSITORY),
      audit: services.find(AUDIT_LOG),
      events: services.find(EVENTS),
      memberships: services.find(MEMBERSHIPS),
      now: context.now,
    });
    const labels = services.find(SERVICE_LABELS);
    const monitoring = monitoringCapabilities(services.find(MONITORING_HEALTH));
    return { capabilities: [...setup.capabilities, ...adminCapabilities(services.get(CONFIGURATION), services.find(LOCALIZATION), services.find(MEMBERSHIPS), services.find(EVENTS), labels), ...work, ...reports, ...alerts.capabilities, ...dataExport.capabilities, ...retentionServiceCapabilities(services.find(RETENTION_PORT)), ...storageAdminCapabilities(services.find(STORAGE_QUOTA_PORT)), ...indexingCapabilities(services.find(INDEXING_CONTROLS), labels), ...brand.capabilities, ...monitoring,
      ...accessCapabilities({ authorization: () => services.find(AUTHORIZATION), memberships: services.find(MEMBERSHIPS), audit: services.find(AUDIT_LOG), events: services.find(EVENTS), reasons: services.find(ACCESS_REASONS) })] };
  },
};
