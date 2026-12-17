import type { PinnedAnchor } from "@open-workspace/core/anchors";
import type {
  ContextCompleteness,
  DecisionAction,
  DecisionActionKind,
  DecisionAssumption,
  DecisionChoice,
  DecisionException,
  DecisionMaterial,
  DecisionMaterialKind,
  DecisionPolicyPin,
  DecisionRecommendation,
  DecisionReversibility,
  DecisionScope,
  DecisionSource,
  DecisionSourcePath,
  DecisionState,
  DecisionTimeFields,
  GradedOutcomeState,
  OutcomeStepState,
  WorkDriver,
  WorkFailureClass,
} from "@open-workspace/core/project-records";
import type { ExternalRecordReference, ResourceRef } from "@open-workspace/core/resource";
import type {
  DecisionProposalStatus,
  StoredDecision,
  StoredDecisionAction,
  StoredDecisionMaterial,
  StoredDecisionOption,
  StoredDecisionOptionVersion,
  StoredDecisionProposal,
  StoredDecisionSourceLink,
} from "@open-workspace/projects-server/repository";
import type { DecisionProposalOptionInput, DecisionSourceKind } from "@open-workspace/server-core/projects";
import type { Migration } from "./migration.ts";

/*
 * BP73: First-class Decision Object, Versioned Options, Pinned Materials, Linked Actions,
 * Non-duplicating Source Links, and Human-Confirmed Proposals (migrations 705-707, strictly additive).
 * Every table carries transitive ON DELETE CASCADE from `workspaces(id)`.
 */

const migration705 = (big: string) => `
  CREATE TABLE decisions (
    id TEXT NOT NULL,
    workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    question TEXT NOT NULL,
    type_id TEXT,
    state TEXT NOT NULL CHECK (state IN ('open', 'preparing', 'ready', 'decided', 'carrying_out', 'done', 'reviewed', 'withdrawn')),
    source_path TEXT NOT NULL CHECK (source_path IN ('structured', 'model', 'outside_agent', 'manual')),
    source_json TEXT NOT NULL,
    owner_id TEXT NOT NULL,
    decider_ids_json TEXT NOT NULL,
    consulted_ids_json TEXT NOT NULL,
    informed_ids_json TEXT NOT NULL,
    deadline_at TEXT,
    chosen_option_id TEXT,
    chosen_option_version INTEGER,
    decided_by TEXT,
    decided_by_kind TEXT CHECK (decided_by_kind IS NULL OR decided_by_kind IN ('person', 'agent')),
    decided_at TEXT,
    rationale TEXT,
    rationale_drafted_by_ai INTEGER NOT NULL DEFAULT 0,
    conditions_json TEXT NOT NULL,
    scope TEXT NOT NULL CHECK (scope IN ('this_case_only', 'until_date', 'standing')),
    reversibility TEXT NOT NULL CHECK (reversibility IN ('reversible', 'costly_to_reverse', 'irreversible')),
    department_id TEXT,
    project_id TEXT,
    sensitivity_label_id TEXT,
    expected_outcome TEXT,
    time_fields_json TEXT NOT NULL,
    context_completeness_json TEXT NOT NULL,
    reopened_count INTEGER NOT NULL DEFAULT 0,
    recommendation_json TEXT NOT NULL,
    agent_decision_json TEXT,
    policies_applied_json TEXT NOT NULL,
    exceptions_json TEXT NOT NULL,
    assumptions_json TEXT NOT NULL,
    depends_on_ids_json TEXT NOT NULL,
    outcome_steps_json TEXT NOT NULL,
    fields_json TEXT,
    version INTEGER NOT NULL DEFAULT 1,
    created_by TEXT NOT NULL,
    created_at ${big} NOT NULL,
    updated_at ${big} NOT NULL,
    PRIMARY KEY (workspace_id, id)
  );
  CREATE INDEX decisions_state_updated ON decisions (workspace_id, state, updated_at DESC);
  CREATE INDEX decisions_type_state ON decisions (workspace_id, type_id, state);
  CREATE INDEX decisions_owner_updated ON decisions (workspace_id, owner_id, updated_at DESC);
  CREATE INDEX decisions_project ON decisions (workspace_id, project_id);
  CREATE INDEX decisions_source_path ON decisions (workspace_id, source_path, updated_at DESC);
  CREATE INDEX decisions_deadline ON decisions (workspace_id, deadline_at);
`;

