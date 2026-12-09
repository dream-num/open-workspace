import { administrationLeftOut, type CapabilityDefinition, type JsonSchema } from "@open-workspace/core/capability";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import {
  FEATURE_SUITE_CAPABILITIES,
  FEATURE_SUITE_GROUPS,
  FEATURE_SUITE_IDS,
  featureSuitesUpdatedEvent,
  isFeatureSuiteId,
  type FeatureSuiteId,
} from "@open-workspace/core/feature-suites";
import { grantedAdminPrivilege, isUnrestrictedOrgAdmin } from "@open-workspace/server-core/admin-roles";
import type { Capability } from "@open-workspace/server-core/capabilities";
import type { Events } from "@open-workspace/server-core/events";
import type { FeatureSuitesService } from "@open-workspace/server-core/feature-suites";

/*
 * Admin › Account › Feature suites capabilities (BP93):
 *   - `admin.featureSuites.list` (query, administrative)
 *   - `admin.featureSuites.set`  (command, administrative, emits `admin.featureSuites.updated`)
 */

const suiteIdSchema: JsonSchema = {
  type: "string",
  enum: [...FEATURE_SUITE_IDS],
  description: "Canonical workspace Feature Suite identifier.",
};

const resolvedSuiteSchema: JsonSchema = {
  type: "object",
  required: [
    "id",
    "group",
    "name",
    "summary",
    "includes",
    "defaultEnabled",
    "locked",
    "requires",
    "requiresModel",
    "enabled",
    "effectiveVisible",
    "overridden",
    "dependents",
  ],
  additionalProperties: false,
  properties: {
    id: suiteIdSchema,
    group: { type: "string", enum: [...FEATURE_SUITE_GROUPS], description: "Grouping category in Admin › Account › Feature suites." },
    name: { type: "string", description: "Display name of the Feature Suite." },
    summary: { type: "string", description: "Short description of what the Feature Suite provides." },
    includes: { type: "array", items: { type: "string" }, description: "Summary bullets of capabilities and UI areas governed by this suite." },
    defaultEnabled: { type: "boolean", description: "Whether new workspaces enable this suite by default." },
    locked: { type: "boolean", description: "Whether this suite is required and cannot be turned off." },
    requires: { type: "array", items: suiteIdSchema, description: "Prerequisite Feature Suites required by this suite." },
    requiresModel: { type: "boolean", description: "Whether this suite is automatically hidden when no AI model is configured." },
    enabled: { type: "boolean", description: "Configured ON/OFF state after enforcing locks and dependencies." },
    effectiveVisible: { type: "boolean", description: "Whether this suite is visibly active for members (respecting modelsConfigured)." },
    overridden: { type: "boolean", description: "True when explicitly persisted in workspace_feature_suites." },
    dependents: { type: "array", items: suiteIdSchema, description: "Feature Suites that depend on this suite and turn off when it turns off." },
    updatedBy: { type: "string", description: "Actor ID that last updated this suite override." },
    updatedAt: { type: "number", description: "Epoch milliseconds when this suite override was last updated." },
  },
};

const resolvedSuitesResponseSchema: JsonSchema = {
  type: "object",
  required: ["workspace", "modelsConfigured", "enabledSuites", "suites"],
  additionalProperties: false,
  properties: {
    workspace: { type: "string", description: "Organization workspace ID." },
    modelsConfigured: { type: "boolean", description: "Whether at least one enabled AI model is configured for the workspace." },
    enabledSuites: {
      type: "array",
      items: suiteIdSchema,
      description: "Effective visible Feature Suites active for workspace members.",
    },
    suites: {
      type: "array",
      items: resolvedSuiteSchema,
      description: "All 8 canonical Feature Suites with resolved ON/OFF state, dependencies, and effective visibility.",
    },
    changedSuites: {
      type: "array",
      items: suiteIdSchema,
      description: "Suite IDs whose state changed during a set operation (including cascaded dependencies).",
    },
  },
};

const base = {
  version: 1,
  module: "admin",
  channels: ["http", "cli"] as const,
  leftOut: administrationLeftOut,
  openWorld: false,
  execution: "inline" as const,
  administrative: true,
};

const listDefinition: CapabilityDefinition = {
  ...base,
  id: FEATURE_SUITE_CAPABILITIES.list,
  kind: "query",
  effect: "none",
  idempotent: true,
  requires: { scopes: ["read"] },
  acts: [{ act: "read", resource: "admin.setting" }],
  description: "Lists the 8 canonical workspace Feature Suites with their resolved ON/OFF state, dependency tree, and effective visibility (accounting for whether an AI model is configured).",
  input: {
    type: "object",
    additionalProperties: false,
    properties: {},
  },
  output: resolvedSuitesResponseSchema,
};

const setDefinition: CapabilityDefinition = {
  ...base,
  id: FEATURE_SUITE_CAPABILITIES.set,
  kind: "command",
  effect: "write",
  idempotent: true,
  requires: { scopes: ["write"] },
  acts: [{ act: "change", resource: "workspace.setting" }],
  description: "Enables or disables a workspace Feature Suite for the caller's organization, enforcing dependency integrity (turning off decisions.core cascades off dependent suites; turning on a dependent enables its prerequisite) and emitting admin.featureSuites.updated.",
  input: {
    type: "object",
    required: ["suiteId", "enabled"],
    additionalProperties: false,
    properties: {
      suiteId: suiteIdSchema,
      enabled: { type: "boolean", description: "True to enable the suite, false to disable it." },
    },
  },
  output: resolvedSuitesResponseSchema,
};

function requireOrgAdmin(context: ExecutionContext) {
  if (context.delegation && !context.delegation.administer) {
    throw new WorkspaceError("forbidden", "Delegated tokens without administration permission cannot manage workspace Feature Suites.");
  }
  if (isUnrestrictedOrgAdmin(context)) return;
  const granted = grantedAdminPrivilege(context);
  if (granted?.mode === "organization") return;
  throw new WorkspaceError("forbidden", "Only organization administrators can manage workspace Feature Suites.");
}

export function featureSuitesCapabilities(options: {
  service: FeatureSuitesService | undefined;
  events: Events | undefined;
}): Capability[] {
  const { service, events } = options;

  const availability = () => service
    ? { state: "ready" as const }
    : { state: "unavailable" as const, reason: "Feature suites service is not configured on this server." };

  return [
    {
      definition: listDefinition,
      availability,
      authorizeCaller: requireOrgAdmin,
      async run(_input, context) {
        if (!service) throw new WorkspaceError("unavailable", "Feature suites service is not configured.");
        return service.list(context.workspace);
      },
    },
    {
      definition: setDefinition,
      availability,
      authorizeCaller: requireOrgAdmin,
      async run(input, context) {
        if (!service) throw new WorkspaceError("unavailable", "Feature suites service is not configured.");
        const { suiteId, enabled } = input as { suiteId: string; enabled: boolean };
        if (!isFeatureSuiteId(suiteId)) {
          throw new WorkspaceError("invalid_input", `Unknown feature suite: ${String(suiteId)}.`);
        }
        const updated = await service.set(context.workspace, suiteId as FeatureSuiteId, enabled, context.actor.id);
        await events?.publish(
          context,
          featureSuitesUpdatedEvent.type,
          {
            suiteId,
            enabled,
            changedSuites: updated.changedSuites ?? [suiteId],
            enabledSuites: updated.enabledSuites,
          },
          { subject: suiteId },
        );
        return updated;
      },
    },
  ];
}
