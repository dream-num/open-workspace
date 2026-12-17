import {
  administrationLeftOut,
  type Availability,
  type CapabilityDefinition,
  type JsonSchema,
} from "@open-workspace/core/capability";
import type { ExecutionContext } from "@open-workspace/core/context";
import {
  AGENT_DECISION_MODES,
  AUTHORIZATION_DECISION_RIGHTS_CAPABILITIES,
  AUTHORIZATION_DECISION_RIGHTS_EVENTS,
  agentWithoutReviewLimitsSchema,
  decisionRightsConditionSchema,
  decisionRightsRuleSchema,
  decisionRightsSubjectSchema,
} from "@open-workspace/core/project-records";
import type { EventDefinition } from "@open-workspace/core/event";
import type { Capability } from "@open-workspace/server-core/capabilities";
import {
  DECISION_RIGHTS_RESOURCE,
  type DecisionRightsService,
  type GrantAgentDecisionDelegationInput,
  type UpsertDecisionRightsRuleInput,
} from "./decision-rights-service.ts";

/*
 * Capability and event definitions for Unified Authorization Decision Rights (BP74; Part Z.3, Z.3a, ADR 0086).
 * Served over HTTP, MCP (including MCP administration when enabled), CLI, and Flows from one service implementation.
 */

const base = { version: 1, module: "authorization", execution: "inline", openWorld: false } as const;
const idProp: JsonSchema = { type: "string", minLength: 1, maxLength: 200 };
const allChannels = ["http", "mcp", "cli", "automation"] as const;

const agentDecisionDelegationSchema: JsonSchema = {
  type: "object",
  additionalProperties: false,
  required: [
    "id",
    "workspaceId",
    "delegatingUserId",
    "agentId",
    "decisionTypeId",
    "allowWithoutReview",
    "status",
    "createdAt",
    "updatedAt",
    "version",
  ],
  properties: {
    id: idProp,
    workspaceId: idProp,
    delegatingUserId: idProp,
    agentId: idProp,
    oauthGrantId: { type: "string" },
    appointmentId: { type: "string" },
    orgRoleId: { type: "string" },
    decisionTypeId: idProp,
    departmentId: { anyOf: [{ type: "string" }, { type: "null" }] },
    maxAmount: { type: "number" },
    currency: { type: "string" },
    fieldLimits: { type: "object", additionalProperties: true },
    allowWithoutReview: { type: "boolean" },
    status: { type: "string", enum: ["active", "revoked", "expired"] },
    expiresAt: { type: "string" },
    revokedAt: { type: "string" },
    revokedBy: { type: "string" },
    createdAt: { type: "string" },
    updatedAt: { type: "string" },
    version: { type: "integer", minimum: 1 },
  },
};

export const decisionRightsEvents: EventDefinition[] = [
  {
    type: AUTHORIZATION_DECISION_RIGHTS_EVENTS.updated,
    version: 1,
    resource: DECISION_RIGHTS_RESOURCE,
    description: "A unified authorization decision-rights matrix rule was created or updated, changing who decides or agent decision policy for a decision type and scope.",
    data: {
      type: "object",
      additionalProperties: false,
      required: ["ruleId", "decisionTypeId", "agentDecision", "version", "action"],
      properties: {
        ruleId: { type: "string", description: "Decision rights rule identifier." },
        decisionTypeId: { type: "string", description: "Decision type id or wildcard '*' governed by this rule." },
        departmentId: { anyOf: [{ type: "string" }, { type: "null" }], description: "Department scope id, or null for organization-wide." },
        agentDecision: { type: "string", enum: [...AGENT_DECISION_MODES] },
        version: { type: "integer", minimum: 1 },
        action: { type: "string", enum: ["created", "updated"] },
      },
    },
  },
  {
    type: AUTHORIZATION_DECISION_RIGHTS_EVENTS.deleted,
    version: 1,
    resource: DECISION_RIGHTS_RESOURCE,
    description: "A unified authorization decision-rights matrix rule was deleted by an organization or scoped department administrator.",
    data: {
      type: "object",
      additionalProperties: false,
      required: ["ruleId", "decisionTypeId"],
      properties: {
        ruleId: { type: "string", description: "Deleted decision rights rule identifier." },
        decisionTypeId: { type: "string", description: "Decision type governed by the deleted rule." },
        departmentId: { anyOf: [{ type: "string" }, { type: "null" }], description: "Department scope id of the deleted rule, if any." },
      },
    },
  },
];

