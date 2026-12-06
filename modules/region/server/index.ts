import { randomUUID } from "node:crypto";
import { administrationLeftOut, type CapabilityDefinition, type JsonSchema } from "@open-workspace/core/capability";
import { translateSettings, type ConfigValue } from "@open-workspace/core/configuration";
import { SYSTEM_ACTOR, type ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import type { EventDefinition } from "@open-workspace/core/event";
import { instantSchema, type Instant } from "@open-workspace/core/localization";
import { administers } from "@open-workspace/core/organization";
import { AUDIT_LOG } from "@open-workspace/server-core/audit";
import type { Capability } from "@open-workspace/server-core/capabilities";
import { CONFIGURATION, type ConfigurationService } from "@open-workspace/server-core/config/service";
import type { ServerConfigDefinition } from "@open-workspace/server-core/config/values";
import { EVENTS, type Events } from "@open-workspace/server-core/events";
import { PLATFORM_API, type ServerModule } from "@open-workspace/server-core/module";
import { MEMBERSHIPS, type Memberships } from "@open-workspace/server-core/memberships";
import { SERVER_SKILLS } from "@open-workspace/server-core/server-skills";
import { REGION_POLICY, residencyActions, type ResidencyAction } from "@open-workspace/server-core/region";
import { TASKS } from "@open-workspace/server-core/tasks";
import { TIME } from "@open-workspace/server-core/time";
import { createComplianceReporter, resolveDepartmentRegionViews, type ComplianceReport, type DepartmentRegionView } from "./compliance.ts";
import { assignmentChanged, createMoves, migrationChanged, oldCopiesKey, type Moves } from "./moves.ts";
import { createOperations } from "./operations.ts";
import { createResidency, HOST_ENTRY, policyKeys, REGION_ID, RESIDENCY_CHECK, type Residency } from "./policy.ts";
import { migrationEnded, migrationStates, REGION_REPOSITORY, type MigrationRecord, type RegionRecord, type RegionRepository } from "./repository.ts";
import { REGION_TRANSPORT } from "./transport.ts";
import settingsZhCN from "./settings.zh-CN.ts";

/*
 * Region on the server (G9). It keeps four things apart from everything a person sets for themselves:
 *
 * - The regions (GLB-055). This deployment is one, named by WORKSPACE_REGION_ID and `local-primary` without it,
 *   which is all a deployment on one machine needs. A deployment administrator registers the others, each under a
 *   stable id with where it is and what it can keep and compute.
 * - An organization's region. It changes only when a move has completed, never with a language, a format region or
 *   a time zone, and never by writing another id into a field (GLB-058).
 * - The residency policy (GLB-056): where data may be stored, processed and sent besides the organization's own
 *   region, as three settings that only narrow from the deployment to the organization.
 * - The check (GLB-057, policy.ts), which other modules ask through the `REGION_POLICY` port before they handle
 *   protected data, and which this module asks before a move.
 *
 * A policy is a technical limit. It does not claim that any law is met.
 */

export const HOME_REGION = "local-primary";
/** This deployment's own region as it is when nobody registered it: it keeps and computes what a workspace needs. */
export const implicitRegion = (id: string): RegionRecord => ({
  id, name: id, storage: ["database", "objects"], processing: ["api", "worker"], version: 0, registeredAt: 0, changedAt: 0, changedBy: { id: SYSTEM_ACTOR.id, name: SYSTEM_ACTOR.name },
});
const regionId = (value: ConfigValue) => {
  const id = String(value).trim().toLowerCase();
  if (!REGION_ID.test(id)) throw new WorkspaceError("invalid_input", `A region's id is lower-case letters, digits and hyphens, such as eu-central; "${String(value)}" is not.`);
  return id;
};
const regionList = (hosts: boolean) => (value: ConfigValue) => (value as string[]).map((entry) => {
  const item = entry.trim().toLowerCase();
  if (REGION_ID.test(item) || (hosts && HOST_ENTRY.test(item))) return item;
  throw new WorkspaceError("invalid_input", hosts
    ? `"${entry}" is neither a region's id, such as eu-central, nor a host, such as api.example.com or *.example.com.`
    : `"${entry}" is not a region's id: lower-case letters, digits and hyphens, such as eu-central.`);
});

const limit = { version: 1, type: "list", scopes: ["organization"], narrows: true, effect: "live" } satisfies Partial<ServerConfigDefinition>;
export const regionSettings: ServerConfigDefinition[] = [{
  key: "region.id", version: 1, type: "string", scopes: [], effect: "restart", default: HOME_REGION, normalize: regionId,
  label: "This deployment's region", description: "The id of the region this deployment runs in, as its operator registered it. A deployment on one machine is local-primary.",
}, {
  ...limit, key: policyKeys.store, normalize: regionList(false), label: "Regions data may be stored in",
  description: "Besides the organization's own region, the regions its data may be kept in: backups, indexes, logs and copies included. Not set, nothing limits it. To allow no other region, name the organization's own.",
}, {
  ...limit, key: policyKeys.process, normalize: regionList(false), label: "Regions data may be processed in",
  description: "Besides the organization's own region, the regions its data may be computed on in: models, speech, recording and export included. Not set, nothing limits it.",
}, {
  ...limit, key: policyKeys.send, normalize: regionList(true), label: "Where data may be sent",
  description: "The outside destinations the organization's data may be sent to: regions by their id, and hosts such as api.example.com or *.example.com. Not set, nothing limits it.",
}, {
  // The nearest published figure: Google Drive keeps what was deleted for 30 days before it is removed for good.
  key: oldCopiesKey, version: 1, type: "integer", scopes: ["organization"], narrows: true, effect: "jobBoundary", default: 30, minimum: 0, maximum: 365,
  label: "Days old copies are kept after a move", description: "How long the copies left in the region an organization moved away from are kept before they are removed.",
}];

/* ---- What the capabilities answer with. ---- */

export interface RegionView { id: string; name: string; place?: string; storage: string[]; processing: string[]; home: boolean; registered: boolean; version: number; organizations: number }
export interface MigrationView extends Omit<MigrationRecord, "workspace" | "requestedAt" | "authorizedAt" | "switchedAt" | "endedAt" | "recoveryPoint" | "oldCopies" | "history" | "assignmentVersion"> {
  /** Whether nothing blocks it. */
  ready: boolean;
  requestedAt: Instant;
  authorizedAt?: Instant;
  switchedAt?: Instant;
  endedAt?: Instant;
  recoveryPoint?: { id: string; at: Instant };
  oldCopies?: { state: "kept" | "removed"; until: Instant; removedAt?: Instant };
  history: { at: Instant; state: string; by?: { id: string; name: string }; note?: string }[];
}

const instant = (ms: number): Instant => new Date(ms).toISOString();
const regionIdSchema = { type: "string", minLength: 1, maxLength: 63, pattern: "^[A-Za-z0-9][A-Za-z0-9-]*$", description: "A region's id, such as eu-central." };
const abilities = (what: string): JsonSchema => ({ type: "array", maxItems: 20, items: { type: "string", pattern: "^[a-z][a-z0-9-]*$", maxLength: 40 }, description: what });
const personSchema = { type: "object", required: ["id", "name"], properties: { id: { type: "string" }, name: { type: "string" } } };
const regionSchema: JsonSchema = {
  type: "object", additionalProperties: false, required: ["id", "name", "storage", "processing", "home", "registered", "version", "organizations"],
  properties: {
    id: regionIdSchema, name: { type: "string" }, place: { type: "string", description: "Where it physically is, in the operator's words." },
    storage: abilities("What it can keep: database, objects, search, backups, logs."), processing: abilities("What it can compute: api, worker, models, speech, recording, export."),
    home: { type: "boolean", description: "Whether it is the region this deployment runs in." },
    registered: { type: "boolean", description: "Whether an operator registered it. This deployment's own region exists without." },
    version: { type: "integer", description: "The version to change it against; 0 for a region nobody registered yet." },
    organizations: { type: "integer", description: "How many organizations of this deployment belong to it." },
  },
};
const lineSchema: JsonSchema = {
  type: "object", additionalProperties: false, required: ["limited", "permitted", "source"],
  properties: {
    limited: { type: "boolean", description: "Whether anything limits it. Not limited, any region or destination passes." },
    permitted: { type: "array", items: { type: "string" }, description: "What is allowed besides the organization's own region." },
    source: { type: "string", description: "Where the value in effect comes from: default, file, environment or organization." },
  },
};
const findingSchema: JsonSchema = {
  type: "object", required: ["check", "state", "message"],
  properties: { check: { type: "string", description: "What was checked: source, target, policy, tasks, providers, transport, or what the transport names." }, state: { type: "string", enum: ["passed", "warning", "blocked"] }, message: { type: "string" } },
};
const migrationSchema: JsonSchema = {
  type: "object", required: ["id", "source", "target", "state", "version", "ready", "findings", "inventory", "oldCopiesDays", "requestedAt", "requestedBy", "history"],
  properties: {
    id: { type: "string" }, source: regionIdSchema, target: regionIdSchema, state: { type: "string", enum: [...migrationStates] },
    version: { type: "integer", description: "The version to start it against, so that what starts is the plan that was read." },
    ready: { type: "boolean", description: "Whether nothing blocks it." }, findings: { type: "array", items: findingSchema },
    inventory: { type: "array", description: "What would be moved, by kind.", items: { type: "object", required: ["kind", "items"], properties: { kind: { type: "string" }, items: { type: "integer" } } } },
    oldCopiesDays: { type: "integer", description: "How long the old copies are kept at the source after the switch." }, note: { type: "string" },
    requestedAt: instantSchema, requestedBy: personSchema, authorizedAt: instantSchema, authorizedBy: personSchema,
    task: { type: "string", description: "The task that carries it out, to follow with workspace.task.get." },
    copied: { type: "object", additionalProperties: { type: "integer" }, description: "How much was copied so far, by kind." },
    recoveryPoint: { type: "object", required: ["id", "at"], description: "What the source was at when writing stopped.", properties: { id: { type: "string" }, at: instantSchema } },
    switchedAt: instantSchema, endedAt: instantSchema,
    oldCopies: { type: "object", required: ["state"], properties: { state: { type: "string", enum: ["kept", "removed"] }, until: instantSchema, removedAt: instantSchema } },
    error: { type: "object", required: ["code", "message"], properties: { code: { type: "string" }, message: { type: "string" } } },
    history: { type: "array", description: "Every state it passed, in order.", items: { type: "object", required: ["at", "state"], properties: { at: instantSchema, state: { type: "string" }, by: personSchema, note: { type: "string" } } } },
  },
};
const decisionSchema: JsonSchema = {
  type: "object", additionalProperties: false, required: ["allowed", "action", "organizationRegion", "limited"],
  properties: {
    allowed: { type: "boolean" }, action: { type: "string", enum: [...residencyActions] }, organizationRegion: { type: "string", description: "The region the organization belongs to." },
    region: { type: "string", description: "The region asked about." }, destination: { type: "string", description: "The host asked about." },
    limited: { type: "boolean", description: "Whether a residency policy limits this action for the organization at all." },
    permitted: { type: "array", items: { type: "string" }, description: "What the policy allows besides the organization's own region, when it limits." },
    code: { type: "string", enum: ["forbidden", "unavailable"], description: "When not allowed: forbidden by the policy, or unavailable for now, as during a move's cut-over." },
    reason: { type: "string", description: "When not allowed: why, in words." },
  },
};
const checkSchema: JsonSchema = {
  type: "object", required: ["id", "state", "affects", "message"],
  properties: {
    id: { type: "string" }, state: { type: "string", enum: ["ok", "degraded", "failed"] },
    affects: { type: "string", enum: ["display", "business"], description: "display: only how something is shown. business: work stops rather than go on unchecked." }, message: { type: "string" },
  },
};

const base = { version: 1, module: "region", execution: "inline", openWorld: false } as const;
const query = { ...base, kind: "query", effect: "none", idempotent: true, requires: { scopes: ["read"] }, channels: ["http", "mcp", "cli", "automation"] } as const;
const administration = { ...base, channels: ["http", "cli"], leftOut: administrationLeftOut, administrative: true } as const;
const nothing = { type: "object", additionalProperties: false, properties: {} } as const;

export const regionOperations = {
  listRegions: {
    ...query, id: "region.region.list", acts: [{ act: "read", resource: "region.region" }],
    description: "Lists the regions of this deployment: the one it runs in and those its operator registered, each with its id, where it is, what it can keep and compute, and how many organizations belong to it.",
    input: nothing,
    output: { type: "object", additionalProperties: false, required: ["home", "regions"], properties: { home: { ...regionIdSchema, description: "The region this deployment runs in." }, regions: { type: "array", items: regionSchema } } },
  },
  getAssignment: {
    ...query, id: "region.assignment.get", acts: [{ act: "read", resource: "region.assignment" }],
    description: "Says which region the caller's organization belongs to and since when, the residency policy in effect for storing, processing and sending its data, and whether a move to another region is planned or under way. Changing a language or a time zone never changes any of it.",
    input: nothing,
    output: {
      type: "object", additionalProperties: false, required: ["workspace", "region", "version", "policy", "unknown"],
      properties: {
        workspace: { type: "string" }, region: regionSchema, since: { ...instantSchema, description: "When a move brought it there. Absent: it has always been in this deployment's region." },
        version: { type: "integer", description: "Raised by each completed move; 0 before the first." },
        policy: { type: "object", additionalProperties: false, required: ["store", "process", "send"], properties: { store: lineSchema, process: lineSchema, send: lineSchema } },
        unknown: { type: "array", items: { type: "string" }, description: "Regions the policy names that nobody registered: they match nothing until an operator registers them." },
        migration: { type: "object", required: ["id", "state", "target"], description: "The move that has not ended, if any.", properties: { id: { type: "string" }, state: { type: "string" }, target: { type: "string" } } },
      },
    },
  },
  checkResidency: {
    ...query, id: RESIDENCY_CHECK, acts: [{ act: "read", resource: "region.assignment" }],
    description: "Asks whether the organization's residency policy would allow its data to be stored or processed in a region, or sent to a region or a host, without doing anything. It answers allowed or not, with the reason and what the policy allows instead. The same check stops the real operation before it runs.",
    input: {
      type: "object", additionalProperties: false, required: ["action"],
      properties: {
        action: { type: "string", enum: [...residencyActions], description: "store: keep it there. process: compute on it there. send: hand it to an outside destination." },
        region: { ...regionIdSchema, description: "The region asked about. Left out for store and process: this deployment itself." },
        destination: { type: "string", maxLength: 255, description: "For send: the host the data would go to, such as api.example.com." },
        departmentId: { type: "string", minLength: 1, maxLength: 120, description: "Optional department/OU id to evaluate department-level data region inheritance." },
      },
    },
    output: decisionSchema,
  },
  complianceReport: {
    ...query, id: "region.compliance.report", acts: [{ act: "read", resource: "region.assignment" }],
    description: "Produces an organization-wide at-rest data region compliance summary across all Phase 1 services (Drive, Office, Mail, Calendar, Chat, Meet, Groups, Audit, Copilot and Sites) and department/OU data region assignments.",
    input: nothing,
    output: {
      type: "object", required: ["workspace", "generatedAt", "organizationRegion", "policy", "summary", "services", "departments"],
      properties: {
        workspace: { type: "string" },
        generatedAt: instantSchema,
        organizationRegion: {
          type: "object", required: ["id", "name", "home"],
          properties: { id: regionIdSchema, name: { type: "string" }, place: { type: "string" }, home: { type: "boolean" } },
        },
        policy: { type: "object", required: ["store", "process", "send"], properties: { store: lineSchema, process: lineSchema, send: lineSchema } },
        summary: {
          type: "object", required: ["totalServices", "coveredServices", "compliantServices", "nonCompliantServices", "departmentOverrides", "status"],
          properties: {
            totalServices: { type: "integer" }, coveredServices: { type: "integer" }, compliantServices: { type: "integer" },
            nonCompliantServices: { type: "integer" }, departmentOverrides: { type: "integer" },
            status: { enum: ["compliant", "attention_needed", "non_compliant"] },
          },
        },
        services: {
          type: "array",
          items: {
            type: "object", required: ["service", "label", "covered", "status", "providers"],
            properties: {
              service: { type: "string" }, label: { type: "string" }, covered: { type: "boolean" },
              status: { enum: ["compliant", "non_compliant", "not_installed"] },
              providers: { type: "array", items: { type: "object" } },
            },
          },
        },
        departments: {
          type: "array",
          items: {
            type: "object", required: ["departmentId", "name", "displayPath", "parentId", "assignedRegionId", "effectiveRegionId", "inherited", "compliant"],
            properties: {
              departmentId: { type: "string" }, name: { type: "string" }, displayPath: { type: "string" }, parentId: { type: ["string", "null"] },
              assignedRegionId: { type: ["string", "null"] }, effectiveRegionId: { type: "string" }, inherited: { type: "boolean" },
              compliant: { type: "boolean" }, assignedAt: instantSchema, note: { type: "string" },
            },
          },
        },
      },
    },
  },
  listDepartmentRegions: {
    ...query, id: "region.department.list", acts: [{ act: "read", resource: "region.assignment" }],
    description: "Lists every active department/OU in the organization with its direct or inherited at-rest data region assignment and policy compliance state.",
    input: nothing,
    output: {
      type: "object", required: ["organizationRegion", "departments"],
      properties: {
        organizationRegion: regionIdSchema,
        departments: {
          type: "array",
          items: {
            type: "object", required: ["departmentId", "name", "displayPath", "parentId", "assignedRegionId", "effectiveRegionId", "inherited", "compliant"],
            properties: {
              departmentId: { type: "string" }, name: { type: "string" }, displayPath: { type: "string" }, parentId: { type: ["string", "null"] },
              assignedRegionId: { type: ["string", "null"] }, effectiveRegionId: { type: "string" }, inherited: { type: "boolean" },
              compliant: { type: "boolean" }, assignedAt: instantSchema, note: { type: "string" },
            },
          },
        },
      },
    },
  },
  setDepartmentRegion: {
    ...administration, id: "region.department.set", kind: "command", effect: "write", idempotent: true, requires: { scopes: ["write"] },
    acts: [{ act: "set_policy", resource: "region.assignment" }],
    description: "Assigns a registered at-rest data region override to a specific department/OU inside the organization, inherited by its sub-departments unless overridden. Verified against storage capabilities and residency policy. For organization administrators.",
    input: {
      type: "object", additionalProperties: false, required: ["departmentId", "region"],
      properties: {
        departmentId: { type: "string", minLength: 1, maxLength: 120, description: "Active department id inside the caller's organization." },
        region: regionIdSchema,
        note: { type: "string", maxLength: 500, description: "Optional justification note for audit and compliance review." },
      },
    },
    output: {
      type: "object", required: ["departmentId", "region", "assignedAt"],
      properties: { departmentId: { type: "string" }, region: regionIdSchema, assignedAt: instantSchema, note: { type: "string" } },
    },
  },
  clearDepartmentRegion: {
    ...administration, id: "region.department.clear", kind: "command", effect: "write", idempotent: true, requires: { scopes: ["write"] },
    acts: [{ act: "set_policy", resource: "region.assignment" }],
    description: "Clears a department/OU's direct data region override so it inherits the region from its parent department or organization. For organization administrators.",
    input: {
      type: "object", additionalProperties: false, required: ["departmentId"],
      properties: { departmentId: { type: "string", minLength: 1, maxLength: 120, description: "Department id whose override is cleared." } },
    },
    output: {
      type: "object", required: ["departmentId", "cleared"],
      properties: { departmentId: { type: "string" }, cleared: { type: "boolean" } },
    },
  },
  registerRegion: {
    ...administration, id: "region.region.register", kind: "command", effect: "write", idempotent: false, requires: { scopes: ["write"] },
    acts: [{ act: "edit", resource: "region.region" }],
    description: "Registers a region of the deployment, or changes one: its name, where it physically is, and what it can keep and compute. Give expectedVersion 0 for a new region, else the version it was read at. For the deployment's administrators. Registering a region moves nothing.",
    input: {
      type: "object", additionalProperties: false, required: ["id", "name", "expectedVersion"],
      properties: {
        id: regionIdSchema, name: { type: "string", minLength: 1, maxLength: 120 }, place: { type: "string", maxLength: 200, description: "Where it physically is: a city, a country, a data center." },
        storage: abilities("What it can keep. An organization can live only where database and objects are kept. Left out: database and objects."),
        processing: abilities("What it can compute. Left out: api and worker."), expectedVersion: { type: "integer", minimum: 0 },
      },
    },
    output: regionSchema,
  },
  removeRegion: {
    ...administration, id: "region.region.remove", kind: "command", effect: "destructive", idempotent: false, requires: { scopes: ["write"] },
    acts: [{ act: "delete", resource: "region.region" }],
    description: "Removes a registered region from the deployment's list. Refused for the region the deployment runs in, for one an organization belongs to, and for one a move starts from or goes to. For the deployment's administrators. No data is touched.",
    input: { type: "object", additionalProperties: false, required: ["id", "expectedVersion"], properties: { id: regionIdSchema, expectedVersion: { type: "integer", minimum: 1 } } },
    output: { type: "object", additionalProperties: false, required: ["id", "removed"], properties: { id: regionIdSchema, removed: { type: "boolean" } } },
  },
  planMigration: {
    ...administration, id: "region.migration.plan", kind: "command", effect: "write", idempotent: false, requires: { scopes: ["write"] },
    acts: [{ act: "create", resource: "region.migration", undo: "region.migration.cancel" }],
    description: "Plans moving the caller's organization to another region, without moving anything: checks the source, the target, the residency policy, the tasks in progress, the providers and what carries the data, and keeps the plan with what it found to be reviewed. Refused outright where the policy forbids keeping the data in the target. For the organization's administrators.",
    input: { type: "object", additionalProperties: false, required: ["target"], properties: { target: regionIdSchema, note: { type: "string", maxLength: 500, description: "Why, for whoever reviews the plan." } } },
    output: migrationSchema,
  },
  getMigration: {
    ...administration, id: "region.migration.get", kind: "query", effect: "none", idempotent: true, requires: { scopes: ["read"] },
    acts: [{ act: "read", resource: "region.migration" }],
    description: "Reads one move of the organization: between which regions, where it stands, what its checks found, what was copied, its recovery point, what became of the old copies and every state it passed. For the organization's administrators.",
    input: { type: "object", additionalProperties: false, required: ["id"], properties: { id: { type: "string" } } },
    output: migrationSchema,
  },
  listMigrations: {
    ...administration, id: "region.migration.list", kind: "query", effect: "none", idempotent: true, requires: { scopes: ["read"] },
    acts: [{ act: "read", resource: "region.migration" }],
    description: "Lists the organization's moves between regions, newest first, each with where it stands and what its checks found. For the organization's administrators.",
    input: { type: "object", additionalProperties: false, properties: { limit: { type: "integer", minimum: 1, maximum: 100 } } },
    output: { type: "array", items: migrationSchema },
  },
  executeMigration: {
    ...administration, id: "region.migration.execute", kind: "command", effect: "write", idempotent: false, requires: { scopes: ["write"] },
    acts: [{ act: "run_once", resource: "region.migration" }],
    description: "Starts a planned move at the version that was reviewed. It answers at once with the move queued and its task; the copy, the cut-over, the switch and the old copies follow in the worker, and region.migration.get says where it stands. Refused while a check blocks the plan. For the deployment's administrators.",
    input: { type: "object", additionalProperties: false, required: ["id", "expectedVersion"], properties: { id: { type: "string" }, expectedVersion: { type: "integer", minimum: 1, description: "The plan's version as it was read." } } },
    output: migrationSchema,
  },
  cancelMigration: {
    ...administration, id: "region.migration.cancel", kind: "command", effect: "write", idempotent: false, requires: { scopes: ["write"] },
    acts: [{ act: "cancel", resource: "region.migration" }],
    description: "Cancels a move that is planned, queued or copying: the organization stays where it is and what was copied is removed. Refused during the switch, which ends by itself, and for a move that has ended. For the organization's administrators.",
    input: { type: "object", additionalProperties: false, required: ["id"], properties: { id: { type: "string" } } },
    output: migrationSchema,
  },
  getOperations: {
    ...administration, id: "region.operations.get", kind: "query", effect: "none", idempotent: true, requires: { scopes: ["read"] },
    acts: [{ act: "read", resource: "workspace.deployment" }],
    description: "Reports what this server runs on and what it cannot do: the versions of Node.js, ICU, Unicode and the time zone database, which interface languages have texts and formats, the fonts it manages, where each declared provider keeps and computes data, settings waiting for a restart, and for each check whether a shortcoming only changes what is shown or stops work. For the deployment's administrators.",
    input: nothing,
    output: {
      type: "object", required: ["region", "runtime", "timeZones", "languages", "fonts", "providers", "pending", "checks"],
      properties: {
        region: { type: "object", required: ["id", "registered", "moves"], properties: { id: regionIdSchema, registered: { type: "boolean" }, moves: { type: "boolean", description: "Whether something carries data to another region here." } } },
        runtime: {
          type: "object", required: ["node", "tzdb", "fullIcu"],
          properties: { node: { type: "string" }, icu: { type: "string" }, unicode: { type: "string" }, cldr: { type: "string" }, tzdb: { type: "string" }, fullIcu: { type: "boolean" } },
        },
        timeZones: {
          type: "object", required: ["tzdb", "zones", "failed", "ok", "authoritative"],
          properties: { tzdb: { type: "string" }, zones: { type: "integer" }, failed: { type: "array", items: { type: "string" } }, ok: { type: "boolean" }, authoritative: { type: "boolean" } },
        },
        languages: {
          type: "array", items: {
            type: "object", required: ["tag", "name", "texts", "formats"],
            properties: { tag: { type: "string" }, name: { type: "string" }, texts: { type: "string", description: "complete, or fallback when it has no texts of its own yet." }, formats: { type: "boolean", description: "Whether the runtime formats it itself." } },
          },
        },
        fonts: { type: "object", required: ["managed", "families"], properties: { managed: { type: "boolean" }, families: { type: "array", items: { type: "string" } } } },
        providers: {
          type: "array", items: {
            type: "object", required: ["module", "id", "name", "kind", "stores", "processes", "private", "allowed"],
            properties: {
              module: { type: "string" }, id: { type: "string" }, name: { type: "string" }, kind: { type: "string" }, region: { type: "string" }, stores: { type: "boolean" }, processes: { type: "boolean" },
              private: { type: "boolean" }, allowed: { type: "boolean", description: "Whether the caller's organization's residency policy allows it." },
            },
          },
        },
        pending: {
          type: "array", description: "Settings changed and waiting for the server to start again.",
          items: {
            type: "object", required: ["key", "label"],
            properties: {
              key: { type: "string" }, label: { type: "string" },
              translations: {
                type: "object",
                additionalProperties: {
                  type: "object",
                  properties: {
                    label: { type: "string" }, description: { type: "string" },
                    options: { type: "object", additionalProperties: { type: "string" } },
                  },
                },
              },
            },
          },
        },
        checks: { type: "array", items: checkSchema },
      },
    },
  },
} satisfies Record<string, CapabilityDefinition>;

export const policyChanged = {
  type: "region.policy.changed", version: 1,
  description: "The organization's residency policy changed: where its data may be stored, processed or sent. What runs next is checked against the new policy.",
  data: {
    type: "object", additionalProperties: false, required: ["scope", "settings"],
    properties: { scope: { type: "string", description: "Whose setting changed: organization." }, settings: { type: "array", items: { type: "string" }, description: "The keys that changed." } },
  },
} satisfies EventDefinition;
export const regionRegistered = {
  type: "region.region.registered", version: 1, resource: "region.region",
  description: "A deployment administrator registered a region or changed one. No data moved.",
  data: { type: "object", additionalProperties: false, required: ["id", "version"], properties: { id: { type: "string" }, version: { type: "integer" } } },
} satisfies EventDefinition;
export const regionRemoved = {
  type: "region.region.removed", version: 1, resource: "region.region",
  description: "A deployment administrator removed a region no organization belonged to from the deployment's list.",
  data: { type: "object", additionalProperties: false, required: ["id"], properties: { id: { type: "string" } } },
} satisfies EventDefinition;
export const departmentRegionChanged = {
  type: "region.department.changed", version: 1, resource: "region.assignment",
  description: "An administrator assigned or cleared a department/OU data region override inside the organization.",
  data: {
    type: "object", additionalProperties: false, required: ["departmentId", "region"],
    properties: {
      departmentId: { type: "string", description: "The department id whose region override changed." },
      region: { type: ["string", "null"], description: "The assigned region id, or null when cleared to inherit." },
    },
  },
} satisfies EventDefinition;
export const regionEvents = [policyChanged, regionRegistered, regionRemoved, assignmentChanged, migrationChanged, departmentRegionChanged];

/** A move as it is shown: its times as instants, and whether anything blocks it. */
export function shownMigration(move: MigrationRecord): MigrationView {
  const { workspace: _workspace, assignmentVersion: _assignmentVersion, requestedAt, authorizedAt, switchedAt, endedAt, recoveryPoint, oldCopies, history, ...rest } = move;
  return {
    ...rest, ready: !move.findings.some((finding) => finding.state === "blocked"), requestedAt: instant(requestedAt),
    ...(authorizedAt !== undefined ? { authorizedAt: instant(authorizedAt) } : {}), ...(switchedAt !== undefined ? { switchedAt: instant(switchedAt) } : {}),
    ...(endedAt !== undefined ? { endedAt: instant(endedAt) } : {}), ...(recoveryPoint ? { recoveryPoint: { id: recoveryPoint.id, at: instant(recoveryPoint.at) } } : {}),
    ...(oldCopies ? { oldCopies: { state: oldCopies.state, until: instant(oldCopies.until), ...(oldCopies.removedAt !== undefined ? { removedAt: instant(oldCopies.removedAt) } : {}) } } : {}),
    history: history.map((entry) => ({ ...entry, at: instant(entry.at) })),
  };
}

export function regionCapabilities(options: {
  repository: RegionRepository; events: Events; residency: Residency; moves: Moves; home: string;
  operations(workspace: string): Promise<unknown>;
  compliance?(workspace: string): Promise<ComplianceReport>;
  memberships?: () => Memberships | undefined;
  now?(): number;
}): Capability[] {
  const { repository, events, residency, moves, home, memberships } = options;
  const now = options.now ?? Date.now;
  const capability = <Input,>(definition: CapabilityDefinition, run: (input: Input, context: ExecutionContext) => unknown): Capability => ({ definition, run: run as Capability["run"] });
  const deployment = (context: ExecutionContext, what: string) => {
    if (!context.scopes.includes("admin")) throw new WorkspaceError("forbidden", `Only the deployment's administrators ${what}.`);
  };
  const organization = (context: ExecutionContext, what: string) => {
    if (!administers(context.role) && !context.scopes.includes("admin")) throw new WorkspaceError("forbidden", `Only the organization's administrators ${what}.`);
  };
  const implicit = () => implicitRegion(home);
  async function shown(region: RegionRecord, registered = region.version > 0): Promise<RegionView> {
    const { registeredAt: _registeredAt, changedAt: _changedAt, changedBy: _changedBy, ...rest } = region;
    return { ...rest, home: region.id === home, registered, organizations: await repository.assigned(region.id) };
  }
  const described = async (id: string) => await repository.region(id) ?? (id === home ? implicit() : undefined);

  const ops = regionOperations;
  return [
    capability<Record<string, never>>(ops.listRegions, async () => {
      const registered = await repository.regions();
      const all = registered.some((region) => region.id === home) ? registered : [implicit(), ...registered];
      return { home, regions: await Promise.all(all.map((region) => shown(region))) };
    }),
    capability<Record<string, never>>(ops.getAssignment, async (_input, context) => {
      const assignment = await repository.assignment(context.workspace);
      const id = assignment?.region ?? home;
      // A region that is assigned and no longer registered is shown as it is: unknown here, which the check refuses.
      const region = await described(id) ?? { ...implicit(), id, name: id, storage: [], processing: [] };
      const policy = await residency.policyOf(context.workspace);
      const known = new Set([home, ...(await repository.regions()).map((entry) => entry.id)]);
      const named = [...policy.store.permitted, ...policy.process.permitted, ...policy.send.permitted.filter((entry) => !entry.includes("."))];
      const active = await repository.activeMigration(context.workspace);
      const moving = active && await moves.settle(active);
      return {
        workspace: context.workspace, region: await shown(region, Boolean(await repository.region(id))), ...(assignment ? { since: instant(assignment.assignedAt) } : {}),
        version: assignment?.version ?? 0, policy, unknown: [...new Set(named.filter((entry) => !known.has(entry)))],
        ...(moving && !migrationEnded(moving.state) ? { migration: { id: moving.id, state: moving.state, target: moving.target } } : {}),
      };
    }),
    capability<{ action: ResidencyAction; region?: string; destination?: string; departmentId?: string }>(ops.checkResidency, (input, context) =>
      residency.decide(context, input.action, {
        service: "caller",
        ...(input.region ? { region: input.region } : {}),
        ...(input.destination ? { destination: input.destination } : {}),
        ...(input.departmentId ? { departmentId: input.departmentId } : {}),
      })),
    capability<Record<string, never>>(ops.complianceReport, async (_input, context) => {
      organization(context, "read organization data region compliance reports");
      const report = options.compliance ?? createComplianceReporter({ repository, residency, home, memberships, now });
      return report(context.workspace);
    }),
    capability<Record<string, never>>(ops.listDepartmentRegions, async (_input, context) => {
      organization(context, "list department data region assignments");
      const [organizationRegion, policy, deptAssignments, deptList] = await Promise.all([
        residency.regionOf(context.workspace),
        residency.policyOf(context.workspace),
        repository.departmentAssignments(context.workspace),
        memberships?.()?.listDepartments?.(context.workspace).catch(() => []) ?? Promise.resolve([]),
      ]);
      const departments: DepartmentRegionView[] = resolveDepartmentRegionViews(
        deptList,
        deptAssignments,
        organizationRegion,
        (regionId) => !policy.store.limited || regionId === organizationRegion || policy.store.permitted.includes(regionId),
      );
      return { organizationRegion, departments };
    }),
    capability<{ departmentId: string; region: string; note?: string }>(ops.setDepartmentRegion, async (input, context) => {
      organization(context, "assign data regions to departments");
      const departmentId = input.departmentId.trim();
      const targetRegion = input.region.trim().toLowerCase();
      if (!REGION_ID.test(targetRegion)) throw new WorkspaceError("invalid_input", "A region's id is lower-case letters, digits and hyphens, such as eu-central.");
      const exists = await memberships?.()?.departmentExists?.(context.workspace, departmentId);
      if (!exists) throw new WorkspaceError("not_found", "That department does not exist in this organization.");
      const regionRecord = await described(targetRegion);
      if (!regionRecord) throw new WorkspaceError("not_found", `Region ${targetRegion} is not registered.`);
      if (!regionRecord.storage.includes("database") || !regionRecord.storage.includes("objects")) {
        throw new WorkspaceError("conflict", `Region ${targetRegion} must support both database and objects storage to hold department data.`);
      }
      const policy = await residency.policyOf(context.workspace);
      const orgRegion = await residency.regionOf(context.workspace);
      if (policy.store.limited && targetRegion !== orgRegion && !policy.store.permitted.includes(targetRegion)) {
        throw new WorkspaceError("forbidden", `Region ${targetRegion} is not allowed by the organization's storage residency policy.`);
      }
      const at = now();
      const note = input.note?.trim() || undefined;
      await repository.atomically(async (store) => {
        await store.putDepartmentAssignment({
          workspace: context.workspace,
          departmentId,
          region: targetRegion,
          assignedAt: at,
          assignedBy: { id: context.actor.id, name: context.actor.name },
          ...(note ? { note } : {}),
        });
        await events.publish(context, departmentRegionChanged.type, { departmentId, region: targetRegion }, { subject: departmentId });
      });
      return { departmentId, region: targetRegion, assignedAt: instant(at), ...(note ? { note } : {}) };
    }),
    capability<{ departmentId: string }>(ops.clearDepartmentRegion, async (input, context) => {
      organization(context, "clear department data region assignments");
      const departmentId = input.departmentId.trim();
      const cleared = await repository.atomically(async (store) => {
        const removed = await store.removeDepartmentAssignment(context.workspace, departmentId);
        if (removed) await events.publish(context, departmentRegionChanged.type, { departmentId, region: null }, { subject: departmentId });
        return removed;
      });
      return { departmentId, cleared };
    }),
    capability<{ id: string; name: string; place?: string; storage?: string[]; processing?: string[]; expectedVersion: number }>(ops.registerRegion, async (input, context) => {
      deployment(context, "register the deployment's regions");
      const id = input.id.trim().toLowerCase();
      if (!REGION_ID.test(id)) throw new WorkspaceError("invalid_input", "A region's id is lower-case letters, digits and hyphens, such as eu-central.");
      const name = input.name.trim();
      if (!name) throw new WorkspaceError("invalid_input", "A region needs a name.");
      const saved = await repository.atomically(async (store) => {
        const current = await store.region(id);
        if ((current?.version ?? 0) !== input.expectedVersion) {
          throw new WorkspaceError("conflict", current ? `Region ${id} is at version ${current.version}. Read it again and make the change from there.` : `There is no region ${id} yet: register it with expectedVersion 0.`);
        }
        const at = now();
        const record: RegionRecord = {
          id, name, ...(input.place?.trim() ? { place: input.place.trim() } : {}), storage: [...new Set(input.storage ?? current?.storage ?? ["database", "objects"])],
          processing: [...new Set(input.processing ?? current?.processing ?? ["api", "worker"])], version: input.expectedVersion + 1,
          registeredAt: current?.registeredAt ?? at, changedAt: at, changedBy: { id: context.actor.id, name: context.actor.name },
        };
        await store.putRegion(record);
        await events.publish(context, regionRegistered.type, { id, version: record.version }, { subject: id });
        return record;
      });
      return shown(saved);
    }),
    capability<{ id: string; expectedVersion: number }>(ops.removeRegion, async (input, context) => {
      deployment(context, "remove a region from the deployment's list");
      const id = input.id.trim().toLowerCase();
      await repository.atomically(async (store) => {
        const current = await store.region(id);
        if (!current) throw new WorkspaceError("not_found", `No region ${id} is registered. region.region.list names the regions.`, { hintCapabilities: ["region.region.list"] });
        if (current.version !== input.expectedVersion) throw new WorkspaceError("conflict", `Region ${id} is at version ${current.version}. Read it again before removing it.`);
        if (id === home) throw new WorkspaceError("conflict", `Region ${id} is the one this deployment runs in. It stays.`);
        const held = await store.assigned(id);
        if (held) throw new WorkspaceError("conflict", `${held} ${held === 1 ? "organization belongs" : "organizations belong"} to region ${id}. A region is removed once none does.`);
        if (await store.moving(id)) throw new WorkspaceError("conflict", `A move starts from or goes to region ${id}. It is removed once the move has ended.`);
        await store.removeRegion(id);
        await events.publish(context, regionRemoved.type, { id }, { subject: id });
      });
      return { id, removed: true };
    }),
    capability<{ target: string; note?: string }>(ops.planMigration, async (input, context) => {
      organization(context, "plan moving it to another region");
      return shownMigration(await moves.plan(context, input));
    }),
    capability<{ id: string }>(ops.getMigration, async (input, context) => {
      organization(context, "read its moves between regions");
      return shownMigration(await moves.get(context.workspace, input.id));
    }),
    capability<{ limit?: number }>(ops.listMigrations, async (input, context) => {
      organization(context, "read its moves between regions");
      return (await moves.list(context.workspace, input.limit ?? 20)).map(shownMigration);
    }),
    capability<{ id: string; expectedVersion: number }>(ops.executeMigration, async (input, context) => {
      // Moving data between regions is the operator's to authorize: the organization asked for it by planning it.
      deployment(context, "start a move between regions");
      return shownMigration(await moves.execute(context, input));
    }),
    capability<{ id: string }>(ops.cancelMigration, async (input, context) => {
      organization(context, "cancel its move to another region");
      return shownMigration(await moves.cancel(context, input));
    }),
    capability<Record<string, never>>(ops.getOperations, async (_input, context) => {
      deployment(context, "see what the server runs on");
      return options.operations(context.workspace);
    }),
  ];
}

/**
 * Tells a change of the residency policy in the transaction that keeps it. Who changed it is whoever the change
 * names; one made by nobody in particular is the workspace's own.
 */
export function tellPolicyChanges(configuration: ConfigurationService, events: Events) {
  configuration.onChange("region", async (scope, at, changes, _reader, context) => {
    const workspace = context?.workspace ?? at.organization;
    const policy = changes.map(({ key }) => key).filter((key) => (Object.values(policyKeys) as string[]).includes(key));
    if (!workspace || !policy.length) return;
    const teller: ExecutionContext = context ?? { workspace, actor: SYSTEM_ACTOR, scopes: [], channel: "automation", requestId: randomUUID() };
    await events.publish(teller, policyChanged.type, { scope, settings: policy });
  });
}

export const region: ServerModule = {
  manifest: {
    id: "region", version: "0.1.0", platform: PLATFORM_API, essential: true,
    requires: [REGION_REPOSITORY, CONFIGURATION, EVENTS, TASKS], optional: [AUDIT_LOG, REGION_TRANSPORT, TIME, SERVER_SKILLS, { ...MEMBERSHIPS, lookup: "on-use" }], provides: [REGION_POLICY],
    configuration: translateSettings(regionSettings, { "zh-CN": settingsZhCN }), events: regionEvents,
    privileges: [
      {
        id: "region.residency.manage",
        name: "Data regions & migrations",
        description: "Configures data regions, department residency overrides, and organization region migrations.",
        acts: ["read", "create", "edit", "delete", "set_policy", "cancel", "run_once"],
        resourceKinds: ["region.assignment", "region.migration", "region.region"],
        settingPrefixes: ["region."],
        departmentScopable: false,
      },
      {
        id: "region.operations.read",
        name: "Region deployment diagnostics",
        description: "Reads deployment-level region storage and transport operations status.",
        acts: ["read"],
        resourceKinds: ["workspace.deployment"],
        departmentScopable: false,
        deploymentOnly: true,
      },
    ],
    resourceRoles: [
      { resourceKind: "region.region", label: "Data region", roles: [{ role: "viewer", coreRole: "viewer" }, { role: "manager", coreRole: "manager" }] },
      { resourceKind: "region.assignment", label: "Organization region assignment", roles: [{ role: "viewer", coreRole: "viewer" }, { role: "manager", coreRole: "manager" }] },
      { resourceKind: "region.migration", label: "Region migration", roles: [{ role: "viewer", coreRole: "viewer" }, { role: "manager", coreRole: "manager" }] },
    ],
  },
  async start(_context, services) {
    // Its skills for agents, beside its code (AGF-018, X9): the registry is the server's, absent in a test that binds none.
    services.find(SERVER_SKILLS)?.add("region", new URL("../skills/", import.meta.url));
    const repository = services.get(REGION_REPOSITORY);
    const configuration = services.get(CONFIGURATION);
    const events = services.get(EVENTS);
    const audit = services.find(AUDIT_LOG);
    const transport = services.find(REGION_TRANSPORT);
    const time = services.find(TIME);
    const home = await configuration.value<string>("region.id") ?? HOME_REGION;
    const memberships = () => services.find(MEMBERSHIPS);
    let moves: Moves | undefined;
    const residency = createResidency({ repository, configuration, audit, home, memberships, settle: (migration) => moves?.settle(migration) ?? Promise.resolve(migration) });
    const described = async (id: string): Promise<RegionRecord | undefined> => await repository.region(id) ?? (id === home ? implicitRegion(home) : undefined);
    moves = createMoves({ repository, configuration, tasks: services.get(TASKS), events, audit, residency, transport, home, describe: described });
    services.provide(REGION_POLICY, residency);
    tellPolicyChanges(configuration, events);
    const operations = createOperations({ repository, configuration, residency, home, moves: Boolean(transport), ...(time ? { zones: () => time.runtime() } : {}) });
    const compliance = createComplianceReporter({ repository, residency, home, memberships });
    return { capabilities: regionCapabilities({ repository, events, residency, moves, home, operations, compliance, memberships }) };
  },
};
