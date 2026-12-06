import type {
  AiReleaseConfigSnapshot,
  AiReleaseRecord,
  AiReleaseStatus,
  LearningConsentAckRecord,
  LearningProposalKind,
  LearningProposalRecord,
  LearningProposalScope,
  LearningProposalStatus,
  ModelCallTraceRecord,
  ModelTaskCard,
  ProcessCatalogEntry,
  ProcessInstanceRecord,
  ProcessOutcome,
  ProcessSlo,
  ProcessSourceKind,
  ProcessStepDefinition,
  ReleaseAbConfig,
  ReleaseReplayRecord,
  ReleaseReplayScores,
  ReleaseRolloutMode,
  ReleaseRolloutRecord,
  ReleaseRolloutStatus,
  ReplayFailingCase,
  ReplayTolerance,
  RolloutGuardrails,
  TaskBindingConstraints,
  TrainedAssetRecord,
  TrainedAssetStatus,
} from "@open-workspace/core/process-ops";
import type { Migration } from "./migration.ts";

/*
 * BP59: Part M (Process Operations / LLMOps) + Part L (Learning Loop & Specialist Models)
 * Migrations 665-674 ONLY, strictly additive.
 * Every table carries transitive ON DELETE CASCADE from `workspaces(id)`.
 * Privacy invariant (L.6): `models_call_traces` has NO `user_id` column and NO `user_id` index.
 */

const migration665 = (big: string) => `
  CREATE TABLE models_ai_releases (
    workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    id TEXT NOT NULL,
    version_number INTEGER NOT NULL,
    name TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL CHECK (status IN ('draft', 'replaying', 'replay_passed', 'replay_failed', 'rolling_out', 'active', 'rolled_back', 'superseded')),
    config_json TEXT NOT NULL,
    parent_release_id TEXT,
    created_by TEXT NOT NULL,
    created_at ${big} NOT NULL,
    promoted_at ${big},
    rolled_back_at ${big},
    PRIMARY KEY (workspace_id, id)
  );
  CREATE INDEX models_ai_releases_version ON models_ai_releases (workspace_id, version_number DESC);
  CREATE INDEX models_ai_releases_status ON models_ai_releases (workspace_id, status);
`;

const migration666 = (big: string, real: string) => `
  CREATE TABLE models_release_replays (
    workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    id TEXT NOT NULL,
    release_id TEXT NOT NULL,
    baseline_release_id TEXT,
    status TEXT NOT NULL CHECK (status IN ('running', 'passed', 'failed')),
    budget_estimate_usd ${real} NOT NULL DEFAULT 0,
    actual_cost_usd ${real} NOT NULL DEFAULT 0,
    case_count INTEGER NOT NULL DEFAULT 0,
    tolerance_json TEXT NOT NULL,
    scores_json TEXT NOT NULL,
    failing_cases_json TEXT NOT NULL,
    passed INTEGER NOT NULL DEFAULT 0,
    ran_by TEXT NOT NULL,
    ran_at ${big} NOT NULL,
    PRIMARY KEY (workspace_id, id),
    FOREIGN KEY (workspace_id, release_id) REFERENCES models_ai_releases (workspace_id, id) ON DELETE CASCADE
  );
  CREATE INDEX models_release_replays_release ON models_release_replays (workspace_id, release_id, ran_at DESC);
`;

const migration667 = (big: string) => `
  CREATE TABLE models_release_rollouts (
    workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    id TEXT NOT NULL,
    release_id TEXT NOT NULL,
    mode TEXT NOT NULL CHECK (mode IN ('department', 'ab')),
    department_ids_json TEXT NOT NULL,
    ab_config_json TEXT,
    guardrails_json TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('active', 'promoted', 'rolled_back')),
    breach_reason TEXT,
    started_by TEXT NOT NULL,
    started_at ${big} NOT NULL,
    ended_at ${big},
    PRIMARY KEY (workspace_id, id),
    FOREIGN KEY (workspace_id, release_id) REFERENCES models_ai_releases (workspace_id, id) ON DELETE CASCADE
  );
  CREATE INDEX models_release_rollouts_status ON models_release_rollouts (workspace_id, status, started_at DESC);
`;

