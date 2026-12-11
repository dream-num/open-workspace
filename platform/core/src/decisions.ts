import type { JsonSchema } from "./capability.ts";
import { isPinnedAnchor, pinnedAnchorSchema, type PinnedAnchor } from "./anchors.ts";
import { isPassageAnchorQuote, passageAnchorQuoteSchema, type PassageAnchorQuote } from "./knowledge.ts";
import { externalRecordSchema, resourceRefSchema, type ExternalRecordReference, type ResourceRef } from "./resource.ts";

/*
 * Shared Decision, Evidence, Option Version, Stance, Provenance, Policy, and Outcome contracts
 * (Part Z.1–Z.16, Part Z.17 E.1–E.16, Part Y.2–Y.5, BP85).
 *
 * Pure TypeScript types, constants, JSON Schemas, and deterministic helpers shared across page,
 * server, worker, database, and CLI packages with zero Node-only or domain-module imports.
 */

// ---------------------------------------------------------------------------
// Decision & Lifecycle Enums (Z.1, Z.3a, Z.14, Z.15, Z.16)
// ---------------------------------------------------------------------------

export const DECISION_RESOURCE_TYPE = "decisions.decision";

export const DECISION_STATES = [
  "open",
  "preparing",
  "ready",
  "decided",
  "carrying_out",
  "done",
  "reviewed",
  "withdrawn",
] as const;
export type DecisionState = (typeof DECISION_STATES)[number];

export const AWAITING_DECISION_STATES: readonly DecisionState[] = ["open", "preparing", "ready"];
export const DECIDED_STATES: readonly DecisionState[] = ["decided", "carrying_out", "done", "reviewed"];

export interface DecisionProjectCounts {
  projectId: string | null;
  total: number;
  waiting: number;
  decided: number;
  carryingOut: number;
}

export const DECISION_SOURCE_PATHS = [
  "structured",
  "model",
  "outside_agent",
  "manual",
] as const;
export type DecisionSourcePath = (typeof DECISION_SOURCE_PATHS)[number];

export const DECISION_SCOPES = [
  "this_case_only",
  "until_date",
  "standing",
] as const;
export type DecisionScope = (typeof DECISION_SCOPES)[number];

export const DECISION_REVERSIBILITIES = [
  "reversible",
  "costly_to_reverse",
  "irreversible",
] as const;
export type DecisionReversibility = (typeof DECISION_REVERSIBILITIES)[number];

export const AGENT_DECISION_MODES = [
  "not_allowed",
  "with_review",
  "without_review",
] as const;
export type AgentDecisionMode = (typeof AGENT_DECISION_MODES)[number];

export const RECOMMENDATION_ADOPTION_LABELS = [
  "adopted",
  "modified_then_adopted",
  "not_adopted",
] as const;
export type RecommendationAdoptionLabel = (typeof RECOMMENDATION_ADOPTION_LABELS)[number];

export const DECISION_MATERIAL_KINDS = [
  "document",
  "sheet",
  "smart_table",
  "knowledge_fact",
  "message",
  "mail",
  "meeting",
  "minutes",
  "outside_record",
  "decision",
  "other",
] as const;
export type DecisionMaterialKind = (typeof DECISION_MATERIAL_KINDS)[number];

export const DECISION_ACTION_KINDS = [
  "task",
  "flow_run",
  "approval",
  "pending_change",
  "outside_write",
  "execution_plan",
] as const;
export type DecisionActionKind = (typeof DECISION_ACTION_KINDS)[number];

export const DECISION_EXECUTION_KINDS = [
  "none",
  "flow",
  "approval_template",
  "task_list",
  "execution_plan",
] as const;
export type DecisionExecutionKind = (typeof DECISION_EXECUTION_KINDS)[number];

export const WATCH_CONDITION_KINDS = [
  "knowledge_fact",
  "outside_record_field",
  "smart_table_field",
  "date",
  "measure",
] as const;
export type WatchConditionKind = (typeof WATCH_CONDITION_KINDS)[number];

export const CONTEXT_GAP_KINDS = [
  "outside_meeting_no_minutes",
  "outside_chat_thread",
  "outside_system_no_receipts",
  "unreadable_material",
  "stale_material",
  "missing_required_material",
] as const;
export type ContextGapKind = (typeof CONTEXT_GAP_KINDS)[number];

export const DECISION_RIGHTS_SUBJECT_KINDS = [
  "user",
  "group",
  "organization_role",
  "department_head",
  "manager_of_requester",
] as const;
export type DecisionRightsSubjectKind = (typeof DECISION_RIGHTS_SUBJECT_KINDS)[number];

export const DECISION_REVIEW_OUTCOMES = [
  "kept",
  "adjusted",
  "reversed",
] as const;
export type DecisionReviewOutcome = (typeof DECISION_REVIEW_OUTCOMES)[number];

// ---------------------------------------------------------------------------
// Evidence, Stances & PROV-O Provenance Enums (E.1, E.3, E.4, E.6, E.11, E.15)
// ---------------------------------------------------------------------------

export const EVIDENCE_KINDS = [
  "proposal",
  "position",
  "condition",
  "correction",
  "withdrawal",
  "fact",
  "outcome_step",
] as const;
export type EvidenceKind = (typeof EVIDENCE_KINDS)[number];

export const STANCE_KINDS = [
  "agree",
  "disagree",
  "agree_with_conditions",
  "question",
  "abstain",
] as const;
export type StanceKind = (typeof STANCE_KINDS)[number];

/** The 4 quick-stance buttons offered on inline proposals in Chat, Office comments, and Minutes (E.15). */
export const QUICK_STANCE_KINDS = [
  "agree",
  "disagree",
  "agree_with_conditions",
  "question",
] as const;
export type QuickStanceKind = (typeof QUICK_STANCE_KINDS)[number];

export const EVIDENCE_ASSERTIONS = [
  "stated",
  "inferred",
  "confirmed",
  "rejected",
] as const;
export type EvidenceAssertion = (typeof EVIDENCE_ASSERTIONS)[number];

export const PROVENANCE_ACTIVITY_KINDS = [
  "person_act",
  "extraction_run",
  "outside_agent",
] as const;
export type ProvenanceActivityKind = (typeof PROVENANCE_ACTIVITY_KINDS)[number];

// ---------------------------------------------------------------------------
// Part Y.2, Y.3, Y.5 Shared Process / Stage / Outcome Enums (BP77, BP78, BP89)
// ---------------------------------------------------------------------------

export const WORK_TIME_CLASSES = [
  "model_processing",
  "outside_call",
  "waiting_person",
  "waiting_approval",
  "waiting_outside_system",
  "queued",
] as const;
export type WorkTimeClass = (typeof WORK_TIME_CLASSES)[number];

export const WORK_FAILURE_CLASSES = [
  "model_output_invalid",
  "outside_error",
  "refused_by_policy",
  "declined_by_person",
  "expired_waiting",
  "unknown",
] as const;
export type WorkFailureClass = (typeof WORK_FAILURE_CLASSES)[number];

export const GRADED_OUTCOME_STATES = [
  "sent",
  "accepted",
  "stored",
  "completed_in_business_terms",
  "unknown",
] as const;
export type GradedOutcomeState = (typeof GRADED_OUTCOME_STATES)[number];

export const WORK_DRIVERS = ["workspace", "outside_system"] as const;
export type WorkDriver = (typeof WORK_DRIVERS)[number];

// ---------------------------------------------------------------------------
// Capability IDs & Event Types (Z.1, Z.16, Z.17)
// ---------------------------------------------------------------------------