const migration706 = (big: string) => `
  CREATE TABLE decision_options (
    id TEXT NOT NULL,
    workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    decision_id TEXT NOT NULL,
    title TEXT NOT NULL,
    current_version INTEGER NOT NULL DEFAULT 1,
    created_at ${big} NOT NULL,
    updated_at ${big} NOT NULL,
    PRIMARY KEY (workspace_id, id),
    FOREIGN KEY (workspace_id, decision_id) REFERENCES decisions (workspace_id, id) ON DELETE CASCADE
  );
  CREATE INDEX decision_options_decision ON decision_options (workspace_id, decision_id, created_at ASC);

  CREATE TABLE decision_option_versions (
    id TEXT NOT NULL,
    workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    decision_id TEXT NOT NULL,
    option_id TEXT NOT NULL,
    version INTEGER NOT NULL,
    summary TEXT NOT NULL,
    risks_json TEXT,
    cost TEXT,
    needs_json TEXT,
    closes_at TEXT,
    proposed_by_evidence_id TEXT,
    created_at ${big} NOT NULL,
    PRIMARY KEY (workspace_id, id),
    UNIQUE (workspace_id, option_id, version),
    FOREIGN KEY (workspace_id, option_id) REFERENCES decision_options (workspace_id, id) ON DELETE CASCADE,
    FOREIGN KEY (workspace_id, decision_id) REFERENCES decisions (workspace_id, id) ON DELETE CASCADE
  );
  CREATE INDEX decision_option_versions_lookup ON decision_option_versions (workspace_id, option_id, version ASC);
  CREATE INDEX decision_option_versions_decision ON decision_option_versions (workspace_id, decision_id, version ASC);

  CREATE TABLE decision_materials (
    id TEXT NOT NULL,
    workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    decision_id TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('document', 'sheet', 'smart_table', 'knowledge_fact', 'message', 'mail', 'meeting', 'minutes', 'outside_record', 'decision', 'other')),
    title TEXT NOT NULL,
    pinned_anchor_json TEXT,
    known_at TEXT,
    source_resource_type TEXT,
    source_resource_id TEXT,
    external_record_json TEXT,
    source_path TEXT CHECK (source_path IS NULL OR source_path IN ('structured', 'model', 'outside_agent', 'manual')),
    stale INTEGER NOT NULL DEFAULT 0,
    drift_summary TEXT,
    added_by TEXT NOT NULL,
    added_at ${big} NOT NULL,
    PRIMARY KEY (workspace_id, id),
    FOREIGN KEY (workspace_id, decision_id) REFERENCES decisions (workspace_id, id) ON DELETE CASCADE
  );
  CREATE INDEX decision_materials_decision ON decision_materials (workspace_id, decision_id, added_at ASC);

  CREATE TABLE decision_actions (
    id TEXT NOT NULL,
    workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    decision_id TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('task', 'flow_run', 'approval', 'pending_change', 'outside_write', 'execution_plan')),
    title TEXT NOT NULL,
    resource_json TEXT,
    external_record_json TEXT,
    driver TEXT NOT NULL CHECK (driver IN ('workspace', 'outside_system')),
    driver_name TEXT,
    status TEXT NOT NULL CHECK (status IN ('pending', 'running', 'waiting', 'done', 'failed', 'cancelled', 'unknown')),
    graded_outcome TEXT NOT NULL CHECK (graded_outcome IN ('sent', 'accepted', 'stored', 'completed_in_business_terms', 'unknown')),
    failure_class TEXT,
    correlation_id TEXT,
    linked_by TEXT NOT NULL,
    linked_at ${big} NOT NULL,
    completed_at ${big},
    PRIMARY KEY (workspace_id, id),
    FOREIGN KEY (workspace_id, decision_id) REFERENCES decisions (workspace_id, id) ON DELETE CASCADE
  );
  CREATE INDEX decision_actions_decision ON decision_actions (workspace_id, decision_id, linked_at ASC);
`;

