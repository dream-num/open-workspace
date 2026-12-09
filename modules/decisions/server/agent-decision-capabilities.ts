import type { CapabilityDefinition, JsonSchema } from "@open-workspace/core/capability";
import {
  DECISION_CAPABILITIES,
  DECISION_EVENTS,
  DECISION_REVERSIBILITIES,
  DECISION_SCOPES,
  decisionRecommendationSchema,
  decisionRecordSchema,
  resolvedDecisionRightsSchema,
  type DecisionReversibility,
} from "@open-workspace/core/decisions";
import type { EventDefinition } from "@open-workspace/core/event";
import type { Capability } from "@open-workspace/server-core/capabilities";
import type {
  AgentDecideInput,
  AgentDecisionService,
  ReopenAgentDecisionInput,
  ReviewAgentDecisionInput,
} from "./agent-decision-service.ts";
import { DECISION_RESOURCE } from "./service.ts";

/*
 * Capability and event definitions for Delegated Agent Decisions (BP74; Part Z.3a, ADR 0086, Part N.5, AGP-052).
 */

const base = { version: 1, module: "decisions", execution: "inline", openWorld: false } as const;
const allChannels = ["http", "mcp", "cli", "automation"] as const;
const idProp: JsonSchema = { type: "string", minLength: 1, maxLength: 200 };
const stringList: JsonSchema = { type: "array", items: { type: "string", minLength: 1 } };

export const agentDecisionEvents: EventDefinition[] = [
  {
    type: DECISION_EVENTS.agentDecisionProposed,
    version: 1,
    resource: DECISION_RESOURCE,
    description: "An agent operating under an AX1 delegation proposed a decision under with_review mode, creating a BP60 pending change awaiting human confirmation.",
    data: {
      type: "object",
      additionalProperties: false,
      required: ["decisionId", "pendingChangeId", "optionId", "agentId", "delegationId", "delegatingUserId", "mode", "matchedRuleIds"],
      properties: {
        decisionId: { type: "string" },
        pendingChangeId: { type: "string" },
        optionId: { type: "string" },
        optionVersion: { type: "integer", minimum: 1 },
        agentId: { type: "string" },
        delegationId: { type: "string" },
        delegatingUserId: { type: "string" },
        mode: { type: "string", enum: ["with_review"] },
        matchedRuleIds: { type: "array", items: { type: "string" } },
      },
    },
  },
  {
    type: DECISION_EVENTS.agentDecisionDecided,
    version: 1,
    resource: DECISION_RESOURCE,
    description: "A delegated agent decision was finalized either after human review (with_review) or within bounded daily-capped limits (without_review).",
    data: {
      type: "object",
      additionalProperties: false,
      required: ["decisionId", "optionId", "mode", "agentId", "delegationId", "delegatingUserId", "badge"],
      properties: {
        decisionId: { type: "string" },
        optionId: { type: "string" },
        optionVersion: { type: "integer", minimum: 1 },
        mode: { type: "string", enum: ["with_review", "without_review"] },
        agentId: { type: "string" },
        delegationId: { type: "string" },
        delegatingUserId: { type: "string" },
        reviewerId: { type: "string" },
        reviewedAt: { type: "string" },
        pendingChangeId: { type: "string" },
        reopenUntil: { type: "string" },
        badge: { type: "string" },
      },
    },
  },
  {
    type: DECISION_EVENTS.agentDecisionReopened,
    version: 1,
    resource: DECISION_RESOURCE,
    description: "A decision previously made by an agent without review was reopened by the delegating person or an administrator and returned to ready state.",
    data: {
      type: "object",
      additionalProperties: false,
      required: ["decisionId", "previousAgentId", "delegationId", "reopenedBy", "reopenCount"],
      properties: {
        decisionId: { type: "string" },
        previousAgentId: { type: "string" },
        delegationId: { type: "string" },
        reopenedBy: { type: "string" },
        reopenCount: { type: "integer", minimum: 1 },
        reason: { type: "string" },
      },
    },
  },
];

function define<Input>(
  definition: CapabilityDefinition,
  run: Capability<Input>["run"],
): Capability {
  return { definition, run: run as Capability["run"] };
}

