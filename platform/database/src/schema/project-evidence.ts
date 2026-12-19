import { isPinnedAnchor } from "@open-workspace/core/anchors";
import type {
  DecisionScope,
  EvidenceAssertion,
  EvidenceKind,
  EvidenceProvenance,
  GradedOutcomeState,
  RecommendationAdoptionLabel,
  StanceKind,
} from "@open-workspace/core/project-records";
import type { PassageAnchorQuote } from "@open-workspace/core/knowledge";
import type {
  StoredDecisionEvidence,
  StoredRecommendationLabel,
  StoredRecommendationPreferencePair,
} from "@open-workspace/projects-server/evidence-repository";
import type { Migration } from "./migration.ts";

/*
 * BP89 — Decision Evidence, Bitemporal History, PROV-O Provenance, & E.2 Learning Labels
 * (Z.17 E.1–E.4, E.11, E.14; strictly additive paired SQLite & PostgreSQL migrations 715–717).
 *
 * Every table carries `workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE`
 * and cascades from `decisions (workspace_id, id) ON DELETE CASCADE`.
 */

const migration715 = (big: string) => `
  CREATE TABLE decision_evidence (
    id TEXT NOT NULL,
    workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    decision_id TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('proposal', 'position', 'condition', 'correction', 'withdrawal', 'fact', 'outcome_step')),
    stance TEXT CHECK (stance IS NULL OR stance IN ('agree', 'disagree', 'agree_with_conditions', 'question', 'abstain')),
    option_id TEXT,
    option_version INTEGER,
    anchor_json TEXT NOT NULL,
    quote_json TEXT,
    author_id TEXT NOT NULL,
    author_kind TEXT NOT NULL CHECK (author_kind IN ('person', 'agent')),
    valid_from ${big} NOT NULL,
    valid_to ${big},
    recorded_at ${big} NOT NULL,
    superseded_at ${big},
    superseded_by_id TEXT,
    assertion TEXT NOT NULL CHECK (assertion IN ('stated', 'inferred', 'confirmed', 'rejected')),
    confirmed_by TEXT,
    confirmed_at ${big},
    rejected_by TEXT,
    rejected_at ${big},
    conditions_json TEXT,
    scope TEXT CHECK (scope IS NULL OR scope IN ('this_case_only', 'until_date', 'standing')),
    outcome_step_key TEXT,
    graded_outcome TEXT CHECK (graded_outcome IS NULL OR graded_outcome IN ('sent', 'accepted', 'stored', 'completed_in_business_terms', 'unknown')),
    provenance_json TEXT NOT NULL,
    summary TEXT,
    basis_json TEXT,
    metadata_json TEXT,
    PRIMARY KEY (workspace_id, id),
    FOREIGN KEY (workspace_id, decision_id) REFERENCES decisions (workspace_id, id) ON DELETE CASCADE
  );
`;

const migration716 = () => `
  CREATE INDEX decision_evidence_valid_interval ON decision_evidence (workspace_id, decision_id, valid_from, valid_to);
  CREATE INDEX decision_evidence_record_interval ON decision_evidence (workspace_id, decision_id, recorded_at, superseded_at);
  CREATE INDEX decision_evidence_option_version ON decision_evidence (workspace_id, decision_id, option_id, option_version);
  CREATE INDEX decision_evidence_kind ON decision_evidence (workspace_id, decision_id, kind);
  CREATE INDEX decision_evidence_author_assertion ON decision_evidence (workspace_id, author_id, assertion, superseded_at);
  CREATE INDEX decision_evidence_superseded_by ON decision_evidence (workspace_id, superseded_by_id);
`;