const migration707 = (big: string) => `
  CREATE TABLE decision_source_links (
    id TEXT NOT NULL,
    workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    decision_id TEXT NOT NULL,
    source_kind TEXT NOT NULL CHECK (source_kind IN ('approval', 'pending_change', 'minutes', 'chat_thread', 'office_comment', 'flow_step', 'aiops_plan', 'ai_release', 'form_submission')),
    source_module TEXT NOT NULL,
    source_type TEXT NOT NULL,
    source_id TEXT NOT NULL,
    external_source_key TEXT,
    metadata_json TEXT,
    created_at ${big} NOT NULL,
    updated_at ${big} NOT NULL,
    PRIMARY KEY (workspace_id, id),
    UNIQUE (workspace_id, source_type, source_id),
    FOREIGN KEY (workspace_id, decision_id) REFERENCES decisions (workspace_id, id) ON DELETE CASCADE
  );
  CREATE INDEX decision_source_links_decision ON decision_source_links (workspace_id, decision_id);
  CREATE INDEX decision_source_links_kind ON decision_source_links (workspace_id, source_kind, source_id);

  CREATE TABLE decision_proposals (
    id TEXT NOT NULL,
    workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    status TEXT NOT NULL CHECK (status IN ('pending', 'confirmed', 'declined')),
    source_kind TEXT NOT NULL CHECK (source_kind IN ('approval', 'pending_change', 'minutes', 'chat_thread', 'office_comment', 'flow_step', 'aiops_plan', 'ai_release', 'form_submission')),
    source_module TEXT NOT NULL,
    source_path TEXT NOT NULL CHECK (source_path IN ('structured', 'model', 'outside_agent', 'manual')),
    source_ref_json TEXT NOT NULL,
    external_source_key TEXT,
    question TEXT NOT NULL,
    type_id TEXT,
    owner_id TEXT NOT NULL,
    decider_ids_json TEXT NOT NULL,
    consulted_ids_json TEXT NOT NULL,
    informed_ids_json TEXT NOT NULL,
    participant_ids_json TEXT NOT NULL,
    options_json TEXT NOT NULL,
    materials_json TEXT NOT NULL,
    anchor_json TEXT,
    rationale TEXT,
    agent_id TEXT,
    on_behalf_of TEXT,
    confirm_as_decided INTEGER NOT NULL DEFAULT 0,
    decision_id TEXT,
    decided_by TEXT,
    decided_at ${big},
    created_by TEXT NOT NULL,
    created_at ${big} NOT NULL,
    updated_at ${big} NOT NULL,
    PRIMARY KEY (workspace_id, id)
  );
  CREATE INDEX decision_proposals_status ON decision_proposals (workspace_id, status, created_at DESC);
  CREATE INDEX decision_proposals_source_key ON decision_proposals (workspace_id, external_source_key);
`;

export const projectRecordsMigrations: Migration[] = [
  {
    id: 705,
    name: "decisions_core",
    sqlite: migration705("INTEGER"),
    postgres: migration705("BIGINT"),
  },
  {
    id: 706,
    name: "decisions_options_materials_actions",
    sqlite: migration706("INTEGER"),
    postgres: migration706("BIGINT"),
  },
  {
    id: 707,
    name: "decisions_sources_and_proposals",
    sqlite: migration707("INTEGER"),
    postgres: migration707("BIGINT"),
  },
];

export const projectRecordsTables = [
  "decisions",
  "decision_options",
  "decision_option_versions",
  "decision_materials",
  "decision_actions",
  "decision_source_links",
  "decision_proposals",
] as const;

