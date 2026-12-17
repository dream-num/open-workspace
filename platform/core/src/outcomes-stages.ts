import { pinnedAnchorSchema, type PinnedAnchor } from "./anchors.ts";
import type { JsonSchema } from "./capability.ts";
import {
  GRADED_OUTCOME_STATES,
  isGradedOutcomeState,
  WORK_FAILURE_CLASSES,
  WORK_TIME_CLASSES,
  type GradedOutcomeState,
  type OutcomeStepDefinition,
  type WorkFailureClass,
  type WorkTimeClass,
} from "./project-records.ts";
import { externalRecordSchema, type ExternalRecordReference } from "./resource.ts";

/*
 * Shared contracts for BP77:
 *   - Part Y.2: Separated stage times & failure classes (XSY-BP-002)
 *   - Part Y.3: Graded outcomes & isolated `unknown` (XSY-BP-003)
 *   - Part Y.9: Business outcomes as highest-weight labels in N.6 (XSY-BP-009)
 *   - Part Z.17 E.6: Bitemporal decision outcome ladder (DEC-BP-106)
 *
 * Pure TypeScript types, constants, JSON Schemas, and deterministic helpers shared across page,
 * server, worker, database, and CLI packages with zero Node-only or domain-module imports.
 */

export { GRADED_OUTCOME_STATES, isGradedOutcomeState, type GradedOutcomeState, type OutcomeStepDefinition };

// ---------------------------------------------------------------------------
// 1. Part Y.2: Separated Stage Time Classes & Failure Classes
// ---------------------------------------------------------------------------

export const STAGE_TIME_CLASSES = [
  "model_processing",
  "outside_call",
  "waiting_for_person",
  "waiting_for_approval",
  "waiting_for_outside_system",
  "queued",
] as const;
export type StageTimeClass = (typeof STAGE_TIME_CLASSES)[number];

export const FAILURE_CLASSES: readonly WorkFailureClass[] = WORK_FAILURE_CLASSES;
export type FailureClass = WorkFailureClass;

export function isStageTimeClass(value: unknown): value is StageTimeClass {
  return typeof value === "string" && (STAGE_TIME_CLASSES as readonly string[]).includes(value);
}

export function isFailureClass(value: unknown): value is FailureClass {
  return typeof value === "string" && (FAILURE_CLASSES as readonly string[]).includes(value);
}

/** Maps a canonical Part Y.2 `StageTimeClass` onto `DecisionTimeFields.stageDurationsMs` (`WorkTimeClass`). */
export function toWorkTimeClass(stageClass: StageTimeClass): WorkTimeClass {
  switch (stageClass) {
    case "waiting_for_person":
      return "waiting_person";
    case "waiting_for_approval":
      return "waiting_approval";
    case "waiting_for_outside_system":
      return "waiting_outside_system";
    default:
      return stageClass;
  }
}

/** Normalizes either a `StageTimeClass` or legacy `WorkTimeClass` string to canonical `StageTimeClass`. */
export function normalizeStageTimeClass(value: string): StageTimeClass | undefined {
  if (isStageTimeClass(value)) return value;
  if ((WORK_TIME_CLASSES as readonly string[]).includes(value)) {
    if (value === "waiting_person") return "waiting_for_person";
    if (value === "waiting_approval") return "waiting_for_approval";
    if (value === "waiting_outside_system") return "waiting_for_outside_system";
  }
  return undefined;
}

export type FailureAttributionOwner = "llmops" | "aiops" | "policy" | "human" | "timeout" | "unknown";

/**
 * Clean failure attribution routing (Y.2 / XSY-BP-002 / XSY-BP-AT-03):
 * - ONLY `model_output_invalid` counts against LLMOps AI quality.
 * - `outside_error` routes to AIOps (ops/incidents seam).
 * - `refused_by_policy`, `declined_by_person`, `expired_waiting`, and `unknown` NEVER inflate AI error rates.
 */
export function isLlmOpsFailureClass(failureClass: FailureClass | null | undefined): boolean {
  return failureClass === "model_output_invalid";
}

export function isAiOpsFailureClass(failureClass: FailureClass | null | undefined): boolean {
  return failureClass === "outside_error";
}

