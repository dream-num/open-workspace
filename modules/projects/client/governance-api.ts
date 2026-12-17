import { callCapability } from "@open-workspace/client-core/capabilities";
import { DECISION_CAPABILITIES, type ContextGap, type DecisionSourcePath } from "@open-workspace/core/project-records";

/*
 * Client capability wrappers for BP76 Decisions Governance (Z.7–Z.11).
 */

export type DecisionReviewStatus = "scheduled" | "due" | "completed" | "skipped";
export type DecisionReviewVerdict = "kept" | "adjusted" | "reversed";

export interface ReviewOutcomeSnapshot {
  completedSteps: Array<{ stepKey: string; label?: string; gradedOutcome: string; recordedAt?: string }>;
  failedSteps: Array<{ stepKey: string; label?: string; gradedOutcome: string; recordedAt?: string }>;
  pendingSteps: Array<{ stepKey: string; label?: string; gradedOutcome: string }>;
  unknownSteps: Array<{ stepKey: string; label?: string; gradedOutcome: "unknown" }>;
  actionsSummary: {
    total: number;
    businessCompleted: number;
    inProgress: number;
    failed: number;
    unknown: number;
  };
  compiledAt: string;
}

export interface ReviewMaterialChange {
  materialId: string;
  title: string;
  knownAt?: string;
  stale: boolean;
  driftSummary?: string;
}

export interface DecisionReviewView {
  id: string;
  workspaceId: string;
  decisionId: string;
  dueAt: string;
  broughtForwardReason?: string;
  status: DecisionReviewStatus;
  verdict?: DecisionReviewVerdict;
  expectedSummary?: string;
  actualSummary?: string;
  outcomeSnapshot?: ReviewOutcomeSnapshot;
  materialChanges: ReviewMaterialChange[];
  lessonsLearned?: string;
  attentionItemId?: string;
  reviewedBy?: string;
  reviewedAt?: string;
  createdAt: string;
  updatedAt: string;
}

export interface ContextCompletenessReport {
  decisionId: string;
  status: "complete" | "partial";
  score: number;
  warning?: string;
  observed: {
    workspaceMaterialsCount: number;
    workspaceMaterials: Array<{
      id: string;
      kind: string;
      title: string;
      knownAt?: string;
      sourcePath?: DecisionSourcePath;
      stale: boolean;
    }>;
    externalReferencesCount: number;
    externalReferences: Array<{
      id: string;
      title: string;
      system?: string;
      recordId?: string;
      url?: string;
    }>;
    evidenceItemsCount: number;
    actionsCount: number;
    byAccumulationPath: {
      structured: number;
      manual: number;
      outside_agent: number;
      model: number;
    };
  };
  knownGaps: ContextGap[];
  partialOutsideWorkspace: boolean;
}

export function fetchContextCompleteness(decisionId: string): Promise<ContextCompletenessReport> {
  return callCapability<ContextCompletenessReport>(DECISION_CAPABILITIES.contextCompleteness, { decisionId });
}

export async function listDecisionReviews(decisionId: string): Promise<DecisionReviewView[]> {
  const res = await callCapability<{ reviews: DecisionReviewView[] }>(DECISION_CAPABILITIES.reviewList, { decisionId });
  return res.reviews;
}

export function scheduleDecisionReview(input: {
  decisionId: string;
  dueAt?: string | number;
  reviewPeriodDays?: number;
  broughtForwardReason?: string;
}): Promise<DecisionReviewView> {
  return callCapability<DecisionReviewView>(DECISION_CAPABILITIES.reviewSchedule, input);
}

export function triggerDueDecisionReview(input: {
  decisionId?: string;
  asOf?: string | number;
  broughtForwardReason?: string;
}): Promise<{ triggered: DecisionReviewView[]; skippedCount: number }> {
  return callCapability<{ triggered: DecisionReviewView[]; skippedCount: number }>(
    DECISION_CAPABILITIES.reviewTriggerDue,
    input,
  );
}

export function completeDecisionReview(input: {
  reviewId?: string;
  decisionId?: string;
  verdict: DecisionReviewVerdict;
  lessonsLearned: string;
}): Promise<DecisionReviewView> {
  return callCapability<DecisionReviewView>(DECISION_CAPABILITIES.reviewComplete, input);
}
