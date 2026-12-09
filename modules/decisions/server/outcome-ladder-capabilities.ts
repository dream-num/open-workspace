import { pinnedAnchorSchema, type PinnedAnchor } from "@open-workspace/core/anchors";
import type { Availability, CapabilityDefinition, JsonSchema } from "@open-workspace/core/capability";
import type { ExecutionContext } from "@open-workspace/core/context";
import type { EventDefinition } from "@open-workspace/core/event";
import {
  DECISION_OUTCOME_CAPABILITIES,
  decisionOutcomeStepViewSchema,
  GRADED_OUTCOME_STATES,
  OUTCOME_LADDER_STEP_STATUSES,
  OUTCOMES_STAGES_EVENTS,
  type GradedOutcomeState,
} from "@open-workspace/core/outcomes-stages";
import { externalRecordSchema, type ExternalRecordReference } from "@open-workspace/core/resource";
import type { Capability } from "@open-workspace/server-core/capabilities";
import type {
  ListOutcomeLadderInput,
  OutcomeLadderService,
  RecordOutcomeStepInput,
  WithdrawOutcomeStepInput,
} from "./outcome-ladder-service.ts";
import { DECISION_RESOURCE } from "./service.ts";

/*
 * Declared capabilities and events for Z.17 E.6 Bitemporal Decision Outcome Ladder (BP77).
 * Served across HTTP, MCP, CLI, and Flows, operating 100% unconditionally without any AI model (Part P.3).
 */

const allChannels = ["http", "mcp", "cli", "automation"] as const;
const base = { version: 1, module: "decisions", execution: "inline", openWorld: false } as const;
const idProp: JsonSchema = { type: "string", minLength: 1, maxLength: 200 };
const nonNegInt: JsonSchema = { type: "integer", minimum: 0 };
const freeObj: JsonSchema = { type: "object", additionalProperties: true };
const timeProp: JsonSchema = { type: ["integer", "string"], description: "Epoch ms or ISO-8601 timestamp." };

const eventObj = (properties: Record<string, JsonSchema>, required: string[]): JsonSchema & { type: "object" } => ({
  type: "object",
  additionalProperties: false,
  required,
  properties,
});

export const outcomeLadderEvents: readonly EventDefinition[] = [
  {
    type: OUTCOMES_STAGES_EVENTS.outcomeStepRecorded,
    version: 1,
    resource: DECISION_RESOURCE,
    description: "A bitemporal decision outcome ladder step advanced with its valid time, graded Y.3 outcome, and optional provenance-backed evidence link.",
    data: eventObj(
      {
        decisionId: idProp,
        stepId: idProp,
        stepKey: idProp,
        stepOrder: nonNegInt,
        label: { type: "string" },
        gradedOutcome: { type: "string", enum: [...GRADED_OUTCOME_STATES] },
        status: { type: "string", enum: [...OUTCOME_LADDER_STEP_STATUSES] },
        validFrom: { type: "string" },
        recordedAt: { type: "string" },
        evidenceId: idProp,
      },
      ["decisionId", "stepId", "stepKey", "stepOrder", "label", "gradedOutcome", "status", "validFrom", "recordedAt"],
    ),
  },
  {
    type: OUTCOMES_STAGES_EVENTS.outcomeStepWithdrawn,
    version: 1,
    resource: DECISION_RESOURCE,
    description: "A previously recorded decision outcome ladder step was reversed or withdrawn bitemporally, ending validity while preserving record-time history.",
    data: eventObj(
      {
        decisionId: idProp,
        withdrawalId: idProp,
        priorStepId: idProp,
        stepKey: idProp,
        label: { type: "string" },
        endedValidTo: { type: "string" },
        recordedAt: { type: "string" },
        reason: { type: "string" },
        evidenceId: idProp,
      },
      ["decisionId", "withdrawalId", "priorStepId", "stepKey", "label", "endedValidTo", "recordedAt", "reason"],
    ),
  },
];

const ladderSummarySchema: JsonSchema = {
  type: "object",
  additionalProperties: false,
  required: [
    "totalSteps",
    "reachedCount",
    "confirmedBusinessCount",
    "withdrawnCount",
    "pendingCount",
    "unknownCount",
    "knownStepsCount",
    "completionRate",
    "excludedFromLearningCount",
  ],
  properties: {
    totalSteps: nonNegInt,
    reachedCount: nonNegInt,
    confirmedBusinessCount: nonNegInt,
    withdrawnCount: nonNegInt,
    pendingCount: nonNegInt,
    unknownCount: nonNegInt,
    knownStepsCount: nonNegInt,
    completionRate: { type: ["number", "null"] },
    excludedFromLearningCount: nonNegInt,
  },
};

const ladderResultSchema: JsonSchema = {
  type: "object",
  additionalProperties: false,
  required: ["decisionId", "asOf", "knownAt", "steps", "withdrawals", "history", "summary"],
  properties: {
    decisionId: idProp,
    asOf: { type: "string" },
    knownAt: { type: "string" },
    steps: { type: "array", items: decisionOutcomeStepViewSchema },
    withdrawals: { type: "array", items: decisionOutcomeStepViewSchema },
    history: { type: "array", items: decisionOutcomeStepViewSchema },
    summary: ladderSummarySchema,
  },
};