const migration668 = (big: string, real: string) => `
  CREATE TABLE models_call_traces (
    workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    id TEXT NOT NULL,
    use_id TEXT NOT NULL,
    task_id TEXT,
    process_id TEXT,
    step_name TEXT,
    correlation_id TEXT,
    release_id TEXT,
    connection_id TEXT NOT NULL,
    model_id TEXT NOT NULL,
    department_id TEXT,
    latency_ms INTEGER NOT NULL DEFAULT 0,
    tokens_in INTEGER NOT NULL DEFAULT 0,
    tokens_out INTEGER NOT NULL DEFAULT 0,
    cost_usd ${real} NOT NULL DEFAULT 0,
    status TEXT NOT NULL CHECK (status IN ('done', 'failed', 'fallback_done', 'degraded_rules_only')),
    fallback_used INTEGER NOT NULL DEFAULT 0,
    redacted_io_json TEXT,
    created_at ${big} NOT NULL,
    PRIMARY KEY (workspace_id, id)
  );
  CREATE INDEX models_call_traces_created ON models_call_traces (workspace_id, created_at DESC);
  CREATE INDEX models_call_traces_process ON models_call_traces (workspace_id, process_id, created_at DESC);
  CREATE INDEX models_call_traces_task ON models_call_traces (workspace_id, task_id, created_at DESC);
  CREATE INDEX models_call_traces_release ON models_call_traces (workspace_id, release_id, created_at DESC);
`;

const migration669 = (big: string) => `
  CREATE TABLE models_tasks (
    workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    id TEXT NOT NULL,
    use_id TEXT NOT NULL,
    name TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    input_schema_json TEXT NOT NULL,
    output_schema_json TEXT NOT NULL,
    metric_name TEXT NOT NULL DEFAULT 'accuracy',
    eval_release_id TEXT,
    owner_user_id TEXT,
    override_connection_id TEXT,
    override_model_id TEXT,
    fallback_connection_id TEXT,
    fallback_model_id TEXT,
    constraints_json TEXT NOT NULL,
    created_at ${big} NOT NULL,
    updated_at ${big} NOT NULL,
    PRIMARY KEY (workspace_id, id)
  );
  CREATE INDEX models_tasks_use ON models_tasks (workspace_id, use_id);
`;

const migration670 = (big: string) => `
  CREATE TABLE models_process_catalog (
    workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    id TEXT NOT NULL,
    slug TEXT NOT NULL,
    name TEXT NOT NULL,
    source_kind TEXT NOT NULL CHECK (source_kind IN ('discovered', 'declared')),
    source_ref_id TEXT,
    slo_json TEXT NOT NULL,
    steps_json TEXT NOT NULL,
    metrics_cache_json TEXT,
    created_at ${big} NOT NULL,
    updated_at ${big} NOT NULL,
    PRIMARY KEY (workspace_id, id),
    UNIQUE (workspace_id, slug)
  );
`;

const migration671 = (big: string, real: string) => `
  CREATE TABLE models_process_instances (
    workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    id TEXT NOT NULL,
    correlation_id TEXT NOT NULL,
    process_id TEXT NOT NULL,
    department_id TEXT,
    participant_count INTEGER NOT NULL DEFAULT 1,
    started_at ${big} NOT NULL,
    completed_at ${big},
    due_at ${big},
    rework_count INTEGER NOT NULL DEFAULT 0,
    model_cost_usd ${real} NOT NULL DEFAULT 0,
    satisfaction_score ${real},
    outcome TEXT NOT NULL CHECK (outcome IN ('completed', 'reworked', 'overdue', 'abandoned', 'running')),
    step_durations_json TEXT,
    PRIMARY KEY (workspace_id, id),
    FOREIGN KEY (workspace_id, process_id) REFERENCES models_process_catalog (workspace_id, id) ON DELETE CASCADE
  );
  CREATE INDEX models_process_instances_process ON models_process_instances (workspace_id, process_id, started_at DESC);
  CREATE INDEX models_process_instances_dept ON models_process_instances (workspace_id, department_id, started_at DESC);
  CREATE INDEX models_process_instances_corr ON models_process_instances (workspace_id, correlation_id);
`;

