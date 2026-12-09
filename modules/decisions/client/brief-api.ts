import { callCapability } from "@open-workspace/client-core/capabilities";
import type { PinnedAnchor } from "@open-workspace/core/anchors";
import type {
  ContextCompleteness,
  ContextGap,
  DecisionPolicyPin,
  DecisionReviewOutcome,
  DecisionScope,
  DecisionState,
  GradedOutcomeState,
} from "@open-workspace/core/decisions";

export type BriefGeneratorKind = "model" | "outside_agent" | "person";
export type ConditionWatchStatus = "unwatched" | "watching" | "met" | "breached" | "expired";

export interface DecisionConditionView {
  id: string;
  workspaceId: string;
  decisionId: string;
  optionId?: string;
  optionVersion?: number;
  conditionText: string;
  watchable: boolean;
  watchStatus: ConditionWatchStatus;
  sourceEvidenceId?: string;
  scope: DecisionScope;
  scopeLabel: string;
  effectiveUntil?: string;
  policyId?: string;
  createdAt: string;
  createdBy: string;
  supersededAt?: string;
}

export interface DecisionPrecedentMatch {
  decisionId: string;
  question: string;
  typeId?: string;
  state: DecisionState;
  scope: DecisionScope;
  scopeLabel: string;
  isStandingPolicy: boolean;
  cautionNote?: string;
  chosenOptionTitle?: string;
  rationale?: string;
  decidedAt?: string;
  effectiveFrom?: string;
  effectiveUntil?: string;
  supersedesDecisionId?: string;
  supersededByDecisionId?: string;
  reviewOutcome?: DecisionReviewOutcome;
  gradedOutcome?: GradedOutcomeState;
  similarityScore: number;
  knownAt?: string;
  inForceAtKnownAt?: boolean;
  inForceAtQueryTime?: boolean;
  conditions: DecisionConditionView[];
  policyIds?: string[];
  rankingMode: "semantic" | "deterministic";
  redactedMaterialCount?: number;
  contextCompleteness?: ContextCompleteness;
}

export interface DecisionBriefOptionTradeoff {
  optionId: string;
  optionVersion: number;
  title: string;
  summary: string;
  pros: string[];
  cons: string[];
  risks?: string[];
  cost?: string;
  needs?: string[];
  closesAt?: string;
}

export interface DecisionBriefRecommendation {
  optionId: string;
  optionVersion: number;
  optionTitle?: string;
  confidence: number;
  summary: string;
  strongestArgumentAgainst: string;
  whatWouldChangeIt: string;
}

export interface DecisionBriefSourceItem {
  id?: string;
  title: string;
  kind?: string;
  pinned?: PinnedAnchor;
  knownAt?: string;
  stale?: boolean;
  inConflict: boolean;
  conflictSummary?: string;
}

export interface DecisionBriefConflictItem {
  conflictId: string;
  entityLabel?: string;
  attribute?: string;
  summary: string;
  knownAt?: string;
}

export interface DecisionBriefContent {
  question: string;
  deadlineAt?: string;
  optionsAndTradeoffs: DecisionBriefOptionTradeoff[];
  recommendation?: DecisionBriefRecommendation;
  citedPrecedents: DecisionPrecedentMatch[];
  applicablePoliciesInForce: DecisionPolicyPin[];
  sourcesWithKnownAtAndConflicts: DecisionBriefSourceItem[];
  knowledgeConflicts: DecisionBriefConflictItem[];
  unknowns: string[];
  contextCompletenessGaps: ContextGap[];
  partialOutsideWorkspace: boolean;
  partialContextBanner?: string;
  redactedMaterialCount: number;
  explicitConditions: DecisionConditionView[];
  shareNote?: string;
  sharedBy?: string;
}

export interface DecisionBriefView {
  id: string;
  workspaceId: string;
  decisionId: string;
  version: number;
  generatedForUserId: string;
  generatedByKind: BriefGeneratorKind;
  modelUse?: string;
  modelId?: string;
  outputId: string;
  aiLabeled: boolean;
  aiLabel?: string;
  knownAt: string;
  templateKey: string;
  brief: DecisionBriefContent;
  sourceAccessFingerprint: string;
  createdAt: string;
  createdBy: string;
}

