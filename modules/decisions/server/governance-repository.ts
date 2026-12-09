import type { PinnedAnchor } from "@open-workspace/core/anchors";
import type { OutcomeStepDefinition } from "@open-workspace/core/decisions";
import { token } from "@open-workspace/server-core/module";

/*
 * Persistence contract for BP76 Decisions Governance:
 *   - `decision_types` (migration 740)
 *   - `decision_reviews` (migration 741)
 *   - `decision_retention_holds` (migration 742)
 *
 * Implemented on SQLite & PostgreSQL in `platform/database/src/decisions-governance.ts`
 * and in-memory below for isolated unit tests.
 */

export const GOVERNANCE_EXECUTION_TARGET_KINDS = ["flow", "approval_template", "task_list", "none"] as const;
export type GovernanceExecutionTargetKind = (typeof GOVERNANCE_EXECUTION_TARGET_KINDS)[number];

export const DECISION_REVIEW_STATUSES = ["scheduled", "due", "completed", "skipped"] as const;
export type DecisionReviewStatus = (typeof DECISION_REVIEW_STATUSES)[number];

export const DECISION_REVIEW_VERDICTS = ["kept", "adjusted", "reversed"] as const;
export type DecisionReviewVerdict = (typeof DECISION_REVIEW_VERDICTS)[number];

export interface StoredDecisionType {
  id: string;
  workspaceId: string;
  slug: string;
  name: string;
  description: string;
  examples: string[];
  requiredMaterials: string[];
  formTemplateId: string | null;
  briefTemplate: string | null;
  rationaleRequired: boolean;
  reviewPeriodDays: number | null;
  defaultSensitivityLabelId: string | null;
  retentionRuleId: string | null;
  executionTargetKind: GovernanceExecutionTargetKind;
  executionTargetId: string | null;
  outcomeSteps: OutcomeStepDefinition[];
  approvalTemplateId: string | null;
  starterKey: string | null;
  enabled: boolean;
  createdAt: number;
  updatedAt: number;
  updatedBy: string;
}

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
  processMeasuresSummary?: Record<string, unknown>;
  feedbackSummary?: Record<string, unknown>;
  compiledAt: string;
}

export interface ReviewMaterialChange {
  materialId: string;
  title: string;
  knownAt?: string;
  stale: boolean;
  driftSummary?: string;
}

export interface StoredDecisionReview {
  id: string;
  workspaceId: string;
  decisionId: string;
  dueAt: number;
  broughtForwardReason: string | null;
  status: DecisionReviewStatus;
  verdict: DecisionReviewVerdict | null;
  expectedSummary: string | null;
  actualSummary: string | null;
  outcomeSnapshot: ReviewOutcomeSnapshot | null;
  materialChanges: ReviewMaterialChange[];
  lessonsLearned: string | null;
  attentionItemId: string | null;
  reviewedBy: string | null;
  reviewedAt: number | null;
  createdAt: number;
  updatedAt: number;
}

export interface PinnedMaterialVersion {
  decisionId: string;
  materialId: string;
  kind: string;
  title: string;
  resourceType?: string;
  resourceId?: string;
  revision?: string;
  knownAt?: string;
  anchor?: PinnedAnchor;
  /** Optional supplemental BP21 hold ID created when syncing newly attached project materials. */
  bp21HoldId?: string;
}

export interface StoredDecisionRetentionHold {
  id: string;
  workspaceId: string;
  decisionId: string | null;
  projectId: string | null;
  holdId: string | null;
  retentionRuleId: string | null;
  pinnedMaterialVersions: PinnedMaterialVersion[];
  reason: string;
  placedBy: string;
  placedAt: number;
  releasedAt: number | null;
  releasedBy: string | null;
}

export interface StoredDecisionTypeFilter {
  enabledOnly?: boolean;
  starterOnly?: boolean;
}

export interface StoredDecisionReviewFilter {
  decisionId?: string;
  status?: DecisionReviewStatus | readonly DecisionReviewStatus[];
  dueBeforeMs?: number;
  limit?: number;
}

export interface StoredRetentionHoldFilter {
  decisionId?: string;
  projectId?: string;
  activeOnly?: boolean;
  holdId?: string;
}

export interface DecisionsGovernanceRepository {
  atomically<T>(work: (repository: DecisionsGovernanceRepository) => Promise<T>): Promise<T>;

  // Decision Types (migration 740)
  upsertType(record: StoredDecisionType): Promise<void>;
  getType(workspaceId: string, id: string): Promise<StoredDecisionType | undefined>;
  getTypeBySlug(workspaceId: string, slug: string): Promise<StoredDecisionType | undefined>;
  getTypeByApprovalTemplateId(workspaceId: string, approvalTemplateId: string): Promise<StoredDecisionType | undefined>;
  listTypes(workspaceId: string, filter?: StoredDecisionTypeFilter): Promise<StoredDecisionType[]>;
  deleteType(workspaceId: string, id: string): Promise<boolean>;

  // Post-Decision Reviews (migration 741)
  putReview(review: StoredDecisionReview): Promise<void>;
  getReview(workspaceId: string, id: string): Promise<StoredDecisionReview | undefined>;
  getLatestReviewForDecision(workspaceId: string, decisionId: string): Promise<StoredDecisionReview | undefined>;
  listReviews(workspaceId: string, filter?: StoredDecisionReviewFilter): Promise<StoredDecisionReview[]>;