const migration672 = (big: string) => `
  CREATE TABLE models_learning_proposals (
    workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    id TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('skill', 'flow')),
    target_scope TEXT NOT NULL CHECK (target_scope IN ('personal', 'organization')),
    target_user_id TEXT,
    pattern_key TEXT NOT NULL,
    title TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    draft_payload_json TEXT NOT NULL,
    evidence_count INTEGER NOT NULL DEFAULT 1,
    status TEXT NOT NULL CHECK (status IN ('proposed', 'accepted', 'declined')),
    decided_by TEXT,
    decided_at ${big},
    created_at ${big} NOT NULL,
    PRIMARY KEY (workspace_id, id)
  );
  CREATE INDEX models_learning_proposals_status ON models_learning_proposals (workspace_id, status, created_at DESC);
  CREATE INDEX models_learning_proposals_user_pattern ON models_learning_proposals (workspace_id, target_user_id, pattern_key);
`;

const migration673 = (big: string) => `
  CREATE TABLE models_learning_consent_acks (
    workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    department_id TEXT NOT NULL,
    acknowledged_by TEXT NOT NULL,
    eu_works_council_confirmed INTEGER NOT NULL DEFAULT 0,
    jp_appi_notice_confirmed INTEGER NOT NULL DEFAULT 0,
    acknowledged_at ${big} NOT NULL,
    PRIMARY KEY (workspace_id, department_id)
  );
`;

const migration674 = (big: string) => `
  CREATE TABLE models_trained_assets (
    workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    id TEXT NOT NULL,
    name TEXT NOT NULL,
    base_model TEXT NOT NULL,
    base_license TEXT NOT NULL,
    sensitivity_label_id TEXT NOT NULL,
    encrypted_ref TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('registered', 'evaluated', 'promoted', 'retired')),
    registered_by TEXT NOT NULL,
    evaluated_by TEXT,
    evaluated_at ${big},
    evaluation_ref TEXT,
    promoted_by TEXT,
    retired_by TEXT,
    created_at ${big} NOT NULL,
    PRIMARY KEY (workspace_id, id)
  );
  CREATE INDEX models_trained_assets_status ON models_trained_assets (workspace_id, status, created_at DESC);
`;

export const processOpsMigrations: Migration[] = [
  { id: 665, name: "BP59: AI configuration releases (Part M.3)", sqlite: migration665("INTEGER"), postgres: migration665("BIGINT") },
  { id: 666, name: "BP59: isolated sandbox release replays (Part M.4)", sqlite: migration666("INTEGER", "REAL"), postgres: migration666("BIGINT", "DOUBLE PRECISION") },
  { id: 667, name: "BP59: department & A/B release rollouts with guardrails (Part M.5)", sqlite: migration667("INTEGER"), postgres: migration667("BIGINT") },
  { id: 668, name: "BP59: private automatic model call traces without user_id (Part M.6 / L.6)", sqlite: migration668("INTEGER", "REAL"), postgres: migration668("BIGINT", "DOUBLE PRECISION") },
  { id: 669, name: "BP59: task cards and specialist overrides under model uses (Part M.7)", sqlite: migration669("INTEGER"), postgres: migration669("BIGINT") },
  { id: 670, name: "BP59: discovered and declared process catalog with SLOs (Part M.2)", sqlite: migration670("INTEGER"), postgres: migration670("BIGINT") },
  { id: 671, name: "BP59: process instances for outcome measures and process maps (Part M.2)", sqlite: migration671("INTEGER", "REAL"), postgres: migration671("BIGINT", "DOUBLE PRECISION") },
  { id: 672, name: "BP59: fast-loop learning skill and flow proposals (Part L.2)", sqlite: migration672("INTEGER"), postgres: migration672("BIGINT") },
  { id: 673, name: "BP59: regional duty acknowledgments for content capture (Part L.6)", sqlite: migration673("INTEGER"), postgres: migration673("BIGINT") },
  { id: 674, name: "BP59: trained specialist model asset registry (Part L.7)", sqlite: migration674("INTEGER"), postgres: migration674("BIGINT") },
];

/** Ordered respecting foreign keys (parents before children) for `move.ts` SQLite -> PostgreSQL migration. */
export const processOpsTables = [
  "models_ai_releases",
  "models_release_replays",
  "models_release_rollouts",
  "models_call_traces",
  "models_tasks",
  "models_process_catalog",
  "models_process_instances",
  "models_learning_proposals",
  "models_learning_consent_acks",
  "models_trained_assets",
] as const;