export function isHumanWaitingStageClass(stageClass: StageTimeClass): boolean {
  return stageClass === "waiting_for_person" || stageClass === "waiting_for_approval";
}

export function failureAttributionOwner(failureClass: FailureClass): FailureAttributionOwner {
  switch (failureClass) {
    case "model_output_invalid":
      return "llmops";
    case "outside_error":
      return "aiops";
    case "refused_by_policy":
      return "policy";
    case "declined_by_person":
      return "human";
    case "expired_waiting":
      return "timeout";
    case "unknown":
      return "unknown";
  }
}

// ---------------------------------------------------------------------------
// 2. Part Y.3: Graded Outcomes & Isolated `unknown`
// ---------------------------------------------------------------------------

export const CONFIRMATION_METHODS = [
  "http_2xx",
  "webhook_receipt",
  "poll_status",
  "erp_business_event",
  "manual_receipt",
] as const;
export type ConfirmationMethod = (typeof CONFIRMATION_METHODS)[number];

export const GRADED_OUTCOME_RANK: Readonly<Record<GradedOutcomeState, number>> = {
  unknown: 0,
  sent: 1,
  accepted: 2,
  stored: 3,
  completed_in_business_terms: 4,
};

/**
 * Whether a graded outcome counts as confirmed completion in success rates (Y.3):
 * - `stored` (technical persistence confirmed) and `completed_in_business_terms` (business completion) count as confirmed success.
 * - `sent` and `accepted` are still in flight / unconfirmed.
 * - `unknown` is strictly excluded from success rates, failure rates, learning samples, and evaluation sets.
 */
export function isConfirmedSuccessGrade(grade: GradedOutcomeState): boolean {
  return grade === "stored" || grade === "completed_in_business_terms";
}

export function isInFlightGrade(grade: GradedOutcomeState): boolean {
  return grade === "sent" || grade === "accepted";
}

export function isExcludedFromLearningAndRates(grade: GradedOutcomeState): boolean {
  return grade === "unknown";
}

/**
 * Classifies an HTTP write response into its initial Y.3 graded outcome (XSY-BP-AT-02):
 * - HTTP 202 with no receipt -> `"accepted"` (never misclassified as stored or business-completed).
 * - HTTP 2xx with `"http_2xx"` confirmation or explicit receipt -> `"stored"` (or `"completed_in_business_terms"` for `"erp_business_event"` with receipt).
 * - Async confirmation methods (`"webhook_receipt"`, `"poll_status"`, `"erp_business_event"`) without receipt -> `"accepted"`.
 * - Unconfirmed / timed out / non-2xx -> `"unknown"`.
 */
export function classifyHttpResponseGrade(
  statusCode: number | undefined,
  confirmationMethod?: string,
  hasReceipt = false,
): GradedOutcomeState {
  if (statusCode === undefined || !Number.isFinite(statusCode)) return "unknown";
  if (statusCode === 202 && !hasReceipt) return "accepted";
  if (statusCode >= 200 && statusCode < 300) {
    if (confirmationMethod === "erp_business_event") {
      return hasReceipt ? "completed_in_business_terms" : "accepted";
    }
    if (confirmationMethod === "webhook_receipt" || confirmationMethod === "poll_status") {
      return hasReceipt ? "stored" : "accepted";
    }
    return "stored";
  }
  return "unknown";
}

// ---------------------------------------------------------------------------
// 3. Part Y.9: Business Outcomes as Highest-Weight Labels in N.6
// ---------------------------------------------------------------------------

export const N6_LABEL_SIGNAL_KINDS = [
  "completed_in_business_terms",
  "preference_pair",
  "detail_confirm",
  "multi_turn",
  "negative",
  "explicit_feedback",
  "implicit_high",
  "card_confirm",
  "implicit_medium",
  "expired",
  "implicit_low",
] as const;
export type N6LabelSignalKind = (typeof N6_LABEL_SIGNAL_KINDS)[number];

