import { pinnedAnchorSchema } from "@open-workspace/core/anchors";
import type { Availability, CapabilityDefinition, JsonSchema } from "@open-workspace/core/capability";
import type { ExecutionContext } from "@open-workspace/core/context";
import {
  CONTEXT_GAP_KINDS,
  DECISION_CAPABILITIES,
  DECISION_SCOPES,
  DECISION_STATES,
  decisionPolicyPinSchema,
  GRADED_OUTCOME_STATES,
  contextCompletenessSchema,
  type DecisionScope,
} from "@open-workspace/core/decisions";
import type { EventDefinition } from "@open-workspace/core/event";
import type { Capability } from "@open-workspace/server-core/capabilities";
import {
  BRIEF_GENERATOR_KINDS,
  CONDITION_WATCH_STATUSES,
  type BriefGeneratorKind,
  type ConditionWatchStatus,
} from "./brief-repository.ts";
import {
  BRIEF_EVENTS,
  type DecisionBriefService,
  type DraftRationaleInput,
  type GenerateBriefInput,
  type GetBriefInput,
  type ListBriefsInput,
  type RationaleHistoryInput,
  type RecordRationaleInput,
  type ShareBriefInput,
} from "./brief-service.ts";
import type {
  AddConditionInput,
  ExceptionCountInput,
  ListConditionsInput,
  PrecedentSearchInput,
  PrecedentService,
} from "./precedent-service.ts";
import { DECISION_RESOURCE } from "./service.ts";

/*
 * BP75 — Capability & Event declarations for Decision Briefs (Z.4), Drafted/Bitemporal Rationale
 * (Z.5), Precedent Search (Z.6), and Z.17 E.5 Explicit Conditions / Recurring One-Off Exceptions.
 * Served identically over HTTP, MCP, CLI, and Flows.
 */

export const DECISION_BRIEF_CAPABILITIES = {
  briefGenerate: "decisions.brief.generate",
  briefGet: "decisions.brief.get",
  briefList: "decisions.brief.list",
  briefShare: "decisions.brief.share",
  rationaleDraft: "decisions.rationale.draft",
  rationaleRecord: "decisions.rationale.record",
  rationaleHistory: "decisions.rationale.history",
  precedentSearch: DECISION_CAPABILITIES.precedentSearch,
  precedentExceptionCount: "decisions.precedent.exceptionCount",
  conditionAdd: "decisions.condition.add",
  conditionList: "decisions.condition.list",
} as const;

const base = { version: 1, module: "decisions", execution: "inline", openWorld: false } as const;
const allChannels = ["http", "mcp", "cli", "automation"] as const;
const idProp: JsonSchema = { type: "string", minLength: 1, maxLength: 200 };
const isoProp: JsonSchema = { type: "string", minLength: 4, maxLength: 64 };
const stringList: JsonSchema = { type: "array", items: { type: "string", minLength: 1 } };

const eventObj = (properties: Record<string, JsonSchema>, required: string[]): JsonSchema & { type: "object" } => ({
  type: "object",
  additionalProperties: false,
  required,
  properties,
});

const conditionViewSchema: JsonSchema = {
  type: "object",
  additionalProperties: false,
  required: [
    "id",
    "workspaceId",
    "decisionId",
    "conditionText",
    "watchable",
    "watchStatus",
    "scope",
    "scopeLabel",
    "createdAt",
    "createdBy",
  ],
  properties: {
    id: idProp,
    workspaceId: idProp,
    decisionId: idProp,
    optionId: idProp,
    optionVersion: { type: "integer", minimum: 1 },
    conditionText: { type: "string", minLength: 1 },
    watchable: { type: "boolean" },
    watchStatus: { type: "string", enum: [...CONDITION_WATCH_STATUSES] },
    sourceEvidenceId: idProp,
    scope: { type: "string", enum: [...DECISION_SCOPES] },
    scopeLabel: { type: "string", minLength: 1 },
    effectiveUntil: isoProp,
    policyId: idProp,
    createdAt: isoProp,
    createdBy: idProp,
    supersededAt: isoProp,
  },
};

