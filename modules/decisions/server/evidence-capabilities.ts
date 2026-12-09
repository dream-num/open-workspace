import { anchorResolutionResultSchema, pinnedAnchorSchema } from "@open-workspace/core/anchors";
import type { Availability, CapabilityDefinition, JsonSchema } from "@open-workspace/core/capability";
import type { ExecutionContext } from "@open-workspace/core/context";
import {
  DECISION_CAPABILITIES,
  DECISION_EVENTS,
  DECISION_SCOPES,
  DECISION_STATES,
  EVIDENCE_ASSERTIONS,
  EVIDENCE_KINDS,
  evidenceExplanationSchema,
  evidenceItemSchema,
  GRADED_OUTCOME_STATES,
  PROVENANCE_ACTIVITY_KINDS,
  RECOMMENDATION_ADOPTION_LABELS,
  STANCE_KINDS,
  type EvidenceAssertion,
  type EvidenceKind,
} from "@open-workspace/core/decisions";
import type { EventDefinition } from "@open-workspace/core/event";
import { passageAnchorQuoteSchema } from "@open-workspace/core/knowledge";
import type { ResourceUse } from "@open-workspace/core/resource";
import type { Capability } from "@open-workspace/server-core/capabilities";
import {
  DECISION_RESOURCE_TYPE,
  type AddEvidenceCommandInput,
  type ConfirmEvidenceCommandInput,
  type DecisionEvidenceService,
  type ListEvidenceQueryInput,
  type UpdateEvidenceCommandInput,
  type WithdrawEvidenceCommandInput,
} from "./evidence-service.ts";
import type { DecisionAnchorResolver } from "./knowledge-decision-anchor.ts";

/*
 * Decision Evidence & Anchor Capabilities & Events (BP89; Z.17 E.1–E.4, E.9, E.11, E.14, E.16):
 *   - Capabilities across HTTP, MCP, CLI, and Flows:
 *       decisions.evidence.add
 *       decisions.evidence.update
 *       decisions.evidence.withdraw
 *       decisions.evidence.list
 *       decisions.evidence.confirm
 *       decisions.evidence.explain
 *       decisions.evidence.mine (strictly caller-scoped "My inferred positions", ZERO cross-person query)
 *       decisions.anchor.resolve (live-rights `decision` anchor resolution without existence oracle)
 *   - Declared events:
 *       decisions.evidence.added
 *       decisions.evidence.confirmed
 *       decisions.evidence.withdrawn
 *       decisions.evidence.corrected
 */

const base = { version: 1, module: "decisions", execution: "inline", openWorld: false } as const;
const allChannels = ["http", "mcp", "cli", "automation"] as const;
const idProp: JsonSchema = { type: "string", minLength: 1, maxLength: 200 };
const isoProp: JsonSchema = { type: "string", minLength: 4, maxLength: 64 };
const stringList: JsonSchema = { type: "array", items: { type: "string", minLength: 1 } };
const unitInterval: JsonSchema = { type: "number", minimum: 0, maximum: 1 };
const freeObject: JsonSchema = { type: "object", additionalProperties: true };

const eventObj = (properties: Record<string, JsonSchema>, required: string[]): JsonSchema & { type: "object" } => ({
  type: "object",
  additionalProperties: false,
  required,
  properties,
});

const provenanceInputSchema: JsonSchema = {
  type: "object",
  additionalProperties: false,
  properties: {
    wasAttributedTo: idProp,
    wasGeneratedBy: {
      type: "object",
      additionalProperties: false,
      properties: {
        kind: { type: "string", enum: [...PROVENANCE_ACTIVITY_KINDS] },
        actorId: idProp,
        useId: idProp,
        modelId: idProp,
        releaseId: idProp,
        agentId: idProp,
        delegationId: idProp,
        sourcePlatform: idProp,
      },
    },
    wasDerivedFrom: stringList,
    generatedAtTime: isoProp,
    assertion: { type: "string", enum: [...EVIDENCE_ASSERTIONS] },
    confidence: unitInterval,
  },
};