export const N6_LABEL_WEIGHT_TIERS = [
  "business_confirmed_highest",
  "highest",
  "high",
  "medium",
  "low",
] as const;
export type N6LabelWeightTier = (typeof N6_LABEL_WEIGHT_TIERS)[number];

export interface N6LabelWeightEntry {
  signalKind: N6LabelSignalKind;
  label: string;
  tier: N6LabelWeightTier;
  /** Strictly ordered numeric weight: `completed_in_business_terms` (100) sits strictly above every human confirmation. */
  numericWeight: number;
  source: "system_of_record" | "human_edit" | "human_confirmation" | "human_feedback" | "implicit" | "timeout";
  eligibleForTraining: boolean;
  eligibleForEval: boolean;
  description: string;
}

/**
 * Extended N.6 / BP69 / Y.9 label weight table (XSY-BP-009, XSY-BP-AT-07):
 * `"completed_in_business_terms"` ("completed in business terms, confirmed by the system of record")
 * sits strictly ABOVE human edit (`preference_pair`) and human confirmation (`detail_confirm`, `card_confirm`)
 * as the highest-weight label. `"unknown"` outcomes are NEVER admitted to this table.
 */
export const N6_LABEL_WEIGHT_TABLE: readonly N6LabelWeightEntry[] = [
  {
    signalKind: "completed_in_business_terms",
    label: "Completed in business terms, confirmed by the system of record",
    tier: "business_confirmed_highest",
    numericWeight: 100,
    source: "system_of_record",
    eligibleForTraining: true,
    eligibleForEval: true,
    description: "Highest-weight verified business outcome confirmed by the system of record (ERP/CRM/receipt), attributed back via correlationId even weeks later.",
  },
  {
    signalKind: "preference_pair",
    label: "Human edited then confirmed (preference pair)",
    tier: "highest",
    numericWeight: 90,
    source: "human_edit",
    eligibleForTraining: true,
    eligibleForEval: true,
    description: "Human modified the AI draft before confirming, yielding a high-signal chosen/rejected preference pair.",
  },
  {
    signalKind: "detail_confirm",
    label: "Human confirmed after inspecting details",
    tier: "high",
    numericWeight: 80,
    source: "human_confirmation",
    eligibleForTraining: true,
    eligibleForEval: true,
    description: "Human opened the full detail view or comparison before confirming.",
  },
  {
    signalKind: "multi_turn",
    label: "Human requested revisions then confirmed",
    tier: "high",
    numericWeight: 80,
    source: "human_confirmation",
    eligibleForTraining: true,
    eligibleForEval: true,
    description: "Human asked for changes and confirmed the revised output.",
  },
  {
    signalKind: "negative",
    label: "Human discarded or rejected",
    tier: "high",
    numericWeight: 80,
    source: "human_confirmation",
    eligibleForTraining: true,
    eligibleForEval: true,
    description: "Human explicitly discarded or rejected the proposed output or change.",
  },
  {
    signalKind: "explicit_feedback",
    label: "Explicit Good/Bad feedback",
    tier: "high",
    numericWeight: 75,
    source: "human_feedback",
    eligibleForTraining: true,
    eligibleForEval: true,
    description: "Explicit human feedback verdict (Good or Bad with structured reasons).",
  },
  {
    signalKind: "implicit_high",
    label: "High-signal implicit reaction (inserted, regenerated, re-asked)",
    tier: "high",
    numericWeight: 70,
    source: "implicit",
    eligibleForTraining: true,
    eligibleForEval: false,
    description: "Implicit user action indicating strong acceptance or dissatisfaction.",
  },
  {
    signalKind: "card_confirm",
    label: "Card-only human confirmation",
    tier: "medium",
    numericWeight: 50,
    source: "human_confirmation",
    eligibleForTraining: true,
    eligibleForEval: false,
    description: "Quick confirmation from an attention card without opening details; sampled for review.",
  },
  {
    signalKind: "implicit_medium",
    label: "Medium-signal implicit reaction (copied)",
    tier: "medium",
    numericWeight: 40,
    source: "implicit",
    eligibleForTraining: true,
    eligibleForEval: false,
    description: "User copied the AI output.",
  },
  {
    signalKind: "expired",
    label: "Expired without action",
    tier: "low",
    numericWeight: 20,
    source: "timeout",
    eligibleForTraining: false,
    eligibleForEval: false,
    description: "Pending proposal expired untouched.",
  },
  {
    signalKind: "implicit_low",
    label: "Low-signal implicit reaction (abandoned)",
    tier: "low",
    numericWeight: 15,
    source: "implicit",
    eligibleForTraining: false,
    eligibleForEval: false,
    description: "User abandoned output without acting on it.",
  },
] as const;

