import type { PinnedAnchor } from "@open-workspace/core/anchors";
import type {
  ActiveGoalSummary,
  ProjectIdentitySnapshot,
  GoalAdvisorFinding,
  GoalAdvisorFindingKind,
  GoalAdvisorSeverity,
  GoalInitiationMode,
  ProjectInitiationPolicy,
} from "@open-workspace/core/projects";
import type { ExecutionContext } from "@open-workspace/core/context";
import type {
  AgentDecisionMode,
  DecisionAction,
  DecisionMaterial,
  DecisionPolicyPin,
  DecisionPrecedent,
  DecisionRecord,
  DecisionReversibility,
  DecisionRightsRule,
  DecisionScope,
  DecisionSourcePath,
  DecisionState,
  DecisionType,
  EvidenceAssertion,
  EvidenceItem,
  EvidenceKind,
  EvidenceProvenance,
  GradedOutcomeState,
  OutcomeStepDefinition,
  OutcomeStepState,
  RecommendationAdoptionLabel,
  StanceKind,
} from "@open-workspace/core/project-records";
import type { PassageAnchorQuote } from "@open-workspace/core/knowledge";
import type { ExternalRecordReference, ResourceRef } from "@open-workspace/core/resource";
import { token } from "./module.ts";

/*
 * Cross-module server ports for the Decision Layer (Part Z, Z.2, Z.3, Z.3a, Z.17, BP85).
 *
 * Keeps `modules/projects`, `modules/approvals`, `modules/copilot`, `modules/meet`, `modules/chat`,
 * `modules/office`, `modules/automation`, `modules/admin`, `modules/models`, `modules/knowledge`, and
 * `modules/authorization` strictly decoupled with zero module-to-module imports (scripts/boundaries.mjs).
 *
 * Every caller-facing method receives `ExecutionContext` explicitly and enforces the caller's live permissions.
 */

// ---------------------------------------------------------------------------
// 1. DECISION_SOURCE_PORT (Z.2 — One view of decisions from many places)
// ---------------------------------------------------------------------------

export type DecisionSourceKind =
  | "approval"
  | "pending_change"
  | "minutes"
  | "chat_thread"
  | "office_comment"
  | "flow_step"
  | "aiops_plan"
  | "ai_release"
  | "form_submission";

export interface DecisionProposalOptionInput {
  title: string;
  summary: string;
  risks?: string[];
  cost?: string;
  needs?: string[];
  closesAt?: string;
}

export interface DecisionProposalInput {
  sourceKind: DecisionSourceKind;
  sourceModule: string;
  sourceRef: ResourceRef;
  sourcePath: DecisionSourcePath;
  question: string;
  typeId?: string;
  typeSlug?: string;
  ownerId?: string;
  deciderIds?: string[];
  consultedIds?: string[];
  informedIds?: string[];
  departmentId?: string;
  projectId?: string;
  reversibility?: DecisionReversibility;
  scope?: DecisionScope;
  options?: DecisionProposalOptionInput[];
  anchor?: PinnedAnchor;
  materials?: Omit<DecisionMaterial, "id" | "decisionId" | "addedBy" | "addedAt">[];
  fields?: Record<string, unknown>;
  /** True for chat/comment/minutes suggestions that must not be recorded as decided without human confirmation (Z.2). */
  requiresConfirmation?: boolean;
  agentId?: string;
  onBehalfOf?: string;
  /** Optional stable deduplication key per originating source record. */
  externalSourceKey?: string;
}

export interface DecisionSourceResolution {
  sourceKind: DecisionSourceKind;
  sourceRef: ResourceRef;
  state: DecisionState;
  chosenOptionId?: string | "none";
  chosenOptionVersion?: number;
  decidedBy?: string;
  decidedByKind?: "person" | "agent";
  rationale?: string;
  gradedOutcome?: GradedOutcomeState;
  conditions?: string[];
}