export interface ShareBriefResult {
  briefId: string;
  decisionId: string;
  recipientUserId: string;
  regeneratedForRecipient: boolean;
  sharedAt: string;
  noteStored: boolean;
}

export interface DraftRationaleResult {
  decisionId: string;
  optionId?: string;
  optionVersion?: number;
  rationaleText: string;
  draftedByModel: boolean;
  aiLabel: string;
  modelUse: string;
  modelId: string;
  outputId: string;
  generatedAt: string;
}

export interface DecisionRationaleVersionView {
  id: string;
  workspaceId: string;
  decisionId: string;
  version: number;
  rationaleText: string;
  draftedByModel: boolean;
  outputId?: string;
  editedByUser: boolean;
  showInlineAiMark: boolean;
  authorId: string;
  validFrom: string;
  validTo?: string;
  recordedAt: string;
  supersededAt?: string;
}

export interface PrecedentSearchResult {
  precedents: DecisionPrecedentMatch[];
  rankingMode: "semantic" | "deterministic";
  totalScanned: number;
}

export interface ExceptionCountResult {
  policyId: string;
  oneOffCount: number;
  standingExceptionCount: number;
  windowDays: number;
  threshold: number;
  reviewRecommended: boolean;
  proposalPrompt?: string;
  decisionIds: string[];
}

export const decisionBriefApi = {
  generateBrief: (input: { decisionId: string; templateKey?: string; knownAt?: string }) =>
    callCapability<DecisionBriefView>("decisions.brief.generate", input),

  getBrief: (input: { decisionId: string; briefId?: string }) =>
    callCapability<DecisionBriefView>("decisions.brief.get", input),

  listBriefs: (input: { decisionId: string; limit?: number }) =>
    callCapability<{ briefs: DecisionBriefView[] }>("decisions.brief.list", input),

  shareBrief: (input: { decisionId: string; briefId?: string; recipientUserId: string; note?: string }) =>
    callCapability<ShareBriefResult>("decisions.brief.share", input),

  draftRationale: (input: { decisionId: string; optionId?: string; optionVersion?: number }) =>
    callCapability<DraftRationaleResult>("decisions.rationale.draft", input),

  recordRationale: (input: {
    decisionId: string;
    rationaleText: string;
    draftedByModel?: boolean;
    outputId?: string;
    editedByUser?: boolean;
    validFrom?: string;
  }) => callCapability<DecisionRationaleVersionView>("decisions.rationale.record", input),

  rationaleHistory: (input: {
    decisionId: string;
    asOf?: string;
    knownAt?: string;
    includeSuperseded?: boolean;
  }) => callCapability<{ versions: DecisionRationaleVersionView[] }>("decisions.rationale.history", input),

  searchPrecedents: (input: {
    query: string;
    typeId?: string;
    projectId?: string;
    entityIds?: string[];
    knownAt?: string;
    inForceAsOf?: string;
    scope?: DecisionScope;
    excludeDecisionId?: string;
    limit?: number;
  }) => callCapability<PrecedentSearchResult>("decisions.precedent.search", input),

  exceptionCount: (input: { policyId: string; windowDays?: number; threshold?: number }) =>
    callCapability<ExceptionCountResult>("decisions.precedent.exceptionCount", input),

  addCondition: (input: {
    decisionId: string;
    optionId?: string;
    optionVersion?: number;
    conditionText: string;
    watchable?: boolean;
    watchStatus?: ConditionWatchStatus;
    sourceEvidenceId?: string;
    scope?: DecisionScope;
    effectiveUntil?: string;
    policyId?: string;
  }) => callCapability<DecisionConditionView>("decisions.condition.add", input),

  listConditions: (input: {
    decisionId: string;
    optionId?: string;
    optionVersion?: number;
    knownAt?: string;
    includeSuperseded?: boolean;
    watchableOnly?: boolean;
  }) => callCapability<{ conditions: DecisionConditionView[] }>("decisions.condition.list", input),
};
