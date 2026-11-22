import { administrationLeftOut, type CapabilityDefinition, type JsonSchema } from "@open-workspace/core/capability";
import { envName, type ConfigDefinition, type ConfigScope, type EffectiveSetting, type StoredSettingState } from "@open-workspace/core/configuration";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import { localizationSettingKeys } from "@open-workspace/core/localization-settings";
import { administers } from "@open-workspace/core/organization";
import type { Capability } from "@open-workspace/server-core/capabilities";
import { CONFIGURATION, placesOf, type ChangeRequest, type ConfigContext, type ConfigurationService } from "@open-workspace/server-core/config/service";
import { AUDIT_LOG } from "@open-workspace/server-core/audit";
import { EVENTS } from "@open-workspace/server-core/events";
import { LOCALIZATION, type LocalizationService } from "@open-workspace/server-core/localization";
import { MEMBERSHIPS, type Memberships } from "@open-workspace/server-core/memberships";
import { PLATFORM_API, type ServerModule } from "@open-workspace/server-core/module";
import { TASKS } from "@open-workspace/server-core/tasks";
import { workCapabilities } from "./work.ts";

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
 *
 * A group's settings (W16, decision 0042) are the ones a module lets groups set: the organization's administrators
 * set them for any of its groups, and a group's own administrators for their group alone, within what the
 * organization leaves open. A person in several groups gets the strictest (the configuration service).
 */

/** A setting as Admin shows it: its definition, the value in effect, and what the organization keeps of its own. */
export interface AdminSetting extends Omit<ConfigDefinition, "default"> {
  module: string;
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
  properties: { key: { type: "string" }, value: anything, set: { type: "boolean" }, source: { type: "string" }, locked: { type: "object" }, pending: { type: "boolean" } },
};
const ownSchema: JsonSchema = {
  type: "object", required: ["version"],
  properties: { value: anything, set: { type: "boolean" }, version: { type: "integer" }, lock: { type: "string" }, changedBy: { type: "string" }, changedAt: { type: "number" } },
};
const settingSchema: JsonSchema = {
  type: "object", required: ["key", "module", "label", "description", "type", "scopes", "effect", "variable", "effective"],
  properties: {
    key: { type: "string" }, module: { type: "string" }, label: { type: "string" }, description: { type: "string" }, type: { type: "string" },
    variable: { type: "string" }, scopes: { type: "array", items: { type: "string" } }, effect: { type: "string" }, narrows: { type: "boolean" },
    options: { type: "array", items: { type: "string" } }, minimum: { type: "number" }, maximum: { type: "number" }, default: anything, version: { type: "integer" },
    effective: effectiveSchema, own: ownSchema,
  },
};
const place = {
  scope: { enum: ["organization", "group"], description: "Whose value: the organization's, the default, or one of its groups'." },
  group: { type: "string", description: "With scope group: the group's id, as organization.group.list gives it." },
} as const;
const changeInput: JsonSchema & { type: "object" } = {
  type: "object", required: ["key", "expectedVersion"], additionalProperties: false,
  properties: {
    key: { type: "string", description: "The setting, such as files.maxUploadMegabytes." },
    value: { description: "The place's new value; left out, the place's own value is removed and the setting inherits again." },
    lock: { type: ["string", "null"], description: "A reason locks the setting for the places below: the groups and people for the organization, the members for a group. null lifts the lock." },
    expectedVersion: { type: "integer", minimum: 0, description: "The version of the place's own value when it was read: 0 when it had none." },
    expectedWorkspace: { type: "string", minLength: 1, maxLength: 128, description: "The organization shown when the setting was read." },
    ...place,
  },
};
const explanationSchema: JsonSchema = {
  type: "object", required: ["key", "source", "layers"],
  properties: {
    ...(effectiveSchema as { properties: Record<string, JsonSchema> }).properties,
    group: { type: "string" },
    layers: {
      type: "array", items: {
        type: "object", required: ["layer", "applied"],
        properties: {
          layer: { type: "string" }, group: { type: "string" }, value: anything, set: { type: "boolean" }, lock: { type: "string" },
          applied: { type: "boolean" }, passed: { enum: ["locked", "looser"] },
        },
      },
    },
  },
};