export interface DecisionSourceProvider {
  kind: DecisionSourceKind;
  module: string;
  /** Reads the live status of an originating source record without copying its domain state (Z.2). */
  readStatus?(
    context: ExecutionContext,
    sourceRef: ResourceRef,
  ): Promise<{ status: string; title?: string; href?: string; updatedAt?: string } | undefined>;
}

export interface ApprovalTemplateDecisionTypeSyncInput {
  id: string;
  slug: string;
  name: string;
  description?: string;
  scopeDepartmentId?: string | null;
  formTemplateId?: string;
  requiredMaterials?: string[];
  reviewPeriodDays?: number;
  outcomeSteps?: OutcomeStepDefinition[];
  enabled?: boolean;
}

/**
 * Provided by `modules/projects/server`; consumed optionally (`on-use`) by Approvals, Pending Changes,
 * Minutes, Chat, Office Comments, Flows, AIOps, and AI Releases to register and emit decision proposals.
 */
export interface DecisionSourcePort {
  registerSource(provider: DecisionSourceProvider): void;
  propose(context: ExecutionContext, input: DecisionProposalInput): Promise<DecisionRecord>;
  syncResolution(context: ExecutionContext, input: DecisionSourceResolution): Promise<DecisionRecord | undefined>;
  findBySource(context: ExecutionContext, sourceRef: ResourceRef): Promise<DecisionRecord | undefined>;
  /** Synchronizes a published BP55 approval template into its corresponding decision type (BP76; Z.10). */
  syncApprovalTemplate?(context: ExecutionContext, input: ApprovalTemplateDecisionTypeSyncInput): Promise<void>;
}

export const DECISION_SOURCE_PORT = token<DecisionSourcePort>(
  "projects.sources",
  "registers originating decision sources and emits or synchronizes decision proposals without copying source records",
  "on-use",
);

// ---------------------------------------------------------------------------
// 2. PROJECT_RECORDS_PORT (Cross-module decision queries, materials, actions & outcomes)
// ---------------------------------------------------------------------------

export interface DecisionListQuery {
  state?: DecisionState | readonly DecisionState[];
  typeId?: string;
  projectId?: string;
  departmentId?: string;
  participantUserId?: string;
  deciderUserId?: string;
  sourcePath?: DecisionSourcePath;
  limit?: number;
  cursor?: string;
}

/**
 * Provided by `modules/projects/server`; consumed optionally (`on-use`) by Copilot, Knowledge,
 * Automation, Approvals, and Models to read decisions, search precedents, attach materials, and link outcomes.
 */
export interface ProjectRecordsPort {
  getDecision(context: ExecutionContext, decisionId: string): Promise<DecisionRecord | undefined>;
  listDecisions(
    context: ExecutionContext,
    query?: DecisionListQuery,
  ): Promise<{ decisions: DecisionRecord[]; nextCursor?: string }>;
  searchPrecedents(
    context: ExecutionContext,
    input: {
      query: string;
      typeId?: string;
      projectId?: string;
      entityIds?: string[];
      knownAt?: string;
      limit?: number;
    },
  ): Promise<DecisionPrecedent[]>;
  attachMaterial(
    context: ExecutionContext,
    decisionId: string,
    material: Omit<DecisionMaterial, "id" | "decisionId" | "addedBy" | "addedAt">,
  ): Promise<DecisionMaterial>;
  linkAction(
    context: ExecutionContext,
    decisionId: string,
    action: Omit<DecisionAction, "id" | "decisionId" | "linkedBy" | "linkedAt">,
  ): Promise<DecisionAction>;
  recordOutcomeStep(
    context: ExecutionContext,
    decisionId: string,
    step: OutcomeStepState,
  ): Promise<DecisionRecord>;
  listPoliciesInForce?(
    context: ExecutionContext,
    filter?: { decisionTypeId?: string; departmentId?: string; asOf?: string },
  ): Promise<DecisionPolicyPin[]>;
}

export const PROJECT_RECORDS_PORT = token<ProjectRecordsPort>(
  "projects.service",
  "queries decisions and precedents, attaches pinned materials, links actions, and records outcome steps under caller rights",
  "on-use",
);