export function getN6LabelWeight(signalKind: N6LabelSignalKind): N6LabelWeightEntry {
  const entry = N6_LABEL_WEIGHT_TABLE.find((row) => row.signalKind === signalKind);
  if (!entry) {
    throw new Error(`Unknown N.6 label signal kind: ${String(signalKind)}`);
  }
  return entry;
}

export function compareN6LabelWeights(a: N6LabelSignalKind, b: N6LabelSignalKind): number {
  return getN6LabelWeight(a).numericWeight - getN6LabelWeight(b).numericWeight;
}

/** Returns true if a graded outcome may produce a learning/eval label (strictly rejects `unknown`). */
export function canProduceLearningLabel(grade: GradedOutcomeState): boolean {
  return grade === "completed_in_business_terms";
}

// ---------------------------------------------------------------------------
// 4. Part Z.17 E.6: Bitemporal Decision Outcome Ladder
// ---------------------------------------------------------------------------

export const OUTCOME_LADDER_STEP_STATUSES = [
  "pending",
  "reached",
  "withdrawn",
  "unknown",
] as const;
export type OutcomeLadderStepStatus = (typeof OUTCOME_LADDER_STEP_STATUSES)[number];

export function isOutcomeLadderStepStatus(value: unknown): value is OutcomeLadderStepStatus {
  return typeof value === "string" && (OUTCOME_LADDER_STEP_STATUSES as readonly string[]).includes(value);
}

/** Default ordered outcome ladder for customer discount decisions (DEC-BP-106 / DEC-AT-101 / DEC-AT-107). */
export const DEFAULT_CUSTOMER_DISCOUNT_LADDER: readonly OutcomeStepDefinition[] = [
  { key: "approved", label: "Approved", order: 1, expectedGrade: "stored", sourceKind: "manual", required: true },
  { key: "quote_sent", label: "Quote sent", order: 2, expectedGrade: "sent", sourceKind: "outside_record", required: true },
  { key: "accepted_by_customer", label: "Accepted by customer", order: 3, expectedGrade: "accepted", sourceKind: "outside_record", required: true },
  { key: "contract_signed", label: "Contract signed", order: 4, expectedGrade: "stored", sourceKind: "outside_record", required: true },
  { key: "paid", label: "Paid", order: 5, expectedGrade: "completed_in_business_terms", sourceKind: "outside_record", required: true },
] as const;

const STARTER_LADDERS_BY_TYPE: Readonly<Record<string, readonly OutcomeStepDefinition[]>> = {
  "customer-discount": DEFAULT_CUSTOMER_DISCOUNT_LADDER,
  customer_discount: DEFAULT_CUSTOMER_DISCOUNT_LADDER,
  discount: DEFAULT_CUSTOMER_DISCOUNT_LADDER,
  "supplier-selection": [
    { key: "approved", label: "Approved", order: 1, expectedGrade: "stored", sourceKind: "manual", required: true },
    { key: "po_sent", label: "Purchase order sent", order: 2, expectedGrade: "sent", sourceKind: "outside_record", required: true },
    { key: "supplier_confirmed", label: "Supplier confirmed", order: 3, expectedGrade: "accepted", sourceKind: "outside_record", required: true },
    { key: "delivered", label: "Delivered", order: 4, expectedGrade: "stored", sourceKind: "outside_record", required: true },
    { key: "settled", label: "Settled", order: 5, expectedGrade: "completed_in_business_terms", sourceKind: "outside_record", required: true },
  ],
  "contract-signature": [
    { key: "approved", label: "Approved", order: 1, expectedGrade: "stored", sourceKind: "manual", required: true },
    { key: "sent_for_signature", label: "Sent for signature", order: 2, expectedGrade: "sent", sourceKind: "outside_record", required: true },
    { key: "counterparty_signed", label: "Counterparty signed", order: 3, expectedGrade: "stored", sourceKind: "outside_record", required: true },
    { key: "executed", label: "Executed in system of record", order: 4, expectedGrade: "completed_in_business_terms", sourceKind: "outside_record", required: true },
  ],
};