const num = (v: number | string | null | undefined): number | undefined => v == null ? undefined : Number(v);

export interface AiReleaseRow {
  workspace_id: string;
  id: string;
  version_number: number | string;
  name: string;
  description: string;
  status: string;
  config_json: string;
  parent_release_id: string | null;
  created_by: string;
  created_at: number | string;
  promoted_at: number | string | null;
  rolled_back_at: number | string | null;
}
export const aiReleaseValues = (r: AiReleaseRecord) => [
  r.workspace, r.id, r.versionNumber, r.name, r.description, r.status, JSON.stringify(r.config),
  r.parentReleaseId ?? null, r.createdBy, r.createdAt, r.promotedAt ?? null, r.rolledBackAt ?? null,
];
export const aiReleaseFromRow = (row: AiReleaseRow): AiReleaseRecord => ({
  workspace: row.workspace_id,
  id: row.id,
  versionNumber: Number(row.version_number),
  name: row.name,
  description: row.description,
  status: row.status as AiReleaseStatus,
  config: JSON.parse(row.config_json) as AiReleaseConfigSnapshot,
  ...(row.parent_release_id != null ? { parentReleaseId: row.parent_release_id } : {}),
  createdBy: row.created_by,
  createdAt: Number(row.created_at),
  ...(row.promoted_at != null ? { promotedAt: Number(row.promoted_at) } : {}),
  ...(row.rolled_back_at != null ? { rolledBackAt: Number(row.rolled_back_at) } : {}),
});

export interface ReleaseReplayRow {
  workspace_id: string;
  id: string;
  release_id: string;
  baseline_release_id: string | null;
  status: string;
  budget_estimate_usd: number | string;
  actual_cost_usd: number | string;
  case_count: number | string;
  tolerance_json: string;
  scores_json: string;
  failing_cases_json: string;
  passed: number | boolean;
  ran_by: string;
  ran_at: number | string;
}
export const releaseReplayValues = (r: ReleaseReplayRecord) => [
  r.workspace, r.id, r.releaseId, r.baselineReleaseId ?? null, r.status,
  r.budgetEstimateUsd, r.actualCostUsd, r.caseCount, JSON.stringify(r.tolerance),
  JSON.stringify(r.scores), JSON.stringify(r.failingCases), r.passed ? 1 : 0, r.ranBy, r.ranAt,
];
export const releaseReplayFromRow = (row: ReleaseReplayRow): ReleaseReplayRecord => ({
  workspace: row.workspace_id,
  id: row.id,
  releaseId: row.release_id,
  ...(row.baseline_release_id != null ? { baselineReleaseId: row.baseline_release_id } : {}),
  status: row.status as ReleaseReplayRecord["status"],
  budgetEstimateUsd: Number(row.budget_estimate_usd),
  actualCostUsd: Number(row.actual_cost_usd),
  caseCount: Number(row.case_count),
  tolerance: JSON.parse(row.tolerance_json) as ReplayTolerance,
  scores: JSON.parse(row.scores_json) as ReleaseReplayScores,
  failingCases: JSON.parse(row.failing_cases_json) as ReplayFailingCase[],
  passed: Boolean(row.passed),
  ranBy: row.ran_by,
  ranAt: Number(row.ran_at),
});

export interface ReleaseRolloutRow {
  workspace_id: string;
  id: string;
  release_id: string;
  mode: string;
  department_ids_json: string;
  ab_config_json: string | null;
  guardrails_json: string;
  status: string;
  breach_reason: string | null;
  started_by: string;
  started_at: number | string;
  ended_at: number | string | null;
}
export const releaseRolloutValues = (r: ReleaseRolloutRecord) => [
  r.workspace, r.id, r.releaseId, r.mode, JSON.stringify(r.departmentIds),
  r.abConfig ? JSON.stringify(r.abConfig) : null, JSON.stringify(r.guardrails),
  r.status, r.breachReason ?? null, r.startedBy, r.startedAt, r.endedAt ?? null,
];
export const releaseRolloutFromRow = (row: ReleaseRolloutRow): ReleaseRolloutRecord => ({
  workspace: row.workspace_id,
  id: row.id,
  releaseId: row.release_id,
  mode: row.mode as ReleaseRolloutMode,
  departmentIds: JSON.parse(row.department_ids_json) as string[],
  ...(row.ab_config_json != null ? { abConfig: JSON.parse(row.ab_config_json) as ReleaseAbConfig } : {}),
  guardrails: JSON.parse(row.guardrails_json) as RolloutGuardrails,
  status: row.status as ReleaseRolloutStatus,
  ...(row.breach_reason != null ? { breachReason: row.breach_reason } : {}),
  startedBy: row.started_by,
  startedAt: Number(row.started_at),
  ...(row.ended_at != null ? { endedAt: Number(row.ended_at) } : {}),
});

