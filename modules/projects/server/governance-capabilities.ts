import { administrationLeftOut, type Availability, type CapabilityDefinition, type JsonSchema } from "@open-workspace/core/capability";
import type { ExecutionContext } from "@open-workspace/core/context";
import {
  CONTEXT_GAP_KINDS,
  DECISION_CAPABILITIES,
  DECISION_EVENTS,
  outcomeStepDefinitionSchema,
  type OutcomeStepDefinition,
} from "@open-workspace/core/project-records";
import type { EventDefinition } from "@open-workspace/core/event";
import type { Capability } from "@open-workspace/server-core/capabilities";
import {
  DECISION_REVIEW_STATUSES,
  DECISION_REVIEW_VERDICTS,
  GOVERNANCE_EXECUTION_TARGET_KINDS,
  type DecisionReviewStatus,
  type DecisionReviewVerdict,
  type GovernanceExecutionTargetKind,
} from "./governance-repository.ts";
import {
  DECISION_MEASURES_RESOURCE,
  type DecisionMeasuresInput,
  type DecisionMeasuresService,
} from "./measures-service.ts";
import {
  DECISION_HOLD_RESOURCE,
  DECISION_REVIEW_RESOURCE,
  type DecisionReviewGovernanceService,
} from "./review-service.ts";
import { DECISION_RESOURCE } from "./service.ts";
import {
  DECISION_TYPE_RESOURCE,
  type DecisionTypesService,
  type UpsertDecisionTypeInput,
} from "./types-service.ts";

/*
 * BP76 — Capability & Event Definitions for Decision Types, Post-Decision Reviews,
 * Context Completeness, S.1 Value Measures, and Retention/Legal Holds (Part Z.7–Z.11).
 */

const base = { version: 1, module: "projects", execution: "inline", openWorld: false } as const;
const allChannels = ["http", "mcp", "cli", "automation"] as const;
const adminChannels = ["http", "cli"] as const;
const idProp: JsonSchema = { type: "string", minLength: 1, maxLength: 200 };
const isoProp: JsonSchema = { type: "string", minLength: 4, maxLength: 64 };
const stringList: JsonSchema = { type: "array", items: { type: "string", minLength: 1, maxLength: 400 } };
const anyObject: JsonSchema = { type: "object", additionalProperties: true };

const eventObj = (properties: Record<string, JsonSchema>, required: string[]): JsonSchema & { type: "object" } => ({
  type: "object",
  additionalProperties: false,
  required,
  properties,
});

export const decisionGovernanceEvents: EventDefinition[] = [
  {
    type: DECISION_EVENTS.typeUpdated,
    version: 1,
    resource: DECISION_TYPE_RESOURCE,
    description: "An organization decision type template was created, updated, seeded from starter templates, or synchronized from a published BP55 approval template.",
    data: eventObj(
      {
        id: { type: "string", description: "Decision type id." },
        slug: { type: "string", description: "Unique decision type slug." },
        name: { type: "string", description: "Human-readable decision type name." },
        change: { type: "string", enum: ["created", "updated"] },
        rationaleRequired: { type: "boolean" },
        reviewPeriodDays: { type: "integer", minimum: 0 },
        approvalTemplateId: { type: "string" },
        enabled: { type: "boolean" },
      },
      ["id", "slug", "name", "change", "rationaleRequired", "enabled"],
    ),
  },
  {
    type: DECISION_EVENTS.typeDeleted,
    version: 1,
    resource: DECISION_TYPE_RESOURCE,
    description: "An organization decision type template was deleted from the project governance settings.",
    data: eventObj(
      {
        id: { type: "string", description: "Deleted decision type id." },
        slug: { type: "string", description: "Deleted decision type slug." },
      },
      ["id", "slug"],
    ),
  },
  {
    type: DECISION_EVENTS.reviewDue,
    version: 1,
    resource: DECISION_REVIEW_RESOURCE,
    description: "A scheduled post-decision review reached its due date or was brought forward, compiling expected versus actual outcomes and sending a P2 attention item to the owner.",
    data: eventObj(
      {
        reviewId: { type: "string" },
        decisionId: { type: "string" },
        ownerId: { type: "string" },
        dueAt: isoProp,
        broughtForwardReason: { type: "string" },
        expectedSummary: { type: "string" },
        actualSummary: { type: "string" },
        unknownOutcomeCount: { type: "integer", minimum: 0 },
        attentionLevel: { type: "string", enum: ["P2"] },
      },
      ["reviewId", "decisionId", "ownerId", "dueAt", "expectedSummary", "actualSummary", "unknownOutcomeCount", "attentionLevel"],
    ),
  },
  {
    type: DECISION_EVENTS.reviewCompleted,
    version: 1,
    resource: DECISION_REVIEW_RESOURCE,
    description: "A decision owner completed a post-decision review with a kept, adjusted, or reversed verdict and recorded lessons learned.",
    data: eventObj(
      {
        reviewId: { type: "string" },
        decisionId: { type: "string" },
        verdict: { type: "string", enum: [...DECISION_REVIEW_VERDICTS] },
        reviewedBy: { type: "string" },
        reviewedAt: isoProp,
        decisionTypeId: { type: "string" },
        departmentId: { type: "string" },
      },
      ["reviewId", "decisionId", "verdict", "reviewedBy", "reviewedAt"],
    ),
  },
];