const recommendationLabelViewSchema: JsonSchema = {
  type: "object",
  additionalProperties: false,
  required: [
    "id",
    "workspaceId",
    "decisionId",
    "recommendationId",
    "optionId",
    "recommendedVersion",
    "chosenOptionId",
    "adoptionLabel",
    "byId",
    "byKind",
    "decidedAt",
    "recordedAt",
  ],
  properties: {
    id: idProp,
    workspaceId: idProp,
    decisionId: idProp,
    recommendationId: idProp,
    optionId: idProp,
    recommendedVersion: { type: "integer", minimum: 1 },
    chosenOptionId: idProp,
    chosenVersion: { type: "integer", minimum: 1 },
    adoptionLabel: { type: "string", enum: [...RECOMMENDATION_ADOPTION_LABELS] },
    preferencePair: {
      type: "object",
      additionalProperties: false,
      required: ["optionId", "recommendedVersion", "finalVersion"],
      properties: {
        optionId: idProp,
        recommendedVersion: { type: "integer", minimum: 1 },
        finalVersion: { type: "integer", minimum: 1 },
        recommendedSummary: { type: "string" },
        finalSummary: { type: "string" },
        proposingEvidenceId: idProp,
      },
    },
    byId: idProp,
    byKind: { type: "string", enum: ["person", "agent"] },
    onBehalfOf: idProp,
    decidedAt: { type: "number" },
    recordedAt: { type: "number" },
  },
};

const evidenceListEntrySchema: JsonSchema = {
  type: "object",
  additionalProperties: false,
  required: [
    "item",
    "rootOriginId",
    "sameSourceGroupId",
    "isRestatement",
    "restatementCount",
    "appearancesCount",
    "redacted",
  ],
  properties: {
    item: evidenceItemSchema,
    rootOriginId: idProp,
    sameSourceGroupId: idProp,
    isRestatement: { type: "boolean" },
    restatementCount: { type: "integer", minimum: 0 },
    appearancesCount: { type: "integer", minimum: 1 },
    redacted: { type: "boolean" },
    redactedReason: { type: "string" },
  },
};

const evidenceOriginGroupSchema: JsonSchema = {
  type: "object",
  additionalProperties: false,
  required: [
    "rootOriginId",
    "sameSourceGroupId",
    "sameSource",
    "appearancesCount",
    "restatementCount",
    "countsAsIndependent",
    "primaryItem",
    "restatements",
    "redacted",
  ],
  properties: {
    rootOriginId: idProp,
    sameSourceGroupId: idProp,
    sameSource: { type: "boolean" },
    appearancesCount: { type: "integer", minimum: 1 },
    restatementCount: { type: "integer", minimum: 0 },
    countsAsIndependent: { type: "boolean" },
    primaryItem: evidenceItemSchema,
    restatements: { type: "array", items: evidenceItemSchema },
    redacted: { type: "boolean" },
  },
};

const evidenceListOutputSchema: JsonSchema = {
  type: "object",
  additionalProperties: false,
  required: ["decisionId", "items", "entries", "groups", "summary", "recommendationLabels"],
  properties: {
    decisionId: idProp,
    items: { type: "array", items: evidenceItemSchema },
    entries: { type: "array", items: evidenceListEntrySchema },
    groups: { type: "array", items: evidenceOriginGroupSchema },
    summary: {
      type: "object",
      additionalProperties: false,
      required: [
        "totalAppearances",
        "independentCount",
        "independentConfirmations",
        "statedCount",
        "confirmedCount",
        "inferredCount",
        "rejectedCount",
        "redactedCount",
      ],
      properties: {
        totalAppearances: { type: "integer", minimum: 0 },
        independentCount: { type: "integer", minimum: 0 },
        independentConfirmations: { type: "integer", minimum: 0 },
        statedCount: { type: "integer", minimum: 0 },
        confirmedCount: { type: "integer", minimum: 0 },
        inferredCount: { type: "integer", minimum: 0 },
        rejectedCount: { type: "integer", minimum: 0 },
        redactedCount: { type: "integer", minimum: 0 },
      },
    },
    recommendationLabels: { type: "array", items: recommendationLabelViewSchema },
  },
};