const precedentMatchSchema: JsonSchema = {
  type: "object",
  additionalProperties: false,
  required: [
    "decisionId",
    "question",
    "state",
    "scope",
    "scopeLabel",
    "isStandingPolicy",
    "similarityScore",
    "conditions",
    "rankingMode",
  ],
  properties: {
    decisionId: idProp,
    question: { type: "string" },
    typeId: { type: "string" },
    state: { type: "string", enum: [...DECISION_STATES] },
    scope: { type: "string", enum: [...DECISION_SCOPES] },
    scopeLabel: { type: "string" },
    isStandingPolicy: { type: "boolean" },
    cautionNote: { type: "string" },
    chosenOptionTitle: { type: "string" },
    rationale: { type: "string" },
    decidedAt: isoProp,
    effectiveFrom: isoProp,
    effectiveUntil: isoProp,
    supersedesDecisionId: idProp,
    supersededByDecisionId: idProp,
    reviewOutcome: { type: "string", enum: ["kept", "adjusted", "reversed"] },
    gradedOutcome: { type: "string", enum: [...GRADED_OUTCOME_STATES] },
    similarityScore: { type: "number", minimum: 0, maximum: 1 },
    knownAt: isoProp,
    inForceAtKnownAt: { type: "boolean" },
    inForceAtQueryTime: { type: "boolean" },
    conditions: { type: "array", items: conditionViewSchema },
    policyIds: stringList,
    rankingMode: { type: "string", enum: ["semantic", "deterministic"] },
    redactedMaterialCount: { type: "integer", minimum: 0 },
    contextCompleteness: contextCompletenessSchema,
  },
};

const briefOptionTradeoffSchema: JsonSchema = {
  type: "object",
  additionalProperties: false,
  required: ["optionId", "optionVersion", "title", "summary", "pros", "cons"],
  properties: {
    optionId: idProp,
    optionVersion: { type: "integer", minimum: 1 },
    title: { type: "string" },
    summary: { type: "string" },
    pros: { type: "array", items: { type: "string" } },
    cons: { type: "array", items: { type: "string" } },
    risks: { type: "array", items: { type: "string" } },
    cost: { type: "string" },
    needs: { type: "array", items: { type: "string" } },
    closesAt: isoProp,
  },
};

const briefRecommendationSchema: JsonSchema = {
  type: "object",
  additionalProperties: false,
  required: [
    "optionId",
    "optionVersion",
    "confidence",
    "summary",
    "strongestArgumentAgainst",
    "whatWouldChangeIt",
  ],
  properties: {
    optionId: idProp,
    optionVersion: { type: "integer", minimum: 1 },
    optionTitle: { type: "string" },
    confidence: { type: "number", minimum: 0, maximum: 1 },
    summary: { type: "string" },
    strongestArgumentAgainst: { type: "string" },
    whatWouldChangeIt: { type: "string" },
  },
};

const briefSourceItemSchema: JsonSchema = {
  type: "object",
  additionalProperties: false,
  required: ["title", "inConflict"],
  properties: {
    id: idProp,
    title: { type: "string" },
    kind: { type: "string" },
    pinned: pinnedAnchorSchema,
    knownAt: isoProp,
    stale: { type: "boolean" },
    inConflict: { type: "boolean" },
    conflictSummary: { type: "string" },
  },
};

const briefConflictItemSchema: JsonSchema = {
  type: "object",
  additionalProperties: false,
  required: ["conflictId", "summary"],
  properties: {
    conflictId: idProp,
    entityLabel: { type: "string" },
    attribute: { type: "string" },
    summary: { type: "string" },
    knownAt: isoProp,
  },
};

const contextGapSchema: JsonSchema = {
  type: "object",
  additionalProperties: false,
  required: ["kind", "description"],
  properties: {
    kind: { type: "string", enum: [...CONTEXT_GAP_KINDS] },
    description: { type: "string" },
    source: { type: "string" },
  },
};

const briefContentSchema: JsonSchema = {
  type: "object",
  additionalProperties: false,
  required: [
    "question",
    "optionsAndTradeoffs",
    "citedPrecedents",
    "applicablePoliciesInForce",
    "sourcesWithKnownAtAndConflicts",
    "knowledgeConflicts",
    "unknowns",
    "contextCompletenessGaps",
    "partialOutsideWorkspace",
    "redactedMaterialCount",
    "explicitConditions",
  ],
  properties: {
    question: { type: "string" },
    deadlineAt: isoProp,
    optionsAndTradeoffs: { type: "array", items: briefOptionTradeoffSchema },
    recommendation: briefRecommendationSchema,
    citedPrecedents: { type: "array", items: precedentMatchSchema },
    applicablePoliciesInForce: { type: "array", items: decisionPolicyPinSchema },
    sourcesWithKnownAtAndConflicts: { type: "array", items: briefSourceItemSchema },
    knowledgeConflicts: { type: "array", items: briefConflictItemSchema },
    unknowns: { type: "array", items: { type: "string" } },
    contextCompletenessGaps: { type: "array", items: contextGapSchema },
    partialOutsideWorkspace: { type: "boolean" },
    partialContextBanner: { type: "string" },
    redactedMaterialCount: { type: "integer", minimum: 0 },
    explicitConditions: { type: "array", items: conditionViewSchema },
    shareNote: { type: "string" },
    sharedBy: idProp,
  },
};