export interface CallTraceRow {
  workspace_id: string;
  id: string;
  use_id: string;
  task_id: string | null;
  process_id: string | null;
  step_name: string | null;
  correlation_id: string | null;
  release_id: string | null;
  connection_id: string;
  model_id: string;
  department_id: string | null;
  latency_ms: number | string;
  tokens_in: number | string;
  tokens_out: number | string;
  cost_usd: number | string;
  status: string;
  fallback_used: number | boolean;
  redacted_io_json: string | null;
  created_at: number | string;
}
export const callTraceValues = (t: ModelCallTraceRecord) => [
  t.workspace, t.id, t.useId, t.taskId ?? null, t.processId ?? null, t.stepName ?? null,
  t.correlationId ?? null, t.releaseId ?? null, t.connectionId, t.modelId, t.departmentId ?? null,
  t.latencyMs, t.tokensIn, t.tokensOut, t.costUsd, t.status, t.fallbackUsed ? 1 : 0,
  t.redactedIo ? JSON.stringify(t.redactedIo) : null, t.createdAt,
];
export const callTraceFromRow = (row: CallTraceRow): ModelCallTraceRecord => ({
  workspace: row.workspace_id,
  id: row.id,
  useId: row.use_id,
  ...(row.task_id != null ? { taskId: row.task_id } : {}),
  ...(row.process_id != null ? { processId: row.process_id } : {}),
  ...(row.step_name != null ? { stepName: row.step_name } : {}),
  ...(row.correlation_id != null ? { correlationId: row.correlation_id } : {}),
  ...(row.release_id != null ? { releaseId: row.release_id } : {}),
  connectionId: row.connection_id,
  modelId: row.model_id,
  ...(row.department_id != null ? { departmentId: row.department_id } : {}),
  latencyMs: Number(row.latency_ms),
  tokensIn: Number(row.tokens_in),
  tokensOut: Number(row.tokens_out),
  costUsd: Number(row.cost_usd),
  status: row.status as ModelCallTraceRecord["status"],
  fallbackUsed: Boolean(row.fallback_used),
  ...(row.redacted_io_json != null ? { redactedIo: JSON.parse(row.redacted_io_json) as ModelCallTraceRecord["redactedIo"] } : {}),
  createdAt: Number(row.created_at),
});

export interface ModelTaskRow {
  workspace_id: string;
  id: string;
  use_id: string;
  name: string;
  description: string;
  input_schema_json: string;
  output_schema_json: string;
  metric_name: string;
  eval_release_id: string | null;
  owner_user_id: string | null;
  override_connection_id: string | null;
  override_model_id: string | null;
  fallback_connection_id: string | null;
  fallback_model_id: string | null;
  constraints_json: string;
  created_at: number | string;
  updated_at: number | string;
}
export const modelTaskValues = (t: ModelTaskCard) => [
  t.workspace, t.id, t.useId, t.name, t.description, JSON.stringify(t.inputSchema), JSON.stringify(t.outputSchema),
  t.metricName, t.evalReleaseId ?? null, t.ownerUserId ?? null, t.overrideConnectionId ?? null, t.overrideModelId ?? null,
  t.fallbackConnectionId ?? null, t.fallbackModelId ?? null, JSON.stringify(t.constraints), t.createdAt, t.updatedAt,
];
export const modelTaskFromRow = (row: ModelTaskRow): ModelTaskCard => ({
  workspace: row.workspace_id,
  id: row.id,
  useId: row.use_id,
  name: row.name,
  description: row.description,
  inputSchema: JSON.parse(row.input_schema_json) as Record<string, unknown>,
  outputSchema: JSON.parse(row.output_schema_json) as Record<string, unknown>,
  metricName: row.metric_name,
  ...(row.eval_release_id != null ? { evalReleaseId: row.eval_release_id } : {}),
  ...(row.owner_user_id != null ? { ownerUserId: row.owner_user_id } : {}),
  ...(row.override_connection_id != null ? { overrideConnectionId: row.override_connection_id } : {}),
  ...(row.override_model_id != null ? { overrideModelId: row.override_model_id } : {}),
  ...(row.fallback_connection_id != null ? { fallbackConnectionId: row.fallback_connection_id } : {}),
  ...(row.fallback_model_id != null ? { fallbackModelId: row.fallback_model_id } : {}),
  constraints: JSON.parse(row.constraints_json) as TaskBindingConstraints,
  createdAt: Number(row.created_at),
  updatedAt: Number(row.updated_at),
});

