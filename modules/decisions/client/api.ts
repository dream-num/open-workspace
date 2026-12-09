import { callCapability } from "@open-workspace/client-core/capabilities";
import type { PinnedAnchor } from "@open-workspace/core/anchors";
import {
  DECISION_CAPABILITIES,
  type AgentDecisionMode,
  type DecisionAction,
  type DecisionActionKind,
  type DecisionMaterial,
  type DecisionMaterialKind,
  type DecisionOption,
  type DecisionRecommendation,
  type DecisionRecord,
  type DecisionReversibility,
  type DecisionRightsSubject,
  type DecisionScope,
  type DecisionSource,
  type DecisionSourcePath,
  type DecisionState,
  type DecisionTimeFields,
  type GradedOutcomeState,
  type WorkDriver,
  type WorkFailureClass,
} from "@open-workspace/core/decisions";
import type { ExternalRecordReference, ResourceRef } from "@open-workspace/core/resource";

export type DecisionProposalStatus = "pending" | "confirmed" | "declined";

export type DecisionProposalSourceKind =
  | "approval"
  | "pending_change"
  | "minutes"
  | "chat_thread"
  | "office_comment"
  | "flow_step"
  | "aiops_plan"
  | "ai_release"
  | "form_submission";

export interface DecisionProposalOption {
  title: string;
  summary: string;
  risks?: string[];
  cost?: string;
  needs?: string[];
  closesAt?: string;
}

export interface DecisionProposalView {
  id: string;
  workspaceId: string;
  status: DecisionProposalStatus;
  sourceKind: DecisionProposalSourceKind;
  sourceModule: string;
  sourcePath: DecisionSourcePath;
  sourceRef: ResourceRef;
  question: string;
  typeId?: string;
  ownerId: string;
  deciderIds: string[];
  consultedIds: string[];
  informedIds: string[];
  participantIds: string[];
  options: DecisionProposalOption[];
  materials: Array<Record<string, unknown>>;
  anchor?: PinnedAnchor;
  rationale?: string;
  agentId?: string;
  onBehalfOf?: string;
  confirmAsDecided: boolean;
  decisionId?: string;
  decidedBy?: string;
  decidedAt?: string;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
}

export interface ResolvedDecisionRightsPersonView {
  userId: string;
  name?: string;
  sourceRuleId: string;
  viaSubject?: DecisionRightsSubject;
  delegatedFromUserId?: string;
}

export interface ResolvedDecisionRightsView {
  decisionTypeId: string;
  matchedRuleIds: string[];
  deciders: ResolvedDecisionRightsPersonView[];
  consulted: ResolvedDecisionRightsPersonView[];
  informed: ResolvedDecisionRightsPersonView[];
  drivers: ResolvedDecisionRightsPersonView[];
  agentDecision: AgentDecisionMode;
  agentWithoutReviewLimits?: {
    maxAmount?: number;
    currency?: string;
    dailyCap?: number;
    reopenWindowDays?: number;
  };
  callerMayDecide: boolean;
  explanation: string;
}

export interface CreateDecisionInput {
  question: string;
  typeId?: string;
  state?: "open" | "preparing" | "ready";
  ownerId?: string;
  deciderIds?: string[];
  consultedIds?: string[];
  informedIds?: string[];
  deadlineAt?: string;
  scope?: DecisionScope;
  reversibility?: DecisionReversibility;
  departmentId?: string;
  projectId?: string;
  sensitivityLabelId?: string;
  expectedOutcome?: string;
  time?: DecisionTimeFields;
  source?: Partial<DecisionSource>;
  options?: DecisionProposalOption[];
  materials?: Array<{
    kind: DecisionMaterialKind;
    title: string;
    pinned?: PinnedAnchor;
    knownAt?: string;
    sourceResourceType?: string;
    sourceResourceId?: string;
    externalRecord?: ExternalRecordReference;
    sourcePath?: DecisionSourcePath;
    stale?: boolean;
    driftSummary?: string;
  }>;
  dependsOnIds?: string[];
  fields?: Record<string, unknown>;
}