  // Retention & Legal Holds (migration 742)
  putRetentionHold(hold: StoredDecisionRetentionHold): Promise<void>;
  getRetentionHold(workspaceId: string, id: string): Promise<StoredDecisionRetentionHold | undefined>;
  listRetentionHolds(workspaceId: string, filter?: StoredRetentionHoldFilter): Promise<StoredDecisionRetentionHold[]>;
  listActiveHoldsForDecisionOrProject(
    workspaceId: string,
    decisionId: string,
    projectId?: string | null,
  ): Promise<StoredDecisionRetentionHold[]>;
}

export const DECISIONS_GOVERNANCE_REPOSITORY = token<DecisionsGovernanceRepository>(
  "decisions.governance.repository",
  "stores decision types, post-decision reviews, and decision/project retention legal holds with pinned material versions",
);

const clone = <T>(value: T): T => structuredClone(value);

export function memoryDecisionsGovernanceRepository(): DecisionsGovernanceRepository {
  const types = new Map<string, StoredDecisionType>();
  const reviews = new Map<string, StoredDecisionReview>();
  const holds = new Map<string, StoredDecisionRetentionHold>();
  const key = (ws: string, id: string) => `${ws}\u0000${id}`;

  const repo: DecisionsGovernanceRepository = {
    async atomically<T>(work: (r: DecisionsGovernanceRepository) => Promise<T>): Promise<T> {
      return work(repo);
    },

    async upsertType(record) {
      for (const [k, existing] of types) {
        if (existing.workspaceId === record.workspaceId && existing.slug === record.slug && existing.id !== record.id) {
          types.delete(k);
        }
      }
      types.set(key(record.workspaceId, record.id), clone(record));
    },

    async getType(workspaceId, id) {
      const found = types.get(key(workspaceId, id));
      return found ? clone(found) : undefined;
    },

    async getTypeBySlug(workspaceId, slug) {
      for (const item of types.values()) {
        if (item.workspaceId === workspaceId && item.slug === slug) return clone(item);
      }
      return undefined;
    },

    async getTypeByApprovalTemplateId(workspaceId, approvalTemplateId) {
      for (const item of types.values()) {
        if (item.workspaceId === workspaceId && item.approvalTemplateId === approvalTemplateId) return clone(item);
      }
      return undefined;
    },

    async listTypes(workspaceId, filter = {}) {
      return [...types.values()]
        .filter((t) => t.workspaceId === workspaceId
          && (!filter.enabledOnly || t.enabled)
          && (!filter.starterOnly || Boolean(t.starterKey)))
        .sort((a, b) => a.slug.localeCompare(b.slug) || a.id.localeCompare(b.id))
        .map(clone);
    },

    async deleteType(workspaceId, id) {
      return types.delete(key(workspaceId, id));
    },

    async putReview(review) {
      reviews.set(key(review.workspaceId, review.id), clone(review));
    },

    async getReview(workspaceId, id) {
      const found = reviews.get(key(workspaceId, id));
      return found ? clone(found) : undefined;
    },

    async getLatestReviewForDecision(workspaceId, decisionId) {
      const list = [...reviews.values()]
        .filter((r) => r.workspaceId === workspaceId && r.decisionId === decisionId)
        .sort((a, b) => b.createdAt - a.createdAt || b.id.localeCompare(a.id));
      return list[0] ? clone(list[0]) : undefined;
    },

    async listReviews(workspaceId, filter = {}) {
      const statuses = filter.status
        ? new Set(Array.isArray(filter.status) ? filter.status : [filter.status])
        : undefined;
      const limit = filter.limit ?? 200;
      return [...reviews.values()]
        .filter((r) => r.workspaceId === workspaceId
          && (!filter.decisionId || r.decisionId === filter.decisionId)
          && (!statuses || statuses.has(r.status))
          && (filter.dueBeforeMs === undefined || r.dueAt <= filter.dueBeforeMs))
        .sort((a, b) => a.dueAt - b.dueAt || a.id.localeCompare(b.id))
        .slice(0, limit)
        .map(clone);
    },

    async putRetentionHold(hold) {
      holds.set(key(hold.workspaceId, hold.id), clone(hold));
    },

    async getRetentionHold(workspaceId, id) {
      const found = holds.get(key(workspaceId, id));
      return found ? clone(found) : undefined;
    },

    async listRetentionHolds(workspaceId, filter = {}) {
      return [...holds.values()]
        .filter((h) => h.workspaceId === workspaceId
          && (!filter.decisionId || h.decisionId === filter.decisionId)
          && (!filter.projectId || h.projectId === filter.projectId)
          && (!filter.holdId || h.holdId === filter.holdId)
          && (!filter.activeOnly || h.releasedAt === null))
        .sort((a, b) => b.placedAt - a.placedAt || a.id.localeCompare(b.id))
        .map(clone);
    },

    async listActiveHoldsForDecisionOrProject(workspaceId, decisionId, projectId) {
      return [...holds.values()]
        .filter((h) => h.workspaceId === workspaceId
          && h.releasedAt === null
          && (h.decisionId === decisionId || (Boolean(projectId) && h.projectId === projectId)))
        .sort((a, b) => a.placedAt - b.placedAt || a.id.localeCompare(b.id))
        .map(clone);
    },
  };

  return repo;
}