// ---------------------------------------------------------------------------
// 3. DECISION_EVIDENCE_PORT (Z.17 — Evidence, stances, extraction & outcomes)
// ---------------------------------------------------------------------------

export interface AddDecisionEvidenceInput {
  decisionId: string;
  kind: EvidenceKind;
  stance?: StanceKind;
  optionId?: string;
  optionVersion?: number;
  anchor: PinnedAnchor;
  quote?: PassageAnchorQuote;
  authorId?: string;
  authorKind?: "person" | "agent";
  validFrom?: string;
  validTo?: string;
  assertion: EvidenceAssertion;
  conditions?: string[];
  scope?: DecisionScope;
  outcomeStepKey?: string;
  gradedOutcome?: GradedOutcomeState;
  provenance: EvidenceProvenance;
  summary?: string;
  basis?: string[];
  metadata?: Record<string, unknown>;
}

export interface SetDecisionStanceInput {
  decisionId: string;
  optionId: string;
  optionVersion: number;
  stance: StanceKind;
  anchor: PinnedAnchor;
  quote?: PassageAnchorQuote;
  conditions?: string[];
  summary?: string;
  proposalEvidenceId?: string;
  sourcePlatform?: string;
}

export interface DecisionEvidenceListFilter {
  kind?: EvidenceKind | readonly EvidenceKind[];
  optionId?: string;
  optionVersion?: number;
  assertion?: EvidenceAssertion | readonly EvidenceAssertion[];
  includeSuperseded?: boolean;
  asOf?: string;
  knownAt?: string;
  limit?: number;
}

/**
 * Provided by `modules/projects/server`; consumed optionally (`on-use`) by Chat platforms,
 * Extraction (BP92), Outcomes (BP77), and Learning exports (BP54) to record and query evidence and stances.
 */
export interface DecisionEvidencePort {
  addEvidence(context: ExecutionContext, input: AddDecisionEvidenceInput): Promise<EvidenceItem>;
  confirmEvidence(
    context: ExecutionContext,
    evidenceId: string,
    decision: "confirmed" | "rejected",
    note?: string,
  ): Promise<EvidenceItem>;
  withdrawEvidence(context: ExecutionContext, evidenceId: string, reason?: string): Promise<EvidenceItem>;
  listEvidence(
    context: ExecutionContext,
    decisionId: string,
    filter?: DecisionEvidenceListFilter,
  ): Promise<EvidenceItem[]>;
  setStance(context: ExecutionContext, input: SetDecisionStanceInput): Promise<EvidenceItem>;
  withdrawStance(
    context: ExecutionContext,
    input: { decisionId: string; optionId: string; optionVersion?: number },
  ): Promise<void>;
  recordOutcomeEvidence(
    context: ExecutionContext,
    input: {
      decisionId: string;
      stepKey: string;
      gradedOutcome: GradedOutcomeState;
      anchor: PinnedAnchor;
      provenance: EvidenceProvenance;
      validFrom?: string;
      validTo?: string;
      summary?: string;
      externalRecord?: ExternalRecordReference;
      metadata?: Record<string, unknown>;
    },
  ): Promise<EvidenceItem>;
}

export const DECISION_EVIDENCE_PORT = token<DecisionEvidencePort>(
  "projects.evidence",
  "records, confirms, withdraws, and queries bitemporal decision evidence items, stances, and outcome steps",
  "on-use",
);

// ---------------------------------------------------------------------------
// 4. DECISION_RIGHTS_PORT (Z.3 & Z.3a — Unified authorization decision rights)
// ---------------------------------------------------------------------------

export interface DecisionRightsQuery {
  decisionTypeId: string;
  departmentId?: string | null;
  amount?: number;
  currency?: string;
  sensitivityLabelId?: string;
  reversibility?: DecisionReversibility;
  fields?: Record<string, unknown>;
  /** Optional subject user id to check `callerMayDecide` against (defaults to caller). */
  requesterUserId?: string;
}