export const DECISION_CAPABILITIES = {
  decisionCreate: "decisions.decision.create",
  decisionGet: "decisions.decision.get",
  decisionList: "decisions.decision.list",
  decisionUpdate: "decisions.decision.update",
  decisionWithdraw: "decisions.decision.withdraw",
  decisionReopen: "decisions.decision.reopen",
  optionAdd: "decisions.option.add",
  optionUpdate: "decisions.option.update",
  optionRemove: "decisions.option.remove",
  materialAttach: "decisions.material.attach",
  materialDetach: "decisions.material.detach",
  recommend: "decisions.recommend",
  decide: "decisions.decide",
  actionLink: "decisions.action.link",
  reviewRecord: "decisions.review.record",
  reviewSchedule: "decisions.review.schedule",
  reviewTriggerDue: "decisions.review.triggerDue",
  reviewGet: "decisions.review.get",
  reviewList: "decisions.review.list",
  reviewComplete: "decisions.review.complete",
  contextCompleteness: "decisions.context.completeness",
  measuresSummary: "decisions.measures.summary",
  governanceHoldPlace: "decisions.governance.hold.place",
  governanceHoldRelease: "decisions.governance.hold.release",
  governanceHoldList: "decisions.governance.hold.list",
  governanceRetentionCheck: "decisions.governance.retention.check",
  precedentSearch: "decisions.precedent.search",
  evidenceAdd: "decisions.evidence.add",
  evidenceUpdate: "decisions.evidence.update",
  evidenceWithdraw: "decisions.evidence.withdraw",
  evidenceList: "decisions.evidence.list",
  evidenceConfirm: "decisions.evidence.confirm",
  evidenceExplain: "decisions.evidence.explain",
  stanceSet: "decisions.stance.set",
  stanceWithdraw: "decisions.stance.withdraw",
  typeList: "decisions.type.list",
  typeGet: "decisions.type.get",
  typeUpsert: "decisions.type.upsert",
  typeDelete: "decisions.type.delete",
  typeSeedStarters: "decisions.type.seedStarters",
  rightsList: "decisions.rights.list",
  rightsSet: "decisions.rights.set",
  rightsWhoDecides: "decisions.rights.whoDecides",
  agentDecide: "decisions.agent.decide",
  agentReview: "decisions.agent.review",
  agentReopen: "decisions.agent.reopen",
  agentListUnreviewed: "decisions.agent.listUnreviewed",
  policyList: "decisions.policy.list",
  policyGet: "decisions.policy.get",
  policyApplicable: "decisions.policy.applicable",
  policyAcknowledge: "decisions.policy.acknowledge",
} as const;
export type DecisionCapabilityId = (typeof DECISION_CAPABILITIES)[keyof typeof DECISION_CAPABILITIES];

export const AUTHORIZATION_DECISION_RIGHTS_CAPABILITIES = {
  list: "authorization.decisionRights.list",
  get: "authorization.decisionRights.get",
  upsert: "authorization.decisionRights.upsert",
  delete: "authorization.decisionRights.delete",
  exportCsv: "authorization.decisionRights.exportCsv",
  importCsv: "authorization.decisionRights.importCsv",
  delegationGrant: "authorization.decisionRights.delegation.grant",
  delegationList: "authorization.decisionRights.delegation.list",
  delegationRevoke: "authorization.decisionRights.delegation.revoke",
} as const;

export const AUTHORIZATION_DECISION_RIGHTS_EVENTS = {
  updated: "authorization.decisionRights.updated",
  deleted: "authorization.decisionRights.deleted",
} as const;

export const DECISION_EVENTS = {
  decisionOpened: "decisions.decision.opened",
  decisionChanged: "decisions.decision.changed",
  decisionReady: "decisions.decision.ready",
  decisionDecided: "decisions.decision.decided",
  decisionReopened: "decisions.decision.reopened",
  decisionWithdrawn: "decisions.decision.withdrawn",
  actionLinked: "decisions.action.linked",
  outcomeRecorded: "decisions.outcome.recorded",
  reviewDue: "decisions.review.due",
  reviewRecorded: "decisions.review.recorded",
  reviewCompleted: "decisions.review.completed",
  typeUpdated: "decisions.type.updated",
  typeDeleted: "decisions.type.deleted",
  evidenceAdded: "decisions.evidence.added",
  evidenceConfirmed: "decisions.evidence.confirmed",
  evidenceWithdrawn: "decisions.evidence.withdrawn",
  evidenceCorrected: "decisions.evidence.corrected",
  policyInForce: "decisions.policy.inForce",
  policySuperseded: "decisions.policy.superseded",
  policyAcknowledged: "decisions.policy.acknowledged",
  agentDecisionProposed: "decisions.agentDecision.proposed",
  agentDecisionDecided: "decisions.agentDecision.decided",
  agentDecisionReopened: "decisions.agentDecision.reopened",
} as const;
export type DecisionEventType = (typeof DECISION_EVENTS)[keyof typeof DECISION_EVENTS];

// ---------------------------------------------------------------------------
// Interfaces: Option Versions & Recommendations (E.2)
// ---------------------------------------------------------------------------

/** Immutable version snapshot of one decision option so stances and recommendations bind to exact wording (E.2). */
export interface OptionVersion {
  id: string;
  optionId: string;
  /** 1-based monotonic version number. */
  version: number;
  summary: string;
  risks?: string[];
  cost?: string;
  needs?: string[];
  /** ISO-8601 timestamp when this option closes or expires (Z.15). */
  closesAt?: string;
  /** EvidenceItem id that proposed or modified this option version. */
  proposedByEvidenceId?: string;
  createdAt: string;
}

export interface DecisionOption {
  id: string;
  decisionId: string;
  title: string;
  currentVersion: number;
  versions: OptionVersion[];
}

export interface DecisionRecommendation {
  id: string;
  optionId: string;
  optionVersion: number;
  by: string;
  byKind?: "person" | "agent";
  onBehalfOf?: string;
  confidence?: number;
  whatWouldChangeIt?: string;
  strongestCounterArgument?: string;
  adoptionLabel?: RecommendationAdoptionLabel;
  createdAt: string;
}

/**
 * Classifies how a recommendation on `(recommendedOptionId, recommendedVersion)` relates to the final
 * choice `(decidedOptionId, decidedVersion)` (Z.17 E.2):
 * - Same option and proven matching version (`decidedVersion === recommendedVersion`) -> `"adopted"`
 * - Same option with a different or unproven version -> `"modified_then_adopted"`
 * - Different option or `"none"` / unset -> `"not_adopted"`
 */
export function classifyRecommendationAdoption(
  recommendedOptionId: string,
  recommendedVersion: number,
  decidedOptionId: string | null | undefined,
  decidedVersion: number | null | undefined,
): RecommendationAdoptionLabel {
  if (!decidedOptionId || decidedOptionId === "none" || decidedOptionId !== recommendedOptionId) {
    return "not_adopted";
  }
  if (decidedVersion !== undefined && decidedVersion !== null && decidedVersion === recommendedVersion) {
    return "adopted";
  }
  return "modified_then_adopted";
}

// ---------------------------------------------------------------------------
// Interfaces: Evidence Items, PROV-O Provenance & Outcome Steps (E.1, E.3, E.4, E.6, E.11)
// ---------------------------------------------------------------------------

/** W3C PROV-O `prov:wasGeneratedBy` activity identifying how an evidence item was produced (E.11). */
export interface ProvenanceActivity {
  kind: ProvenanceActivityKind;
  actorId?: string;
  useId?: string;
  modelId?: string;
  releaseId?: string;
  agentId?: string;
  delegationId?: string;
  sourcePlatform?: string;
}

/** W3C PROV-O aligned provenance block required on every `EvidenceItem` (E.11). */
export interface EvidenceProvenance {
  wasAttributedTo: string;
  wasGeneratedBy: ProvenanceActivity;
  wasDerivedFrom: string[];
  generatedAtTime: string;
  assertion: EvidenceAssertion;
  confidence?: number;
}

/**
 * One bitemporal, anchor-pinned piece of decision evidence (proposal, stance/position, condition,
 * correction, withdrawal, supporting fact, or graded outcome step) (Z.17 E.1–E.6).
 */