export interface ProcessCatalogRow {
  workspace_id: string;
  id: string;
  slug: string;
  name: string;
  source_kind: string;
  source_ref_id: string | null;
  slo_json: string;
  steps_json: string;
  metrics_cache_json: string | null;
  created_at: number | string;
  updated_at: number | string;
}
export const processCatalogValues = (p: ProcessCatalogEntry) => [
  p.workspace, p.id, p.slug, p.name, p.sourceKind, p.sourceRefId ?? null,
  JSON.stringify(p.slo), JSON.stringify(p.steps), p.metricsCache ? JSON.stringify(p.metricsCache) : null,
  p.createdAt, p.updatedAt,
];
export const processCatalogFromRow = (row: ProcessCatalogRow): ProcessCatalogEntry => ({
  workspace: row.workspace_id,
  id: row.id,
  slug: row.slug,
  name: row.name,
  sourceKind: row.source_kind as ProcessSourceKind,
  ...(row.source_ref_id != null ? { sourceRefId: row.source_ref_id } : {}),
  slo: JSON.parse(row.slo_json) as ProcessSlo,
  steps: JSON.parse(row.steps_json) as ProcessStepDefinition[],
  ...(row.metrics_cache_json != null ? { metricsCache: JSON.parse(row.metrics_cache_json) as Record<string, unknown> } : {}),
  createdAt: Number(row.created_at),
  updatedAt: Number(row.updated_at),
});

export interface ProcessInstanceRow {
  workspace_id: string;
  id: string;
  correlation_id: string;
  process_id: string;
  department_id: string | null;
  participant_count: number | string;
  started_at: number | string;
  completed_at: number | string | null;
  due_at: number | string | null;
  rework_count: number | string;
  model_cost_usd: number | string;
  satisfaction_score: number | string | null;
  outcome: string;
  step_durations_json: string | null;
}
export const processInstanceValues = (i: ProcessInstanceRecord) => [
  i.workspace, i.id, i.correlationId, i.processId, i.departmentId ?? null, i.participantCount ?? 1,
  i.startedAt, i.completedAt ?? null, i.dueAt ?? null, i.reworkCount, i.modelCostUsd,
  i.satisfactionScore ?? null, i.outcome, i.stepDurationsMs ? JSON.stringify(i.stepDurationsMs) : null,
];
export const processInstanceFromRow = (row: ProcessInstanceRow): ProcessInstanceRecord => ({
  workspace: row.workspace_id,
  id: row.id,
  correlationId: row.correlation_id,
  processId: row.process_id,
  ...(row.department_id != null ? { departmentId: row.department_id } : {}),
  participantCount: Number(row.participant_count),
  startedAt: Number(row.started_at),
  ...(row.completed_at != null ? { completedAt: Number(row.completed_at) } : {}),
  ...(row.due_at != null ? { dueAt: Number(row.due_at) } : {}),
  reworkCount: Number(row.rework_count),
  modelCostUsd: Number(row.model_cost_usd),
  ...(row.satisfaction_score != null ? { satisfactionScore: num(row.satisfaction_score) } : {}),
  outcome: row.outcome as ProcessOutcome,
  ...(row.step_durations_json != null ? { stepDurationsMs: JSON.parse(row.step_durations_json) as Record<string, number> } : {}),
});