export function agentDecisionCapabilities(service: AgentDecisionService): Capability[] {
  return [
    define<{
      decisionTypeId: string;
      departmentId?: string | null;
      amount?: number;
      currency?: string;
      sensitivityLabelId?: string;
      reversibility?: DecisionReversibility;
      fields?: Record<string, unknown>;
      requesterUserId?: string;
    }>(
      {
        ...base,
        id: DECISION_CAPABILITIES.rightsWhoDecides,
        kind: "query",
        effect: "none",
        idempotent: true,
        channels: [...allChannels],
        requires: { scopes: ["read"] },
        acts: [{ act: "read", resource: "authorization.decision_rights" }],
        description: "Evaluates unified authorization decision-rights rules for a draft decision or question, resolving deciders (including organization-role approval limits and out-of-office delegates), consulted, informed, drivers, agentDecision mode, and plain-English explanation without requiring any AI model.",
        input: {
          type: "object",
          additionalProperties: false,
          required: ["decisionTypeId"],
          properties: {
            decisionTypeId: idProp,
            departmentId: { anyOf: [{ type: "string", minLength: 1, maxLength: 200 }, { type: "null" }] },
            amount: { type: "number" },
            currency: { type: "string", minLength: 3, maxLength: 10 },
            sensitivityLabelId: { type: "string", minLength: 1, maxLength: 200 },
            reversibility: { type: "string", enum: [...DECISION_REVERSIBILITIES] },
            fields: { type: "object", additionalProperties: true },
            requesterUserId: idProp,
          },
        },
        output: resolvedDecisionRightsSchema,
      },
      (input, context) => service.whoDecides(context, input),
    ),

    define<AgentDecideInput>(
      {
        ...base,
        id: DECISION_CAPABILITIES.agentDecide,
        kind: "command",
        effect: "write",
        idempotent: false,
        audited: true,
        channels: [...allChannels],
        requires: { scopes: ["write"] },
        acts: [{ act: "approve", resource: DECISION_RESOURCE, target: "decisionId" }],
        description: "Executes an agent decision under a person's active AX1 delegation and unified authorization decision rights. Enforces Part N.5 outside-content exclusion, delegation monetary/field limits (downgrading over-limit claims to recommendations), with_review BP60 pending changes, and bounded atomic daily-capped without_review decisions.",
        input: {
          type: "object",
          additionalProperties: false,
          required: ["decisionId", "optionId"],
          properties: {
            decisionId: idProp,
            optionId: { type: "string", minLength: 1, maxLength: 200 },
            optionVersion: { type: "integer", minimum: 1 },
            delegationId: idProp,
            onBehalfOf: idProp,
            agentId: idProp,
            rationale: { type: "string", maxLength: 4000 },
            briefId: idProp,
            briefSummary: { type: "string", maxLength: 4000 },
            conditions: stringList,
            scope: { type: "string", enum: [...DECISION_SCOPES] },
            amount: { type: "number" },
            currency: { type: "string", minLength: 3, maxLength: 10 },
            outsideContent: { type: "boolean" },
            sourceKind: { type: "string", minLength: 1, maxLength: 100 },
            sourceText: { type: "string", maxLength: 50000 },
            triggerMaterialIds: stringList,
          },
        },
        output: {
          type: "object",
          additionalProperties: false,
          required: ["outcome", "mode", "decision", "effectiveRights"],
          properties: {
            outcome: { type: "string", enum: ["recommended_only", "pending_review", "decided"] },
            mode: { type: "string", enum: ["recommended_only", "with_review", "without_review"] },
            decision: decisionRecordSchema,
            pendingChangeId: idProp,
            recommendation: decisionRecommendationSchema,
            badge: { type: "string" },
            reason: { type: "string" },
            usedToday: { type: "integer", minimum: 0 },
            dailyCap: { type: "integer", minimum: 1 },
            reopenUntil: { type: "string" },
            effectiveRights: resolvedDecisionRightsSchema,
          },
        },
      },
      (input, context) => service.agentDecide(context, input),
    ),

    define<ReviewAgentDecisionInput>(
      {
        ...base,
        id: DECISION_CAPABILITIES.agentReview,
        kind: "command",
        effect: "write",
        idempotent: false,
        audited: true,
        channels: [...allChannels],
        requires: { scopes: ["write"] },
        acts: [{ act: "approve", resource: DECISION_RESOURCE, target: "decisionId" }],
        description: "Confirms or declines a pending with_review agent decision as the delegating human or an authorized human decider. Strictly blocks agent or program self-confirmation (AGP-052); confirming records full agent, delegation, and reviewer attribution while declining returns the decision to ready.",
        input: {
          type: "object",
          additionalProperties: false,
          required: ["decisionId", "action"],
          properties: {
            decisionId: idProp,
            action: { type: "string", enum: ["confirm", "decline"] },
            rationale: { type: "string", maxLength: 4000 },
            note: { type: "string", maxLength: 2000 },
          },
        },
        output: decisionRecordSchema,
      },
      (input, context) => service.reviewAgentDecision(context, input),
    ),

    define<ReopenAgentDecisionInput>(
      {
        ...base,
        id: DECISION_CAPABILITIES.agentReopen,
        kind: "command",
        effect: "write",
        idempotent: false,
        audited: true,
        channels: [...allChannels],
        requires: { scopes: ["write"] },
        acts: [{ act: "restore", resource: DECISION_RESOURCE, target: "decisionId" }],
        description: "Reopens a decision previously made by an agent without review as the delegating person or a privileged administrator within the configured review window, archiving the agent choice and returning the decision cleanly to ready state with full audit trail.",
        input: {
          type: "object",
          additionalProperties: false,
          required: ["decisionId"],
          properties: {
            decisionId: idProp,
            reason: { type: "string", maxLength: 2000 },
          },
        },
        output: decisionRecordSchema,
      },
      (input, context) => service.reopenAgentDecision(context, input),
    ),

    define<{ includePendingReviews?: boolean; limit?: number }>(
      {
        ...base,
        id: DECISION_CAPABILITIES.agentListUnreviewed,
        kind: "query",
        effect: "none",
        idempotent: true,
        channels: [...allChannels],
        requires: { scopes: ["read"] },
        acts: [{ act: "read", resource: DECISION_RESOURCE }],
        description: "Lists decisions made by an agent without review awaiting post-hoc review or reopen by the delegating person, along with pending with_review agent decisions waiting for one-click human confirmation.",
        input: {
          type: "object",
          additionalProperties: false,
          properties: {
            includePendingReviews: { type: "boolean" },
            limit: { type: "integer", minimum: 1, maximum: 200 },
          },
        },
        output: {
          type: "object",
          additionalProperties: false,
          required: ["items", "pendingReviews"],
          properties: {
            items: { type: "array", items: decisionRecordSchema },
            pendingReviews: { type: "array", items: decisionRecordSchema },
          },
        },
      },
      (input, context) => service.listUnreviewedAgentDecisions(context, input),
    ),
  ];
}