export interface EvidenceItem {
  id: string;
  workspaceId: string;
  decisionId: string;
  kind: EvidenceKind;
  stance?: StanceKind;
  optionId?: string;
  optionVersion?: number;
  anchor: PinnedAnchor;
  quote?: PassageAnchorQuote;
  authorId: string;
  authorKind: "person" | "agent";
  validFrom: string;
  validTo?: string;
  recordedAt: string;
  supersededAt?: string;
  assertion: EvidenceAssertion;
  confirmedBy?: string;
  confirmedAt?: string;
  rejectedBy?: string;
  rejectedAt?: string;
  conditions?: string[];
  scope?: DecisionScope;
  outcomeStepKey?: string;
  gradedOutcome?: GradedOutcomeState;
  provenance: EvidenceProvenance;
  summary?: string;
  basis?: string[];
  metadata?: Record<string, unknown>;
}

/**
 * Lineage and independence explanation returned by `decisions.evidence.explain` (Z.17 E.4 / E.11).
 * Prevents echo-chamber double-counting by separating restatements of the same root origin from
 * independent supporting sources.
 */
export interface EvidenceExplanation {
  item: EvidenceItem;
  /** Canonical root evidence or source id at the start of the `wasDerivedFrom` lineage chain. */
  rootOriginId: string;
  /** Ordered provenance lineage chain from the root origin to `item`. */
  lineageChain: EvidenceItem[];
  /** Other evidence items derived from the same `rootOriginId` (restatements, not independent confirmations). */
  restatements: EvidenceItem[];
  /** Number of distinct independent root origins supporting this evidence item or claim. */
  independentCount: number;
  /** Supporting basis references or explanations attached to this evidence lineage. */
  basis: string[];
}

/** Declared milestone / outcome step template on a `DecisionType` (E.6). */
export interface OutcomeStepDefinition {
  key: string;
  label: string;
  description?: string;
  order: number;
  expectedGrade?: GradedOutcomeState;
  expectedLagDays?: number;
  sourceKind?: "outside_record" | "knowledge_fact" | "smart_table" | "flow" | "manual";
  required?: boolean;
}

/** Live observed state of one outcome step on a `DecisionRecord` (E.6, Y.3). */
export interface OutcomeStepState {
  stepKey: string;
  label?: string;
  status: "pending" | "in_progress" | "completed" | "failed" | "unknown";
  gradedOutcome: GradedOutcomeState;
  recordedAt?: string;
  evidenceId?: string;
  externalRecord?: ExternalRecordReference;
  note?: string;
}

// ---------------------------------------------------------------------------
// Interfaces: Decision Record, Materials, Actions, Time, Policies, Types, Rights, Brief & Precedents
// ---------------------------------------------------------------------------

export interface DecisionMaterial {
  id: string;
  decisionId: string;
  kind: DecisionMaterialKind;
  title: string;
  sourceResourceType?: string;
  sourceResourceId?: string;
  pinned?: PinnedAnchor;
  knownAt?: string;
  externalRecord?: ExternalRecordReference;
  sourcePath?: DecisionSourcePath;
  addedBy: string;
  addedAt: string;
  stale?: boolean;
  driftSummary?: string;
}

export interface DecisionAction {
  id: string;
  decisionId: string;
  kind: DecisionActionKind;
  title: string;
  resource?: ResourceRef;
  externalRecord?: ExternalRecordReference;
  driver: WorkDriver;
  driverName?: string;
  status: "pending" | "running" | "waiting" | "done" | "failed" | "cancelled" | "unknown";
  gradedOutcome: GradedOutcomeState;
  failureClass?: WorkFailureClass;
  correlationId?: string;
  linkedBy: string;
  linkedAt: string;
  completedAt?: string;
}

export interface DecisionWatchCondition {
  kind: WatchConditionKind;
  targetKey?: string;
  pinned?: PinnedAnchor;
  externalRecord?: ExternalRecordReference;
  expectedValue?: string;
  operator?: "eq" | "neq" | "lt" | "lte" | "gt" | "gte" | "changed";
  watchDate?: string;
  lastObservedValue?: string;
  lastCheckedAt?: string;
  triggered?: boolean;
  triggeredAt?: string;
}

export interface DecisionAssumption {
  id: string;
  statement: string;
  watch?: DecisionWatchCondition;
  status: "holding" | "broken" | "unknown";
  createdAt: string;
  updatedAt?: string;
}

export interface DecisionTimeFields {
  deadlineAt?: string;
  lastResponsibleMomentAt?: string;
  costOfDelay?: string;
  /** Maximum age in days for materials on this decision before briefs flag them stale (Z.15 / BP83). */
  freshnessMaxAgeDays?: number;
  effectiveFrom?: string;
  effectiveUntil?: string;
  supersedesDecisionId?: string;
  supersededByDecisionId?: string;
  expectedOutcomeLagDays?: number;
  reviewAt?: string;
  cadence?: string;
  reDecisionLeadDays?: number;
  stageDurationsMs?: Partial<Record<WorkTimeClass, number>>;
}

export interface DecisionPolicyPin {
  policyId: string;
  fileId: string;
  title: string;
  version: string;
  effectiveFrom: string;
  effectiveUntil?: string;
  pinnedAt: string;
}

export interface DecisionException {
  id: string;
  policyId: string;
  policyVersion: string;
  scope: DecisionScope;
  reason: string;
  grantedBy: string;
  grantedAt: string;
  expiresAt?: string;
}

export interface ContextGap {
  kind: ContextGapKind;
  description: string;
  source?: string;
}

export interface ContextCompleteness {
  score: number;
  workspaceItemsCount: number;
  outsideReferencesCount: number;
  bySourcePath: Partial<Record<DecisionSourcePath, number>>;
  knownGaps: ContextGap[];
  partialOutsideWorkspace: boolean;
}

export interface DecisionSource {
  path: DecisionSourcePath;
  module?: string;
  sourceRef?: ResourceRef;
  anchor?: PinnedAnchor;
  agentId?: string;
  onBehalfOf?: string;
}

export interface DecisionChoice {
  optionId: string | "none";
  optionVersion?: number;
  decidedBy: string;
  decidedByKind: "person" | "agent";
  decidedAt: string;
  rationale?: string;
  rationaleDraftedByAi?: boolean;
  conditions?: string[];
  scope?: DecisionScope;
  agentDecision?: {
    mode: Exclude<AgentDecisionMode, "not_allowed">;
    agentId: string;
    delegationId: string;
    delegatingUserId?: string;
    effectiveRights?: {
      matchedRuleIds?: string[];
      summary?: string;
    };
    reviewerId?: string;
    reviewedAt?: string;
    pendingChangeId?: string;
    briefId?: string;
    reopenUntil?: string;
    badge?: string;
  };
}

export interface DecisionRecord {
  id: string;
  workspaceId: string;
  question: string;
  typeId?: string;
  state: DecisionState;
  source: DecisionSource;
  ownerId: string;
  deciderIds: string[];
  consultedIds: string[];
  informedIds: string[];
  departmentId?: string;
  projectId?: string;
  reversibility: DecisionReversibility;
  scope: DecisionScope;
  options: DecisionOption[];
  recommendations: DecisionRecommendation[];
  materials: DecisionMaterial[];
  actions: DecisionAction[];
  expectedOutcome?: string;
  outcomeSteps: OutcomeStepState[];
  choice?: DecisionChoice;
  time: DecisionTimeFields;
  policiesApplied: DecisionPolicyPin[];
  exceptions: DecisionException[];
  assumptions: DecisionAssumption[];
  dependsOnIds: string[];
  dependentIds?: string[];
  contextCompleteness: ContextCompleteness;
  sensitivityLabelId?: string;
  reopenCount: number;
  fields?: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
  version: number;
}

