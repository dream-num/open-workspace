import type { PinnedAnchor } from "@open-workspace/core/anchors";
import type {
  DecisionScope,
  EvidenceAssertion,
  EvidenceItem,
  EvidenceKind,
  EvidenceProvenance,
  GradedOutcomeState,
  RecommendationAdoptionLabel,
  StanceKind,
} from "@open-workspace/core/project-records";
import type { PassageAnchorQuote } from "@open-workspace/core/knowledge";
import { token } from "@open-workspace/server-core/module";

/*
 * Bitemporal Decision Evidence & E.2 Recommendation Learning Label repository contract
 * (BP89; Z.17 E.1–E.4, E.11, E.14; migrations 715–717).
 *
 * Append-only bitemporal history: corrections, confirmations, rejections, and withdrawals
 * NEVER overwrite existing rows. Prior rows have their record-time interval (`supersededAt`,
 * `supersededById`) closed and a new versioned row is inserted linked via `wasDerivedFrom`.
 */

export interface StoredDecisionEvidence {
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
  validFrom: number;
  validTo: number | null;
  recordedAt: number;
  supersededAt: number | null;
  supersededById?: string;
  assertion: EvidenceAssertion;
  confirmedBy?: string;
  confirmedAt?: number;
  rejectedBy?: string;
  rejectedAt?: number;
  conditions?: string[];
  scope?: DecisionScope;
  outcomeStepKey?: string;
  gradedOutcome?: GradedOutcomeState;
  provenance: EvidenceProvenance;
  summary?: string;
  basis?: string[];
  metadata?: Record<string, unknown>;
}

export interface StoredRecommendationPreferencePair {
  optionId: string;
  recommendedVersion: number;
  finalVersion: number;
  recommendedSummary?: string;
  finalSummary?: string;
  proposingEvidenceId?: string;
}

export interface StoredRecommendationLabel {
  id: string;
  workspaceId: string;
  decisionId: string;
  recommendationId: string;
  optionId: string;
  recommendedVersion: number;
  chosenOptionId: string;
  chosenVersion?: number;
  adoptionLabel: RecommendationAdoptionLabel;
  preferencePair?: StoredRecommendationPreferencePair;
  byId: string;
  byKind: "person" | "agent";
  onBehalfOf?: string;
  decidedAt: number;
  recordedAt: number;
}

export interface StoredEvidenceFilter {
  kinds?: readonly EvidenceKind[];
  optionId?: string;
  optionVersion?: number;
  assertions?: readonly EvidenceAssertion[];
  includeSuperseded?: boolean;
  asOfMs?: number;
  knownAtMs?: number;
  limit?: number;
}

export interface DecisionEvidenceRepository {
  atomically<T>(work: (repository: DecisionEvidenceRepository) => Promise<T>): Promise<T>;

  /** Append-only insert of one immutable bitemporal evidence version row. */
  insertEvidence(item: StoredDecisionEvidence): Promise<void>;

  /**
   * Bitemporally closes an active row's record-time interval (`superseded_at`, `superseded_by_id`)
   * without overwriting any content, valid-time, or historical fields.
   * Returns `true` only if the row was currently open (`superseded_at IS NULL`) and claimed atomically.
   */
  closeEvidenceRecord(
    workspaceId: string,
    id: string,
    supersededAt: number,
    supersededById: string,
  ): Promise<boolean>;

  getEvidence(workspaceId: string, id: string): Promise<StoredDecisionEvidence | undefined>;

  /** Lists evidence items for one decision, respecting bitemporal `asOfMs` / `knownAtMs` filters. */
  listEvidence(
    workspaceId: string,
    decisionId: string,
    filter?: StoredEvidenceFilter,
  ): Promise<StoredDecisionEvidence[]>;

  /**
   * Lists active `inferred` evidence items attributed to `authorId` in `workspaceId`.
   * STRICT PRIVACY INVARIANT (E.14): callers MUST pass ONLY `context.actor.id` for "My inferred positions".
   */
  listInferredForAuthor(
    workspaceId: string,
    authorId: string,
    limit?: number,
  ): Promise<StoredDecisionEvidence[]>;

  putRecommendationLabel(label: StoredRecommendationLabel): Promise<void>;
  listRecommendationLabels(
    workspaceId: string,
    decisionId: string,
  ): Promise<StoredRecommendationLabel[]>;
  deleteRecommendationLabels(
    workspaceId: string,
    decisionId: string,
  ): Promise<void>;
}

export const DECISION_EVIDENCE_REPOSITORY = token<DecisionEvidenceRepository>(
  "projects.evidence.repository",
  "stores bitemporal decision evidence items, provenance lineage, and E.2 recommendation adoption labels",
);