export const decisionEvidenceEvents: EventDefinition[] = [
  {
    type: DECISION_EVENTS.evidenceAdded,
    version: 1,
    resource: DECISION_RESOURCE_TYPE,
    description: "A revision-pinned bitemporal evidence item was attached to a decision with W3C PROV-O provenance and stated or inferred assertion level.",
    data: eventObj({
      decisionId: { type: "string", description: "Decision id." },
      evidenceId: { type: "string", description: "Evidence item id." },
      kind: { type: "string", enum: [...EVIDENCE_KINDS] },
      assertion: { type: "string", enum: [...EVIDENCE_ASSERTIONS] },
      authorId: { type: "string", description: "Attributed author id (prov:wasAttributedTo)." },
      stance: { type: "string", enum: [...STANCE_KINDS] },
      optionId: { type: "string", description: "Optional target option id." },
      optionVersion: { type: "integer", minimum: 1 },
      derivedFrom: stringList,
      validFrom: { type: "string", description: "ISO-8601 valid-time start." },
      recordedAt: { type: "string", description: "ISO-8601 record-time timestamp." },
    }, ["decisionId", "evidenceId", "kind", "assertion", "authorId", "validFrom", "recordedAt"]),
  },
  {
    type: DECISION_EVENTS.evidenceConfirmed,
    version: 1,
    resource: DECISION_RESOURCE_TYPE,
    description: "An inferred evidence item was explicitly confirmed by the person concerned, appending a confirmed bitemporal version linked to the prior row.",
    data: eventObj({
      decisionId: { type: "string", description: "Decision id." },
      evidenceId: { type: "string", description: "Confirmed evidence version id." },
      priorEvidenceId: { type: "string", description: "Superseded inferred evidence item id." },
      kind: { type: "string", enum: [...EVIDENCE_KINDS] },
      assertion: { type: "string", enum: [...EVIDENCE_ASSERTIONS] },
      authorId: { type: "string", description: "Attributed author id." },
      actorId: { type: "string", description: "User id who confirmed the item." },
      note: { type: "string", description: "Optional confirmation note." },
      recordedAt: { type: "string", description: "ISO-8601 record-time timestamp." },
    }, ["decisionId", "evidenceId", "priorEvidenceId", "kind", "assertion", "authorId", "actorId", "recordedAt"]),
  },
  {
    type: DECISION_EVENTS.evidenceWithdrawn,
    version: 1,
    resource: DECISION_RESOURCE_TYPE,
    description: "An evidence item had its valid-time interval closed bitemporally without overwriting historical record-time rows.",
    data: eventObj({
      decisionId: { type: "string", description: "Decision id." },
      evidenceId: { type: "string", description: "Closed bitemporal version id." },
      priorEvidenceId: { type: "string", description: "Superseded active evidence item id." },
      kind: { type: "string", enum: [...EVIDENCE_KINDS] },
      authorId: { type: "string", description: "Attributed author id." },
      validTo: { type: "string", description: "ISO-8601 timestamp when validity ended." },
      reason: { type: "string", description: "Optional withdrawal reason." },
      recordedAt: { type: "string", description: "ISO-8601 record-time timestamp." },
    }, ["decisionId", "evidenceId", "priorEvidenceId", "kind", "authorId", "validTo", "recordedAt"]),
  },
  {
    type: DECISION_EVENTS.evidenceCorrected,
    version: 1,
    resource: DECISION_RESOURCE_TYPE,
    description: "An evidence item was corrected, replaced, or rejected bitemporally, superseding the prior record interval and appending a linked successor row.",
    data: eventObj({
      decisionId: { type: "string", description: "Decision id." },
      evidenceId: { type: "string", description: "New corrected or rejected evidence version id." },
      priorEvidenceId: { type: "string", description: "Superseded evidence item id." },
      kind: { type: "string", enum: [...EVIDENCE_KINDS] },
      stance: { type: "string", enum: [...STANCE_KINDS] },
      optionId: { type: "string", description: "Optional target option id." },
      optionVersion: { type: "integer", minimum: 1 },
      assertion: { type: "string", enum: [...EVIDENCE_ASSERTIONS] },
      authorId: { type: "string", description: "Attributed author id." },
      actorId: { type: "string", description: "Optional actor id who recorded the change." },
      note: { type: "string", description: "Optional correction or rejection note." },
      validFrom: { type: "string", description: "Optional ISO-8601 valid-time start." },
      recordedAt: { type: "string", description: "ISO-8601 record-time timestamp." },
    }, ["decisionId", "evidenceId", "priorEvidenceId", "kind", "assertion", "authorId", "recordedAt"]),
  },
];