export interface ResolvedDecisionRightsPerson {
  userId: string;
  name?: string;
  sourceRuleId: string;
  viaSubject?: DecisionRightsRule["deciders"][number];
  delegatedFromUserId?: string;
}

export interface ResolvedDecisionRights {
  decisionTypeId: string;
  matchedRuleIds: string[];
  deciders: ResolvedDecisionRightsPerson[];
  consulted: ResolvedDecisionRightsPerson[];
  informed: ResolvedDecisionRightsPerson[];
  drivers: ResolvedDecisionRightsPerson[];
  agentDecision: AgentDecisionMode;
  agentWithoutReviewLimits?: DecisionType["agentWithoutReviewLimits"];
  callerMayDecide: boolean;
  explanation: string;
}

export interface AgentDecisionDelegationRecord {
  id: string;
  workspaceId: string;
  delegatingUserId: string;
  agentId: string;
  oauthGrantId?: string;
  appointmentId?: string;
  orgRoleId?: string;
  decisionTypeId: string;
  departmentId?: string | null;
  maxAmount?: number;
  currency?: string;
  fieldLimits?: Record<string, unknown>;
  allowWithoutReview: boolean;
  status: "active" | "revoked" | "expired";
  expiresAt?: string;
  revokedAt?: string;
  revokedBy?: string;
  createdAt: string;
  updatedAt: string;
  version: number;
}

export interface AgentDelegationCheckInput {
  delegationId?: string;
  agentId: string;
  delegatingUserId: string;
  oauthGrantId?: string;
  decisionTypeId: string;
  departmentId?: string | null;
  amount?: number;
  currency?: string;
  fields?: Record<string, unknown>;
}

export interface AgentDelegationCheckResult {
  valid: boolean;
  exceededLimit?: boolean;
  reason?: string;
  delegation?: AgentDecisionDelegationRecord;
}

export interface AgentWithoutReviewQuotaInput {
  decisionTypeId: string;
  decisionId: string;
  ruleId?: string;
  matchedRuleIds?: string[];
  agentId: string;
  delegatingUserId: string;
  delegationId: string;
  dailyCap: number;
  amount?: number;
  currency?: string;
  metadata?: Record<string, unknown>;
}

export interface AgentWithoutReviewQuotaResult {
  allowed: boolean;
  usedToday: number;
  dailyCap: number;
  dayKey: string;
  scopeKey: string;
  usageId?: string;
}

export interface AgentWithoutReviewQuotaReleaseInput {
  scopeKey: string;
  dayKey: string;
  usageId?: string;
}

export interface AgentDecisionUsageRecordInput {
  decisionTypeId: string;
  decisionId: string;
  ruleId?: string;
  mode: "with_review" | "without_review" | "recommended_only" | "refused_outside_content";
  agentId: string;
  delegatingUserId: string;
  delegationId?: string;
  amount?: number;
  currency?: string;
  metadata?: Record<string, unknown>;
}

/**
 * Provided by the unified authorization / decisions rights layer (Z.3, Z.3a); consumed optionally (`on-use`)
 * by `modules/authorization`, `modules/projects`, `modules/copilot`, `modules/approvals`, and `modules/admin`.
 */
export interface DecisionRightsPort {
  whoDecides(context: ExecutionContext, query: DecisionRightsQuery): Promise<ResolvedDecisionRights>;
  /** Reuse rule and directory reads only within a single list request for this caller. */
  forListing?(context: ExecutionContext): (query: DecisionRightsQuery) => Promise<ResolvedDecisionRights>;
  canUserDecide(context: ExecutionContext, userId: string, query: DecisionRightsQuery): Promise<boolean>;
  agentDecisionMode(
    context: ExecutionContext,
    query: DecisionRightsQuery,
  ): Promise<{ mode: AgentDecisionMode; limits?: DecisionType["agentWithoutReviewLimits"] }>;
  checkAgentDelegation?(
    context: ExecutionContext,
    input: AgentDelegationCheckInput,
  ): Promise<AgentDelegationCheckResult>;
  hasActiveAgentDelegation?(
    context: ExecutionContext,
    input: { agentId: string; delegatingUserId: string; delegationId?: string; oauthGrantId?: string },
  ): Promise<boolean>;
  consumeAgentWithoutReviewQuota?(
    context: ExecutionContext,
    input: AgentWithoutReviewQuotaInput,
  ): Promise<AgentWithoutReviewQuotaResult>;
  releaseAgentWithoutReviewQuota?(
    context: ExecutionContext,
    input: AgentWithoutReviewQuotaReleaseInput,
  ): Promise<void>;
  recordAgentDecisionUsage?(
    context: ExecutionContext,
    input: AgentDecisionUsageRecordInput,
  ): Promise<{ id: string; dayKey: string }>;
}