export interface DecisionType {
  id: string;
  workspaceId: string;
  slug: string;
  name: string;
  description: string;
  examples?: string[];
  rationaleRequired: boolean;
  defaultReversibility: DecisionReversibility;
  reviewPeriodDays?: number;
  outcomeLagDays?: number;
  materialFreshnessDays?: number;
  reDecisionLeadDays?: number;
  cadence?: string;
  requiredMaterials?: string[];
  formId?: string;
  briefTemplate?: string;
  agentDecision: AgentDecisionMode;
  agentWithoutReviewLimits?: {
    maxAmount?: number;
    currency?: string;
    dailyCap?: number;
    reviewReopenDays?: number;
    reopenWindowDays?: number;
    fieldLimits?: Record<string, unknown>;
    fieldBounds?: Record<string, unknown>;
  };
  defaultSensitivityLabelId?: string;
  retentionDays?: number;
  executionKind: DecisionExecutionKind;
  executionRefId?: string;
  approvalTemplateId?: string;
  outcomeSteps?: OutcomeStepDefinition[];
  leadingIndicators?: DecisionWatchCondition[];
  starter?: boolean;
  createdAt: string;
  updatedAt: string;
  version: number;
}

export interface DecisionRightsSubject {
  kind: DecisionRightsSubjectKind;
  id: string;
  label?: string;
}

export interface DecisionRightsFieldMatcher {
  field: string;
  operator: "eq" | "neq" | "gt" | "gte" | "lt" | "lte" | "in" | "contains";
  value: unknown;
}

export interface DecisionRightsCondition {
  departmentId?: string;
  includeDescendants?: boolean;
  minAmount?: number;
  maxAmount?: number;
  amountMin?: number;
  amountMax?: number;
  currency?: string;
  field?: string;
  operator?: "eq" | "neq" | "gt" | "gte" | "lt" | "lte" | "in" | "contains";
  value?: unknown;
  fieldMatchers?: DecisionRightsFieldMatcher[];
  sensitivityLabelIds?: string[];
  reversibilities?: DecisionReversibility[];
}

export interface DecisionRightsRule {
  id: string;
  workspaceId: string;
  decisionTypeId: string;
  name?: string;
  description?: string;
  priority: number;
  condition: DecisionRightsCondition;
  deciders: DecisionRightsSubject[];
  consulted: DecisionRightsSubject[];
  informed: DecisionRightsSubject[];
  driver?: DecisionRightsSubject;
  agentDecision?: AgentDecisionMode;
  agentWithoutReviewLimits?: DecisionType["agentWithoutReviewLimits"];
  createdAt: string;
  updatedAt: string;
  version: number;
}

export interface DecisionReview {
  id: string;
  workspaceId: string;
  decisionId: string;
  outcome: DecisionReviewOutcome;
  expectedVsActual?: string;
  lessonsLearned: string;
  gradedOutcome: GradedOutcomeState;
  triggeredEarlyBy?: string;
  reviewedBy: string;
  reviewedAt: string;
  followUpDecisionId?: string;
}

export interface DecisionPrecedent {
  decisionId: string;
  question: string;
  typeId?: string;
  state: DecisionState;
  scope?: DecisionScope;
  chosenOptionTitle?: string;
  rationale?: string;
  decidedAt?: string;
  effectiveFrom?: string;
  effectiveUntil?: string;
  reviewOutcome?: DecisionReviewOutcome;
  gradedOutcome?: GradedOutcomeState;
  similarityScore: number;
  knownAt?: string;
  contextCompleteness?: ContextCompleteness;
}

export interface DecisionBrief {
  id: string;
  workspaceId: string;
  decisionId: string;
  question: string;
  deadlineAt?: string;
  optionsSummary: {
    optionId: string;
    optionVersion: number;
    title: string;
    summary: string;
    pros?: string[];
    cons?: string[];
    risks?: string[];
    cost?: string;
    needs?: string[];
    closesAt?: string;
    availabilityWarning?: string;
  }[];
  recommendation?: DecisionRecommendation;
  precedents: DecisionPrecedent[];
  sources: {
    title: string;
    pinned?: PinnedAnchor;
    knownAt?: string;
    stale?: boolean;
    inConflict?: boolean;
  }[];
  policiesInForce: DecisionPolicyPin[];
  unknowns: string[];
  contextCompleteness: ContextCompleteness;
  aiGenerated: boolean;
  modelUse?: string;
  generatedBy: string;
  audienceUserId: string;
  generatedAt: string;
}

// ---------------------------------------------------------------------------
// Runtime JSON Schemas
// ---------------------------------------------------------------------------

const nonempty: JsonSchema = { type: "string", minLength: 1 };
const isoTimestamp: JsonSchema = { type: "string", minLength: 4, maxLength: 64 };
const nonNegInt: JsonSchema = { type: "integer", minimum: 0 };
const posInt: JsonSchema = { type: "integer", minimum: 1 };
const nonNegNumber: JsonSchema = { type: "number", minimum: 0 };
const unitInterval: JsonSchema = { type: "number", minimum: 0, maximum: 1 };
const stringList: JsonSchema = { type: "array", items: nonempty };
const freeObject: JsonSchema = { type: "object", additionalProperties: true };

const closedObject = (properties: Record<string, JsonSchema>, required: string[] = Object.keys(properties)): JsonSchema => ({
  type: "object",
  additionalProperties: false,
  required,
  properties,
});

export const optionVersionSchema: JsonSchema = closedObject(
  {
    id: nonempty,
    optionId: nonempty,
    version: posInt,
    summary: nonempty,
    risks: stringList,
    cost: { type: "string" },
    needs: stringList,
    closesAt: isoTimestamp,
    proposedByEvidenceId: nonempty,
    createdAt: isoTimestamp,
  },
  ["id", "optionId", "version", "summary", "createdAt"],
);

export const decisionOptionSchema: JsonSchema = closedObject(
  {
    id: nonempty,
    decisionId: nonempty,
    title: nonempty,
    currentVersion: posInt,
    versions: { type: "array", minItems: 1, items: optionVersionSchema },
  },
  ["id", "decisionId", "title", "currentVersion", "versions"],
);

export const decisionRecommendationSchema: JsonSchema = closedObject(
  {
    id: nonempty,
    optionId: nonempty,
    optionVersion: posInt,
    by: nonempty,
    byKind: { type: "string", enum: ["person", "agent"] },
    onBehalfOf: nonempty,
    confidence: unitInterval,
    whatWouldChangeIt: { type: "string" },
    strongestCounterArgument: { type: "string" },
    adoptionLabel: { type: "string", enum: [...RECOMMENDATION_ADOPTION_LABELS] },
    createdAt: isoTimestamp,
  },
  ["id", "optionId", "optionVersion", "by", "createdAt"],
);

export const provenanceActivitySchema: JsonSchema = closedObject(
  {
    kind: { type: "string", enum: [...PROVENANCE_ACTIVITY_KINDS] },
    actorId: nonempty,
    useId: nonempty,
    modelId: nonempty,
    releaseId: nonempty,
    agentId: nonempty,
    delegationId: nonempty,
    sourcePlatform: nonempty,
  },
  ["kind"],
);

export const evidenceProvenanceSchema: JsonSchema = closedObject(
  {
    wasAttributedTo: nonempty,
    wasGeneratedBy: provenanceActivitySchema,
    wasDerivedFrom: { type: "array", items: nonempty },
    generatedAtTime: isoTimestamp,
    assertion: { type: "string", enum: [...EVIDENCE_ASSERTIONS] },
    confidence: unitInterval,
  },
  ["wasAttributedTo", "wasGeneratedBy", "wasDerivedFrom", "generatedAtTime", "assertion"],
);