const briefViewSchema: JsonSchema = {
  type: "object",
  additionalProperties: false,
  required: [
    "id",
    "workspaceId",
    "decisionId",
    "version",
    "generatedForUserId",
    "generatedByKind",
    "outputId",
    "aiLabeled",
    "knownAt",
    "templateKey",
    "brief",
    "sourceAccessFingerprint",
    "createdAt",
    "createdBy",
  ],
  properties: {
    id: idProp,
    workspaceId: idProp,
    decisionId: idProp,
    version: { type: "integer", minimum: 1 },
    generatedForUserId: idProp,
    generatedByKind: { type: "string", enum: [...BRIEF_GENERATOR_KINDS] },
    modelUse: { type: "string" },
    modelId: { type: "string" },
    outputId: idProp,
    aiLabeled: { type: "boolean" },
    aiLabel: { type: "string" },
    knownAt: isoProp,
    templateKey: { type: "string" },
    brief: briefContentSchema,
    sourceAccessFingerprint: { type: "string" },
    createdAt: isoProp,
    createdBy: idProp,
  },
};

const rationaleVersionViewSchema: JsonSchema = {
  type: "object",
  additionalProperties: false,
  required: [
    "id",
    "workspaceId",
    "decisionId",
    "version",
    "rationaleText",
    "draftedByModel",
    "editedByUser",
    "showInlineAiMark",
    "authorId",
    "validFrom",
    "recordedAt",
  ],
  properties: {
    id: idProp,
    workspaceId: idProp,
    decisionId: idProp,
    version: { type: "integer", minimum: 1 },
    rationaleText: { type: "string" },
    draftedByModel: { type: "boolean" },
    outputId: { type: "string" },
    editedByUser: { type: "boolean" },
    showInlineAiMark: { type: "boolean" },
    authorId: idProp,
    validFrom: isoProp,
    validTo: isoProp,
    recordedAt: isoProp,
    supersededAt: isoProp,
  },
};

