import { callCapability } from "@open-workspace/client-core/capabilities";
import { API } from "@open-workspace/core/api";
import type { AnchorResolutionResult, PinnedAnchor } from "@open-workspace/core/anchors";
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
  type DecisionProjectCounts,
  type DecisionReversibility,
  type DecisionRightsSubject,
  type DecisionScope,
  type DecisionSource,
  type DecisionSourcePath,
  type DecisionState,
  type DecisionTimeFields,
  type EvidenceAssertion,
  type EvidenceExplanation,
  type EvidenceItem,
  type EvidenceKind,
  type EvidenceProvenance,
  type GradedOutcomeState,
  type ProvenanceActivity,
  type RecommendationAdoptionLabel,
  type StanceKind,
  type WorkDriver,
  type WorkFailureClass,
} from "@open-workspace/core/decisions";
import type { PassageAnchorQuote } from "@open-workspace/core/knowledge";
import type {
  DecisionOutcomeLadderResult,
  DecisionOutcomeStepView,
  GradedOutcomeSummary,
  ProcessStageSummary,
} from "@open-workspace/core/outcomes-stages";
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

export interface EvidenceListEntry {
  item: EvidenceItem;
  rootOriginId: string;
  sameSourceGroupId: string;
  isRestatement: boolean;
  restatementCount: number;
  appearancesCount: number;
  redacted: boolean;
  redactedReason?: string;
}

export interface EvidenceOriginGroup {
  rootOriginId: string;
  sameSourceGroupId: string;
  sameSource: boolean;
  appearancesCount: number;
  restatementCount: number;
  countsAsIndependent: boolean;
  primaryItem: EvidenceItem;
  restatements: EvidenceItem[];
  redacted: boolean;
}

export interface EvidenceListSummary {
  totalAppearances: number;
  independentCount: number;
  independentConfirmations: number;
  statedCount: number;
  confirmedCount: number;
  inferredCount: number;
  rejectedCount: number;
  redactedCount: number;
}

export interface RecommendationLabelView {
  id: string;
  workspaceId: string;
  decisionId: string;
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
  recordedAt: number;
}

export interface EvidenceListResult {
  decisionId: string;
  items: EvidenceItem[];
  entries: EvidenceListEntry[];
  groups: EvidenceOriginGroup[];
  summary: EvidenceListSummary;
  recommendationLabels: RecommendationLabelView[];
}

export interface MyInferredEvidenceEntry {
  decisionId: string;
  decisionQuestion: string;
  decisionState: DecisionState;
  item: EvidenceItem;
  redacted: boolean;
}

export interface ExtractionInboxItemView {
  decisionId: string;
  decisionQuestion: string;
  decisionState: DecisionState;
  item: EvidenceItem;
  redacted: boolean;
  redactedReason?: string;
  canConfirm: boolean;
  canReject: boolean;
  confidence?: number;
  basis: string[];
  sourceKind?: string;
  modelUse?: string;
  modelId?: string;
  releaseId?: string;
}

export interface ExtractionBatchView {
  id: string;
  decisionId: string;
  ownerUserId: string;
  attentionItemId: string;
  windowKey: string;
  proposedEvidenceIds: string[];
  createdAt: string;
  updatedAt: string;
}

