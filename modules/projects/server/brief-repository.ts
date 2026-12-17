import type { PinnedAnchor } from "@open-workspace/core/anchors";
import type {
  ContextGap,
  DecisionPolicyPin,
  DecisionPrecedent,
  DecisionReviewOutcome,
  DecisionScope,
  DecisionState,
  GradedOutcomeState,
} from "@open-workspace/core/project-records";
import { token } from "@open-workspace/server-core/module";

/*
 * BP75 — Repository contract & domain types for Decision Briefs, Bitemporal Rationale History,
 * and Structured Decision Conditions (Z.4–Z.6, Z.17 E.5; migrations 735–736).
 *
 * Implemented in SQLite and PostgreSQL by `platform/database/src/project-briefs.ts`,
 * with an in-memory fallback below for isolated unit tests.
 */

export const BRIEF_GENERATOR_KINDS = ["model", "outside_agent", "person"] as const;
export type BriefGeneratorKind = (typeof BRIEF_GENERATOR_KINDS)[number];

export const CONDITION_WATCH_STATUSES = ["unwatched", "watching", "met", "breached", "expired"] as const;
export type ConditionWatchStatus = (typeof CONDITION_WATCH_STATUSES)[number];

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

export interface DecisionPrecedentMatch extends DecisionPrecedent {
  scope: DecisionScope;
  scopeLabel: string;
  isStandingPolicy: boolean;
  cautionNote?: string;
  conditions: DecisionConditionView[];
  policyIds?: string[];
  rankingMode: "semantic" | "deterministic";
  redactedMaterialCount?: number;
  inForceAtKnownAt?: boolean;
  supersedesDecisionId?: string;
  supersededByDecisionId?: string;
  inForceAtQueryTime?: boolean;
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

export interface StoredDecisionBrief {
  id: string;
  workspaceId: string;
  decisionId: string;
  version: number;
  generatedForUserId: string;
  generatedByKind: BriefGeneratorKind;
  modelUse: string | null;
  modelId: string | null;
  outputId: string;
  aiLabeled: boolean;
  knownAt: number;
  templateKey: string;
  brief: DecisionBriefContent;
  sourceAccessFingerprint: string;
  createdAt: number;
  createdBy: string;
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

export interface StoredDecisionRationaleVersion {
  id: string;
  workspaceId: string;
  decisionId: string;
  version: number;
  rationaleText: string;
  draftedByModel: boolean;
  outputId: string | null;
  editedByUser: boolean;
  authorId: string;
  validFrom: number;
  validTo: number | null;
  recordedAt: number;
  supersededAt: number | null;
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
  /** Requirement W.2: true only when drafted by model and NOT edited by a person. */
  showInlineAiMark: boolean;
  authorId: string;
  validFrom: string;
  validTo?: string;
  recordedAt: string;
  supersededAt?: string;
}

export interface StoredDecisionCondition {
  id: string;
  workspaceId: string;
  decisionId: string;
  optionId: string | null;
  optionVersion: number | null;
  conditionText: string;
  watchable: boolean;
  watchStatus: ConditionWatchStatus;
  sourceEvidenceId: string | null;
  scope: DecisionScope;
  effectiveUntil: number | null;
  policyId: string | null;
  createdAt: number;
  createdBy: string;
  supersededAt: number | null;
}

export interface DecisionBriefsRepository {
  atomically<T>(work: (repository: DecisionBriefsRepository) => Promise<T>): Promise<T>;

  putBrief(brief: StoredDecisionBrief): Promise<void>;
  getBrief(workspaceId: string, briefId: string): Promise<StoredDecisionBrief | undefined>;
  getLatestBriefForUser(
    workspaceId: string,
    decisionId: string,
    generatedForUserId: string,
  ): Promise<StoredDecisionBrief | undefined>;
  nextBriefVersion(workspaceId: string, decisionId: string, generatedForUserId: string): Promise<number>;
  listBriefedDecisionIds(workspaceId: string): Promise<string[]>;
  listBriefsForUser(
    workspaceId: string,
    decisionId: string,
    generatedForUserId: string,
    limit?: number,
  ): Promise<StoredDecisionBrief[]>;

  insertRationaleVersion(version: StoredDecisionRationaleVersion): Promise<void>;
  closeActiveRationaleVersions(
    workspaceId: string,
    decisionId: string,
    closedAt: number,
  ): Promise<void>;
  nextRationaleVersion(workspaceId: string, decisionId: string): Promise<number>;
  listRationaleVersions(
    workspaceId: string,
    decisionId: string,
    filter?: { asOf?: number; knownAt?: number; includeSuperseded?: boolean },
  ): Promise<StoredDecisionRationaleVersion[]>;