const decisionTypeViewSchema: JsonSchema = {
  type: "object",
  additionalProperties: false,
  required: [
    "id",
    "workspaceId",
    "slug",
    "name",
    "description",
    "examples",
    "requiredMaterials",
    "rationaleRequired",
    "executionTargetKind",
    "outcomeSteps",
    "enabled",
    "createdAt",
    "updatedAt",
    "updatedBy",
  ],
  properties: {
    id: idProp,
    workspaceId: idProp,
    slug: idProp,
    name: { type: "string" },
    description: { type: "string" },
    examples: stringList,
    requiredMaterials: stringList,
    formTemplateId: idProp,
    briefTemplate: { type: "string" },
    rationaleRequired: { type: "boolean" },
    reviewPeriodDays: { type: "integer", minimum: 0 },
    defaultSensitivityLabelId: idProp,
    retentionRuleId: idProp,
    executionTargetKind: { type: "string", enum: [...GOVERNANCE_EXECUTION_TARGET_KINDS] },
    executionTargetId: idProp,
    outcomeSteps: { type: "array", items: outcomeStepDefinitionSchema },
    approvalTemplateId: idProp,
    starterKey: idProp,
    enabled: { type: "boolean" },
    createdAt: isoProp,
    updatedAt: isoProp,
    updatedBy: idProp,
  },
};

const decisionReviewViewSchema: JsonSchema = {
  type: "object",
  additionalProperties: false,
  required: ["id", "workspaceId", "decisionId", "dueAt", "status", "materialChanges", "createdAt", "updatedAt"],
  properties: {
    id: idProp,
    workspaceId: idProp,
    decisionId: idProp,
    dueAt: isoProp,
    broughtForwardReason: { type: "string" },
    status: { type: "string", enum: [...DECISION_REVIEW_STATUSES] },
    verdict: { type: "string", enum: [...DECISION_REVIEW_VERDICTS] },
    expectedSummary: { type: "string" },
    actualSummary: { type: "string" },
    outcomeSnapshot: anyObject,
    materialChanges: { type: "array", items: anyObject },
    lessonsLearned: { type: "string" },
    attentionItemId: idProp,
    reviewedBy: idProp,
    reviewedAt: isoProp,
    createdAt: isoProp,
    updatedAt: isoProp,
  },
};

const completenessOutputSchema: JsonSchema = {
  type: "object",
  additionalProperties: false,
  required: ["decisionId", "status", "score", "observed", "knownGaps", "partialOutsideWorkspace"],
  properties: {
    decisionId: idProp,
    status: { type: "string", enum: ["complete", "partial"] },
    score: { type: "number", minimum: 0, maximum: 1 },
    warning: { type: "string" },
    observed: anyObject,
    knownGaps: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["kind", "description"],
        properties: {
          kind: { type: "string", enum: [...CONTEXT_GAP_KINDS] },
          description: { type: "string" },
          source: { type: "string" },
        },
      },
    },
    partialOutsideWorkspace: { type: "boolean" },
  },
};