export interface ExtractionInboxResult {
  modelsConfigured: boolean;
  decisionId?: string;
  pendingCount: number;
  items: ExtractionInboxItemView[];
  batches: ExtractionBatchView[];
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
  types: () => callCapability<{ types: { id: string; slug: string; name: string }[] }>(DECISION_CAPABILITIES.typeList, {}),
  overview: () => callCapability<{ projects: DecisionProjectCounts[] }>(DECISION_CAPABILITIES.decisionList, { overviewOnly: true }),
  list: (input: {
    cursor?: string;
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
    proposedByEvidenceId?: string;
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
    proposedByEvidenceId?: string;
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
    rationaleEditedByUser?: boolean;
    rationaleOutputId?: string;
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

  // BP89 Decision Evidence & Lineage
  listEvidence: (input: {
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
  }) => callCapability<EvidenceListResult>(DECISION_CAPABILITIES.evidenceList, input),

  addEvidence: (input: {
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
    assertion?: EvidenceAssertion;
    conditions?: string[];
    scope?: DecisionScope;
    outcomeStepKey?: string;
    gradedOutcome?: GradedOutcomeState;
    provenance?: Partial<EvidenceProvenance> & { wasGeneratedBy?: Partial<ProvenanceActivity> };
    derivedFrom?: string[];
    confidence?: number;
    summary?: string;
    basis?: string[];
    metadata?: Record<string, unknown>;
  }) => callCapability<EvidenceItem>(DECISION_CAPABILITIES.evidenceAdd, input),

  updateEvidence: (input: {
    evidenceId: string;
    stance?: StanceKind;
    optionId?: string;
    optionVersion?: number;
    anchor?: PinnedAnchor;
    quote?: PassageAnchorQuote;
    validFrom?: string;
    validTo?: string | null;
    conditions?: string[];
    scope?: DecisionScope;
    outcomeStepKey?: string;
    gradedOutcome?: GradedOutcomeState;
    derivedFrom?: string[];
    confidence?: number;
    summary?: string;
    basis?: string[];
    metadata?: Record<string, unknown>;
  }) => callCapability<EvidenceItem>(DECISION_CAPABILITIES.evidenceUpdate, input),

  withdrawEvidence: (input: { evidenceId: string; reason?: string; effectiveAt?: string }) =>
    callCapability<EvidenceItem>(DECISION_CAPABILITIES.evidenceWithdraw, input),

  confirmEvidence: (input: { evidenceId: string; decision: "confirmed" | "rejected"; note?: string }) =>
    callCapability<EvidenceItem>(DECISION_CAPABILITIES.evidenceConfirm, input),

  explainEvidence: (evidenceId: string) =>
    callCapability<EvidenceExplanation>(DECISION_CAPABILITIES.evidenceExplain, { evidenceId }),

  myInferredEvidence: (limit = 100) =>
    callCapability<{ items: MyInferredEvidenceEntry[] }>("decisions.evidence.mine", { limit }),

  extractionInbox: (input: { decisionId?: string; includeResolved?: boolean; limit?: number } = {}) =>
    callCapability<ExtractionInboxResult>("decisions.extraction.inbox", input),

  resolveAnchor: async (input: {
    decisionId: string;
    optionId?: string;
    version?: number;
    revision?: string;
  }): Promise<AnchorResolutionResult | undefined> => {
    const params = new URLSearchParams();
    if (input.optionId) params.set("option", input.optionId);
    if (input.version !== undefined) params.set("version", String(input.version));
    if (input.revision) params.set("revision", input.revision);
    const query = params.toString();
    const res = await fetch(
      `${API}/decisions/${encodeURIComponent(input.decisionId)}/anchor${query ? `?${query}` : ""}`,
      { credentials: "same-origin" },
    );
    if (!res.ok) return undefined;
    return (await res.json()) as AnchorResolutionResult;
  },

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

  listOutcomeSteps: (input: { decisionId: string; asOf?: string; knownAt?: string }) =>
    callCapability<DecisionOutcomeLadderResult>("decisions.outcome.list", input),

  recordOutcomeStep: (input: {
    decisionId: string;
    stepKey: string;
    label?: string;
    stepOrder?: number;
    gradedOutcome?: GradedOutcomeState;
    sourceAnchor?: PinnedAnchor;
    externalRecord?: ExternalRecordReference;
    validFrom?: string;
    reason?: string;
  }) => callCapability<{ step: DecisionOutcomeStepView; ladder: DecisionOutcomeLadderResult }>("decisions.outcome.recordStep", input),

  withdrawOutcomeStep: (input: {
    decisionId: string;
    stepKey: string;
    validFrom?: string;
    reason?: string;
  }) => callCapability<{ withdrawal: DecisionOutcomeStepView; endedValidTo: string; ladder: DecisionOutcomeLadderResult }>("decisions.outcome.withdrawStep", input),

  decisionStageSummary: (decisionId: string) =>
    callCapability<ProcessStageSummary>("automation.stages.summary", { decisionId }),

  decisionOutcomeSummary: (decisionId: string) =>
    callCapability<GradedOutcomeSummary>("automation.outcomes.summary", { decisionId }),
};