/** Resolves the ordered outcome ladder template for a decision type, falling back to the standard 5-step ladder. */
export function defaultOutcomeLadderForType(typeId?: string | null): readonly OutcomeStepDefinition[] {
  if (!typeId) return DEFAULT_CUSTOMER_DISCOUNT_LADDER;
  const normalized = typeId.trim().toLowerCase();
  return STARTER_LADDERS_BY_TYPE[normalized] ?? DEFAULT_CUSTOMER_DISCOUNT_LADDER;
}

// ---------------------------------------------------------------------------
// 5. Stored & Wire Record Interfaces
// ---------------------------------------------------------------------------

export interface ProcessStageTimingRecord {
  id: string;
  workspaceId: string;
  correlationId: string;
  decisionId?: string;
  flowRunId?: string;
  stepKey: string;
  stageTimeClass: StageTimeClass;
  failureClass?: FailureClass;
  durationMs: number;
  startedAt: number;
  endedAt: number;
  connectionId?: string;
  modelUse?: string;
  taskId?: string;
  metadata?: Record<string, unknown>;
}

export interface StageClassBreakdown {
  stageTimeClass: StageTimeClass;
  count: number;
  totalDurationMs: number;
  avgDurationMs: number;
  share: number;
}

export interface FailureClassBreakdown {
  failureClass: FailureClass;
  count: number;
  owner: FailureAttributionOwner;
}

export interface LlmOpsQualitySummary {
  aiAttempts: number;
  aiAttributableFailures: number;
  aiErrorRate: number;
  excludedNonAiFailures: number;
}

export interface AiOpsRoutingSummary {
  outsideErrorCount: number;
  incidentIds: string[];
}

export interface HumanWaitingSummary {
  waitingForPersonMs: number;
  waitingForApprovalMs: number;
  totalHumanWaitingMs: number;
  waitingShare: number;
}

export interface DepartmentStageSummary {
  departmentId: string;
  departmentName?: string;
  suppressed: boolean;
  headcount: number;
  minimumGroupSize: number;
  message?: string;
  totalStages: number | null;
  totalDurationMs: number | null;
  aiErrorRate: number | null;
  humanWaitingMs: number | null;
}

export interface ProcessStageSummary {
  workspaceId: string;
  totalStages: number;
  succeededStages: number;
  failedStages: number;
  totalDurationMs: number;
  stageTimeBreakdown: StageClassBreakdown[];
  failureBreakdown: FailureClassBreakdown[];
  llmOpsQuality: LlmOpsQualitySummary;
  aiOpsRouting: AiOpsRoutingSummary;
  humanWaiting: HumanWaitingSummary;
  suppressed?: boolean;
  headcount?: number;
  minimumGroupSize?: number;
  message?: string;
  byDepartment?: DepartmentStageSummary[];
}

export interface OutsideGradedOutcomeRecord {
  id: string;
  workspaceId: string;
  correlationId: string;
  decisionId?: string;
  connectionId: string;
  operationId: string;
  confirmationMethod: string;
  gradedOutcome: GradedOutcomeState;
  receipt?: Record<string, unknown>;
  externalRecord?: ExternalRecordReference;
  validFrom: number;
  recordedAt: number;
  supersededAt?: number;
  aiOutputId?: string;
  taskId?: string;
}