const retentionHoldViewSchema: JsonSchema = {
  type: "object",
  additionalProperties: false,
  required: ["id", "workspaceId", "pinnedMaterialVersions", "reason", "placedBy", "placedAt", "active"],
  properties: {
    id: idProp,
    workspaceId: idProp,
    decisionId: idProp,
    projectId: idProp,
    holdId: idProp,
    retentionRuleId: idProp,
    pinnedMaterialVersions: { type: "array", items: anyObject },
    reason: { type: "string" },
    placedBy: idProp,
    placedAt: isoProp,
    releasedAt: isoProp,
    releasedBy: idProp,
    active: { type: "boolean" },
  },
};

const retentionCheckOutputSchema: JsonSchema = {
  type: "object",
  additionalProperties: false,
  required: ["decisionId", "allowed", "blockedBy", "holdIds", "protectedScopes", "pinnedMaterialVersions", "reason", "litigationDiscoveryNotice"],
  properties: {
    decisionId: idProp,
    allowed: { type: "boolean" },
    blockedBy: { enum: ["hold", "rule", null] },
    holdIds: { type: "array", items: { type: "string" } },
    ruleId: idProp,
    protectedScopes: { type: "array", items: { type: "string", enum: ["decision", "rationale", "evidence", "pinned_materials"] } },
    pinnedMaterialVersions: { type: "array", items: anyObject },
    reason: { type: "string" },
    litigationDiscoveryNotice: { type: "string" },
  },
};