export const evidenceItemSchema: JsonSchema = closedObject(
  {
    id: nonempty,
    workspaceId: nonempty,
    decisionId: nonempty,
    kind: { type: "string", enum: [...EVIDENCE_KINDS] },
    stance: { type: "string", enum: [...STANCE_KINDS] },
    optionId: nonempty,
    optionVersion: posInt,
    anchor: pinnedAnchorSchema,
    quote: passageAnchorQuoteSchema,
    authorId: nonempty,
    authorKind: { type: "string", enum: ["person", "agent"] },
    validFrom: isoTimestamp,
    validTo: isoTimestamp,
    recordedAt: isoTimestamp,
    supersededAt: isoTimestamp,
    assertion: { type: "string", enum: [...EVIDENCE_ASSERTIONS] },
    confirmedBy: nonempty,
    confirmedAt: isoTimestamp,
    rejectedBy: nonempty,
    rejectedAt: isoTimestamp,
    conditions: stringList,
    scope: { type: "string", enum: [...DECISION_SCOPES] },
    outcomeStepKey: nonempty,
    gradedOutcome: { type: "string", enum: [...GRADED_OUTCOME_STATES] },
    provenance: evidenceProvenanceSchema,
    summary: { type: "string" },
    basis: stringList,
    metadata: freeObject,
  },
  [
    "id",
    "workspaceId",
    "decisionId",
    "kind",
    "anchor",
    "authorId",
    "authorKind",
    "validFrom",
    "recordedAt",
    "assertion",
    "provenance",
  ],
);

export const evidenceExplanationSchema: JsonSchema = closedObject(
  {
    item: evidenceItemSchema,
    rootOriginId: nonempty,
    lineageChain: { type: "array", items: evidenceItemSchema },
    restatements: { type: "array", items: evidenceItemSchema },
    independentCount: nonNegInt,
    basis: { type: "array", items: { type: "string" } },
  },
  ["item", "rootOriginId", "lineageChain", "restatements", "independentCount", "basis"],
);

export const outcomeStepDefinitionSchema: JsonSchema = closedObject(
  {
    key: nonempty,
    label: nonempty,
    description: { type: "string" },
    order: nonNegInt,
    expectedGrade: { type: "string", enum: [...GRADED_OUTCOME_STATES] },
    expectedLagDays: nonNegInt,
    sourceKind: { type: "string", enum: ["outside_record", "knowledge_fact", "smart_table", "flow", "manual"] },
    required: { type: "boolean" },
  },
  ["key", "label", "order"],
);

export const outcomeStepStateSchema: JsonSchema = closedObject(
  {
    stepKey: nonempty,
    label: { type: "string" },
    status: { type: "string", enum: ["pending", "in_progress", "completed", "failed", "unknown"] },
    gradedOutcome: { type: "string", enum: [...GRADED_OUTCOME_STATES] },
    recordedAt: isoTimestamp,
    evidenceId: nonempty,
    externalRecord: externalRecordSchema,
    note: { type: "string" },
  },
  ["stepKey", "status", "gradedOutcome"],
);

export const decisionMaterialSchema: JsonSchema = closedObject(
  {
    id: nonempty,
    decisionId: nonempty,
    kind: { type: "string", enum: [...DECISION_MATERIAL_KINDS] },
    title: nonempty,
    sourceResourceType: nonempty,
    sourceResourceId: nonempty,
    pinned: pinnedAnchorSchema,
    knownAt: isoTimestamp,
    externalRecord: externalRecordSchema,
    sourcePath: { type: "string", enum: [...DECISION_SOURCE_PATHS] },
    addedBy: nonempty,
    addedAt: isoTimestamp,
    stale: { type: "boolean" },
    driftSummary: { type: "string" },
  },
  ["id", "decisionId", "kind", "title", "addedBy", "addedAt"],
);

export const decisionActionSchema: JsonSchema = closedObject(
  {
    id: nonempty,
    decisionId: nonempty,
    kind: { type: "string", enum: [...DECISION_ACTION_KINDS] },
    title: nonempty,
    resource: resourceRefSchema,
    externalRecord: externalRecordSchema,
    driver: { type: "string", enum: [...WORK_DRIVERS] },
    driverName: nonempty,
    status: { type: "string", enum: ["pending", "running", "waiting", "done", "failed", "cancelled", "unknown"] },
    gradedOutcome: { type: "string", enum: [...GRADED_OUTCOME_STATES] },
    failureClass: { type: "string", enum: [...WORK_FAILURE_CLASSES] },
    correlationId: nonempty,
    linkedBy: nonempty,
    linkedAt: isoTimestamp,
    completedAt: isoTimestamp,
  },
  ["id", "decisionId", "kind", "title", "driver", "status", "gradedOutcome", "linkedBy", "linkedAt"],
);

export const decisionWatchConditionSchema: JsonSchema = closedObject(
  {
    kind: { type: "string", enum: [...WATCH_CONDITION_KINDS] },
    targetKey: nonempty,
    pinned: pinnedAnchorSchema,
    externalRecord: externalRecordSchema,
    expectedValue: { type: "string" },
    operator: { type: "string", enum: ["eq", "neq", "lt", "lte", "gt", "gte", "changed"] },
    watchDate: isoTimestamp,
    lastObservedValue: { type: "string" },
    lastCheckedAt: isoTimestamp,
    triggered: { type: "boolean" },
    triggeredAt: isoTimestamp,
  },
  ["kind"],
);

export const decisionAssumptionSchema: JsonSchema = closedObject(
  {
    id: nonempty,
    statement: nonempty,
    watch: decisionWatchConditionSchema,
    status: { type: "string", enum: ["holding", "broken", "unknown"] },
    createdAt: isoTimestamp,
    updatedAt: isoTimestamp,
  },
  ["id", "statement", "status", "createdAt"],
);

export const decisionTimeFieldsSchema: JsonSchema = closedObject(
  {
    deadlineAt: isoTimestamp,
    lastResponsibleMomentAt: isoTimestamp,
    costOfDelay: { type: "string" },
    freshnessMaxAgeDays: nonNegInt,
    effectiveFrom: isoTimestamp,
    effectiveUntil: isoTimestamp,
    supersedesDecisionId: nonempty,
    supersededByDecisionId: nonempty,
    expectedOutcomeLagDays: nonNegInt,
    reviewAt: isoTimestamp,
    cadence: nonempty,
    reDecisionLeadDays: nonNegInt,
    stageDurationsMs: closedObject(
      {
        model_processing: nonNegNumber,
        outside_call: nonNegNumber,
        waiting_person: nonNegNumber,
        waiting_approval: nonNegNumber,
        waiting_outside_system: nonNegNumber,
        queued: nonNegNumber,
      },
      [],
    ),
  },
  [],
);

export const decisionPolicyPinSchema: JsonSchema = closedObject(
  {
    policyId: nonempty,
    fileId: nonempty,
    title: nonempty,
    version: nonempty,
    effectiveFrom: isoTimestamp,
    effectiveUntil: isoTimestamp,
    pinnedAt: isoTimestamp,
  },
  ["policyId", "fileId", "title", "version", "effectiveFrom", "pinnedAt"],
);

export const decisionExceptionSchema: JsonSchema = closedObject(
  {
    id: nonempty,
    policyId: nonempty,
    policyVersion: nonempty,
    scope: { type: "string", enum: [...DECISION_SCOPES] },
    reason: nonempty,
    grantedBy: nonempty,
    grantedAt: isoTimestamp,
    expiresAt: isoTimestamp,
  },
  ["id", "policyId", "policyVersion", "scope", "reason", "grantedBy", "grantedAt"],
);

export const contextCompletenessSchema: JsonSchema = closedObject(
  {
    score: unitInterval,
    workspaceItemsCount: nonNegInt,
    outsideReferencesCount: nonNegInt,
    bySourcePath: closedObject(
      {
        structured: nonNegInt,
        model: nonNegInt,
        outside_agent: nonNegInt,
        manual: nonNegInt,
      },
      [],
    ),
    knownGaps: {
      type: "array",
      items: closedObject(
        {
          kind: { type: "string", enum: [...CONTEXT_GAP_KINDS] },
          description: nonempty,
          source: nonempty,
        },
        ["kind", "description"],
      ),
    },
    partialOutsideWorkspace: { type: "boolean" },
  },
  ["score", "workspaceItemsCount", "outsideReferencesCount", "bySourcePath", "knownGaps", "partialOutsideWorkspace"],
);