const migration717 = (big: string) => `
  CREATE TABLE decision_recommendation_labels (
    id TEXT NOT NULL,
    workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    decision_id TEXT NOT NULL,
    recommendation_id TEXT NOT NULL,
    option_id TEXT NOT NULL,
    recommended_version INTEGER NOT NULL,
    chosen_option_id TEXT NOT NULL,
    chosen_version INTEGER,
    adoption_label TEXT NOT NULL CHECK (adoption_label IN ('adopted', 'modified_then_adopted', 'not_adopted')),
    preference_pair_json TEXT,
    by_id TEXT NOT NULL,
    by_kind TEXT NOT NULL CHECK (by_kind IN ('person', 'agent')),
    on_behalf_of TEXT,
    decided_at ${big} NOT NULL,
    recorded_at ${big} NOT NULL,
    PRIMARY KEY (workspace_id, id),
    UNIQUE (workspace_id, decision_id, recommendation_id),
    FOREIGN KEY (workspace_id, decision_id) REFERENCES decisions (workspace_id, id) ON DELETE CASCADE
  );
  CREATE INDEX decision_recommendation_labels_decision ON decision_recommendation_labels (workspace_id, decision_id, decided_at DESC);
  CREATE INDEX decision_option_versions_evidence ON decision_option_versions (workspace_id, proposed_by_evidence_id);
`;

export const projectEvidenceMigrations: Migration[] = [
  {
    id: 715,
    name: "decisions_evidence_core",
    sqlite: migration715("INTEGER"),
    postgres: migration715("BIGINT"),
  },
  {
    id: 716,
    name: "decisions_evidence_indexes",
    sqlite: migration716(),
    postgres: migration716(),
  },
  {
    id: 717,
    name: "decisions_evidence_option_links_and_labels",
    sqlite: migration717("INTEGER"),
    postgres: migration717("BIGINT"),
  },
];

export const projectEvidenceTables = [
  "decision_evidence",
  "decision_recommendation_labels",
] as const;

function parseJson<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export interface DecisionEvidenceRow {
  id: string;
  workspace_id: string;
  decision_id: string;
  kind: string;
  stance: string | null;
  option_id: string | null;
  option_version: number | null;
  anchor_json: string;
  quote_json: string | null;
  author_id: string;
  author_kind: string;
  valid_from: number | string;
  valid_to: number | string | null;
  recorded_at: number | string;
  superseded_at: number | string | null;
  superseded_by_id: string | null;
  assertion: string;
  confirmed_by: string | null;
  confirmed_at: number | string | null;
  rejected_by: string | null;
  rejected_at: number | string | null;
  conditions_json: string | null;
  scope: string | null;
  outcome_step_key: string | null;
  graded_outcome: string | null;
  provenance_json: string;
  summary: string | null;
  basis_json: string | null;
  metadata_json: string | null;
}

export function decisionEvidenceFromRow(row: DecisionEvidenceRow): StoredDecisionEvidence {
  // A missing source must never inherit read access from the parent record.
  const anchor = parseJson<unknown>(row.anchor_json, undefined);
  if (!isPinnedAnchor(anchor)) throw new Error("Invalid stored project evidence anchor.");
  const quote = parseJson<PassageAnchorQuote | undefined>(row.quote_json, undefined);
  const conditions = parseJson<string[] | undefined>(row.conditions_json, undefined);
  const basis = parseJson<string[] | undefined>(row.basis_json, undefined);
  const metadata = parseJson<Record<string, unknown> | undefined>(row.metadata_json, undefined);
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    decisionId: row.decision_id,
    kind: row.kind as EvidenceKind,
    ...(row.stance ? { stance: row.stance as StanceKind } : {}),
    ...(row.option_id ? { optionId: row.option_id } : {}),
    ...(row.option_version !== null ? { optionVersion: Number(row.option_version) } : {}),
    anchor,
    ...(quote ? { quote } : {}),
    authorId: row.author_id,
    authorKind: row.author_kind as "person" | "agent",
    validFrom: Number(row.valid_from),
    validTo: row.valid_to === null ? null : Number(row.valid_to),
    recordedAt: Number(row.recorded_at),
    supersededAt: row.superseded_at === null ? null : Number(row.superseded_at),
    ...(row.superseded_by_id ? { supersededById: row.superseded_by_id } : {}),
    assertion: row.assertion as EvidenceAssertion,
    ...(row.confirmed_by ? { confirmedBy: row.confirmed_by } : {}),
    ...(row.confirmed_at !== null ? { confirmedAt: Number(row.confirmed_at) } : {}),
    ...(row.rejected_by ? { rejectedBy: row.rejected_by } : {}),
    ...(row.rejected_at !== null ? { rejectedAt: Number(row.rejected_at) } : {}),
    ...(conditions?.length ? { conditions } : {}),
    ...(row.scope ? { scope: row.scope as DecisionScope } : {}),
    ...(row.outcome_step_key ? { outcomeStepKey: row.outcome_step_key } : {}),
    ...(row.graded_outcome ? { gradedOutcome: row.graded_outcome as GradedOutcomeState } : {}),
    provenance: parseJson<EvidenceProvenance>(row.provenance_json, {
      wasAttributedTo: row.author_id,
      wasGeneratedBy: { kind: "person_act", actorId: row.author_id },
      wasDerivedFrom: [],
      generatedAtTime: new Date(Number(row.recorded_at)).toISOString(),
      assertion: row.assertion as EvidenceAssertion,
    }),
    ...(row.summary !== null ? { summary: row.summary } : {}),
    ...(basis?.length ? { basis } : {}),
    ...(metadata ? { metadata } : {}),
  };
}