export function materializeEvidenceItem(stored: StoredDecisionEvidence): EvidenceItem {
  return {
    id: stored.id,
    workspaceId: stored.workspaceId,
    decisionId: stored.decisionId,
    kind: stored.kind,
    ...(stored.stance ? { stance: stored.stance } : {}),
    ...(stored.optionId ? { optionId: stored.optionId } : {}),
    ...(stored.optionVersion !== undefined ? { optionVersion: stored.optionVersion } : {}),
    anchor: stored.anchor,
    ...(stored.quote ? { quote: stored.quote } : {}),
    authorId: stored.authorId,
    authorKind: stored.authorKind,
    validFrom: new Date(stored.validFrom).toISOString(),
    ...(stored.validTo !== null ? { validTo: new Date(stored.validTo).toISOString() } : {}),
    recordedAt: new Date(stored.recordedAt).toISOString(),
    ...(stored.supersededAt !== null ? { supersededAt: new Date(stored.supersededAt).toISOString() } : {}),
    assertion: stored.assertion,
    ...(stored.confirmedBy ? { confirmedBy: stored.confirmedBy } : {}),
    ...(stored.confirmedAt !== undefined ? { confirmedAt: new Date(stored.confirmedAt).toISOString() } : {}),
    ...(stored.rejectedBy ? { rejectedBy: stored.rejectedBy } : {}),
    ...(stored.rejectedAt !== undefined ? { rejectedAt: new Date(stored.rejectedAt).toISOString() } : {}),
    ...(stored.conditions?.length ? { conditions: stored.conditions } : {}),
    ...(stored.scope ? { scope: stored.scope } : {}),
    ...(stored.outcomeStepKey ? { outcomeStepKey: stored.outcomeStepKey } : {}),
    ...(stored.gradedOutcome ? { gradedOutcome: stored.gradedOutcome } : {}),
    provenance: stored.provenance,
    ...(stored.summary !== undefined ? { summary: stored.summary } : {}),
    ...(stored.basis?.length ? { basis: stored.basis } : {}),
    ...(stored.metadata && Object.keys(stored.metadata).length > 0 ? { metadata: stored.metadata } : {}),
  };
}

export function memoryDecisionEvidenceRepository(): DecisionEvidenceRepository {
  const items = new Map<string, StoredDecisionEvidence>();
  const labels = new Map<string, StoredRecommendationLabel>();
  const key = (ws: string, id: string) => `${ws}\u0000${id}`;
  const labelKey = (ws: string, decId: string, recId: string) => `${ws}\u0000${decId}\u0000${recId}`;

  const repo: DecisionEvidenceRepository = {
    async atomically<T>(work: (r: DecisionEvidenceRepository) => Promise<T>): Promise<T> {
      return work(repo);
    },

    async insertEvidence(item) {
      const k = key(item.workspaceId, item.id);
      if (items.has(k)) {
        throw new Error(`Evidence item ${item.id} already exists (append-only store).`);
      }
      items.set(k, structuredClone(item));
    },

    async closeEvidenceRecord(workspaceId, id, supersededAt, supersededById) {
      const k = key(workspaceId, id);
      const existing = items.get(k);
      if (!existing || existing.supersededAt !== null) return false;
      items.set(k, {
        ...existing,
        supersededAt,
        supersededById,
      });
      return true;
    },

    async getEvidence(workspaceId, id) {
      const row = items.get(key(workspaceId, id));
      return row ? structuredClone(row) : undefined;
    },

    async listEvidence(workspaceId, decisionId, filter = {}) {
      let rows = [...items.values()].filter(
        (r) => r.workspaceId === workspaceId && r.decisionId === decisionId,
      );
      if (filter.knownAtMs !== undefined) {
        const k = filter.knownAtMs;
        rows = rows.filter((r) => r.recordedAt <= k && (r.supersededAt === null || r.supersededAt > k));
      } else if (!filter.includeSuperseded) {
        rows = rows.filter((r) => r.supersededAt === null);
      }
      if (filter.asOfMs !== undefined) {
        const a = filter.asOfMs;
        rows = rows.filter((r) => r.validFrom <= a && (r.validTo === null || r.validTo > a));
      }
      if (filter.kinds?.length) {
        rows = rows.filter((r) => filter.kinds!.includes(r.kind));
      }
      if (filter.optionId) {
        rows = rows.filter((r) => r.optionId === filter.optionId);
      }
      if (filter.optionVersion !== undefined) {
        rows = rows.filter((r) => r.optionVersion === filter.optionVersion);
      }
      if (filter.assertions?.length) {
        rows = rows.filter((r) => filter.assertions!.includes(r.assertion));
      }
      rows.sort((a, b) => a.recordedAt - b.recordedAt || a.id.localeCompare(b.id));
      const limit = filter.limit ?? 500;
      return rows.slice(0, limit).map((r) => structuredClone(r));
    },

    async listInferredForAuthor(workspaceId, authorId, limit = 100) {
      const rows = [...items.values()]
        .filter(
          (r) =>
            r.workspaceId === workspaceId
            && r.authorId === authorId
            && r.assertion === "inferred"
            && r.supersededAt === null,
        )
        .sort((a, b) => b.recordedAt - a.recordedAt || a.id.localeCompare(b.id));
      return rows.slice(0, limit).map((r) => structuredClone(r));
    },

    async putRecommendationLabel(label) {
      labels.set(labelKey(label.workspaceId, label.decisionId, label.recommendationId), structuredClone(label));
    },

    async listRecommendationLabels(workspaceId, decisionId) {
      return [...labels.values()]
        .filter((l) => l.workspaceId === workspaceId && l.decisionId === decisionId)
        .sort((a, b) => a.decidedAt - b.decidedAt || a.id.localeCompare(b.id))
        .map((l) => structuredClone(l));
    },

    async deleteRecommendationLabels(workspaceId, decisionId) {
      for (const [k, v] of labels) {
        if (v.workspaceId === workspaceId && v.decisionId === decisionId) {
          labels.delete(k);
        }
      }
    },
  };

  return repo;
}