export const decisionSourceSchema: JsonSchema = closedObject(
  {
    path: { type: "string", enum: [...DECISION_SOURCE_PATHS] },
    module: nonempty,
    sourceRef: resourceRefSchema,
    anchor: pinnedAnchorSchema,
    agentId: nonempty,
    onBehalfOf: nonempty,
  },
  ["path"],
);

export const decisionChoiceSchema: JsonSchema = closedObject(
  {
    optionId: nonempty,
    optionVersion: posInt,
    decidedBy: nonempty,
    decidedByKind: { type: "string", enum: ["person", "agent"] },
    decidedAt: isoTimestamp,
    rationale: { type: "string" },
    rationaleDraftedByAi: { type: "boolean" },
    conditions: stringList,
    scope: { type: "string", enum: [...DECISION_SCOPES] },
    agentDecision: closedObject(
      {
        mode: { type: "string", enum: ["with_review", "without_review"] },
        agentId: nonempty,
        delegationId: nonempty,
        delegatingUserId: nonempty,
        effectiveRights: closedObject(
          {
            matchedRuleIds: stringList,
            summary: { type: "string" },
          },
          [],
        ),
        reviewerId: nonempty,
        reviewedAt: isoTimestamp,
        pendingChangeId: nonempty,
        briefId: nonempty,
        reopenUntil: isoTimestamp,
        badge: { type: "string" },
      },
      ["mode", "agentId", "delegationId"],
    ),
  },
  ["optionId", "decidedBy", "decidedByKind", "decidedAt"],
);

export const decisionRecordSchema: JsonSchema = closedObject(
  {
    id: nonempty,
    workspaceId: nonempty,
    question: nonempty,
    typeId: nonempty,
    state: { type: "string", enum: [...DECISION_STATES] },
    source: decisionSourceSchema,
    ownerId: nonempty,
    deciderIds: stringList,
    consultedIds: stringList,
    informedIds: stringList,
    departmentId: nonempty,
    projectId: nonempty,
    reversibility: { type: "string", enum: [...DECISION_REVERSIBILITIES] },
    scope: { type: "string", enum: [...DECISION_SCOPES] },
    options: { type: "array", items: decisionOptionSchema },
    recommendations: { type: "array", items: decisionRecommendationSchema },
    materials: { type: "array", items: decisionMaterialSchema },
    actions: { type: "array", items: decisionActionSchema },
    expectedOutcome: { type: "string" },
    outcomeSteps: { type: "array", items: outcomeStepStateSchema },
    choice: decisionChoiceSchema,
    time: decisionTimeFieldsSchema,
    policiesApplied: { type: "array", items: decisionPolicyPinSchema },
    exceptions: { type: "array", items: decisionExceptionSchema },
    assumptions: { type: "array", items: decisionAssumptionSchema },
    dependsOnIds: stringList,
    dependentIds: stringList,
    contextCompleteness: contextCompletenessSchema,
    sensitivityLabelId: nonempty,
    reopenCount: nonNegInt,
    fields: freeObject,
    createdAt: isoTimestamp,
    updatedAt: isoTimestamp,
    version: posInt,
  },
  [
    "id",
    "workspaceId",
    "question",
    "state",
    "source",
    "ownerId",
    "deciderIds",
    "consultedIds",
    "informedIds",
    "reversibility",
    "scope",
    "options",
    "recommendations",
    "materials",
    "actions",
    "outcomeSteps",
    "time",
    "policiesApplied",
    "exceptions",
    "assumptions",
    "dependsOnIds",
    "contextCompleteness",
    "reopenCount",
    "createdAt",
    "updatedAt",
    "version",
  ],
);

export const decisionTypeSchema: JsonSchema = closedObject(
  {
    id: nonempty,
    workspaceId: nonempty,
    slug: nonempty,
    name: nonempty,
    description: { type: "string" },
    examples: stringList,
    rationaleRequired: { type: "boolean" },
    defaultReversibility: { type: "string", enum: [...DECISION_REVERSIBILITIES] },
    reviewPeriodDays: nonNegInt,
    outcomeLagDays: nonNegInt,
    materialFreshnessDays: nonNegInt,
    reDecisionLeadDays: nonNegInt,
    cadence: nonempty,
    requiredMaterials: stringList,
    formId: nonempty,
    briefTemplate: { type: "string" },
    agentDecision: { type: "string", enum: [...AGENT_DECISION_MODES] },
    agentWithoutReviewLimits: closedObject(
      {
        maxAmount: nonNegNumber,
        currency: { type: "string", pattern: "^[A-Z]{3}$" },
        dailyCap: posInt,
        reviewReopenDays: nonNegInt,
        reopenWindowDays: nonNegInt,
        fieldLimits: freeObject,
        fieldBounds: freeObject,
      },
      [],
    ),
    defaultSensitivityLabelId: nonempty,
    retentionDays: nonNegInt,
    executionKind: { type: "string", enum: [...DECISION_EXECUTION_KINDS] },
    executionRefId: nonempty,
    approvalTemplateId: nonempty,
    outcomeSteps: { type: "array", items: outcomeStepDefinitionSchema },
    leadingIndicators: { type: "array", items: decisionWatchConditionSchema },
    starter: { type: "boolean" },
    createdAt: isoTimestamp,
    updatedAt: isoTimestamp,
    version: posInt,
  },
  [
    "id",
    "workspaceId",
    "slug",
    "name",
    "description",
    "rationaleRequired",
    "defaultReversibility",
    "agentDecision",
    "executionKind",
    "createdAt",
    "updatedAt",
    "version",
  ],
);

export const decisionRightsFieldMatcherSchema: JsonSchema = closedObject(
  {
    field: nonempty,
    operator: { type: "string", enum: ["eq", "neq", "gt", "gte", "lt", "lte", "in", "contains"] },
    value: { description: "Comparison target value for the referenced decision field." },
  },
  ["field", "operator", "value"],
);

export const decisionRightsSubjectSchema: JsonSchema = {
  anyOf: [
    closedObject(
      {
        kind: { type: "string", enum: ["user", "group", "organization_role"] },
        id: nonempty,
        label: { type: "string" },
      },
      ["kind", "id"],
    ),
    closedObject(
      {
        kind: { type: "string", enum: ["department_head", "manager_of_requester"] },
        id: { type: "string" },
        label: { type: "string" },
      },
      ["kind"],
    ),
  ],
};

export const agentWithoutReviewLimitsSchema: JsonSchema = closedObject(
  {
    maxAmount: nonNegNumber,
    currency: { type: "string", pattern: "^[A-Z]{3}$" },
    dailyCap: posInt,
    reviewReopenDays: nonNegInt,
    reopenWindowDays: nonNegInt,
    fieldLimits: freeObject,
    fieldBounds: freeObject,
  },
  [],
);

export const decisionRightsConditionSchema: JsonSchema = closedObject(
  {
    departmentId: nonempty,
    includeDescendants: { type: "boolean" },
    minAmount: nonNegNumber,
    maxAmount: nonNegNumber,
    amountMin: nonNegNumber,
    amountMax: nonNegNumber,
    currency: { type: "string", pattern: "^[A-Z]{3}$" },
    field: nonempty,
    operator: { type: "string", enum: ["eq", "neq", "gt", "gte", "lt", "lte", "in", "contains"] },
    value: { description: "Comparison target value for the referenced decision field." },
    fieldMatchers: { type: "array", items: decisionRightsFieldMatcherSchema },
    sensitivityLabelIds: stringList,
    reversibilities: { type: "array", items: { type: "string", enum: [...DECISION_REVERSIBILITIES] } },
  },
  [],
);