const definitions: CapabilityDefinition[] = [{
  ...query, id: "admin.setting.list", kind: "query", effect: "none", idempotent: true,
  description: "Lists every setting of the deployment's modules with its value in effect and where it comes from. `deployment` shows the values the deployment's environment and file set; `organization` shows them for the caller's organization, with what it keeps of its own and the version to change it against; `group` shows the settings a group may set, for the group named, with what the group keeps of its own. A group's administrators see their group's.",
  input: { type: "object", required: ["scope"], additionalProperties: false, properties: { scope: { enum: ["deployment", "organization", "group"] }, group: place.group } },
  output: { type: "array", items: settingSchema },
}, {
  ...query, id: "admin.setting.preview", kind: "query", effect: "none", idempotent: true,
  description: "Checks a change of an organization's or a group's setting as admin.setting.change would, and answers with the value that would be in effect, without keeping anything.",
  input: changeInput, output: effectiveSchema,
}, {
  ...query, id: "admin.setting.change", kind: "command", effect: "write", idempotent: false,
  description: "Changes the organization's own value of a setting, or a group's (scope group), or its lock, and answers with what the place now keeps and the value in effect. Refused when someone saved since `expectedVersion`, when a limit would be loosened, when the setting is locked above, or when the setting is the deployment's alone. A group's administrators change their group's alone.",
  input: changeInput, output: { type: "object", required: ["own", "effective"], properties: { own: ownSchema, effective: effectiveSchema } },
}, {
  ...query, id: "admin.setting.history", kind: "query", effect: "none", idempotent: true,
  description: "The changes of the organization's own value of a setting, or of a group's (scope group), the newest first, with who made each.",
  input: { type: "object", required: ["key"], additionalProperties: false, properties: { key: { type: "string" }, ...place } },
  output: { type: "array", items: ownSchema },
}, {
  ...query, id: "admin.setting.explain", kind: "query", effect: "none", idempotent: true,
  description: "Explains a setting's value in effect for a member of the organization (userId), or for a group's members (group), or for the organization: each layer from the deployment down, each of the person's groups apart, what it holds, whether it applied, and why not (below a lock, or looser than a limit above). For the organization's administrators; a group's administrators ask about their group.",
  input: { type: "object", required: ["key"], additionalProperties: false, properties: { key: { type: "string" }, userId: { type: "string", description: "The member, as organization.member.list gives them." }, group: place.group } },
  output: explanationSchema,
}];