export const DECISION_RIGHTS_ADMIN_CAPABILITY_IDS = [
  AUTHORIZATION_DECISION_RIGHTS_CAPABILITIES.list,
  AUTHORIZATION_DECISION_RIGHTS_CAPABILITIES.get,
  AUTHORIZATION_DECISION_RIGHTS_CAPABILITIES.upsert,
  AUTHORIZATION_DECISION_RIGHTS_CAPABILITIES.delete,
  AUTHORIZATION_DECISION_RIGHTS_CAPABILITIES.exportCsv,
  AUTHORIZATION_DECISION_RIGHTS_CAPABILITIES.importCsv,
] as const;

const memberAvailability = (context: ExecutionContext): Availability => {
  if (context.role === "guest") {
    return { state: "unsupported", reason: "Guests cannot manage agent decision delegations." };
  }
  if (context.actor.kind === "service") {
    return { state: "unsupported", reason: "Service accounts cannot manage member agent decision delegations." };
  }
  return { state: "ready" };
};

function define<Input>(
  definition: CapabilityDefinition,
  run: Capability<Input>["run"],
  availability?: Capability["availability"],
): Capability {
  return { definition, run: run as Capability["run"], ...(availability ? { availability } : {}) };
}

export function decisionRightsCapabilities(service: DecisionRightsService): Capability[] {
  return [
    define<{ decisionTypeId?: string; departmentId?: string }>(
      {
        ...base,
        id: AUTHORIZATION_DECISION_RIGHTS_CAPABILITIES.list,
        kind: "query",
        effect: "none",
        idempotent: true,
        administrative: true,
        audited: true,
        channels: ["http", "cli"],
        leftOut: administrationLeftOut,
        requires: { scopes: ["read"] },
        acts: [{ act: "read", resource: DECISION_RIGHTS_RESOURCE }],
        description: "Lists unified authorization decision-rights rules in the workspace, optionally filtered by decision type or department. Scoped department administrators only see rules inside their assigned department scope.",
        input: {
          type: "object",
          additionalProperties: false,
          properties: {
            decisionTypeId: { type: "string", minLength: 1, maxLength: 200 },
            departmentId: { type: "string", minLength: 1, maxLength: 200 },
          },
        },
        output: {
          type: "object",
          additionalProperties: false,
          required: ["rules"],
          properties: {
            rules: { type: "array", items: decisionRightsRuleSchema },
          },
        },
      },
      async (input, context) => ({ rules: await service.listRules(context, input) }),
    ),

    define<{ id: string }>(
      {
        ...base,
        id: AUTHORIZATION_DECISION_RIGHTS_CAPABILITIES.get,
        kind: "query",
        effect: "none",
        idempotent: true,
        administrative: true,
        audited: true,
        channels: ["http", "cli"],
        leftOut: administrationLeftOut,
        requires: { scopes: ["read"] },
        acts: [{ act: "read", resource: DECISION_RIGHTS_RESOURCE, target: "id" }],
        description: "Reads one unified authorization decision-rights rule by id, including its conditions, decider/consulted/informed subjects, and agent decision mode, respecting department administrator scope boundaries.",
        input: {
          type: "object",
          additionalProperties: false,
          required: ["id"],
          properties: { id: idProp },
        },
        output: decisionRightsRuleSchema,
      },
      (input, context) => service.getRule(context, input.id),
    ),

    define<UpsertDecisionRightsRuleInput>(
      {
        ...base,
        id: AUTHORIZATION_DECISION_RIGHTS_CAPABILITIES.upsert,
        kind: "command",
        effect: "write",
        idempotent: true,
        administrative: true,
        audited: true,
        channels: ["http", "cli"],
        leftOut: administrationLeftOut,
        requires: { scopes: ["write"] },
        acts: [{ act: "set_policy", resource: DECISION_RIGHTS_RESOURCE }],
        description: "Creates or updates a decision-rights rule in unified authorization with conditions on department, amount, sensitivity, reversibility, and custom fields. Department admins stay inside their department and cannot enable agent without_review.",
        input: {
          type: "object",
          additionalProperties: false,
          required: ["decisionTypeId", "deciders"],
          properties: {
            id: idProp,
            decisionTypeId: idProp,
            name: { type: "string", maxLength: 200 },
            description: { type: "string", maxLength: 1000 },
            priority: { type: "integer", minimum: 0, maximum: 100000 },
            departmentId: { anyOf: [{ type: "string", minLength: 1, maxLength: 200 }, { type: "null" }] },
            includeDescendants: { type: "boolean" },
            condition: decisionRightsConditionSchema,
            deciders: { type: "array", minItems: 1, items: decisionRightsSubjectSchema },
            consulted: { type: "array", items: decisionRightsSubjectSchema },
            informed: { type: "array", items: decisionRightsSubjectSchema },
            driver: { anyOf: [decisionRightsSubjectSchema, { type: "null" }] },
            agentDecision: { type: "string", enum: [...AGENT_DECISION_MODES] },
            agentWithoutReviewLimits: { anyOf: [agentWithoutReviewLimitsSchema, { type: "null" }] },
            expectedVersion: { type: "integer", minimum: 1 },
          },
        },
        output: decisionRightsRuleSchema,
      },
      (input, context) => service.upsertRule(context, input),
    ),

    define<{ id: string }>(
      {
        ...base,
        id: AUTHORIZATION_DECISION_RIGHTS_CAPABILITIES.delete,
        kind: "command",
        effect: "write",
        idempotent: true,
        administrative: true,
        audited: true,
        channels: ["http", "cli"],
        leftOut: administrationLeftOut,
        requires: { scopes: ["write"] },
        acts: [{ act: "delete", resource: DECISION_RIGHTS_RESOURCE, target: "id" }],
        description: "Deletes a unified authorization decision-rights rule by id and emits authorization.decisionRights.deleted. Scoped department administrators may only delete rules inside their own department scope.",
        input: {
          type: "object",
          additionalProperties: false,
          required: ["id"],
          properties: { id: idProp },
        },
        output: {
          type: "object",
          additionalProperties: false,
          required: ["deleted", "id"],
          properties: {
            deleted: { type: "boolean" },
            id: idProp,
          },
        },
      },
      (input, context) => service.deleteRule(context, input.id),
    ),

    define<{ decisionTypeId?: string; departmentId?: string }>(
      {
        ...base,
        id: AUTHORIZATION_DECISION_RIGHTS_CAPABILITIES.exportCsv,
        kind: "query",
        effect: "none",
        idempotent: true,
        administrative: true,
        audited: true,
        channels: ["http", "cli"],
        leftOut: administrationLeftOut,
        requires: { scopes: ["read"] },
        acts: [{ act: "export", resource: DECISION_RIGHTS_RESOURCE }],
        description: "Exports the workspace's visible unified authorization decision-rights rules as formula-neutralized CSV suitable for auditing, spreadsheet review, and round-trip CSV re-import.",
        input: {
          type: "object",
          additionalProperties: false,
          properties: {
            decisionTypeId: { type: "string", minLength: 1, maxLength: 200 },
            departmentId: { type: "string", minLength: 1, maxLength: 200 },
          },
        },
        output: {
          type: "object",
          additionalProperties: false,
          required: ["csv", "rowCount", "filename"],
          properties: {
            csv: { type: "string" },
            rowCount: { type: "integer", minimum: 0 },
            filename: { type: "string" },
          },
        },
      },
      (input, context) => service.exportCsv(context, input),
    ),

    define<{ csv: string; dryRun?: boolean }>(
      {
        ...base,
        id: AUTHORIZATION_DECISION_RIGHTS_CAPABILITIES.importCsv,
        kind: "command",
        effect: "write",
        idempotent: true,
        administrative: true,
        audited: true,
        channels: ["http", "cli"],
        leftOut: administrationLeftOut,
        requires: { scopes: ["write"] },
        acts: [{ act: "import", resource: DECISION_RIGHTS_RESOURCE }],
        description: "Validates (dryRun) or imports decision-rights rules from CSV into unified authorization. Enforces department-administrator scope boundaries and rejects privileged without_review rows for non-privileged callers.",
        input: {
          type: "object",
          additionalProperties: false,
          required: ["csv"],
          properties: {
            csv: { type: "string", minLength: 1 },
            dryRun: { type: "boolean" },
          },
        },
        output: {
          type: "object",
          additionalProperties: false,
          required: ["dryRun", "created", "updated", "validCount", "errors", "rules"],
          properties: {
            dryRun: { type: "boolean" },
            created: { type: "integer", minimum: 0 },
            updated: { type: "integer", minimum: 0 },
            validCount: { type: "integer", minimum: 0 },
            errors: {
              type: "array",
              items: {
                type: "object",
                additionalProperties: false,
                required: ["row", "message", "code"],
                properties: {
                  row: { type: "integer", minimum: 1 },
                  message: { type: "string" },
                  code: { type: "string", enum: ["forbidden", "invalid_input"] },
                },
              },
            },
            rules: { type: "array", items: decisionRightsRuleSchema },
          },
        },
      },
      (input, context) => service.importCsv(context, input),
    ),

    define<GrantAgentDecisionDelegationInput>(
      {
        ...base,
        id: AUTHORIZATION_DECISION_RIGHTS_CAPABILITIES.delegationGrant,
        kind: "command",
        effect: "write",
        idempotent: true,
        audited: true,
        channels: [...allChannels],
        requires: { scopes: ["write"] },
        acts: [{ act: "set_policy", resource: DECISION_RIGHTS_RESOURCE }],
        description: "Grants or updates an AX1 agent decision delegation from the signed-in person to a named Workspace Agent or outside agent with explicit decision type, department, monetary/field limits, and review policy. Agents cannot self-grant.",
        input: {
          type: "object",
          additionalProperties: false,
          required: ["agentId", "decisionTypeId"],
          properties: {
            id: idProp,
            agentId: idProp,
            oauthGrantId: idProp,
            appointmentId: idProp,
            orgRoleId: idProp,
            decisionTypeId: idProp,
            departmentId: { anyOf: [{ type: "string", minLength: 1, maxLength: 200 }, { type: "null" }] },
            maxAmount: { type: "number", exclusiveMinimum: 0 },
            currency: { type: "string", minLength: 3, maxLength: 10 },
            fieldLimits: { type: "object", additionalProperties: true },
            allowWithoutReview: { type: "boolean" },
            expiresAt: { type: "string", minLength: 4, maxLength: 64 },
          },
        },
        output: agentDecisionDelegationSchema,
      },
      (input, context) => service.grantDelegation(context, input),
      memberAvailability,
    ),

    define<{
      delegatingUserId?: string;
      agentId?: string;
      decisionTypeId?: string;
      status?: "active" | "revoked" | "expired";
    }>(
      {
        ...base,
        id: AUTHORIZATION_DECISION_RIGHTS_CAPABILITIES.delegationList,
        kind: "query",
        effect: "none",
        idempotent: true,
        channels: [...allChannels],
        requires: { scopes: ["read"] },
        acts: [{ act: "read", resource: DECISION_RIGHTS_RESOURCE }],
        description: "Lists AX1 agent decision delegations belonging to the signed-in person (or across the organization for privileged administrators), showing each delegation's scope, monetary/field limits, and status.",
        input: {
          type: "object",
          additionalProperties: false,
          properties: {
            delegatingUserId: idProp,
            agentId: idProp,
            decisionTypeId: idProp,
            status: { type: "string", enum: ["active", "revoked", "expired"] },
          },
        },
        output: {
          type: "object",
          additionalProperties: false,
          required: ["delegations"],
          properties: {
            delegations: { type: "array", items: agentDecisionDelegationSchema },
          },
        },
      },
      async (input, context) => ({ delegations: await service.listDelegations(context, input) }),
      memberAvailability,
    ),

    define<{ id: string }>(
      {
        ...base,
        id: AUTHORIZATION_DECISION_RIGHTS_CAPABILITIES.delegationRevoke,
        kind: "command",
        effect: "write",
        idempotent: true,
        audited: true,
        channels: [...allChannels],
        requires: { scopes: ["write"] },
        acts: [{ act: "revoke", resource: DECISION_RIGHTS_RESOURCE, target: "id" }],
        description: "Revokes an active AX1 agent decision delegation immediately so the delegated agent can no longer propose pending-review or automatic decisions on behalf of the delegating person.",
        input: {
          type: "object",
          additionalProperties: false,
          required: ["id"],
          properties: { id: idProp },
        },
        output: {
          type: "object",
          additionalProperties: false,
          required: ["revoked", "id"],
          properties: {
            revoked: { type: "boolean" },
            id: idProp,
          },
        },
      },
      (input, context) => service.revokeDelegation(context, input.id),
      memberAvailability,
    ),
  ];
}