export const decisionRightsRuleSchema: JsonSchema = closedObject(
  {
    id: nonempty,
    workspaceId: nonempty,
    decisionTypeId: nonempty,
    name: { type: "string" },
    description: { type: "string" },
    priority: nonNegInt,
    condition: decisionRightsConditionSchema,
    deciders: { type: "array", items: decisionRightsSubjectSchema },
    consulted: { type: "array", items: decisionRightsSubjectSchema },
    informed: { type: "array", items: decisionRightsSubjectSchema },
    driver: decisionRightsSubjectSchema,
    agentDecision: { type: "string", enum: [...AGENT_DECISION_MODES] },
    agentWithoutReviewLimits: agentWithoutReviewLimitsSchema,
    createdAt: isoTimestamp,
    updatedAt: isoTimestamp,
    version: posInt,
  },
  ["id", "workspaceId", "decisionTypeId", "priority", "condition", "deciders", "consulted", "informed", "createdAt", "updatedAt", "version"],
);

export const resolvedDecisionRightsPersonSchema: JsonSchema = closedObject(
  {
    userId: nonempty,
    name: { type: "string" },
    sourceRuleId: nonempty,
    viaSubject: decisionRightsSubjectSchema,
    delegatedFromUserId: nonempty,
  },
  ["userId", "sourceRuleId"],
);

export const resolvedDecisionRightsSchema: JsonSchema = closedObject(
  {
    decisionTypeId: nonempty,
    matchedRuleIds: { type: "array", items: nonempty },
    deciders: { type: "array", items: resolvedDecisionRightsPersonSchema },
    consulted: { type: "array", items: resolvedDecisionRightsPersonSchema },
    informed: { type: "array", items: resolvedDecisionRightsPersonSchema },
    drivers: { type: "array", items: resolvedDecisionRightsPersonSchema },
    agentDecision: { type: "string", enum: [...AGENT_DECISION_MODES] },
    agentWithoutReviewLimits: agentWithoutReviewLimitsSchema,
    callerMayDecide: { type: "boolean" },
    explanation: { type: "string" },
  },
  ["decisionTypeId", "matchedRuleIds", "deciders", "consulted", "informed", "drivers", "agentDecision", "callerMayDecide", "explanation"],
);

export const decisionReviewSchema: JsonSchema = closedObject(
  {
    id: nonempty,
    workspaceId: nonempty,
    decisionId: nonempty,
    outcome: { type: "string", enum: [...DECISION_REVIEW_OUTCOMES] },
    expectedVsActual: { type: "string" },
    lessonsLearned: nonempty,
    gradedOutcome: { type: "string", enum: [...GRADED_OUTCOME_STATES] },
    triggeredEarlyBy: nonempty,
    reviewedBy: nonempty,
    reviewedAt: isoTimestamp,
    followUpDecisionId: nonempty,
  },
  ["id", "workspaceId", "decisionId", "outcome", "lessonsLearned", "gradedOutcome", "reviewedBy", "reviewedAt"],
);

export const decisionPrecedentSchema: JsonSchema = closedObject(
  {
    decisionId: nonempty,
    question: nonempty,
    typeId: nonempty,
    state: { type: "string", enum: [...DECISION_STATES] },
    scope: { type: "string", enum: [...DECISION_SCOPES] },
    chosenOptionTitle: { type: "string" },
    rationale: { type: "string" },
    decidedAt: isoTimestamp,
    effectiveFrom: isoTimestamp,
    effectiveUntil: isoTimestamp,
    reviewOutcome: { type: "string", enum: [...DECISION_REVIEW_OUTCOMES] },
    gradedOutcome: { type: "string", enum: [...GRADED_OUTCOME_STATES] },
    similarityScore: unitInterval,
    knownAt: isoTimestamp,
    contextCompleteness: contextCompletenessSchema,
  },
  ["decisionId", "question", "state", "similarityScore"],
);

export const decisionBriefSchema: JsonSchema = closedObject(
  {
    id: nonempty,
    workspaceId: nonempty,
    decisionId: nonempty,
    question: nonempty,
    deadlineAt: isoTimestamp,
    optionsSummary: {
      type: "array",
      items: closedObject(
        {
          optionId: nonempty,
          optionVersion: posInt,
          title: nonempty,
          summary: nonempty,
          pros: stringList,
          cons: stringList,
          risks: stringList,
          cost: { type: "string" },
          needs: stringList,
          closesAt: isoTimestamp,
          availabilityWarning: { type: "string" },
        },
        ["optionId", "optionVersion", "title", "summary"],
      ),
    },
    recommendation: decisionRecommendationSchema,
    precedents: { type: "array", items: decisionPrecedentSchema },
    sources: {
      type: "array",
      items: closedObject(
        {
          title: nonempty,
          pinned: pinnedAnchorSchema,
          knownAt: isoTimestamp,
          stale: { type: "boolean" },
          inConflict: { type: "boolean" },
        },
        ["title"],
      ),
    },
    policiesInForce: { type: "array", items: decisionPolicyPinSchema },
    unknowns: { type: "array", items: { type: "string" } },
    contextCompleteness: contextCompletenessSchema,
    aiGenerated: { type: "boolean" },
    modelUse: nonempty,
    generatedBy: nonempty,
    audienceUserId: nonempty,
    generatedAt: isoTimestamp,
  },
  [
    "id",
    "workspaceId",
    "decisionId",
    "question",
    "optionsSummary",
    "precedents",
    "sources",
    "policiesInForce",
    "unknowns",
    "contextCompleteness",
    "aiGenerated",
    "generatedBy",
    "audienceUserId",
    "generatedAt",
  ],
);

// ---------------------------------------------------------------------------
// Pure Runtime Validators & Type Guards
// ---------------------------------------------------------------------------

export const isDecisionState = (value: unknown): value is DecisionState =>
  typeof value === "string" && (DECISION_STATES as readonly string[]).includes(value);

export const isDecisionSourcePath = (value: unknown): value is DecisionSourcePath =>
  typeof value === "string" && (DECISION_SOURCE_PATHS as readonly string[]).includes(value);

export const isDecisionScope = (value: unknown): value is DecisionScope =>
  typeof value === "string" && (DECISION_SCOPES as readonly string[]).includes(value);

export const isDecisionReversibility = (value: unknown): value is DecisionReversibility =>
  typeof value === "string" && (DECISION_REVERSIBILITIES as readonly string[]).includes(value);

export const isAgentDecisionMode = (value: unknown): value is AgentDecisionMode =>
  typeof value === "string" && (AGENT_DECISION_MODES as readonly string[]).includes(value);

export const isEvidenceKind = (value: unknown): value is EvidenceKind =>
  typeof value === "string" && (EVIDENCE_KINDS as readonly string[]).includes(value);

export const isStanceKind = (value: unknown): value is StanceKind =>
  typeof value === "string" && (STANCE_KINDS as readonly string[]).includes(value);

export const isQuickStanceKind = (value: unknown): value is QuickStanceKind =>
  typeof value === "string" && (QUICK_STANCE_KINDS as readonly string[]).includes(value);

export const isEvidenceAssertion = (value: unknown): value is EvidenceAssertion =>
  typeof value === "string" && (EVIDENCE_ASSERTIONS as readonly string[]).includes(value);

export const isProvenanceActivityKind = (value: unknown): value is ProvenanceActivityKind =>
  typeof value === "string" && (PROVENANCE_ACTIVITY_KINDS as readonly string[]).includes(value);

export const isWorkTimeClass = (value: unknown): value is WorkTimeClass =>
  typeof value === "string" && (WORK_TIME_CLASSES as readonly string[]).includes(value);

export const isWorkFailureClass = (value: unknown): value is WorkFailureClass =>
  typeof value === "string" && (WORK_FAILURE_CLASSES as readonly string[]).includes(value);