const memberAvailability = (context: ExecutionContext): Availability => {
  if (context.role === "guest") {
    return { state: "unsupported", reason: "Guests cannot access workspace decision outcome ladders." };
  }
  if (context.actor.kind === "service") {
    return { state: "unsupported", reason: "Service accounts cannot access member decision outcome ladders." };
  }
  return { state: "ready" };
};

export function createOutcomeLadderCapabilities(service: OutcomeLadderService): Capability[] {
  const define = <Input,>(
    definition: CapabilityDefinition,
    run: (input: Input, context: ExecutionContext) => unknown,
  ): Capability => ({
    definition,
    availability: memberAvailability,
    run: run as Capability["run"],
  });

  return [
    define<RecordOutcomeStepInput>({
      ...base,
      id: DECISION_OUTCOME_CAPABILITIES.recordStep,
      kind: "command",
      effect: "write",
      idempotent: false,
      audited: true,
      channels: [...allChannels],
      requires: { scopes: ["write"] },
      acts: [{ act: "edit", resource: DECISION_RESOURCE, target: "decisionId" }],
      description: "Advances a step on a decision's Z.17 E.6 bitemporal outcome ladder with validFrom, graded Y.3 outcome, optional source anchor and ExternalRecordReference, attaching provenance evidence when DECISION_EVIDENCE_PORT is present and publishing decisions.outcome.stepRecorded.",
      input: {
        type: "object",
        additionalProperties: false,
        required: ["decisionId", "stepKey"],
        properties: {
          decisionId: idProp,
          stepKey: { type: "string", minLength: 1, maxLength: 120, description: "Step key on the outcome ladder (e.g. approved, quote_sent, accepted_by_customer, contract_signed, paid)." },
          label: { type: "string", minLength: 1, maxLength: 200 },
          stepOrder: { type: "integer", minimum: 1, maximum: 100 },
          gradedOutcome: { type: "string", enum: [...GRADED_OUTCOME_STATES] },
          sourceAnchor: pinnedAnchorSchema,
          externalRecord: externalRecordSchema,
          validFrom: timeProp,
          reason: { type: "string", maxLength: 2000 },
          metadata: freeObj,
        },
      },
      output: {
        type: "object",
        additionalProperties: false,
        required: ["step", "ladder"],
        properties: {
          step: decisionOutcomeStepViewSchema,
          ladder: ladderResultSchema,
        },
      },
    }, (input, context) => service.recordStep(context, input)),

    define<WithdrawOutcomeStepInput>({
      ...base,
      id: DECISION_OUTCOME_CAPABILITIES.withdrawStep,
      kind: "command",
      effect: "write",
      idempotent: false,
      audited: true,
      channels: [...allChannels],
      requires: { scopes: ["write"] },
      acts: [{ act: "edit", resource: DECISION_RESOURCE, target: "decisionId" }],
      description: "Bitemporally withdraws or reverses a recorded decision outcome ladder step without overwriting prior history: ends validity at validFrom while preserving recordedAt history for historical knownAt queries, and publishes decisions.outcome.stepWithdrawn.",
      input: {
        type: "object",
        additionalProperties: false,
        required: ["decisionId", "stepKey"],
        properties: {
          decisionId: idProp,
          stepKey: { type: "string", minLength: 1, maxLength: 120 },
          validFrom: timeProp,
          reason: { type: "string", maxLength: 2000 },
          sourceAnchor: pinnedAnchorSchema,
          externalRecord: externalRecordSchema,
          metadata: freeObj,
        },
      },
      output: {
        type: "object",
        additionalProperties: false,
        required: ["withdrawal", "endedValidTo", "ladder"],
        properties: {
          withdrawal: decisionOutcomeStepViewSchema,
          endedValidTo: { type: "string" },
          ladder: ladderResultSchema,
        },
      },
    }, (input, context) => service.withdrawStep(context, input)),

    define<ListOutcomeLadderInput>({
      ...base,
      id: DECISION_OUTCOME_CAPABILITIES.list,
      kind: "query",
      effect: "none",
      idempotent: true,
      channels: [...allChannels],
      requires: { scopes: ["read"] },
      acts: [{ act: "read", resource: DECISION_RESOURCE, target: "decisionId" }],
      description: "Reads a decision's ordered Z.17 E.6 outcome ladder with bitemporal asOf (valid time) and knownAt (record time) travel, returning current steps, withdrawals for review views, full history, and completion rates excluding unknown steps.",
      input: {
        type: "object",
        additionalProperties: false,
        required: ["decisionId"],
        properties: {
          decisionId: idProp,
          asOf: timeProp,
          knownAt: timeProp,
        },
      },
      output: ladderResultSchema,
    }, (input, context) => service.listSteps(context, input)),
  ];
}