export const DECISION_RIGHTS_PORT = token<DecisionRightsPort>(
  "projects.rights",
  "resolves whoDecides, consulted, informed, and agentDecision delegation mode through the unified authorization layer",
  "on-use",
);

/**
 * Provided by `modules/projects/server`; consumed optionally (`on-use`) by `modules/copilot` so
 * confirming or discarding a `projects.decision` BP60 pending change atomically transitions the decision.
 */
export interface DecisionAgentReviewPort {
  reviewFromPendingChange(
    context: ExecutionContext,
    input: {
      decisionId: string;
      pendingChangeId: string;
      action: "confirm" | "decline";
      note?: string;
    },
  ): Promise<void>;
}

export const DECISION_AGENT_REVIEW_PORT = token<DecisionAgentReviewPort>(
  "projects.agent-review",
  "synchronizes BP60 pending-change confirmations and discards back to delegated agent decisions",
  "on-use",
);

// ---------------------------------------------------------------------------
// 5. DECISION_TRACE_EXPORT_PORT (BP76 / BP54 follow-up; Z.9, Z.17 E.13)
// ---------------------------------------------------------------------------

export interface DecisionTraceExportEvidenceEntry {
  item: EvidenceItem;
  rootOriginId: string;
  sameSourceGroupId: string;
  isRestatement: boolean;
  /** True when the root origin or any ancestor in `wasDerivedFrom` was withdrawn or rejected. */
  rootWithdrawnOrRejected?: boolean;
}

export interface DecisionTraceExportRecommendationLabel {
  id: string;
  recommendationId: string;
  optionId: string;
  recommendedVersion: number;
  chosenOptionId: string;
  chosenVersion?: number;
  adoptionLabel: RecommendationAdoptionLabel;
  preferencePair?: {
    optionId: string;
    recommendedVersion: number;
    finalVersion: number;
    recommendedSummary?: string;
    finalSummary?: string;
    proposingEvidenceId?: string;
  };
  byId: string;
  byKind: "person" | "agent";
  onBehalfOf?: string;
  decidedAt: number;
}

export interface DecisionTraceExportRecord {
  decision: DecisionRecord;
  typeSlug?: string;
  typeName?: string;
  /** Organization-wide decisions may enter training exports; restricted decisions are retrieval/evaluation-only (DEC-BP-044). */
  audience: "org_wide" | "restricted";
  /** True when the decision or its project is currently protected by an active BP21 or decision legal hold. */
  underLegalHold: boolean;
  /** Distinct contributor user ids participating in this decision trace (for opt-out & erasure checks; never exported). */
  contributorUserIds: string[];
  evidence: DecisionTraceExportEvidenceEntry[];
  recommendationLabels: DecisionTraceExportRecommendationLabel[];
  reviews: Array<{
    id: string;
    status: string;
    verdict?: "kept" | "adjusted" | "reversed";
    reviewedAt?: string;
  }>;
}

export interface DecisionTraceExportPort {
  listTracesForDataset(
    context: ExecutionContext,
    filter?: {
      decisionTypeIds?: readonly string[];
      departmentIds?: readonly string[];
      sinceMs?: number;
      untilMs?: number;
      limit?: number;
    },
  ): Promise<DecisionTraceExportRecord[]>;
}