function parseJson<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export interface DecisionRow {
  id: string;
  workspace_id: string;
  question: string;
  type_id: string | null;
  state: string;
  source_path: string;
  source_json: string;
  owner_id: string;
  decider_ids_json: string;
  consulted_ids_json: string;
  informed_ids_json: string;
  deadline_at: string | null;
  chosen_option_id: string | null;
  chosen_option_version: number | null;
  decided_by: string | null;
  decided_by_kind: string | null;
  decided_at: string | null;
  rationale: string | null;
  rationale_drafted_by_ai: number;
  conditions_json: string;
  scope: string;
  reversibility: string;
  department_id: string | null;
  project_id: string | null;
  sensitivity_label_id: string | null;
  expected_outcome: string | null;
  time_fields_json: string;
  context_completeness_json: string;
  reopened_count: number;
  recommendation_json: string;
  agent_decision_json: string | null;
  policies_applied_json: string;
  exceptions_json: string;
  assumptions_json: string;
  depends_on_ids_json: string;
  outcome_steps_json: string;
  fields_json: string | null;
  version: number;
  created_by: string;
  created_at: number | string;
  updated_at: number | string;
}

export function decisionFromRow(row: DecisionRow): StoredDecision {
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    question: row.question,
    typeId: row.type_id,
    state: row.state as DecisionState,
    sourcePath: row.source_path as DecisionSourcePath,
    source: parseJson<DecisionSource>(row.source_json, { path: row.source_path as DecisionSourcePath }),
    ownerId: row.owner_id,
    deciderIds: parseJson<string[]>(row.decider_ids_json, []),
    consultedIds: parseJson<string[]>(row.consulted_ids_json, []),
    informedIds: parseJson<string[]>(row.informed_ids_json, []),
    deadlineAt: row.deadline_at,
    chosenOptionId: row.chosen_option_id,
    chosenOptionVersion: row.chosen_option_version === null ? null : Number(row.chosen_option_version),
    decidedBy: row.decided_by,
    decidedByKind: (row.decided_by_kind as "person" | "agent" | null) ?? null,
    decidedAt: row.decided_at,
    rationale: row.rationale,
    rationaleDraftedByAi: Boolean(Number(row.rationale_drafted_by_ai)),
    conditions: parseJson<string[]>(row.conditions_json, []),
    scope: row.scope as DecisionScope,
    reversibility: row.reversibility as DecisionReversibility,
    departmentId: row.department_id,
    projectId: row.project_id,
    sensitivityLabelId: row.sensitivity_label_id,
    expectedOutcome: row.expected_outcome,
    time: parseJson<DecisionTimeFields>(row.time_fields_json, {}),
    contextCompleteness: parseJson<ContextCompleteness>(row.context_completeness_json, {
      score: 1,
      workspaceItemsCount: 0,
      outsideReferencesCount: 0,
      bySourcePath: {},
      knownGaps: [],
      partialOutsideWorkspace: false,
    }),
    reopenCount: Number(row.reopened_count),
    recommendations: parseJson<DecisionRecommendation[]>(row.recommendation_json, []),
    agentDecision: parseJson<DecisionChoice["agentDecision"] | null>(row.agent_decision_json, null),
    policiesApplied: parseJson<DecisionPolicyPin[]>(row.policies_applied_json, []),
    exceptions: parseJson<DecisionException[]>(row.exceptions_json, []),
    assumptions: parseJson<DecisionAssumption[]>(row.assumptions_json, []),
    dependsOnIds: parseJson<string[]>(row.depends_on_ids_json, []),
    outcomeSteps: parseJson<OutcomeStepState[]>(row.outcome_steps_json, []),
    fields: parseJson<Record<string, unknown> | null>(row.fields_json, null),
    version: Number(row.version),
    createdBy: row.created_by,
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

export function decisionValues(d: StoredDecision): unknown[] {
  return [
    d.id,
    d.workspaceId,
    d.question,
    d.typeId,
    d.state,
    d.sourcePath,
    JSON.stringify(d.source),
    d.ownerId,
    JSON.stringify(d.deciderIds),
    JSON.stringify(d.consultedIds),
    JSON.stringify(d.informedIds),
    d.deadlineAt,
    d.chosenOptionId,
    d.chosenOptionVersion,
    d.decidedBy,
    d.decidedByKind,
    d.decidedAt,
    d.rationale,
    d.rationaleDraftedByAi ? 1 : 0,
    JSON.stringify(d.conditions),
    d.scope,
    d.reversibility,
    d.departmentId,
    d.projectId,
    d.sensitivityLabelId,
    d.expectedOutcome,
    JSON.stringify(d.time),
    JSON.stringify(d.contextCompleteness),
    d.reopenCount,
    JSON.stringify(d.recommendations),
    d.agentDecision ? JSON.stringify(d.agentDecision) : null,
    JSON.stringify(d.policiesApplied),
    JSON.stringify(d.exceptions),
    JSON.stringify(d.assumptions),
    JSON.stringify(d.dependsOnIds),
    JSON.stringify(d.outcomeSteps),
    d.fields ? JSON.stringify(d.fields) : null,
    d.version,
    d.createdBy,
    d.createdAt,
    d.updatedAt,
  ];
}

export interface DecisionOptionRow {
  id: string;
  workspace_id: string;
  decision_id: string;
  title: string;
  current_version: number;
  created_at: number | string;
  updated_at: number | string;
}

export function decisionOptionFromRow(row: DecisionOptionRow): StoredDecisionOption {
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    decisionId: row.decision_id,
    title: row.title,
    currentVersion: Number(row.current_version),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

export function decisionOptionValues(o: StoredDecisionOption): unknown[] {
  return [o.id, o.workspaceId, o.decisionId, o.title, o.currentVersion, o.createdAt, o.updatedAt];
}

export interface DecisionOptionVersionRow {
  id: string;
  workspace_id: string;
  decision_id: string;
  option_id: string;
  version: number;
  summary: string;
  risks_json: string | null;
  cost: string | null;
  needs_json: string | null;
  closes_at: string | null;
  proposed_by_evidence_id: string | null;
  created_at: number | string;
}

export function decisionOptionVersionFromRow(row: DecisionOptionVersionRow): StoredDecisionOptionVersion {
  const risks = parseJson<string[] | undefined>(row.risks_json, undefined);
  const needs = parseJson<string[] | undefined>(row.needs_json, undefined);
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    decisionId: row.decision_id,
    optionId: row.option_id,
    version: Number(row.version),
    summary: row.summary,
    ...(risks ? { risks } : {}),
    ...(row.cost !== null ? { cost: row.cost } : {}),
    ...(needs ? { needs } : {}),
    ...(row.closes_at ? { closesAt: row.closes_at } : {}),
    ...(row.proposed_by_evidence_id ? { proposedByEvidenceId: row.proposed_by_evidence_id } : {}),
    createdAt: Number(row.created_at),
  };
}

export function decisionOptionVersionValues(v: StoredDecisionOptionVersion): unknown[] {
  return [
    v.id,
    v.workspaceId,
    v.decisionId,
    v.optionId,
    v.version,
    v.summary,
    v.risks ? JSON.stringify(v.risks) : null,
    v.cost ?? null,
    v.needs ? JSON.stringify(v.needs) : null,
    v.closesAt ?? null,
    v.proposedByEvidenceId ?? null,
    v.createdAt,
  ];
}

export interface DecisionMaterialRow {
  id: string;
  workspace_id: string;
  decision_id: string;
  kind: string;
  title: string;
  pinned_anchor_json: string | null;
  known_at: string | null;
  source_resource_type: string | null;
  source_resource_id: string | null;
  external_record_json: string | null;
  source_path: string | null;
  stale: number;
  drift_summary: string | null;
  added_by: string;
  added_at: number | string;
}

export function decisionMaterialFromRow(row: DecisionMaterialRow): StoredDecisionMaterial {
  const pinned = parseJson<PinnedAnchor | undefined>(row.pinned_anchor_json, undefined);
  const externalRecord = parseJson<ExternalRecordReference | undefined>(row.external_record_json, undefined);
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    decisionId: row.decision_id,
    kind: row.kind as DecisionMaterialKind,
    title: row.title,
    ...(pinned ? { pinned } : {}),
    ...(row.known_at ? { knownAt: row.known_at } : {}),
    ...(row.source_resource_type ? { sourceResourceType: row.source_resource_type } : {}),
    ...(row.source_resource_id ? { sourceResourceId: row.source_resource_id } : {}),
    ...(externalRecord ? { externalRecord } : {}),
    ...(row.source_path ? { sourcePath: row.source_path as DecisionSourcePath } : {}),
    stale: Boolean(Number(row.stale)),
    ...(row.drift_summary ? { driftSummary: row.drift_summary } : {}),
    addedBy: row.added_by,
    addedAt: Number(row.added_at),
  };
}

