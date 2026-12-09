import { callCapability } from "@open-workspace/client-core/capabilities";
import type { DecisionScope } from "@open-workspace/core/decisions";

/*
 * Client capability wrappers for BP84-Lite Policies in Force
 * (DEC-BP-080 to 083, DEC-BP-AT-26 to 29).
 */

export type PolicyStatus = "draft" | "approved_locked" | "superseded" | "retired";

export interface PolicyView {
  id: string;
  workspaceId: string;
  slug: string;
  title: string;
  category: string;
  driveFileId?: string;
  pinnedFileVersion?: string;
  versionNumber: number;
  summary: string;
  rulesText: string;
  policyLimits: Record<string, unknown>;
  status: PolicyStatus;
  effectiveFrom?: string;
  effectiveUntil?: string;
  supersedesPolicyId?: string;
  ownerUserId: string;
  departmentIds: string[];
  decisionTypeIds: string[];
  approvedBy?: string;
  approvedAt?: string;
  approvalRequestId?: string;
  inForceAsOf?: boolean;
  updatedSinceLastOpened?: boolean;
  lastSeenVersion?: number;
  createdAt: string;
  updatedAt: string;
}

export interface DecisionPolicyPinView {
  id: string;
  workspaceId: string;
  decisionId: string;
  policyId: string;
  policyVersionNumber: number;
  policyTitle: string;
  policyEffectiveFrom: string;
  pinnedFileVersion?: string;
  isException: boolean;
  exceptionReason?: string;
  exceptionScope?: DecisionScope;
  exceptionScopeLabel?: string;
  approvedByUserId?: string;
  pinnedBy: string;
  pinnedAt: string;
}

export interface PolicyAnswerCitation {
  policyId: string;
  slug: string;
  title: string;
  versionNumber: number;
  effectiveFrom: string;
  effectiveUntil?: string;
  driveFileId?: string;
  pinnedFileVersion?: string;
  matchedClause?: string;
  matchedLimits?: Record<string, unknown>;
}

export interface PolicyAnswerResult {
  asOf: string;
  answered: boolean;
  answer: string;
  policy?: PolicyView;
  citations: PolicyAnswerCitation[];
  bitemporalFactIds: string[];
}

export const policiesApi = {
  mine(input: { asOf?: string; query?: string } = {}): Promise<{ asOf: string; policies: PolicyView[] }> {
    return callCapability<{ asOf: string; policies: PolicyView[] }>("decisions.policy.mine", input);
  },

  inForce(input: {
    asOf?: string;
    slug?: string;
    departmentId?: string;
    decisionTypeId?: string;
    query?: string;
  } = {}): Promise<{ asOf: string; policies: PolicyView[] }> {
    return callCapability<{ asOf: string; policies: PolicyView[] }>("decisions.policy.inForce", input);
  },

  markOpened(policyId: string): Promise<{ policy: PolicyView; lastSeenVersion: number }> {
    return callCapability<{ policy: PolicyView; lastSeenVersion: number }>("decisions.policy.markOpened", { policyId });
  },

  answerForDate(input: { question: string; asOf?: string; slug?: string }): Promise<PolicyAnswerResult> {
    return callCapability<PolicyAnswerResult>("decisions.policy.answerForDate", input);
  },

  listPins(decisionId: string): Promise<{ pins: DecisionPolicyPinView[] }> {
    return callCapability<{ pins: DecisionPolicyPinView[] }>("decisions.policy.listPins", { decisionId });
  },

  pinToDecision(input: {
    decisionId: string;
    policyId?: string;
    policySlug?: string;
    isException?: boolean;
    exceptionReason?: string;
    exceptionScope?: DecisionScope;
  }): Promise<DecisionPolicyPinView> {
    return callCapability<DecisionPolicyPinView>("decisions.policy.pinToDecision", input);
  },

  recordException(input: {
    decisionId: string;
    policyId?: string;
    policySlug?: string;
    reason: string;
    scope?: DecisionScope;
  }): Promise<DecisionPolicyPinView> {
    return callCapability<DecisionPolicyPinView>("decisions.policy.recordException", input);
  },
};