export interface GradedOutcomeSummary {
  workspaceId: string;
  totalOutcomes: number;
  byGrade: Record<GradedOutcomeState, number>;
  /** Confirmed technical + business completions (`stored` + `completed_in_business_terms`). Strictly excludes `unknown`. */
  succeededCount: number;
  /** In-flight outcomes (`sent` + `accepted`). Strictly excludes `unknown`. */
  inFlightCount: number;
  /** Explicit failed outcomes from linked failure classes (0 here when tracked via stages; strictly excludes `unknown`). */
  failedCount: number;
  /** Strictly separated `unknown` outcomes — NEVER counted in successRate or failureRate and NEVER admitted to learning/evals. */
  unknownCount: number;
  unknownRate: number;
  /** Success rate computed strictly over known, confirmed-evaluable outcomes (excluding `unknown`). */
  knownOutcomesCount: number;
  successRate: number | null;
  businessCompletionRate: number | null;
  excludedFromLearningCount: number;
}

export interface DecisionOutcomeStepRecord {
  id: string;
  workspaceId: string;
  decisionId: string;
  stepKey: string;
  stepOrder: number;
  label: string;
  gradedOutcome: GradedOutcomeState;
  status: OutcomeLadderStepStatus;
  sourceAnchor?: PinnedAnchor;
  externalRecord?: ExternalRecordReference;
  evidenceId?: string;
  validFrom: number;
  validTo?: number;
  recordedAt: number;
  supersededAt?: number;
  actorId: string;
  actorKind: "person" | "agent" | "system";
  reason?: string;
  metadata?: Record<string, unknown>;
}

export interface DecisionOutcomeStepView {
  id?: string;
  decisionId: string;
  stepKey: string;
  stepOrder: number;
  label: string;
  gradedOutcome: GradedOutcomeState;
  status: OutcomeLadderStepStatus;
  sourceAnchor?: PinnedAnchor;
  externalRecord?: ExternalRecordReference;
  evidenceId?: string;
  validFrom?: string;
  validTo?: string;
  recordedAt?: string;
  supersededAt?: string;
  actorId?: string;
  actorKind?: "person" | "agent" | "system";
  reason?: string;
  metadata?: Record<string, unknown>;
}

export interface DecisionOutcomeLadderSummary {
  totalSteps: number;
  reachedCount: number;
  confirmedBusinessCount: number;
  withdrawnCount: number;
  pendingCount: number;
  unknownCount: number;
  knownStepsCount: number;
  /** Completion rate strictly excluding `unknown` steps from numerator and denominator (DEC-BP-106). */
  completionRate: number | null;
  excludedFromLearningCount: number;
}

export interface DecisionOutcomeLadderResult {
  decisionId: string;
  asOf: string;
  knownAt: string;
  steps: DecisionOutcomeStepView[];
  withdrawals: DecisionOutcomeStepView[];
  history: DecisionOutcomeStepView[];
  summary: DecisionOutcomeLadderSummary;
}

export interface AttributedBusinessOutcomeLabel {
  outcomeId: string;
  workspaceId: string;
  correlationId: string;
  decisionId?: string;
  connectionId: string;
  operationId: string;
  gradedOutcome: "completed_in_business_terms";
  signalKind: "completed_in_business_terms";
  weightTier: "business_confirmed_highest";
  numericWeight: number;
  attributedAiOutputIds: string[];
  attributedTraceIds: string[];
  attributedTaskIds: string[];
  captureIds: string[];
  validFrom: string;
  recordedAt: string;
  lagDays: number;
}

// ---------------------------------------------------------------------------
// 6. Capability IDs & Event Types
// ---------------------------------------------------------------------------

export const AUTOMATION_STAGE_CAPABILITIES = {
  record: "automation.stages.record",
  summary: "automation.stages.summary",
} as const;

export const AUTOMATION_OUTCOME_CAPABILITIES = {
  record: "automation.outcomes.record",
  list: "automation.outcomes.list",
  summary: "automation.outcomes.summary",
} as const;

export const DECISION_OUTCOME_CAPABILITIES = {
  recordStep: "projects.outcome.recordStep",
  withdrawStep: "projects.outcome.withdrawStep",
  list: "projects.outcome.list",
} as const;

export const MODELS_OUTCOME_LABEL_CAPABILITIES = {
  table: "models.learning.outcomes.table",
  list: "models.learning.outcomes.list",
  attribute: "models.learning.outcomes.attribute",
} as const;