export const decisionsApi = {
  list: (input: {
    state?: DecisionState;
    states?: DecisionState[];
    typeId?: string;
    projectId?: string;
    departmentId?: string;
    sourcePath?: DecisionSourcePath;
    deadlineBefore?: string;
    role?: "all" | "decider" | "owner" | "consulted" | "informed";
    search?: string;
    limit?: number;
  } = {}) => callCapability<{ decisions: DecisionRecord[]; nextCursor?: string }>(DECISION_CAPABILITIES.decisionList, input),

  get: (id: string) => callCapability<DecisionRecord>(DECISION_CAPABILITIES.decisionGet, { id }),

  create: (input: CreateDecisionInput) =>
    callCapability<DecisionRecord>(DECISION_CAPABILITIES.decisionCreate, input),

  update: (input: {
    id: string;
    question?: string;
    typeId?: string | null;
    state?: "open" | "preparing" | "ready" | "carrying_out" | "done" | "reviewed";
    ownerId?: string;
    deciderIds?: string[];
    consultedIds?: string[];
    informedIds?: string[];
    deadlineAt?: string | null;
    scope?: DecisionScope;
    reversibility?: DecisionReversibility;
    departmentId?: string | null;
    projectId?: string | null;
    sensitivityLabelId?: string | null;
    expectedOutcome?: string | null;
  }) => callCapability<DecisionRecord>(DECISION_CAPABILITIES.decisionUpdate, input),

  withdraw: (input: { id: string; reason?: string }) =>
    callCapability<DecisionRecord>(DECISION_CAPABILITIES.decisionWithdraw, input),

  reopen: (input: { id: string; reason?: string; state?: "open" | "preparing" | "ready" }) =>
    callCapability<DecisionRecord>(DECISION_CAPABILITIES.decisionReopen, input),

  addOption: (input: {
    decisionId: string;
    title: string;
    summary: string;
    risks?: string[];
    cost?: string;
    needs?: string[];
    closesAt?: string;
  }) => callCapability<{ decision: DecisionRecord; option: DecisionOption }>(DECISION_CAPABILITIES.optionAdd, input),

  updateOption: (input: {
    decisionId: string;
    optionId: string;
    title?: string;
    summary?: string;
    risks?: string[];
    cost?: string;
    needs?: string[];
    closesAt?: string;
  }) => callCapability<{ decision: DecisionRecord; option: DecisionOption }>(DECISION_CAPABILITIES.optionUpdate, input),

  removeOption: (input: { decisionId: string; optionId: string }) =>
    callCapability<{ removed: boolean; decision: DecisionRecord }>(DECISION_CAPABILITIES.optionRemove, input),

  attachMaterial: (input: {
    decisionId: string;
    kind: DecisionMaterialKind;
    title: string;
    pinned?: PinnedAnchor;
    knownAt?: string;
    sourceResourceType?: string;
    sourceResourceId?: string;
    externalRecord?: ExternalRecordReference;
    sourcePath?: DecisionSourcePath;
    stale?: boolean;
    driftSummary?: string;
  }) => callCapability<DecisionMaterial>(DECISION_CAPABILITIES.materialAttach, input),

  detachMaterial: (input: { decisionId: string; materialId: string }) =>
    callCapability<{ detached: boolean; decision: DecisionRecord }>(DECISION_CAPABILITIES.materialDetach, input),

  recommend: (input: {
    decisionId: string;
    optionId: string;
    optionVersion?: number;
    confidence?: number;
    whatWouldChangeIt?: string;
    strongestCounterArgument?: string;
    briefSummary?: string;
    proposedRationale?: string;
  }) => callCapability<{ decision: DecisionRecord; recommendation: DecisionRecommendation }>(DECISION_CAPABILITIES.recommend, input),

  decide: (input: {
    decisionId: string;
    optionId: string;
    optionVersion?: number;
    rationale?: string;
    rationaleDraftedByAi?: boolean;
    conditions?: string[];
    scope?: DecisionScope;
  }) => callCapability<DecisionRecord>(DECISION_CAPABILITIES.decide, input),

  linkAction: (input: {
    decisionId: string;
    kind: DecisionActionKind;
    title: string;
    resource?: ResourceRef;
    externalRecord?: ExternalRecordReference;
    driver?: WorkDriver;
    driverName?: string;
    status?: "pending" | "running" | "waiting" | "done" | "failed" | "cancelled" | "unknown";
    gradedOutcome?: GradedOutcomeState;
    failureClass?: WorkFailureClass;
  }) => callCapability<DecisionAction>(DECISION_CAPABILITIES.actionLink, input),

  listProposals: (input: {
    status?: DecisionProposalStatus;
    sourceKind?: DecisionProposalSourceKind;
    limit?: number;
  } = {}) => callCapability<{ proposals: DecisionProposalView[] }>("decisions.proposal.list", input),

  confirmProposal: (input: {
    id: string;
    question?: string;
    rationale?: string;
    markDecided?: boolean;
    chosenOptionIndex?: number;
    scope?: DecisionScope;
  }) => callCapability<{ proposal: DecisionProposalView; decision: DecisionRecord }>("decisions.proposal.confirm", input),

  declineProposal: (input: { id: string; reason?: string }) =>
    callCapability<DecisionProposalView>("decisions.proposal.decline", input),

  whoDecides: (input: {
    decisionTypeId: string;
    departmentId?: string | null;
    amount?: number;
    currency?: string;
    sensitivityLabelId?: string;
    reversibility?: DecisionReversibility;
    fields?: Record<string, unknown>;
    requesterUserId?: string;
  }) => callCapability<ResolvedDecisionRightsView>(DECISION_CAPABILITIES.rightsWhoDecides, input),

  reviewAgentDecision: (input: {
    decisionId: string;
    action: "confirm" | "decline";
    rationale?: string;
    note?: string;
  }) => callCapability<DecisionRecord>(DECISION_CAPABILITIES.agentReview, input),

  reopenAgentDecision: (input: { decisionId: string; reason?: string }) =>
    callCapability<DecisionRecord>(DECISION_CAPABILITIES.agentReopen, input),

  listUnreviewedAgentDecisions: (input: { includePendingReviews?: boolean; limit?: number } = {}) =>
    callCapability<{ items: DecisionRecord[]; pendingReviews: DecisionRecord[] }>(
      DECISION_CAPABILITIES.agentListUnreviewed,
      input,
    ),
};