export function decisionMaterialValues(m: StoredDecisionMaterial): unknown[] {
  return [
    m.id,
    m.workspaceId,
    m.decisionId,
    m.kind,
    m.title,
    m.pinned ? JSON.stringify(m.pinned) : null,
    m.knownAt ?? null,
    m.sourceResourceType ?? null,
    m.sourceResourceId ?? null,
    m.externalRecord ? JSON.stringify(m.externalRecord) : null,
    m.sourcePath ?? null,
    m.stale ? 1 : 0,
    m.driftSummary ?? null,
    m.addedBy,
    m.addedAt,
  ];
}

export interface DecisionActionRow {
  id: string;
  workspace_id: string;
  decision_id: string;
  kind: string;
  title: string;
  resource_json: string | null;
  external_record_json: string | null;
  driver: string;
  driver_name: string | null;
  status: string;
  graded_outcome: string;
  failure_class: string | null;
  correlation_id: string | null;
  linked_by: string;
  linked_at: number | string;
  completed_at: number | string | null;
}

export function decisionActionFromRow(row: DecisionActionRow): StoredDecisionAction {
  const resource = parseJson<ResourceRef | undefined>(row.resource_json, undefined);
  const externalRecord = parseJson<ExternalRecordReference | undefined>(row.external_record_json, undefined);
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    decisionId: row.decision_id,
    kind: row.kind as DecisionActionKind,
    title: row.title,
    ...(resource ? { resource } : {}),
    ...(externalRecord ? { externalRecord } : {}),
    driver: row.driver as WorkDriver,
    ...(row.driver_name ? { driverName: row.driver_name } : {}),
    status: row.status as DecisionAction["status"],
    gradedOutcome: row.graded_outcome as GradedOutcomeState,
    ...(row.failure_class ? { failureClass: row.failure_class as WorkFailureClass } : {}),
    ...(row.correlation_id ? { correlationId: row.correlation_id } : {}),
    linkedBy: row.linked_by,
    linkedAt: Number(row.linked_at),
    ...(row.completed_at !== null ? { completedAt: Number(row.completed_at) } : {}),
  };
}