export const decisionBriefEvents: EventDefinition[] = [
  {
    type: BRIEF_EVENTS.briefGenerated,
    version: 1,
    resource: DECISION_RESOURCE,
    description: "A one-page decision brief was compiled strictly under the target reader's live rights with AI disclosure and feedback outputId.",
    data: eventObj(
      {
        briefId: { type: "string", description: "Decision brief identifier." },
        decisionId: { type: "string", description: "Decision identifier." },
        version: { type: "integer", minimum: 1 },
        generatedForUserId: { type: "string", description: "User whose live rights scoped the brief." },
        generatedByKind: { type: "string", enum: [...BRIEF_GENERATOR_KINDS] },
        outputId: { type: "string", description: "Requirement X feedback output identifier." },
        aiLabeled: { type: "boolean" },
        templateKey: { type: "string" },
        redactedMaterialCount: { type: "integer", minimum: 0 },
      },
      [
        "briefId",
        "decisionId",
        "version",
        "generatedForUserId",
        "generatedByKind",
        "outputId",
        "aiLabeled",
        "templateKey",
        "redactedMaterialCount",
      ],
    ),
  },
  {
    type: BRIEF_EVENTS.briefShared,
    version: 1,
    resource: DECISION_RESOURCE,
    description: "A decision brief was shared with an authorized recipient after regenerating strictly under the recipient's live source rights.",
    data: eventObj(
      {
        briefId: { type: "string", description: "Recipient-scoped decision brief identifier." },
        sourceBriefId: { type: "string", description: "Originating brief identifier." },
        decisionId: { type: "string", description: "Decision identifier." },
        recipientUserId: { type: "string", description: "Recipient user identifier." },
        sharedBy: { type: "string", description: "User who shared the brief." },
        regeneratedForRecipient: { type: "boolean" },
        noteStored: { type: "boolean" },
        sharedAt: isoProp,
      },
      [
        "briefId",
        "sourceBriefId",
        "decisionId",
        "recipientUserId",
        "sharedBy",
        "regeneratedForRecipient",
        "noteStored",
        "sharedAt",
      ],
    ),
  },
  {
    type: BRIEF_EVENTS.rationaleRecorded,
    version: 1,
    resource: DECISION_RESOURCE,
    description: "A bitemporal rationale version was recorded for a decision, preserving prior history and updating W.2 inline AI disclosure state.",
    data: eventObj(
      {
        rationaleVersionId: { type: "string", description: "Rationale version identifier." },
        decisionId: { type: "string", description: "Decision identifier." },
        version: { type: "integer", minimum: 1 },
        draftedByModel: { type: "boolean" },
        editedByUser: { type: "boolean" },
        showInlineAiMark: { type: "boolean" },
        authorId: { type: "string" },
        recordedAt: isoProp,
      },
      [
        "rationaleVersionId",
        "decisionId",
        "version",
        "draftedByModel",
        "editedByUser",
        "showInlineAiMark",
        "authorId",
        "recordedAt",
      ],
    ),
  },
  {
    type: BRIEF_EVENTS.conditionAdded,
    version: 1,
    resource: DECISION_RESOURCE,
    description: "A structured explicit condition with watchability metadata and E.5 scope label was attached to a decision or option version.",
    data: eventObj(
      {
        conditionId: { type: "string", description: "Structured condition identifier." },
        decisionId: { type: "string", description: "Decision identifier." },
        optionId: { type: "string" },
        optionVersion: { type: "integer", minimum: 1 },
        conditionText: { type: "string" },
        watchable: { type: "boolean" },
        watchStatus: { type: "string", enum: [...CONDITION_WATCH_STATUSES] },
        scope: { type: "string", enum: [...DECISION_SCOPES] },
        scopeLabel: { type: "string" },
        policyId: { type: "string" },
      },
      ["conditionId", "decisionId", "conditionText", "watchable", "watchStatus", "scope", "scopeLabel"],
    ),
  },
];