export interface BuildEvidenceCapabilitiesOptions {
  service: DecisionEvidenceService;
  anchorResolver: DecisionAnchorResolver;
  resolveDecisionForEvidence: (workspaceId: string, evidenceId: string) => Promise<string | undefined>;
  memberAvailability: (context: ExecutionContext) => Availability;
}

export function buildEvidenceCapabilities(options: BuildEvidenceCapabilitiesOptions): Capability[] {
  const { service, anchorResolver, resolveDecisionForEvidence, memberAvailability } = options;
  const define = <Input,>(
    definition: CapabilityDefinition,
    run: (input: Input, context: ExecutionContext) => Promise<unknown>,
    extra?: Pick<Capability<Input>, "resources">,
  ): Capability => ({
    definition,
    availability: memberAvailability,
    ...(extra?.resources ? { resources: extra.resources as Capability["resources"] } : {}),
    run: run as Capability["run"],
  });

  const evidenceTargetResources = (action: "read" | "edit") =>
    async (input: { evidenceId: string }, context: ExecutionContext): Promise<ResourceUse[]> => {
      if (!input.evidenceId) return [];
      const decisionId = await resolveDecisionForEvidence(context.workspace, input.evidenceId);
      if (!decisionId) return [];
      return [{ resource: { workspace: context.workspace, type: DECISION_RESOURCE_TYPE, id: decisionId }, action }];
    };

  return [
    define<AddEvidenceCommandInput>({
      ...base,
      id: DECISION_CAPABILITIES.evidenceAdd,
      kind: "command",
      effect: "write",
      idempotent: false,
      channels: [...allChannels],
      requires: { scopes: ["write"] },
      acts: [{ act: "edit", resource: DECISION_RESOURCE_TYPE, target: "decisionId" }],
      description: "Attaches a revision-pinned bitemporal evidence item (proposal, position with stance, condition, fact, correction, withdrawal, or outcome step) to a decision and specific option version with W3C PROV-O provenance. Serves manual 'Use as evidence' with no model; outside-agent and model inferences are enforced as inferred.",
      input: {
        type: "object",
        additionalProperties: false,
        required: ["decisionId", "kind", "anchor"],
        properties: {
          decisionId: idProp,
          kind: { type: "string", enum: [...EVIDENCE_KINDS] },
          stance: { type: "string", enum: [...STANCE_KINDS] },
          optionId: idProp,
          optionVersion: { type: "integer", minimum: 1 },
          anchor: pinnedAnchorSchema,
          quote: passageAnchorQuoteSchema,
          authorId: idProp,
          authorKind: { type: "string", enum: ["person", "agent"] },
          validFrom: isoProp,
          validTo: isoProp,
          assertion: { type: "string", enum: [...EVIDENCE_ASSERTIONS] },
          conditions: stringList,
          scope: { type: "string", enum: [...DECISION_SCOPES] },
          outcomeStepKey: idProp,
          gradedOutcome: { type: "string", enum: [...GRADED_OUTCOME_STATES] },
          provenance: provenanceInputSchema,
          derivedFrom: stringList,
          confidence: unitInterval,
          summary: { type: "string", maxLength: 4000 },
          basis: stringList,
          metadata: freeObject,
        },
      },
      output: evidenceItemSchema,
    }, (input, context) => service.addEvidence(context, input)),

    define<UpdateEvidenceCommandInput>({
      ...base,
      id: DECISION_CAPABILITIES.evidenceUpdate,
      kind: "command",
      effect: "write",
      idempotent: false,
      channels: [...allChannels],
      requires: { scopes: ["write"] },
      acts: [{ act: "edit", resource: DECISION_RESOURCE_TYPE }],
      description: "Bitemporally corrects an active evidence item without overwriting history: closes the prior row's supersededAt record interval, appends a corrected version linked via prov:wasDerivedFrom, and emits decisions.evidence.corrected. Only the author may correct their own position.",
      input: {
        type: "object",
        additionalProperties: false,
        required: ["evidenceId"],
        properties: {
          evidenceId: idProp,
          stance: { type: "string", enum: [...STANCE_KINDS] },
          optionId: idProp,
          optionVersion: { type: "integer", minimum: 1 },
          anchor: pinnedAnchorSchema,
          quote: passageAnchorQuoteSchema,
          validFrom: isoProp,
          validTo: { type: ["string", "null"], maxLength: 64 },
          conditions: stringList,
          scope: { type: "string", enum: [...DECISION_SCOPES] },
          outcomeStepKey: idProp,
          gradedOutcome: { type: "string", enum: [...GRADED_OUTCOME_STATES] },
          derivedFrom: stringList,
          confidence: unitInterval,
          summary: { type: "string", maxLength: 4000 },
          basis: stringList,
          metadata: freeObject,
        },
      },
      output: evidenceItemSchema,
    }, (input, context) => service.updateEvidence(context, input), {
      resources: evidenceTargetResources("edit"),
    }),

    define<WithdrawEvidenceCommandInput>({
      ...base,
      id: DECISION_CAPABILITIES.evidenceWithdraw,
      kind: "command",
      effect: "write",
      idempotent: false,
      channels: [...allChannels],
      requires: { scopes: ["write"] },
      acts: [{ act: "edit", resource: DECISION_RESOURCE_TYPE }],
      description: "Bitemporally withdraws an active evidence item by closing its valid-time interval without overwriting record-time history, preserving point-in-time knownAt audit queries and emitting decisions.evidence.withdrawn.",
      input: {
        type: "object",
        additionalProperties: false,
        required: ["evidenceId"],
        properties: {
          evidenceId: idProp,
          reason: { type: "string", maxLength: 2000 },
          effectiveAt: isoProp,
        },
      },
      output: evidenceItemSchema,
    }, (input, context) => service.withdrawEvidence(context, input), {
      resources: evidenceTargetResources("read"),
    }),

    define<{
      decisionId: string;
      kind?: EvidenceKind;
      kinds?: EvidenceKind[];
      optionId?: string;
      optionVersion?: number;
      assertion?: EvidenceAssertion;
      assertions?: EvidenceAssertion[];
      includeSuperseded?: boolean;
      asOf?: string;
      knownAt?: string;
      limit?: number;
    }>({
      ...base,
      id: DECISION_CAPABILITIES.evidenceList,
      kind: "query",
      effect: "none",
      idempotent: true,
      channels: [...allChannels],
      requires: { scopes: ["read"] },
      acts: [{ act: "read", resource: DECISION_RESOURCE_TYPE, target: "decisionId" }],
      description: "Lists bitemporal evidence items for one decision (supporting asOf valid-time, knownAt record-time, kind, optionVersion, and assertion filters), grouping restatements under their root origin as 'same source' with deduplicated independent counts and live source-rights redaction stubs.",
      input: {
        type: "object",
        additionalProperties: false,
        required: ["decisionId"],
        properties: {
          decisionId: idProp,
          kind: { type: "string", enum: [...EVIDENCE_KINDS] },
          kinds: { type: "array", items: { type: "string", enum: [...EVIDENCE_KINDS] } },
          optionId: idProp,
          optionVersion: { type: "integer", minimum: 1 },
          assertion: { type: "string", enum: [...EVIDENCE_ASSERTIONS] },
          assertions: { type: "array", items: { type: "string", enum: [...EVIDENCE_ASSERTIONS] } },
          includeSuperseded: { type: "boolean" },
          asOf: isoProp,
          knownAt: isoProp,
          limit: { type: "integer", minimum: 1, maximum: 500 },
        },
      },
      output: evidenceListOutputSchema,
    }, (input, context) => {
      const query: ListEvidenceQueryInput = {
        decisionId: input.decisionId,
        kind: input.kinds?.length ? input.kinds : input.kind,
        optionId: input.optionId,
        optionVersion: input.optionVersion,
        assertion: input.assertions?.length ? input.assertions : input.assertion,
        includeSuperseded: input.includeSuperseded,
        asOf: input.asOf,
        knownAt: input.knownAt,
        limit: input.limit,
      };
      return service.listEvidenceDetailed(context, query);
    }),

    define<ConfirmEvidenceCommandInput>({
      ...base,
      id: DECISION_CAPABILITIES.evidenceConfirm,
      kind: "command",
      effect: "write",
      idempotent: false,
      audited: true,
      channels: [...allChannels],
      requires: { scopes: ["write"] },
      acts: [{ act: "approve", resource: DECISION_RESOURCE_TYPE }],
      description: "Confirms or rejects an inferred evidence item bitemporally. Only the author whose position an inferred item represents may confirm or reject it; rejected items remain persisted as rejected with record time, emitting decisions.evidence.confirmed or decisions.evidence.corrected.",
      input: {
        type: "object",
        additionalProperties: false,
        required: ["evidenceId", "decision"],
        properties: {
          evidenceId: idProp,
          decision: { type: "string", enum: ["confirmed", "rejected"] },
          note: { type: "string", maxLength: 2000 },
        },
      },
      output: evidenceItemSchema,
    }, (input, context) => service.confirmEvidence(context, input), {
      resources: evidenceTargetResources("read"),
    }),

    define<{ evidenceId: string }>({
      ...base,
      id: DECISION_CAPABILITIES.evidenceExplain,
      kind: "query",
      effect: "none",
      idempotent: true,
      channels: [...allChannels],
      requires: { scopes: ["read"] },
      acts: [{ act: "read", resource: DECISION_RESOURCE_TYPE }],
      description: "Explains the full W3C PROV-O lineage of one decision evidence item: its canonical root origin, ordered ancestor lineage chain, 'same source' restatement appearances, deduplicated independent origin count, and supporting basis, redacting any source the caller cannot read.",
      input: {
        type: "object",
        additionalProperties: false,
        required: ["evidenceId"],
        properties: {
          evidenceId: idProp,
        },
      },
      output: evidenceExplanationSchema,
    }, (input, context) => service.explainEvidence(context, input.evidenceId), {
      resources: evidenceTargetResources("read"),
    }),

    define<{ limit?: number }>({
      ...base,
      id: "decisions.evidence.mine",
      kind: "query",
      effect: "none",
      idempotent: true,
      channels: [...allChannels],
      requires: { scopes: ["read"] },
      acts: [{ act: "read", resource: DECISION_RESOURCE_TYPE }],
      description: "Lists pending inferred evidence items attributed strictly to the signed-in caller on decisions they may currently read so they can confirm, correct, or reject inferences about their own positions. Never accepts or exposes another person's identity (E.3, E.14).",
      input: {
        type: "object",
        additionalProperties: false,
        properties: {
          limit: { type: "integer", minimum: 1, maximum: 200 },
        },
      },
      output: {
        type: "object",
        additionalProperties: false,
        required: ["items"],
        properties: {
          items: {
            type: "array",
            items: {
              type: "object",
              additionalProperties: false,
              required: ["decisionId", "decisionQuestion", "decisionState", "item", "redacted"],
              properties: {
                decisionId: idProp,
                decisionQuestion: { type: "string" },
                decisionState: { type: "string", enum: [...DECISION_STATES] },
                item: evidenceItemSchema,
                redacted: { type: "boolean" },
              },
            },
          },
        },
      },
    }, async (input, context) => ({ items: await service.listMyInferredPositions(context, input.limit) })),

    define<{
      decisionId: string;
      optionId?: string;
      version?: number;
      revision?: string;
    }>({
      ...base,
      id: "decisions.anchor.resolve",
      kind: "query",
      effect: "none",
      idempotent: true,
      channels: [...allChannels],
      requires: { scopes: ["read"] },
      acts: [{ act: "read", resource: DECISION_RESOURCE_TYPE, target: "decisionId" }],
      description: "Resolves a pinned decision PassageAnchor (targeting a decision or specific option version) under the caller's live permissions, returning unavailable/unreadable for both private and nonexistent decision IDs.",
      input: {
        type: "object",
        additionalProperties: false,
        required: ["decisionId"],
        properties: {
          decisionId: idProp,
          optionId: idProp,
          version: { type: "integer", minimum: 1 },
          revision: { type: "string", minLength: 1, maxLength: 200 },
        },
      },
      output: anchorResolutionResultSchema,
    }, (input, context) => anchorResolver.resolve(context, input)),
  ];
}