export function decisionActionValues(a: StoredDecisionAction): unknown[] {
  return [
    a.id,
    a.workspaceId,
    a.decisionId,
    a.kind,
    a.title,
    a.resource ? JSON.stringify(a.resource) : null,
    a.externalRecord ? JSON.stringify(a.externalRecord) : null,
    a.driver,
    a.driverName ?? null,
    a.status,
    a.gradedOutcome,
    a.failureClass ?? null,
    a.correlationId ?? null,
    a.linkedBy,
    a.linkedAt,
    a.completedAt ?? null,
  ];
}

export interface DecisionSourceLinkRow {
  id: string;
  workspace_id: string;
  decision_id: string;
  source_kind: string;
  source_module: string;
  source_type: string;
  source_id: string;
  external_source_key: string | null;
  metadata_json: string | null;
  created_at: number | string;
  updated_at: number | string;
}

export function decisionSourceLinkFromRow(row: DecisionSourceLinkRow): StoredDecisionSourceLink {
  const metadata = parseJson<Record<string, unknown> | undefined>(row.metadata_json, undefined);
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    decisionId: row.decision_id,
    sourceKind: row.source_kind as DecisionSourceKind,
    sourceModule: row.source_module,
    sourceType: row.source_type,
    sourceId: row.source_id,
    ...(row.external_source_key ? { externalSourceKey: row.external_source_key } : {}),
    ...(metadata ? { metadata } : {}),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

export function decisionSourceLinkValues(l: StoredDecisionSourceLink): unknown[] {
  return [
    l.id,
    l.workspaceId,
    l.decisionId,
    l.sourceKind,
    l.sourceModule,
    l.sourceType,
    l.sourceId,
    l.externalSourceKey ?? null,
    l.metadata ? JSON.stringify(l.metadata) : null,
    l.createdAt,
    l.updatedAt,
  ];
}

export interface DecisionProposalRow {
  id: string;
  workspace_id: string;
  status: string;
  source_kind: string;
  source_module: string;
  source_path: string;
  source_ref_json: string;
  external_source_key: string | null;
  question: string;
  type_id: string | null;
  owner_id: string;
  decider_ids_json: string;
  consulted_ids_json: string;
  informed_ids_json: string;
  participant_ids_json: string;
  options_json: string;
  materials_json: string;
  anchor_json: string | null;
  rationale: string | null;
  agent_id: string | null;
  on_behalf_of: string | null;
  confirm_as_decided: number;
  decision_id: string | null;
  decided_by: string | null;
  decided_at: number | string | null;
  created_by: string;
  created_at: number | string;
  updated_at: number | string;
}

export function decisionProposalFromRow(row: DecisionProposalRow): StoredDecisionProposal {
  const anchor = parseJson<PinnedAnchor | undefined>(row.anchor_json, undefined);
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    status: row.status as DecisionProposalStatus,
    sourceKind: row.source_kind as DecisionSourceKind,
    sourceModule: row.source_module,
    sourcePath: row.source_path as DecisionSourcePath,
    sourceRef: parseJson<ResourceRef>(row.source_ref_json, { workspace: row.workspace_id, type: row.source_kind, id: row.id }),
    ...(row.external_source_key ? { externalSourceKey: row.external_source_key } : {}),
    question: row.question,
    ...(row.type_id ? { typeId: row.type_id } : {}),
    ownerId: row.owner_id,
    deciderIds: parseJson<string[]>(row.decider_ids_json, []),
    consultedIds: parseJson<string[]>(row.consulted_ids_json, []),
    informedIds: parseJson<string[]>(row.informed_ids_json, []),
    participantIds: parseJson<string[]>(row.participant_ids_json, []),
    options: parseJson<DecisionProposalOptionInput[]>(row.options_json, []),
    materials: parseJson<Omit<DecisionMaterial, "id" | "decisionId" | "addedBy" | "addedAt">[]>(row.materials_json, []),
    ...(anchor ? { anchor } : {}),
    ...(row.rationale ? { rationale: row.rationale } : {}),
    ...(row.agent_id ? { agentId: row.agent_id } : {}),
    ...(row.on_behalf_of ? { onBehalfOf: row.on_behalf_of } : {}),
    confirmAsDecided: Boolean(Number(row.confirm_as_decided)),
    ...(row.decision_id ? { decisionId: row.decision_id } : {}),
    ...(row.decided_by ? { decidedBy: row.decided_by } : {}),
    ...(row.decided_at !== null ? { decidedAt: Number(row.decided_at) } : {}),
    createdBy: row.created_by,
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

export function decisionProposalValues(p: StoredDecisionProposal): unknown[] {
  return [
    p.id,
    p.workspaceId,
    p.status,
    p.sourceKind,
    p.sourceModule,
    p.sourcePath,
    JSON.stringify(p.sourceRef),
    p.externalSourceKey ?? null,
    p.question,
    p.typeId ?? null,
    p.ownerId,
    JSON.stringify(p.deciderIds),
    JSON.stringify(p.consultedIds),
    JSON.stringify(p.informedIds),
    JSON.stringify(p.participantIds),
    JSON.stringify(p.options),
    JSON.stringify(p.materials),
    p.anchor ? JSON.stringify(p.anchor) : null,
    p.rationale ?? null,
    p.agentId ?? null,
    p.onBehalfOf ?? null,
    p.confirmAsDecided ? 1 : 0,
    p.decisionId ?? null,
    p.decidedBy ?? null,
    p.decidedAt ?? null,
    p.createdBy,
    p.createdAt,
    p.updatedAt,
  ];
}