export function createDecisionBriefCapabilities(options: {
  briefService: DecisionBriefService;
  precedentService: PrecedentService;
  memberAvailability: (context: ExecutionContext) => Availability;
}): Capability[] {
  const { briefService, precedentService, memberAvailability } = options;

  const define = <Input,>(
    definition: CapabilityDefinition,
    run: (input: Input, context: ExecutionContext) => Promise<unknown>,
    availability: Capability["availability"] = memberAvailability,
  ): Capability => ({
    definition,
    availability,
    run: run as Capability["run"],
  });

  return [
    define<GenerateBriefInput>(
      {
        ...base,
        id: DECISION_BRIEF_CAPABILITIES.briefGenerate,
        kind: "command",
        effect: "write",
        idempotent: false,
        channels: [...allChannels],
        requires: { scopes: ["write"] },
        acts: [{ act: "edit", resource: DECISION_RESOURCE, target: "decisionId" }],
        description:
          "Compiles a one-page decision brief strictly under the caller's live source rights with trade-offs, recommendation, counter-arguments, precedents with E.5 one-off scope labels, policies in force, sources with knownAt and Part U conflicts, context gaps, W AI label, and X feedback outputId. Refuses cleanly when no model is configured unless an outside agent submits an AI-labelled brief over MCP.",
        input: {
          type: "object",
          additionalProperties: false,
          required: ["decisionId"],
          properties: {
            decisionId: idProp,
            templateKey: { type: "string", minLength: 1, maxLength: 120 },
            knownAt: isoProp,
            generatedByKind: { type: "string", enum: [...BRIEF_GENERATOR_KINDS] },
            submittedBrief: {
              type: "object",
              additionalProperties: false,
              properties: {
                summary: { type: "string", maxLength: 4000 },
                modelId: { type: "string", maxLength: 200 },
                unknowns: stringList,
                optionsAndTradeoffs: {
                  type: "array",
                  items: {
                    type: "object",
                    additionalProperties: false,
                    required: ["optionId"],
                    properties: {
                      optionId: idProp,
                      optionVersion: { type: "integer", minimum: 1 },
                      pros: stringList,
                      cons: stringList,
                    },
                  },
                },
                recommendation: {
                  type: "object",
                  additionalProperties: false,
                  required: ["optionId"],
                  properties: {
                    optionId: idProp,
                    optionVersion: { type: "integer", minimum: 1 },
                    confidence: { type: "number", minimum: 0, maximum: 1 },
                    summary: { type: "string", maxLength: 2000 },
                    strongestArgumentAgainst: { type: "string", maxLength: 2000 },
                    whatWouldChangeIt: { type: "string", maxLength: 2000 },
                  },
                },
              },
            },
          },
        },
        output: briefViewSchema,
      },
      (input, context) => briefService.generateBrief(context, input),
      (context) => briefService.briefGenerateAvailability(context),
    ),

    define<GetBriefInput>(
      {
        ...base,
        id: DECISION_BRIEF_CAPABILITIES.briefGet,
        kind: "query",
        effect: "none",
        idempotent: true,
        channels: [...allChannels],
        requires: { scopes: ["read"] },
        acts: [{ act: "read", resource: DECISION_RESOURCE, target: "decisionId" }],
        description:
          "Reads the caller's latest or specified decision brief by id, re-checking live source and precedent read rights so revoked or restricted materials never leak.",
        input: {
          type: "object",
          additionalProperties: false,
          required: ["decisionId"],
          properties: {
            decisionId: idProp,
            briefId: idProp,
          },
        },
        output: briefViewSchema,
      },
      (input, context) => briefService.getBrief(context, input),
    ),

    define<ListBriefsInput>(
      {
        ...base,
        id: DECISION_BRIEF_CAPABILITIES.briefList,
        kind: "query",
        effect: "none",
        idempotent: true,
        channels: [...allChannels],
        requires: { scopes: ["read"] },
        acts: [{ act: "read", resource: DECISION_RESOURCE, target: "decisionId" }],
        description:
          "Lists decision brief versions generated for the signed-in caller on one readable decision, ordered newest first with live source-rights re-validation.",
        input: {
          type: "object",
          additionalProperties: false,
          required: ["decisionId"],
          properties: {
            decisionId: idProp,
            limit: { type: "integer", minimum: 1, maximum: 200 },
          },
        },
        output: {
          type: "object",
          additionalProperties: false,
          required: ["briefs"],
          properties: {
            briefs: { type: "array", items: briefViewSchema },
          },
        },
      },
      async (input, context) => ({ briefs: await briefService.listBriefs(context, input) }),
    ),

    define<ShareBriefInput>(
      {
        ...base,
        id: DECISION_BRIEF_CAPABILITIES.briefShare,
        kind: "command",
        effect: "write",
        idempotent: false,
        channels: [...allChannels],
        requires: { scopes: ["write"] },
        acts: [{ act: "share", resource: DECISION_RESOURCE, target: "decisionId" }],
        description:
          "Shares a decision brief with another workspace member by regenerating it strictly under the recipient's live source and precedent read rights, returning only sharing confirmation metadata to the sharer so recipient-private data never leaks, or refuses if the recipient lacks read access to the decision.",
        input: {
          type: "object",
          additionalProperties: false,
          required: ["decisionId", "recipientUserId"],
          properties: {
            decisionId: idProp,
            briefId: idProp,
            recipientUserId: idProp,
            note: { type: "string", maxLength: 1000 },
          },
        },
        output: {
          type: "object",
          additionalProperties: false,
          required: [
            "briefId",
            "decisionId",
            "recipientUserId",
            "regeneratedForRecipient",
            "sharedAt",
            "noteStored",
          ],
          properties: {
            briefId: idProp,
            decisionId: idProp,
            recipientUserId: idProp,
            regeneratedForRecipient: { type: "boolean" },
            sharedAt: isoProp,
            noteStored: { type: "boolean" },
          },
        },
      },
      (input, context) => briefService.shareBrief(context, input),
    ),

    define<DraftRationaleInput>(
      {
        ...base,
        id: DECISION_BRIEF_CAPABILITIES.rationaleDraft,
        kind: "command",
        effect: "write",
        idempotent: false,
        channels: [...allChannels],
        requires: { scopes: ["write"] },
        acts: [{ act: "edit", resource: DECISION_RESOURCE, target: "decisionId" }],
        description:
          "Drafts one or two concise sentences of decision rationale from the caller's authorized options, materials, and evidence when a model is configured, returning W AI label metadata and an X feedback outputId. Unavailable with not_configured when no model is configured.",
        input: {
          type: "object",
          additionalProperties: false,
          required: ["decisionId"],
          properties: {
            decisionId: idProp,
            optionId: idProp,
            optionVersion: { type: "integer", minimum: 1 },
          },
        },
        output: {
          type: "object",
          additionalProperties: false,
          required: [
            "decisionId",
            "rationaleText",
            "draftedByModel",
            "aiLabel",
            "modelUse",
            "modelId",
            "outputId",
            "generatedAt",
          ],
          properties: {
            decisionId: idProp,
            optionId: idProp,
            optionVersion: { type: "integer", minimum: 1 },
            rationaleText: { type: "string" },
            draftedByModel: { type: "boolean" },
            aiLabel: { type: "string" },
            modelUse: { type: "string" },
            modelId: { type: "string" },
            outputId: idProp,
            generatedAt: isoProp,
          },
        },
      },
      (input, context) => briefService.draftRationale(context, input),
      (context) => briefService.rationaleDraftAvailability(context),
    ),

    define<RecordRationaleInput>(
      {
        ...base,
        id: DECISION_BRIEF_CAPABILITIES.rationaleRecord,
        kind: "command",
        effect: "write",
        idempotent: false,
        channels: [...allChannels],
        requires: { scopes: ["write"] },
        acts: [{ act: "edit", resource: DECISION_RESOURCE, target: "decisionId" }],
        description:
          "Records or edits a decision's rationale as a new append-only bitemporal version, superseding prior validity while preserving history and clearing the W.2 inline AI mark once a person edits model-drafted text.",
        input: {
          type: "object",
          additionalProperties: false,
          required: ["decisionId", "rationaleText"],
          properties: {
            decisionId: idProp,
            rationaleText: { type: "string", minLength: 1, maxLength: 4000 },
            draftedByModel: { type: "boolean" },
            outputId: idProp,
            editedByUser: { type: "boolean" },
            validFrom: isoProp,
          },
        },
        output: rationaleVersionViewSchema,
      },
      (input, context) => briefService.recordRationale(context, input),
    ),

    define<RationaleHistoryInput>(
      {
        ...base,
        id: DECISION_BRIEF_CAPABILITIES.rationaleHistory,
        kind: "query",
        effect: "none",
        idempotent: true,
        channels: [...allChannels],
        requires: { scopes: ["read"] },
        acts: [{ act: "read", resource: DECISION_RESOURCE, target: "decisionId" }],
        description:
          "Returns bitemporal rationale version history for a readable decision, filterable by valid time (asOf) and record time (knownAt) with model-drafted and user-edited provenance flags.",
        input: {
          type: "object",
          additionalProperties: false,
          required: ["decisionId"],
          properties: {
            decisionId: idProp,
            asOf: isoProp,
            knownAt: isoProp,
            includeSuperseded: { type: "boolean" },
          },
        },
        output: {
          type: "object",
          additionalProperties: false,
          required: ["versions"],
          properties: {
            versions: { type: "array", items: rationaleVersionViewSchema },
          },
        },
      },
      async (input, context) => ({ versions: await briefService.getRationaleHistory(context, input) }),
    ),

    define<PrecedentSearchInput>(
      {
        ...base,
        id: DECISION_BRIEF_CAPABILITIES.precedentSearch,
        kind: "query",
        effect: "none",
        idempotent: true,
        channels: [...allChannels],
        requires: { scopes: ["read"] },
        acts: [{ act: "search", resource: DECISION_RESOURCE }],
        description:
          "Searches past workspace decisions strictly under the caller's live read rights by text, decision type, project, entities, scope, and bitemporal knownAt timestamp. Uses semantic ranking when a model is configured and deterministic type/entity/keyword/recency ranking with zero model calls otherwise, preserving E.5 one-off scope labels and explicit conditions.",
        input: {
          type: "object",
          additionalProperties: false,
          required: ["query"],
          properties: {
            query: { type: "string", maxLength: 500 },
            typeId: { type: "string", maxLength: 200 },
            projectId: idProp,
            entityIds: stringList,
            knownAt: isoProp,
            inForceAsOf: isoProp,
            scope: { type: "string", enum: [...DECISION_SCOPES] },
            excludeDecisionId: idProp,
            limit: { type: "integer", minimum: 1, maximum: 100 },
          },
        },
        output: {
          type: "object",
          additionalProperties: false,
          required: ["precedents", "rankingMode", "totalScanned"],
          properties: {
            precedents: { type: "array", items: precedentMatchSchema },
            rankingMode: { type: "string", enum: ["semantic", "deterministic"] },
            totalScanned: { type: "integer", minimum: 0 },
          },
        },
      },
      (input, context) => precedentService.searchPrecedents(context, input),
    ),

    define<ExceptionCountInput>(
      {
        ...base,
        id: DECISION_BRIEF_CAPABILITIES.precedentExceptionCount,
        kind: "query",
        effect: "none",
        idempotent: true,
        channels: [...allChannels],
        requires: { scopes: ["read"] },
        acts: [{ act: "read", resource: DECISION_RESOURCE }],
        description:
          "Counts recurring one-off (this_case_only) and standing policy exceptions across caller-readable decisions for a policyId within a configurable rolling window, flagging when a policy review should be proposed to the policy owner.",
        input: {
          type: "object",
          additionalProperties: false,
          required: ["policyId"],
          properties: {
            policyId: idProp,
            windowDays: { type: "integer", minimum: 1, maximum: 3650 },
            threshold: { type: "integer", minimum: 1, maximum: 1000 },
          },
        },
        output: {
          type: "object",
          additionalProperties: false,
          required: [
            "policyId",
            "oneOffCount",
            "standingExceptionCount",
            "windowDays",
            "threshold",
            "reviewRecommended",
            "decisionIds",
          ],
          properties: {
            policyId: idProp,
            oneOffCount: { type: "integer", minimum: 0 },
            standingExceptionCount: { type: "integer", minimum: 0 },
            windowDays: { type: "integer", minimum: 1 },
            threshold: { type: "integer", minimum: 1 },
            reviewRecommended: { type: "boolean" },
            proposalPrompt: { type: "string" },
            decisionIds: stringList,
          },
        },
      },
      (input, context) => precedentService.countPolicyExceptions(context, input),
    ),

    define<AddConditionInput>(
      {
        ...base,
        id: DECISION_BRIEF_CAPABILITIES.conditionAdd,
        kind: "command",
        effect: "write",
        idempotent: false,
        channels: [...allChannels],
        requires: { scopes: ["write"] },
        acts: [{ act: "edit", resource: DECISION_RESOURCE, target: "decisionId" }],
        description:
          "Adds an explicit structured condition (Z.17 E.5) to a decision or specific option version, automatically flagging watchable conditions (payments, dates, numeric thresholds) and recording E.5 scope and optional policyId.",
        input: {
          type: "object",
          additionalProperties: false,
          required: ["decisionId", "conditionText"],
          properties: {
            decisionId: idProp,
            optionId: idProp,
            optionVersion: { type: "integer", minimum: 1 },
            conditionText: { type: "string", minLength: 1, maxLength: 1000 },
            watchable: { type: "boolean" },
            watchStatus: { type: "string", enum: [...CONDITION_WATCH_STATUSES] },
            sourceEvidenceId: idProp,
            scope: { type: "string", enum: [...DECISION_SCOPES] },
            effectiveUntil: isoProp,
            policyId: idProp,
          },
        },
        output: conditionViewSchema,
      },
      (input, context) => precedentService.addCondition(context, input),
    ),

    define<ListConditionsInput>(
      {
        ...base,
        id: DECISION_BRIEF_CAPABILITIES.conditionList,
        kind: "query",
        effect: "none",
        idempotent: true,
        channels: [...allChannels],
        requires: { scopes: ["read"] },
        acts: [{ act: "read", resource: DECISION_RESOURCE, target: "decisionId" }],
        description:
          "Lists structured explicit conditions on a readable decision (merging stored decision_conditions, readable condition/stance evidence, and legacy choice conditions) with watchability status and E.5 scope labels.",
        input: {
          type: "object",
          additionalProperties: false,
          required: ["decisionId"],
          properties: {
            decisionId: idProp,
            optionId: idProp,
            optionVersion: { type: "integer", minimum: 1 },
            knownAt: isoProp,
            includeSuperseded: { type: "boolean" },
            watchableOnly: { type: "boolean" },
          },
        },
        output: {
          type: "object",
          additionalProperties: false,
          required: ["conditions"],
          properties: {
            conditions: { type: "array", items: conditionViewSchema },
          },
        },
      },
      async (input, context) => ({ conditions: await precedentService.listConditions(context, input) }),
    ),
  ];
}

// Re-export type helpers for route wiring
export type { BriefGeneratorKind, ConditionWatchStatus, DecisionScope };