export const DECISION_TRACE_EXPORT_PORT = token<DecisionTraceExportPort>(
  "projects.trace-export",
  "supplies structured decision traces with bitemporal evidence assertions, lineage, and E.2 option-version adoption labels for BP54 dataset export",
  "on-use",
);

// ---------------------------------------------------------------------------
// 6. PROJECT_INITIATION_POLICY_PORT (ADR 0122 — Single authorization service)
// ---------------------------------------------------------------------------

export interface ProjectInitiationPolicyPort {
  /** Reads the workspace's configured project creation policy (everyone vs scoped groups/departments/users). */
  getPolicy(context: ExecutionContext): Promise<ProjectInitiationPolicy>;
  /** Updates the workspace's project creation policy (requires organization/decision-rights administration privilege). */
  setPolicy(
    context: ExecutionContext,
    input: {
      mode: GoalInitiationMode;
      groupIds?: string[];
      departmentIds?: string[];
      userIds?: string[];
      expectedVersion?: number;
    },
  ): Promise<ProjectInitiationPolicy>;
  /** Evaluates whether the caller may initiate a new Project under the current live policy. */
  canInitiateGoal(context: ExecutionContext): Promise<{ allowed: boolean; mode: GoalInitiationMode; reason?: string }>;
}

export const PROJECT_INITIATION_POLICY_PORT = token<ProjectInitiationPolicyPort>(
  "authorization.goal-initiation-policy",
  "evaluates and administers who may initiate Projects (everyone, groups, departments, or individual users; ADR 0122)",
  "on-use",
);

// ---------------------------------------------------------------------------
// 7. PROJECT_IDENTITY_PORT (ADR 0122 — Shared server-side Project access)
// ---------------------------------------------------------------------------

export interface ProjectSchedule {
  id: string;
  title: string;
  owner: string;
  access: "read" | "write";
  members: string[];
}

export interface ProjectSchedules {
  list(context: ExecutionContext): Promise<Omit<ProjectSchedule, "members">[]>;
  get(context: ExecutionContext, id: string): Promise<ProjectSchedule | undefined>;
  link(context: ExecutionContext, id: string, type: "todos.item" | "calendar.event", item: string, following?: string): Promise<void>;
  unlink(context: ExecutionContext, id: string, type: "todos.item" | "calendar.event", item: string): Promise<void>;
}

export interface ProjectIdentityPort {
  schedules?: ProjectSchedules;
  /** Returns the caller's live project access snapshot across all active goals. */
  identityFor(context: ExecutionContext): Promise<ProjectIdentitySnapshot>;
  /** Lists active goals bound to `resource` that the caller participates in. */
  goalsForResource(context: ExecutionContext, resource: ResourceRef): Promise<ActiveGoalSummary[]>;
  /** Records an asynchronous advisor finding (for example, an attending-agent meeting recap or consistency warning). */
  recordAdvisorFinding(
    context: ExecutionContext,
    input: {
      projectId: string;
      kind: GoalAdvisorFindingKind;
      severity: GoalAdvisorSeverity;
      title: string;
      summary: string;
      anchors?: PinnedAnchor[];
      sourcePath?: "rule" | "model" | "attending_agent";
    },
  ): Promise<GoalAdvisorFinding>;
  /** Links an existing or newly created Decision ID into a Project. */
  linkDecisionToGoal(context: ExecutionContext, projectId: string, decisionId: string): Promise<void>;
  /**
   * Notifies the goal watch & advisor layer that a workspace resource changed (for example, an
   * approved quote sheet was unlocked/edited to a newer version), triggering post-decision watches.
   */
  onResourceChanged(
    workspaceId: string,
    resource: ResourceRef,
    detail: {
      revision?: string;
      nativeRevision?: number;
      versionNumber?: number;
      actorId?: string;
      eventType: string;
      summary?: string;
    },
  ): Promise<void>;
}

export const PROJECT_IDENTITY_PORT = token<ProjectIdentityPort>(
  "projects.identity-port",
  "queries active Project identity, resource bindings, advisor findings, and post-decision watches across modules (ADR 0122)",
  "on-use",
);