function describe(configuration: ConfigurationService, definition: ConfigDefinition, effective: EffectiveSetting, own?: StoredSettingState): AdminSetting {
  const { default: fallback, ...rest } = definition;
  return {
    ...rest, module: definition.key.split(".")[0], variable: envName(definition),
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

export function adminCapabilities(configuration: ConfigurationService, localization?: LocalizationService, memberships?: Memberships): Capability[] {
  const sameOrganization = (context: ExecutionContext, expectedWorkspace?: string) => {
    if (expectedWorkspace !== undefined && expectedWorkspace !== context.workspace) {
      throw new WorkspaceError("conflict", "The active organization changed. Reload the page before saving settings.");
    }
  };
  const organization = (context: ExecutionContext, expectedWorkspace?: string) => {
    allowed(context, "organization");
    sameOrganization(context, expectedWorkspace);
    return placesOf(context.workspace);
  };
  /** A group of the caller's organization they may set: any, for its administrators; their own, for a group's. */
  const group = async (context: ExecutionContext, id: string | undefined, expectedWorkspace?: string): Promise<ConfigContext> => {
    if (!id) throw new WorkspaceError("invalid_input", "A group's settings name the group.");
    sameOrganization(context, expectedWorkspace);
    const organizationWide = context.scopes.includes("admin") || administers(context.role);
    if (!organizationWide && (context.role === "guest" || !(await memberships?.groupsAdministered?.(context.workspace, context.actor.id) ?? []).includes(id))) {
      throw new WorkspaceError("forbidden", "Only the organization's administrators and this group's own change its settings.");
    }
    if (memberships?.hasGroup && !await memberships.hasGroup(context.workspace, id)) throw new WorkspaceError("not_found", "There is no such group in this organization.");
    return { organization: context.workspace, group: id };
  };
  type Placed = { scope?: "organization" | "group"; group?: string; expectedWorkspace?: string };
  const at = async (input: Placed, context: ExecutionContext): Promise<{ scope: ConfigScope; at: ConfigContext }> => input.scope === "group"
    ? { scope: "group", at: await group(context, input.group, input.expectedWorkspace) }
    : { scope: "organization", at: organization(context, input.expectedWorkspace) };
  const request = (input: { value?: unknown; lock?: string | null; expectedVersion: number }, context: ExecutionContext): ChangeRequest =>
    ({ value: input.value, lock: input.lock, expectedVersion: input.expectedVersion, actor: context.actor.id });
  const settable = (key: string) => {
    const definition = configuration.definition(key);
    if (!definition) throw new WorkspaceError("not_found", `${key} is not a setting of this server.`);
    return definition;
  };
  const effective = (key: string, at: ConfigContext) => key === localizationSettingKeys.uiLocale && localization
    ? localization.defaultLanguage(at.organization) : configuration.resolve(key, at);
  type Change = Placed & { key: string; value?: unknown; lock?: string | null; expectedVersion: number };
  const run: Record<string, (input: never, context: ExecutionContext) => unknown> = {
    "admin.setting.list": async ({ scope, group: id }: { scope: "deployment" | "organization" | "group"; group?: string }, context: ExecutionContext) => {
      if (scope === "group") {
        // A group sees the settings modules let groups set, as they are for its members, and what it keeps.
        const place = await group(context, id);
        const shown = configuration.definitions().filter((definition) => definition.scopes.includes("group"));
        return Promise.all(shown.map(async (definition) => describe(configuration, definition,
          await configuration.resolve(definition.key, place), await configuration.stored(definition.key, "group", place))));
      }
      if (scope === "deployment") allowed(context, "deployment");
      const at = scope === "organization" ? organization(context) : {};
      // An organization's administrators see what their organization may set, and nothing of how the deployment
      // is run: in a deployment of several organizations that is not theirs to read.
      const shown = configuration.definitions().filter((definition) => context.scopes.includes("admin") || definition.scopes.includes("organization"));
      return Promise.all(shown.map(async (definition) => describe(configuration, definition,
        await effective(definition.key, at),
        scope === "organization" && definition.scopes.includes("organization") ? await configuration.stored(definition.key, "organization", at) : undefined)));
    },
    "admin.setting.preview": async (input: Change, context: ExecutionContext) => {
      settable(input.key);
      const place = await at(input, context);
      return configuration.preview(input.key, place.scope, place.at, request(input, context));
    },
    "admin.setting.change": async (input: Change, context: ExecutionContext) => {
      settable(input.key);
      const place = await at(input, context);
      const own = await configuration.change(input.key, place.scope, place.at, request(input, context), context);
      return { own, effective: place.scope === "group" ? await configuration.resolve(input.key, place.at) : await effective(input.key, place.at) };
    },
    "admin.setting.history": async (input: Placed & { key: string }, context: ExecutionContext) => {
      settable(input.key);
      const place = await at(input, context);
      return configuration.history(input.key, place.scope, place.at);
    },
    "admin.setting.explain": async ({ key, userId, group: id }: { key: string; userId?: string; group?: string }, context: ExecutionContext) => {
      const definition = settable(key);
      if (definition.type === "secret") throw new WorkspaceError("invalid_input", `${key} is a secret: its value is never explained.`);
      if (id && !userId) return configuration.explain(key, await group(context, id));
      allowed(context, "organization");
      // A member's own groups come from the organization; one who is not a member is not explained.
      if (userId && memberships && !(await memberships.people(context.workspace, [userId])).length) {
        throw new WorkspaceError("not_found", "That person is not a member of this organization.");
      }
      return configuration.explain(key, userId ? placesOf(context.workspace, userId) : placesOf(context.workspace));
    },
  };
  return definitions.map((definition) => ({ definition, run: run[definition.id] as Capability["run"] }));
}

export const admin: ServerModule = {
  manifest: { id: "admin", version: "0.1.0", platform: PLATFORM_API, essential: true, requires: [CONFIGURATION], optional: [TASKS, AUDIT_LOG, EVENTS, LOCALIZATION, MEMBERSHIPS] },
  start(_context, services) {
    const work = workCapabilities({ tasks: services.find(TASKS), audit: services.find(AUDIT_LOG), events: services.find(EVENTS) });
    return { capabilities: [...adminCapabilities(services.get(CONFIGURATION), services.find(LOCALIZATION), services.find(MEMBERSHIPS)), ...work] };
  },
};