export const isGradedOutcomeState = (value: unknown): value is GradedOutcomeState =>
  typeof value === "string" && (GRADED_OUTCOME_STATES as readonly string[]).includes(value);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function hasOnlyKeys(record: Record<string, unknown>, allowed: readonly string[]): boolean {
  for (const key of Object.keys(record)) {
    if (!allowed.includes(key)) return false;
  }
  return true;
}

function isNonEmptyStr(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

function isIsoStr(value: unknown): value is string {
  return typeof value === "string" && value.length >= 4 && value.length <= 64;
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(isNonEmptyStr);
}

const OPTION_VERSION_KEYS = [
  "id",
  "optionId",
  "version",
  "summary",
  "risks",
  "cost",
  "needs",
  "closesAt",
  "proposedByEvidenceId",
  "createdAt",
] as const;

const PROVENANCE_ACTIVITY_KEYS = [
  "kind",
  "actorId",
  "useId",
  "modelId",
  "releaseId",
  "agentId",
  "delegationId",
  "sourcePlatform",
] as const;

const EVIDENCE_PROVENANCE_KEYS = [
  "wasAttributedTo",
  "wasGeneratedBy",
  "wasDerivedFrom",
  "generatedAtTime",
  "assertion",
  "confidence",
] as const;

const EVIDENCE_ITEM_KEYS = [
  "id",
  "workspaceId",
  "decisionId",
  "kind",
  "stance",
  "optionId",
  "optionVersion",
  "anchor",
  "quote",
  "authorId",
  "authorKind",
  "validFrom",
  "validTo",
  "recordedAt",
  "supersededAt",
  "assertion",
  "confirmedBy",
  "confirmedAt",
  "rejectedBy",
  "rejectedAt",
  "conditions",
  "scope",
  "outcomeStepKey",
  "gradedOutcome",
  "provenance",
  "summary",
  "basis",
  "metadata",
] as const;

const EVIDENCE_EXPLANATION_KEYS = [
  "item",
  "rootOriginId",
  "lineageChain",
  "restatements",
  "independentCount",
  "basis",
] as const;

export function isOptionVersion(value: unknown): value is OptionVersion {
  if (!isPlainRecord(value) || !hasOnlyKeys(value, OPTION_VERSION_KEYS)) return false;
  if (!isNonEmptyStr(value.id) || !isNonEmptyStr(value.optionId) || !isNonEmptyStr(value.summary) || !isIsoStr(value.createdAt)) {
    return false;
  }
  if (typeof value.version !== "number" || !Number.isInteger(value.version) || !Number.isSafeInteger(value.version) || value.version < 1) {
    return false;
  }
  if (value.risks !== undefined && !isStringArray(value.risks)) return false;
  if (value.cost !== undefined && typeof value.cost !== "string") return false;
  if (value.needs !== undefined && !isStringArray(value.needs)) return false;
  if (value.closesAt !== undefined && !isIsoStr(value.closesAt)) return false;
  if (value.proposedByEvidenceId !== undefined && !isNonEmptyStr(value.proposedByEvidenceId)) return false;
  return true;
}

export function isProvenanceActivity(value: unknown): value is ProvenanceActivity {
  if (!isPlainRecord(value) || !hasOnlyKeys(value, PROVENANCE_ACTIVITY_KEYS)) return false;
  if (!isProvenanceActivityKind(value.kind)) return false;
  for (const field of ["actorId", "useId", "modelId", "releaseId", "agentId", "delegationId", "sourcePlatform"] as const) {
    if (value[field] !== undefined && !isNonEmptyStr(value[field])) return false;
  }
  return true;
}

export function isEvidenceProvenance(value: unknown): value is EvidenceProvenance {
  if (!isPlainRecord(value) || !hasOnlyKeys(value, EVIDENCE_PROVENANCE_KEYS)) return false;
  if (!isNonEmptyStr(value.wasAttributedTo) || !isIsoStr(value.generatedAtTime)) return false;
  if (!isEvidenceAssertion(value.assertion)) return false;
  if (!Array.isArray(value.wasDerivedFrom) || !value.wasDerivedFrom.every(isNonEmptyStr)) return false;
  if (
    value.confidence !== undefined
    && (typeof value.confidence !== "number" || !Number.isFinite(value.confidence) || value.confidence < 0 || value.confidence > 1)
  ) {
    return false;
  }
  if (!isProvenanceActivity(value.wasGeneratedBy)) return false;
  return true;
}

export function isEvidenceItem(value: unknown): value is EvidenceItem {
  if (!isPlainRecord(value) || !hasOnlyKeys(value, EVIDENCE_ITEM_KEYS)) return false;
  if (
    !isNonEmptyStr(value.id) ||
    !isNonEmptyStr(value.workspaceId) ||
    !isNonEmptyStr(value.decisionId) ||
    !isEvidenceKind(value.kind) ||
    !isPinnedAnchor(value.anchor) ||
    !isNonEmptyStr(value.authorId) ||
    (value.authorKind !== "person" && value.authorKind !== "agent") ||
    !isIsoStr(value.validFrom) ||
    !isIsoStr(value.recordedAt) ||
    !isEvidenceAssertion(value.assertion) ||
    !isEvidenceProvenance(value.provenance)
  ) {
    return false;
  }
  if (value.assertion !== value.provenance.assertion) return false;
  if (value.stance !== undefined && !isStanceKind(value.stance)) return false;
  if (value.optionId !== undefined && !isNonEmptyStr(value.optionId)) return false;
  if (
    value.optionVersion !== undefined
    && (typeof value.optionVersion !== "number" || !Number.isInteger(value.optionVersion) || !Number.isSafeInteger(value.optionVersion) || value.optionVersion < 1)
  ) {
    return false;
  }
  if (value.quote !== undefined && !isPassageAnchorQuote(value.quote)) return false;
  if (value.validTo !== undefined && !isIsoStr(value.validTo)) return false;
  if (value.supersededAt !== undefined && !isIsoStr(value.supersededAt)) return false;
  if (value.confirmedBy !== undefined && !isNonEmptyStr(value.confirmedBy)) return false;
  if (value.confirmedAt !== undefined && !isIsoStr(value.confirmedAt)) return false;
  if (value.rejectedBy !== undefined && !isNonEmptyStr(value.rejectedBy)) return false;
  if (value.rejectedAt !== undefined && !isIsoStr(value.rejectedAt)) return false;
  if (value.conditions !== undefined && !isStringArray(value.conditions)) return false;
  if (value.scope !== undefined && !isDecisionScope(value.scope)) return false;
  if (value.outcomeStepKey !== undefined && !isNonEmptyStr(value.outcomeStepKey)) return false;
  if (value.gradedOutcome !== undefined && !isGradedOutcomeState(value.gradedOutcome)) return false;
  if (value.summary !== undefined && typeof value.summary !== "string") return false;
  if (value.basis !== undefined && !isStringArray(value.basis)) return false;
  if (value.metadata !== undefined && !isPlainRecord(value.metadata)) return false;
  return true;
}

export function isEvidenceExplanation(value: unknown): value is EvidenceExplanation {
  if (!isPlainRecord(value) || !hasOnlyKeys(value, EVIDENCE_EXPLANATION_KEYS)) return false;
  if (!isEvidenceItem(value.item)) return false;
  if (!isNonEmptyStr(value.rootOriginId)) return false;
  if (!Array.isArray(value.lineageChain) || !value.lineageChain.every(isEvidenceItem)) return false;
  if (!Array.isArray(value.restatements) || !value.restatements.every(isEvidenceItem)) return false;
  if (typeof value.independentCount !== "number" || !Number.isInteger(value.independentCount) || !Number.isSafeInteger(value.independentCount) || value.independentCount < 0) {
    return false;
  }
  if (!Array.isArray(value.basis) || !value.basis.every((entry) => typeof entry === "string")) return false;
  return true;
}