export interface LearningProposalRow {
  workspace_id: string;
  id: string;
  kind: string;
  target_scope: string;
  target_user_id: string | null;
  pattern_key: string;
  title: string;
  description: string;
  draft_payload_json: string;
  evidence_count: number | string;
  status: string;
  decided_by: string | null;
  decided_at: number | string | null;
  created_at: number | string;
}
export const learningProposalValues = (p: LearningProposalRecord) => [
  p.workspace, p.id, p.kind, p.targetScope, p.targetUserId ?? null, p.patternKey,
  p.title, p.description, JSON.stringify(p.draftPayload), p.evidenceCount,
  p.status, p.decidedBy ?? null, p.decidedAt ?? null, p.createdAt,
];
export const learningProposalFromRow = (row: LearningProposalRow): LearningProposalRecord => ({
  workspace: row.workspace_id,
  id: row.id,
  kind: row.kind as LearningProposalKind,
  targetScope: row.target_scope as LearningProposalScope,
  ...(row.target_user_id != null ? { targetUserId: row.target_user_id } : {}),
  patternKey: row.pattern_key,
  title: row.title,
  description: row.description,
  draftPayload: JSON.parse(row.draft_payload_json) as Record<string, unknown>,
  evidenceCount: Number(row.evidence_count),
  status: row.status as LearningProposalStatus,
  ...(row.decided_by != null ? { decidedBy: row.decided_by } : {}),
  ...(row.decided_at != null ? { decidedAt: Number(row.decided_at) } : {}),
  createdAt: Number(row.created_at),
});

export interface LearningConsentAckRow {
  workspace_id: string;
  department_id: string;
  acknowledged_by: string;
  eu_works_council_confirmed: number | boolean;
  jp_appi_notice_confirmed: number | boolean;
  acknowledged_at: number | string;
}
export const learningConsentAckValues = (c: LearningConsentAckRecord) => [
  c.workspace, c.departmentId, c.acknowledgedBy, c.euWorksCouncilConfirmed ? 1 : 0,
  c.jpAppiNoticeConfirmed ? 1 : 0, c.acknowledgedAt,
];
export const learningConsentAckFromRow = (row: LearningConsentAckRow): LearningConsentAckRecord => ({
  workspace: row.workspace_id,
  departmentId: row.department_id,
  acknowledgedBy: row.acknowledged_by,
  euWorksCouncilConfirmed: Boolean(row.eu_works_council_confirmed),
  jpAppiNoticeConfirmed: Boolean(row.jp_appi_notice_confirmed),
  acknowledgedAt: Number(row.acknowledged_at),
});

export interface TrainedAssetRow {
  workspace_id: string;
  id: string;
  name: string;
  base_model: string;
  base_license: string;
  sensitivity_label_id: string;
  encrypted_ref: string;
  status: string;
  registered_by: string;
  evaluated_by: string | null;
  evaluated_at: number | string | null;
  evaluation_ref: string | null;
  promoted_by: string | null;
  retired_by: string | null;
  created_at: number | string;
}
export const trainedAssetValues = (a: TrainedAssetRecord) => [
  a.workspace, a.id, a.name, a.baseModel, a.baseLicense, a.sensitivityLabelId, a.encryptedRef,
  a.status, a.registeredBy, a.evaluatedBy ?? null, a.evaluatedAt ?? null, a.evaluationRef ?? null,
  a.promotedBy ?? null, a.retiredBy ?? null, a.createdAt,
];
export const trainedAssetFromRow = (row: TrainedAssetRow): TrainedAssetRecord => ({
  workspace: row.workspace_id,
  id: row.id,
  name: row.name,
  baseModel: row.base_model,
  baseLicense: row.base_license,
  sensitivityLabelId: row.sensitivity_label_id,
  encryptedRef: row.encrypted_ref,
  status: row.status as TrainedAssetStatus,
  registeredBy: row.registered_by,
  ...(row.evaluated_by != null ? { evaluatedBy: row.evaluated_by } : {}),
  ...(row.evaluated_at != null ? { evaluatedAt: Number(row.evaluated_at) } : {}),
  ...(row.evaluation_ref != null ? { evaluationRef: row.evaluation_ref } : {}),
  ...(row.promoted_by != null ? { promotedBy: row.promoted_by } : {}),
  ...(row.retired_by != null ? { retiredBy: row.retired_by } : {}),
  createdAt: Number(row.created_at),
});