export function decisionEvidenceValues(e: StoredDecisionEvidence): unknown[] {
  return [
    e.id,
    e.workspaceId,
    e.decisionId,
    e.kind,
    e.stance ?? null,
    e.optionId ?? null,
    e.optionVersion ?? null,
    JSON.stringify(e.anchor),
    e.quote ? JSON.stringify(e.quote) : null,
    e.authorId,
    e.authorKind,
    e.validFrom,
    e.validTo,
    e.recordedAt,
    e.supersededAt,
    e.supersededById ?? null,
    e.assertion,
    e.confirmedBy ?? null,
    e.confirmedAt ?? null,
    e.rejectedBy ?? null,
    e.rejectedAt ?? null,
    e.conditions?.length ? JSON.stringify(e.conditions) : null,
    e.scope ?? null,
    e.outcomeStepKey ?? null,
    e.gradedOutcome ?? null,
    JSON.stringify(e.provenance),
    e.summary ?? null,
    e.basis?.length ? JSON.stringify(e.basis) : null,
    e.metadata && Object.keys(e.metadata).length > 0 ? JSON.stringify(e.metadata) : null,
  ];
}

export interface DecisionRecommendationLabelRow {
  id: string;
  workspace_id: string;
  decision_id: string;
  recommendation_id: string;
  option_id: string;
  recommended_version: number;
  chosen_option_id: string;
  chosen_version: number | null;
  adoption_label: string;
  preference_pair_json: string | null;
  by_id: string;
  by_kind: string;
  on_behalf_of: string | null;
  decided_at: number | string;
  recorded_at: number | string;
}

export function recommendationLabelFromRow(row: DecisionRecommendationLabelRow): StoredRecommendationLabel {
  const preferencePair = parseJson<StoredRecommendationPreferencePair | undefined>(row.preference_pair_json, undefined);
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    decisionId: row.decision_id,
    recommendationId: row.recommendation_id,
    optionId: row.option_id,
    recommendedVersion: Number(row.recommended_version),
    chosenOptionId: row.chosen_option_id,
    ...(row.chosen_version !== null ? { chosenVersion: Number(row.chosen_version) } : {}),
    adoptionLabel: row.adoption_label as RecommendationAdoptionLabel,
    ...(preferencePair ? { preferencePair } : {}),
    byId: row.by_id,
    byKind: row.by_kind as "person" | "agent",
    ...(row.on_behalf_of ? { onBehalfOf: row.on_behalf_of } : {}),
    decidedAt: Number(row.decided_at),
    recordedAt: Number(row.recorded_at),
  };
}

export function recommendationLabelValues(l: StoredRecommendationLabel): unknown[] {
  return [
    l.id,
    l.workspaceId,
    l.decisionId,
    l.recommendationId,
    l.optionId,
    l.recommendedVersion,
    l.chosenOptionId,
    l.chosenVersion ?? null,
    l.adoptionLabel,
    l.preferencePair ? JSON.stringify(l.preferencePair) : null,
    l.byId,
    l.byKind,
    l.onBehalfOf ?? null,
    l.decidedAt,
    l.recordedAt,
  ];
}