  putCondition(condition: StoredDecisionCondition): Promise<void>;
  listConditions(
    workspaceId: string,
    decisionId: string,
    filter?: { optionId?: string; optionVersion?: number; includeSuperseded?: boolean; watchableOnly?: boolean },
  ): Promise<StoredDecisionCondition[]>;
  listConditionsByPolicy(
    workspaceId: string,
    policyId: string,
    filter?: { scope?: DecisionScope; sinceMs?: number; includeSuperseded?: boolean },
  ): Promise<StoredDecisionCondition[]>;
}

export const DECISION_BRIEFS_REPOSITORY = token<DecisionBriefsRepository>(
  "projects.briefs.repository",
  "stores decision briefs, bitemporal rationale version history, and structured decision conditions",
);

export function scopeLabelFor(scope: DecisionScope): string {
  switch (scope) {
    case "this_case_only":
      return "one-off: this case only";
    case "until_date":
      return "until a date";
    case "standing":
      return "standing";
  }
}

export function materializeCondition(stored: StoredDecisionCondition): DecisionConditionView {
  return {
    id: stored.id,
    workspaceId: stored.workspaceId,
    decisionId: stored.decisionId,
    ...(stored.optionId ? { optionId: stored.optionId } : {}),
    ...(stored.optionVersion !== null ? { optionVersion: stored.optionVersion } : {}),
    conditionText: stored.conditionText,
    watchable: stored.watchable,
    watchStatus: stored.watchStatus,
    ...(stored.sourceEvidenceId ? { sourceEvidenceId: stored.sourceEvidenceId } : {}),
    scope: stored.scope,
    scopeLabel: scopeLabelFor(stored.scope),
    ...(stored.effectiveUntil !== null ? { effectiveUntil: new Date(stored.effectiveUntil).toISOString() } : {}),
    ...(stored.policyId ? { policyId: stored.policyId } : {}),
    createdAt: new Date(stored.createdAt).toISOString(),
    createdBy: stored.createdBy,
    ...(stored.supersededAt !== null ? { supersededAt: new Date(stored.supersededAt).toISOString() } : {}),
  };
}

export function materializeBrief(stored: StoredDecisionBrief): DecisionBriefView {
  return {
    id: stored.id,
    workspaceId: stored.workspaceId,
    decisionId: stored.decisionId,
    version: stored.version,
    generatedForUserId: stored.generatedForUserId,
    generatedByKind: stored.generatedByKind,
    ...(stored.modelUse ? { modelUse: stored.modelUse } : {}),
    ...(stored.modelId ? { modelId: stored.modelId } : {}),
    outputId: stored.outputId,
    aiLabeled: stored.aiLabeled,
    ...(stored.aiLabeled ? { aiLabel: "AI-generated" } : {}),
    knownAt: new Date(stored.knownAt).toISOString(),
    templateKey: stored.templateKey,
    brief: structuredClone(stored.brief),
    sourceAccessFingerprint: stored.sourceAccessFingerprint,
    createdAt: new Date(stored.createdAt).toISOString(),
    createdBy: stored.createdBy,
  };
}

export function materializeRationaleVersion(stored: StoredDecisionRationaleVersion): DecisionRationaleVersionView {
  return {
    id: stored.id,
    workspaceId: stored.workspaceId,
    decisionId: stored.decisionId,
    version: stored.version,
    rationaleText: stored.rationaleText,
    draftedByModel: stored.draftedByModel,
    ...(stored.outputId ? { outputId: stored.outputId } : {}),
    editedByUser: stored.editedByUser,
    showInlineAiMark: stored.draftedByModel && !stored.editedByUser,
    authorId: stored.authorId,
    validFrom: new Date(stored.validFrom).toISOString(),
    ...(stored.validTo !== null ? { validTo: new Date(stored.validTo).toISOString() } : {}),
    recordedAt: new Date(stored.recordedAt).toISOString(),
    ...(stored.supersededAt !== null ? { supersededAt: new Date(stored.supersededAt).toISOString() } : {}),
  };
}

export function memoryDecisionBriefsRepository(): DecisionBriefsRepository {
  const briefs = new Map<string, StoredDecisionBrief>();
  const rationales = new Map<string, StoredDecisionRationaleVersion>();
  const conditions = new Map<string, StoredDecisionCondition>();
  const key = (ws: string, id: string) => `${ws}\u0000${id}`;

  const repo: DecisionBriefsRepository = {
    async atomically<T>(work: (r: DecisionBriefsRepository) => Promise<T>): Promise<T> {
      return work(repo);
    },

    async putBrief(brief) {
      briefs.set(key(brief.workspaceId, brief.id), structuredClone(brief));
    },
    async getBrief(workspaceId, briefId) {
      const row = briefs.get(key(workspaceId, briefId));
      return row ? structuredClone(row) : undefined;
    },
    async getLatestBriefForUser(workspaceId, decisionId, generatedForUserId) {
      const list = [...briefs.values()]
        .filter((b) => b.workspaceId === workspaceId && b.decisionId === decisionId && b.generatedForUserId === generatedForUserId)
        .sort((a, b) => b.version - a.version || b.createdAt - a.createdAt);
      return list[0] ? structuredClone(list[0]) : undefined;
    },
    async nextBriefVersion(workspaceId, decisionId, generatedForUserId) {
      let max = 0;
      for (const b of briefs.values()) {
        if (b.workspaceId === workspaceId && b.decisionId === decisionId && b.generatedForUserId === generatedForUserId && b.version > max) {
          max = b.version;
        }
      }
      return max + 1;
    },
    async listBriefedDecisionIds(workspaceId) {
      return [...new Set([...briefs.values()].filter((brief) => brief.workspaceId === workspaceId).map((brief) => brief.decisionId))];
    },
    async listBriefsForUser(workspaceId, decisionId, generatedForUserId, limit = 50) {
      return [...briefs.values()]
        .filter((b) => b.workspaceId === workspaceId && b.decisionId === decisionId && b.generatedForUserId === generatedForUserId)
        .sort((a, b) => b.version - a.version || b.createdAt - a.createdAt)
        .slice(0, Math.min(Math.max(limit, 1), 200))
        .map((r) => structuredClone(r));
    },

    async insertRationaleVersion(version) {
      rationales.set(key(version.workspaceId, version.id), structuredClone(version));
    },
    async closeActiveRationaleVersions(workspaceId, decisionId, closedAt) {
      for (const [k, row] of rationales) {
        if (row.workspaceId === workspaceId && row.decisionId === decisionId && row.supersededAt === null) {
          rationales.set(k, {
            ...row,
            validTo: row.validTo ?? closedAt,
            supersededAt: closedAt,
          });
        }
      }
    },
    async nextRationaleVersion(workspaceId, decisionId) {
      let max = 0;
      for (const r of rationales.values()) {
        if (r.workspaceId === workspaceId && r.decisionId === decisionId && r.version > max) {
          max = r.version;
        }
      }
      return max + 1;
    },
    async listRationaleVersions(workspaceId, decisionId, filter = {}) {
      let rows = [...rationales.values()].filter((r) => r.workspaceId === workspaceId && r.decisionId === decisionId);
      if (filter.knownAt !== undefined) {
        const knownAt = filter.knownAt;
        rows = rows.filter((r) => r.recordedAt <= knownAt && (r.supersededAt === null || r.supersededAt > knownAt));
      } else if (!filter.includeSuperseded) {
        rows = rows.filter((r) => r.supersededAt === null);
      }
      if (filter.asOf !== undefined) {
        const asOf = filter.asOf;
        rows = rows.filter((r) => r.validFrom <= asOf && (r.validTo === null || r.validTo > asOf));
      }
      rows.sort((a, b) => b.version - a.version || b.recordedAt - a.recordedAt);
      return rows.map((r) => structuredClone(r));
    },

    async putCondition(condition) {
      conditions.set(key(condition.workspaceId, condition.id), structuredClone(condition));
    },
    async listConditions(workspaceId, decisionId, filter = {}) {
      let rows = [...conditions.values()].filter((c) => c.workspaceId === workspaceId && c.decisionId === decisionId);
      if (filter.optionId) rows = rows.filter((c) => c.optionId === filter.optionId);
      if (filter.optionVersion !== undefined) rows = rows.filter((c) => c.optionVersion === filter.optionVersion);
      if (!filter.includeSuperseded) rows = rows.filter((c) => c.supersededAt === null);
      if (filter.watchableOnly) rows = rows.filter((c) => c.watchable);
      rows.sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
      return rows.map((r) => structuredClone(r));
    },
    async listConditionsByPolicy(workspaceId, policyId, filter = {}) {
      let rows = [...conditions.values()].filter((c) => c.workspaceId === workspaceId && c.policyId === policyId);
      if (filter.scope) rows = rows.filter((c) => c.scope === filter.scope);
      if (filter.sinceMs !== undefined) rows = rows.filter((c) => c.createdAt >= filter.sinceMs!);
      if (!filter.includeSuperseded) rows = rows.filter((c) => c.supersededAt === null);
      rows.sort((a, b) => b.createdAt - a.createdAt || a.id.localeCompare(b.id));
      return rows.map((r) => structuredClone(r));
    },
  };

  return repo;
}

// Re-export convenience types used by downstream consumers
export type { DecisionReviewOutcome, DecisionState, GradedOutcomeState };