export function createDecisionGovernanceCapabilities(options: {
  typesService: DecisionTypesService;
  reviewService: DecisionReviewGovernanceService;
  measuresService: DecisionMeasuresService;
  memberAvailability: (context: ExecutionContext) => Availability;
}): Capability[] {
  const { typesService, reviewService, measuresService, memberAvailability } = options;

  const defineMember = <Input>(
    definition: CapabilityDefinition,
    run: (input: Input, context: ExecutionContext) => Promise<unknown>,
  ): Capability => ({
    definition,
    availability: memberAvailability,
    run: run as Capability["run"],
  });

  const defineAdmin = <Input>(
    definition: CapabilityDefinition,
    run: (input: Input, context: ExecutionContext) => Promise<unknown>,
  ): Capability => ({
    definition,
    run: run as Capability["run"],
  });

  return [
    // -------------------------------------------------------------------------
    // Decision Types (Z.10, DEC-BP-040)
    // -------------------------------------------------------------------------
    defineMember<{ enabledOnly?: boolean; starterOnly?: boolean }>(
      {
        ...base,
        id: DECISION_CAPABILITIES.typeList,
        kind: "query",
        effect: "none",
        idempotent: true,
        channels: [...allChannels],
        requires: { scopes: ["read"] },
        acts: [{ act: "read", resource: DECISION_TYPE_RESOURCE }],
        description: "Lists configured organization decision types including required materials, BP56 form references, rationale rules, review periods, execution targets, and outcome ladder steps.",
        input: {
          type: "object",
          additionalProperties: false,
          properties: {
            enabledOnly: { type: "boolean", description: "Return only enabled decision types." },
            starterOnly: { type: "boolean", description: "Return only types seeded from starter templates." },
          },
        },
        output: {
          type: "object",
          additionalProperties: false,
          required: ["types"],
          properties: {
            types: { type: "array", items: decisionTypeViewSchema },
          },
        },
      },
      async (input, context) => ({ types: await typesService.listTypes(context, input) }),
    ),

    defineMember<{ id: string }>(
      {
        ...base,
        id: DECISION_CAPABILITIES.typeGet,
        kind: "query",
        effect: "none",
        idempotent: true,
        channels: [...allChannels],
        requires: { scopes: ["read"] },
        acts: [{ act: "read", resource: DECISION_TYPE_RESOURCE, target: "id" }],
        description: "Reads one organization decision type definition by id or slug, returning its required materials, rationale rule, review period, retention rule, execution target, and outcome steps.",
        input: {
          type: "object",
          additionalProperties: false,
          required: ["id"],
          properties: {
            id: { type: "string", minLength: 1, maxLength: 200, description: "Decision type id or slug." },
          },
        },
        output: decisionTypeViewSchema,
      },
      (input, context) => typesService.getType(context, input.id),
    ),

    defineAdmin<UpsertDecisionTypeInput>(
      {
        ...base,
        id: DECISION_CAPABILITIES.typeUpsert,
        kind: "command",
        effect: "write",
        idempotent: true,
        audited: true,
        administrative: true,
        channels: [...adminChannels],
        leftOut: administrationLeftOut,
        requires: { scopes: ["write"] },
        acts: [{ act: "edit", resource: DECISION_TYPE_RESOURCE }],
        description: "Creates or updates an organization decision type in the project governance settings with examples, required materials, BP56 form template, brief template, rationale requirement, review period, retention rule, execution target, and outcome steps.",
        input: {
          type: "object",
          additionalProperties: false,
          required: ["slug", "name"],
          properties: {
            id: idProp,
            slug: { type: "string", minLength: 1, maxLength: 80, description: "Stable lowercase slug identifying the decision type." },
            name: { type: "string", minLength: 1, maxLength: 200, description: "Display name of the decision type." },
            description: { type: "string", maxLength: 2000 },
            examples: stringList,
            requiredMaterials: stringList,
            formTemplateId: { anyOf: [idProp, { type: "null" }] },
            briefTemplate: { anyOf: [{ type: "string", maxLength: 8000 }, { type: "null" }] },
            rationaleRequired: { type: "boolean" },
            reviewPeriodDays: { anyOf: [{ type: "integer", minimum: 0, maximum: 3650 }, { type: "null" }] },
            defaultSensitivityLabelId: { anyOf: [idProp, { type: "null" }] },
            retentionRuleId: { anyOf: [idProp, { type: "null" }] },
            executionTargetKind: { type: "string", enum: [...GOVERNANCE_EXECUTION_TARGET_KINDS] },
            executionTargetId: { anyOf: [idProp, { type: "null" }] },
            outcomeSteps: { type: "array", items: outcomeStepDefinitionSchema },
            approvalTemplateId: { anyOf: [idProp, { type: "null" }] },
            starterKey: { anyOf: [idProp, { type: "null" }] },
            enabled: { type: "boolean" },
          },
        },
        output: decisionTypeViewSchema,
      },
      (input, context) => typesService.upsertType(context, input),
    ),

    defineAdmin<{ id: string }>(
      {
        ...base,
        id: DECISION_CAPABILITIES.typeDelete,
        kind: "command",
        effect: "destructive",
        idempotent: true,
        audited: true,
        administrative: true,
        channels: [...adminChannels],
        leftOut: administrationLeftOut,
        requires: { scopes: ["write"] },
        acts: [{ act: "delete", resource: DECISION_TYPE_RESOURCE, target: "id" }],
        description: "Deletes an organization decision type configuration by id or slug without deleting historical decisions that referenced it.",
        input: {
          type: "object",
          additionalProperties: false,
          required: ["id"],
          properties: {
            id: { type: "string", minLength: 1, maxLength: 200, description: "Decision type id or slug to delete." },
          },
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
      (input, context) => typesService.deleteType(context, input.id),
    ),

    defineAdmin<{ locale?: string; overwriteExisting?: boolean }>(
      {
        ...base,
        id: DECISION_CAPABILITIES.typeSeedStarters,
        kind: "command",
        effect: "write",
        idempotent: true,
        audited: true,
        administrative: true,
        channels: [...adminChannels],
        leftOut: administrationLeftOut,
        requires: { scopes: ["write"] },
        acts: [{ act: "create", resource: DECISION_TYPE_RESOURCE }],
        description: "Seeds the 11 standard translated starter decision types (purchase, expense_exception, customer_discount, hiring, contract_signature, project_go_no_go, policy_exception, supplier_selection, incident_response, ai_release_promotion, aiops_plan) in English or Chinese without requiring any AI model.",
        input: {
          type: "object",
          additionalProperties: false,
          properties: {
            locale: { type: "string", maxLength: 20, description: "Optional locale tag such as en-US or zh-CN." },
            overwriteExisting: { type: "boolean", description: "When true, refreshes existing starter slugs with default text and steps." },
          },
        },
        output: {
          type: "object",
          additionalProperties: false,
          required: ["created", "updated", "skipped", "types"],
          properties: {
            created: { type: "integer", minimum: 0 },
            updated: { type: "integer", minimum: 0 },
            skipped: { type: "integer", minimum: 0 },
            types: { type: "array", items: decisionTypeViewSchema },
          },
        },
      },
      (input, context) => typesService.seedStarters(context, input),
    ),

    // -------------------------------------------------------------------------
    // Post-Decision Reviews (Z.7, DEC-BP-041, DEC-BP-AT-06)
    // -------------------------------------------------------------------------
    defineMember<{ decisionId: string; dueAt?: string | number; reviewPeriodDays?: number; broughtForwardReason?: string }>(
      {
        ...base,
        id: DECISION_CAPABILITIES.reviewSchedule,
        kind: "command",
        effect: "write",
        idempotent: true,
        channels: [...allChannels],
        requires: { scopes: ["write"] },
        acts: [{ act: "edit", resource: DECISION_REVIEW_RESOURCE, target: "decisionId" }],
        description: "Schedules or updates a post-decision review for a decided decision based on its type reviewPeriodDays, an explicit dueAt timestamp, or an early bring-forward watch trigger reason.",
        input: {
          type: "object",
          additionalProperties: false,
          required: ["decisionId"],
          properties: {
            decisionId: idProp,
            dueAt: { anyOf: [isoProp, { type: "integer", minimum: 0 }] },
            reviewPeriodDays: { type: "integer", minimum: 0, maximum: 3650 },
            broughtForwardReason: { type: "string", maxLength: 1000 },
          },
        },
        output: decisionReviewViewSchema,
      },
      (input, context) => reviewService.scheduleReview(context, input),
    ),

    defineMember<{ asOf?: string | number; decisionId?: string; broughtForwardReason?: string }>(
      {
        ...base,
        id: DECISION_CAPABILITIES.reviewTriggerDue,
        kind: "command",
        effect: "write",
        idempotent: true,
        channels: [...allChannels],
        requires: { scopes: ["write"] },
        acts: [{ act: "edit", resource: DECISION_REVIEW_RESOURCE }],
        description: "Triggers scheduled post-decision reviews whose due date has arrived (or brings one forward), compiling expected versus actual outcomes while isolating unknown outcomes, sending one P2 attention item to the owner, and publishing projects.review.due.",
        input: {
          type: "object",
          additionalProperties: false,
          properties: {
            asOf: { anyOf: [isoProp, { type: "integer", minimum: 0 }] },
            decisionId: idProp,
            broughtForwardReason: { type: "string", maxLength: 1000 },
          },
        },
        output: {
          type: "object",
          additionalProperties: false,
          required: ["triggered", "skippedCount"],
          properties: {
            triggered: { type: "array", items: decisionReviewViewSchema },
            skippedCount: { type: "integer", minimum: 0 },
          },
        },
      },
      (input, context) => reviewService.triggerDueReviews(context, input),
    ),

    defineMember<{ reviewId: string }>(
      {
        ...base,
        id: DECISION_CAPABILITIES.reviewGet,
        kind: "query",
        effect: "none",
        idempotent: true,
        channels: [...allChannels],
        requires: { scopes: ["read"] },
        acts: [{ act: "read", resource: DECISION_REVIEW_RESOURCE, target: "reviewId" }],
        description: "Reads one post-decision review record including expected versus actual summary, isolated unknown outcomes, material changes since knownAt, verdict, and lessons learned under live decision visibility.",
        input: {
          type: "object",
          additionalProperties: false,
          required: ["reviewId"],
          properties: {
            reviewId: idProp,
          },
        },
        output: decisionReviewViewSchema,
      },
      (input, context) => reviewService.getReview(context, input.reviewId),
    ),

    defineMember<{ decisionId?: string; status?: DecisionReviewStatus; limit?: number }>(
      {
        ...base,
        id: DECISION_CAPABILITIES.reviewList,
        kind: "query",
        effect: "none",
        idempotent: true,
        channels: [...allChannels],
        requires: { scopes: ["read"] },
        acts: [{ act: "read", resource: DECISION_REVIEW_RESOURCE }],
        description: "Lists post-decision reviews visible to the caller, filtered optionally by decisionId or status. Strictly scoped to decisions the caller may read and never exposes per-person comparisons.",
        input: {
          type: "object",
          additionalProperties: false,
          properties: {
            decisionId: idProp,
            status: { type: "string", enum: [...DECISION_REVIEW_STATUSES] },
            limit: { type: "integer", minimum: 1, maximum: 200 },
          },
        },
        output: {
          type: "object",
          additionalProperties: false,
          required: ["reviews"],
          properties: {
            reviews: { type: "array", items: decisionReviewViewSchema },
          },
        },
      },
      async (input, context) => ({ reviews: await reviewService.listReviews(context, input) }),
    ),

    defineMember<{ reviewId?: string; decisionId?: string; verdict: DecisionReviewVerdict; lessonsLearned: string }>(
      {
        ...base,
        id: DECISION_CAPABILITIES.reviewComplete,
        kind: "command",
        effect: "write",
        idempotent: false,
        audited: true,
        channels: [...allChannels],
        requires: { scopes: ["write"] },
        acts: [{ act: "edit", resource: DECISION_REVIEW_RESOURCE }],
        description: "Completes a post-decision review as the decision owner or named decider, recording the verdict (kept, adjusted, or reversed) and lessons learned, marking the decision reviewed, and publishing projects.review.completed.",
        input: {
          type: "object",
          additionalProperties: false,
          required: ["verdict", "lessonsLearned"],
          properties: {
            reviewId: idProp,
            decisionId: idProp,
            verdict: { type: "string", enum: [...DECISION_REVIEW_VERDICTS] },
            lessonsLearned: { type: "string", minLength: 1, maxLength: 4000 },
          },
        },
        output: decisionReviewViewSchema,
      },
      (input, context) => reviewService.completeReview(context, input),
    ),

    // -------------------------------------------------------------------------
    // Context Completeness (Z.8, DEC-BP-042)
    // -------------------------------------------------------------------------
    defineMember<{ decisionId: string }>(
      {
        ...base,
        id: DECISION_CAPABILITIES.contextCompleteness,
        kind: "query",
        effect: "none",
        idempotent: true,
        channels: [...allChannels],
        requires: { scopes: ["read"] },
        acts: [{ act: "read", resource: DECISION_RESOURCE, target: "decisionId" }],
        description: "Evaluates live context completeness for a decision under caller read permissions, reporting observed internal materials, external references, Z.14 accumulation paths, known gaps, and plain partial-context warnings.",
        input: {
          type: "object",
          additionalProperties: false,
          required: ["decisionId"],
          properties: {
            decisionId: idProp,
          },
        },
        output: completenessOutputSchema,
      },
      (input, context) => reviewService.getContextCompleteness(context, input.decisionId),
    ),

    // -------------------------------------------------------------------------
    // Value Measures in Admin Reporting (Z.9, Z.11, DEC-BP-043, DEC-BP-045, DEC-BP-AT-07)
    // -------------------------------------------------------------------------
    defineAdmin<DecisionMeasuresInput>(
      {
        ...base,
        id: DECISION_CAPABILITIES.measuresSummary,
        kind: "query",
        effect: "none",
        idempotent: true,
        administrative: true,
        channels: [...adminChannels],
        leftOut: administrationLeftOut,
        requires: { scopes: ["read"] },
        acts: [{ act: "read", resource: DECISION_MEASURES_RESOURCE }],
        description: "Returns aggregate decision value measures strictly by decision type, department, and process under S.1 minimum group size and complementary suppression. Separates decider wait time, isolates unknown outcomes, breaks down Z.14 paths and Z.3a agent shares, and never scores or compares individuals.",
        input: {
          type: "object",
          additionalProperties: false,
          properties: {
            decisionTypeId: idProp,
            departmentId: idProp,
            processId: idProp,
            from: { anyOf: [isoProp, { type: "integer", minimum: 0 }] },
            to: { anyOf: [isoProp, { type: "integer", minimum: 0 }] },
            includeDescendants: { type: "boolean" },
          },
        },
        output: {
          type: "object",
          additionalProperties: false,
          required: ["workspace", "minimumGroupSize", "privacyNotice", "filters", "overall", "byDepartment", "byDecisionType", "guardrailMetrics"],
          properties: {
            workspace: idProp,
            minimumGroupSize: { type: "integer", minimum: 5 },
            privacyNotice: { type: "string" },
            filters: anyObject,
            overall: anyObject,
            byDepartment: { type: "array", items: anyObject },
            byDecisionType: { type: "array", items: anyObject },
            guardrailMetrics: anyObject,
          },
        },
      },
      (input, context) => measuresService.getMeasuresSummary(context, input),
    ),

    // -------------------------------------------------------------------------
    // BP21 Retention & Legal Holds for Decisions (Z.9, DEC-BP-044, DEC-BP-AT-08)
    // -------------------------------------------------------------------------
    defineAdmin<{ decisionId?: string; projectId?: string; retentionRuleId?: string; reason: string; name?: string }>(
      {
        ...base,
        id: DECISION_CAPABILITIES.governanceHoldPlace,
        kind: "command",
        effect: "write",
        idempotent: false,
        audited: true,
        administrative: true,
        channels: [...adminChannels],
        leftOut: administrationLeftOut,
        requires: { scopes: ["write"] },
        acts: [{ act: "set_policy", resource: DECISION_HOLD_RESOURCE }],
        description: "Places a legal hold on a decision or project integrated with BP21 retention holds, preserving covered decisions, recorded rationale, evidence, and pinned versions of all cited materials past retention expiry until released.",
        input: {
          type: "object",
          additionalProperties: false,
          required: ["reason"],
          properties: {
            decisionId: idProp,
            projectId: idProp,
            retentionRuleId: idProp,
            reason: { type: "string", minLength: 1, maxLength: 2000 },
            name: { type: "string", minLength: 1, maxLength: 120 },
          },
        },
        output: retentionHoldViewSchema,
      },
      (input, context) => reviewService.placeHold(context, input),
    ),

    defineAdmin<{ holdRecordId: string; releaseReason?: string }>(
      {
        ...base,
        id: DECISION_CAPABILITIES.governanceHoldRelease,
        kind: "command",
        effect: "write",
        idempotent: true,
        audited: true,
        administrative: true,
        channels: [...adminChannels],
        leftOut: administrationLeftOut,
        requires: { scopes: ["write"] },
        acts: [{ act: "revoke", resource: DECISION_HOLD_RESOURCE, target: "holdRecordId" }],
        description: "Releases an active decision or project legal hold and its paired BP21 hold so normal retention rules resume governing covered decisions and pinned materials.",
        input: {
          type: "object",
          additionalProperties: false,
          required: ["holdRecordId"],
          properties: {
            holdRecordId: idProp,
            releaseReason: { type: "string", maxLength: 1000 },
          },
        },
        output: retentionHoldViewSchema,
      },
      (input, context) => reviewService.releaseHold(context, input),
    ),

    defineAdmin<{ decisionId?: string; projectId?: string; activeOnly?: boolean }>(
      {
        ...base,
        id: DECISION_CAPABILITIES.governanceHoldList,
        kind: "query",
        effect: "none",
        idempotent: true,
        administrative: true,
        channels: [...adminChannels],
        leftOut: administrationLeftOut,
        requires: { scopes: ["read"] },
        acts: [{ act: "read", resource: DECISION_HOLD_RESOURCE }],
        description: "Lists decision and project legal holds along with the pinned material versions protected under each hold and litigation-discovery status.",
        input: {
          type: "object",
          additionalProperties: false,
          properties: {
            decisionId: idProp,
            projectId: idProp,
            activeOnly: { type: "boolean" },
          },
        },
        output: {
          type: "object",
          additionalProperties: false,
          required: ["holds"],
          properties: {
            holds: { type: "array", items: retentionHoldViewSchema },
          },
        },
      },
      async (input, context) => ({ holds: await reviewService.listHolds(context, input) }),
    ),

    defineAdmin<{ decisionId: string; materialResourceId?: string; materialRevision?: string; asOf?: string | number }>(
      {
        ...base,
        id: DECISION_CAPABILITIES.governanceRetentionCheck,
        kind: "query",
        effect: "none",
        idempotent: true,
        administrative: true,
        channels: [...adminChannels],
        leftOut: administrationLeftOut,
        requires: { scopes: ["read"] },
        acts: [{ act: "read", resource: DECISION_HOLD_RESOURCE, target: "decisionId" }],
        description: "Evaluates whether a decision, its rationale, evidence, and pinned material versions may be deleted by policy at a given time under active BP21 legal holds and retention rules.",
        input: {
          type: "object",
          additionalProperties: false,
          required: ["decisionId"],
          properties: {
            decisionId: idProp,
            materialResourceId: idProp,
            materialRevision: { type: "string", maxLength: 120 },
            asOf: { anyOf: [isoProp, { type: "integer", minimum: 0 }] },
          },
        },
        output: retentionCheckOutputSchema,
      },
      (input, context) => reviewService.checkRetention(context, input),
    ),
  ];
}