export const OUTCOMES_STAGES_EVENTS = {
  stageRecorded: "automation.stage.recorded",
  outcomeGraded: "automation.outcome.graded",
  outcomeStepRecorded: "projects.outcome.stepRecorded",
  outcomeStepWithdrawn: "projects.outcome.stepWithdrawn",
} as const;

// ---------------------------------------------------------------------------
// 7. Shared JSON Schemas
// ---------------------------------------------------------------------------

const nonempty: JsonSchema = { type: "string", minLength: 1 };
const nonNegInt: JsonSchema = { type: "integer", minimum: 0 };
const nonNegNum: JsonSchema = { type: "number", minimum: 0 };
const freeObj: JsonSchema = { type: "object", additionalProperties: true };

export const processStageTimingSchema: JsonSchema = {
  type: "object",
  additionalProperties: false,
  required: ["id", "workspaceId", "correlationId", "stepKey", "stageTimeClass", "durationMs", "startedAt", "endedAt"],
  properties: {
    id: nonempty,
    workspaceId: nonempty,
    correlationId: nonempty,
    decisionId: nonempty,
    flowRunId: nonempty,
    stepKey: nonempty,
    stageTimeClass: { type: "string", enum: [...STAGE_TIME_CLASSES] },
    failureClass: { type: "string", enum: [...FAILURE_CLASSES] },
    durationMs: nonNegInt,
    startedAt: nonNegInt,
    endedAt: nonNegInt,
    connectionId: nonempty,
    modelUse: nonempty,
    taskId: nonempty,
    metadata: freeObj,
  },
};

export const outsideGradedOutcomeSchema: JsonSchema = {
  type: "object",
  additionalProperties: false,
  required: ["id", "workspaceId", "correlationId", "connectionId", "operationId", "confirmationMethod", "gradedOutcome", "validFrom", "recordedAt"],
  properties: {
    id: nonempty,
    workspaceId: nonempty,
    correlationId: nonempty,
    decisionId: nonempty,
    connectionId: nonempty,
    operationId: nonempty,
    confirmationMethod: nonempty,
    gradedOutcome: { type: "string", enum: [...GRADED_OUTCOME_STATES] },
    receipt: freeObj,
    externalRecord: externalRecordSchema,
    validFrom: nonNegInt,
    recordedAt: nonNegInt,
    supersededAt: nonNegInt,
    aiOutputId: nonempty,
    taskId: nonempty,
  },
};

export const decisionOutcomeStepViewSchema: JsonSchema = {
  type: "object",
  additionalProperties: false,
  required: ["decisionId", "stepKey", "stepOrder", "label", "gradedOutcome", "status"],
  properties: {
    id: nonempty,
    decisionId: nonempty,
    stepKey: nonempty,
    stepOrder: nonNegInt,
    label: nonempty,
    gradedOutcome: { type: "string", enum: [...GRADED_OUTCOME_STATES] },
    status: { type: "string", enum: [...OUTCOME_LADDER_STEP_STATUSES] },
    sourceAnchor: pinnedAnchorSchema,
    externalRecord: externalRecordSchema,
    evidenceId: nonempty,
    validFrom: { type: "string" },
    validTo: { type: "string" },
    recordedAt: { type: "string" },
    supersededAt: { type: "string" },
    actorId: nonempty,
    actorKind: { type: "string", enum: ["person", "agent", "system"] },
    reason: { type: "string" },
    metadata: freeObj,
  },
};

export const n6LabelWeightEntrySchema: JsonSchema = {
  type: "object",
  additionalProperties: false,
  required: ["signalKind", "label", "tier", "numericWeight", "source", "eligibleForTraining", "eligibleForEval", "description"],
  properties: {
    signalKind: { type: "string", enum: [...N6_LABEL_SIGNAL_KINDS] },
    label: nonempty,
    tier: { type: "string", enum: [...N6_LABEL_WEIGHT_TIERS] },
    numericWeight: nonNegNum,
    source: { type: "string", enum: ["system_of_record", "human_edit", "human_confirmation", "human_feedback", "implicit", "timeout"] },
    eligibleForTraining: { type: "boolean" },
    eligibleForEval: { type: "boolean" },
    description: nonempty,
  },
};
