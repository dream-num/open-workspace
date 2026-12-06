import type {
  DeidentificationRules, LearningAffectedRelease, LearningApprovalStep, LearningAudience, LearningCapture,
  LearningCaptureContent, LearningCaptureKind, LearningCaptureMode, LearningCapturePolicy, LearningConsentState,
  LearningDatasetDefinition, LearningDatasetKind, LearningErasureRecord, LearningEvaluationStatus,
  LearningExportFormat, LearningExportJob, LearningExportStatus, LearningExportTarget, LearningExportTargetConfig,
  LearningModelRef, LearningOutcome, LearningPolicyScope, LearningRelease, LearningReleaseContributor,
  LearningReleaseReviewer, LearningReleaseSample, LearningReleaseStats, LearningReleaseStatus,
  LearningRolloutStatus, LearningSamplePayload, LearningSampleReviewStatus, LearningSensitivityTag,
  LearningTimings, LearningUserOptOut, ModelEvaluationItem, ModelEvaluationMetrics, ModelEvaluationRecord,
  ModelRolloutRule,
} from "@open-workspace/core/learning";
import type { Migration } from "./migration.ts";

/*
 * BP54: Learning Data for Organization's Own Models (migrations 620-624, strictly additive).
 * Every table carries transitive ON DELETE CASCADE from `workspaces(id)`.
 */

const migration620 = (big: string) => `
  CREATE TABLE models_learning_policies (
    workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    scope_type TEXT NOT NULL CHECK (scope_type IN ('organization', 'department')),
    scope_id TEXT NOT NULL,
    app TEXT NOT NULL,
    structure_capture INTEGER NOT NULL DEFAULT 1,
    content_capture INTEGER NOT NULL DEFAULT 0,
    employee_notice TEXT,
    version INTEGER NOT NULL DEFAULT 1,
    updated_at ${big} NOT NULL,
    updated_by TEXT NOT NULL,
    PRIMARY KEY (workspace_id, scope_type, scope_id, app)
  );
  CREATE INDEX models_learning_policies_scope ON models_learning_policies (workspace_id, scope_type, scope_id);

  CREATE TABLE models_learning_opt_outs (
    workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    user_id TEXT NOT NULL,
    structure_opt_out INTEGER NOT NULL DEFAULT 0,
    content_opt_out INTEGER NOT NULL DEFAULT 0,
    reason TEXT,
    updated_at ${big} NOT NULL,
    PRIMARY KEY (workspace_id, user_id)
  );

  CREATE TABLE models_learning_captures (
    workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    id TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('ai_outcome', 'trajectory', 'cited_qa', 'org_style')),
    app TEXT NOT NULL,
    department_id TEXT,
    user_id TEXT NOT NULL,
    capture_mode TEXT NOT NULL CHECK (capture_mode IN ('structure_only', 'content')),
    outcome TEXT NOT NULL CHECK (outcome IN ('accepted', 'edited', 'rejected', 'retried', 'approved', 'declined')),
    model_id TEXT,
    provider TEXT,
    capability_ids_json TEXT NOT NULL,
    object_types_json TEXT NOT NULL,
    approvals_json TEXT NOT NULL,
    timings_json TEXT NOT NULL,
    audience TEXT NOT NULL CHECK (audience IN ('org_wide', 'department', 'group', 'private')),
    source_resource_type TEXT,
    source_resource_id TEXT,
    sensitivity_labels_json TEXT NOT NULL,
    deleted_since_capture INTEGER NOT NULL DEFAULT 0,
    content_json TEXT,
    created_at ${big} NOT NULL,
    PRIMARY KEY (workspace_id, id)
  );
  CREATE INDEX models_learning_captures_created ON models_learning_captures (workspace_id, created_at DESC, id);
  CREATE INDEX models_learning_captures_user ON models_learning_captures (workspace_id, user_id);
  CREATE INDEX models_learning_captures_app_dept ON models_learning_captures (workspace_id, app, department_id);
  CREATE INDEX models_learning_captures_source ON models_learning_captures (workspace_id, source_resource_type, source_resource_id);
`;

const migration621 = (big: string) => `
  CREATE TABLE models_learning_datasets (
    workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    id TEXT NOT NULL,
    name TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    kinds_json TEXT NOT NULL,
    apps_json TEXT NOT NULL,
    departments_json TEXT NOT NULL,
    period_start ${big},
    period_end ${big},
    excluded_providers_json TEXT NOT NULL,
    deidentification_rules_json TEXT NOT NULL,
    ontology_version INTEGER NOT NULL DEFAULT 0,
    version INTEGER NOT NULL DEFAULT 1,
    created_at ${big} NOT NULL,
    created_by TEXT NOT NULL,
    updated_at ${big} NOT NULL,
    updated_by TEXT NOT NULL,
    PRIMARY KEY (workspace_id, id)
  );
  CREATE INDEX models_learning_datasets_updated ON models_learning_datasets (workspace_id, updated_at DESC);

  CREATE TABLE models_learning_releases (
    workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    id TEXT NOT NULL,
    dataset_id TEXT NOT NULL,
    release_number INTEGER NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('building', 'in_review', 'approved', 'exported', 'superseded')),
    definition_snapshot_json TEXT NOT NULL,
    period_start ${big},
    period_end ${big},
    ontology_version INTEGER NOT NULL,
    deidentification_rules_json TEXT NOT NULL,
    consent_state_json TEXT NOT NULL,
    stats_json TEXT NOT NULL,
    reviewers_json TEXT NOT NULL,
    created_at ${big} NOT NULL,
    created_by TEXT NOT NULL,
    approved_at ${big},
    exported_at ${big},
    PRIMARY KEY (workspace_id, id),
    FOREIGN KEY (workspace_id, dataset_id) REFERENCES models_learning_datasets (workspace_id, id) ON DELETE CASCADE
  );
  CREATE INDEX models_learning_releases_dataset ON models_learning_releases (workspace_id, dataset_id, release_number DESC);

  CREATE TABLE models_learning_release_samples (
    workspace_id TEXT NOT NULL,
    release_id TEXT NOT NULL,
    id TEXT NOT NULL,
    sample_kind TEXT NOT NULL CHECK (sample_kind IN ('trajectories', 'preference_pairs', 'cited_qa', 'org_style', 'eval_set')),
    capture_id TEXT,
    source_app TEXT NOT NULL,
    source_department_id TEXT,
    capture_mode TEXT NOT NULL CHECK (capture_mode IN ('structure_only', 'content')),
    payload_json TEXT NOT NULL,
    placeholders_json TEXT NOT NULL,
    review_status TEXT NOT NULL CHECK (review_status IN ('pending', 'approved', 'rejected')),
    reviewed_by TEXT,
    reviewed_at ${big},
    review_note TEXT,
    created_at ${big} NOT NULL,
    PRIMARY KEY (workspace_id, release_id, id),
    FOREIGN KEY (workspace_id, release_id) REFERENCES models_learning_releases (workspace_id, id) ON DELETE CASCADE
  );
  CREATE INDEX models_learning_release_samples_review ON models_learning_release_samples (workspace_id, release_id, review_status);

  CREATE TABLE models_learning_release_contributors (
    workspace_id TEXT NOT NULL,
    release_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    sample_count INTEGER NOT NULL,
    PRIMARY KEY (workspace_id, release_id, user_id),
    FOREIGN KEY (workspace_id, release_id) REFERENCES models_learning_releases (workspace_id, id) ON DELETE CASCADE
  );
  CREATE INDEX models_learning_release_contributors_user ON models_learning_release_contributors (workspace_id, user_id);
`;

const migration622 = (big: string) => `
  CREATE TABLE models_learning_exports (
    workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    id TEXT NOT NULL,
    release_id TEXT NOT NULL,
    target TEXT NOT NULL CHECK (target IN ('download', 's3', 'huggingface', 'provider_api')),
    format TEXT NOT NULL CHECK (format IN ('trl_jsonl', 'openai_dpo')),
    target_config_json TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('queued', 'running', 'completed', 'failed')),
    task_id TEXT,
    archive_key TEXT,
    archive_size ${big},
    archive_sha256 TEXT,
    checksums_json TEXT,
    delivery_location TEXT,
    error TEXT,
    created_at ${big} NOT NULL,
    created_by TEXT NOT NULL,
    completed_at ${big},
    PRIMARY KEY (workspace_id, id),
    FOREIGN KEY (workspace_id, release_id) REFERENCES models_learning_releases (workspace_id, id) ON DELETE CASCADE
  );
  CREATE INDEX models_learning_exports_release ON models_learning_exports (workspace_id, release_id, created_at DESC);
`;

const migration623 = (big: string) => `
  CREATE TABLE models_learning_erasures (
    workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    requested_by TEXT NOT NULL,
    reason TEXT,
    affected_releases_json TEXT NOT NULL,
    exported_releases_json TEXT NOT NULL,
    admin_notice TEXT NOT NULL,
    captures_purged INTEGER NOT NULL DEFAULT 0,
    created_at ${big} NOT NULL,
    PRIMARY KEY (workspace_id, id)
  );
  CREATE INDEX models_learning_erasures_user ON models_learning_erasures (workspace_id, user_id, created_at DESC);
`;

const migration624 = (big: string) => `
  CREATE TABLE models_learning_evaluations (
    workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    id TEXT NOT NULL,
    name TEXT NOT NULL,
    release_id TEXT NOT NULL,
    use_id TEXT NOT NULL,
    baseline_model_json TEXT NOT NULL,
    candidate_model_json TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('queued', 'running', 'completed', 'failed')),
    metrics_json TEXT,
    items_json TEXT,
    error TEXT,
    created_at ${big} NOT NULL,
    created_by TEXT NOT NULL,
    completed_at ${big},
    PRIMARY KEY (workspace_id, id),
    FOREIGN KEY (workspace_id, release_id) REFERENCES models_learning_releases (workspace_id, id) ON DELETE CASCADE
  );
  CREATE INDEX models_learning_evaluations_created ON models_learning_evaluations (workspace_id, created_at DESC);

  CREATE TABLE models_learning_rollouts (
    workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    id TEXT NOT NULL,
    use_id TEXT NOT NULL,
    department_id TEXT,
    baseline_model_json TEXT NOT NULL,
    candidate_model_json TEXT NOT NULL,
    evaluation_id TEXT,
    percentage INTEGER NOT NULL CHECK (percentage >= 0 AND percentage <= 100),
    status TEXT NOT NULL CHECK (status IN ('active', 'rolled_back')),
    version INTEGER NOT NULL DEFAULT 1,
    created_at ${big} NOT NULL,
    created_by TEXT NOT NULL,
    updated_at ${big} NOT NULL,
    updated_by TEXT NOT NULL,
    rolled_back_at ${big},
    rolled_back_by TEXT,
    PRIMARY KEY (workspace_id, id)
  );
  CREATE INDEX models_learning_rollouts_use ON models_learning_rollouts (workspace_id, use_id, status);
`;

export const learningMigrations: Migration[] = [
  { id: 620, name: "learning data capture policies, opt-outs and captures", sqlite: migration620("INTEGER"), postgres: migration620("BIGINT") },
  { id: 621, name: "learning dataset definitions, releases and review samples", sqlite: migration621("INTEGER"), postgres: migration621("BIGINT") },
  { id: 622, name: "learning dataset export jobs and delivery artifacts", sqlite: migration622("INTEGER"), postgres: migration622("BIGINT") },
  { id: 623, name: "learning data erasure exclusions and admin notices", sqlite: migration623("INTEGER"), postgres: migration623("BIGINT") },
  { id: 624, name: "model evaluations and department rollout rules", sqlite: migration624("INTEGER"), postgres: migration624("BIGINT") },
];

export const learningTables = [
  "models_learning_policies",
  "models_learning_opt_outs",
  "models_learning_captures",
  "models_learning_datasets",
  "models_learning_releases",
  "models_learning_release_samples",
  "models_learning_release_contributors",
  "models_learning_exports",
  "models_learning_erasures",
  "models_learning_evaluations",
  "models_learning_rollouts",
] as const;

const num = (v: number | string | null | undefined): number | undefined => v === null || v === undefined ? undefined : Number(v);

export interface LearningPolicyRow {
  workspace_id: string; scope_type: string; scope_id: string; app: string;
  structure_capture: number | boolean; content_capture: number | boolean;
  employee_notice: string | null; version: number | string; updated_at: number | string; updated_by: string;
}
export const learningPolicyFromRow = (row: LearningPolicyRow): LearningCapturePolicy => ({
  workspace: row.workspace_id,
  scopeType: row.scope_type as LearningPolicyScope,
  scopeId: row.scope_id,
  app: row.app,
  structureCapture: Boolean(row.structure_capture),
  contentCapture: Boolean(row.content_capture),
  ...(row.employee_notice !== null ? { employeeNotice: row.employee_notice } : {}),
  version: Number(row.version),
  updatedAt: Number(row.updated_at),
  updatedBy: row.updated_by,
});
export const learningPolicyValues = (p: LearningCapturePolicy) => [
  p.workspace, p.scopeType, p.scopeId, p.app, p.structureCapture ? 1 : 0, p.contentCapture ? 1 : 0,
  p.employeeNotice ?? null, p.version, p.updatedAt, p.updatedBy,
];

export interface LearningOptOutRow {
  workspace_id: string; user_id: string; structure_opt_out: number | boolean; content_opt_out: number | boolean;
  reason: string | null; updated_at: number | string;
}
export const learningOptOutFromRow = (row: LearningOptOutRow): LearningUserOptOut => ({
  workspace: row.workspace_id,
  userId: row.user_id,
  structureOptOut: Boolean(row.structure_opt_out),
  contentOptOut: Boolean(row.content_opt_out),
  ...(row.reason !== null ? { reason: row.reason } : {}),
  updatedAt: Number(row.updated_at),
});
export const learningOptOutValues = (o: LearningUserOptOut) => [
  o.workspace, o.userId, o.structureOptOut ? 1 : 0, o.contentOptOut ? 1 : 0, o.reason ?? null, o.updatedAt,
];

export interface LearningCaptureRow {
  workspace_id: string; id: string; kind: string; app: string; department_id: string | null; user_id: string;
  capture_mode: string; outcome: string; model_id: string | null; provider: string | null;
  capability_ids_json: string; object_types_json: string; approvals_json: string; timings_json: string;
  audience: string; source_resource_type: string | null; source_resource_id: string | null;
  sensitivity_labels_json: string; deleted_since_capture: number | boolean; content_json: string | null;
  created_at: number | string;
}
export const learningCaptureFromRow = (row: LearningCaptureRow): LearningCapture => ({
  id: row.id,
  workspace: row.workspace_id,
  kind: row.kind as LearningCaptureKind,
  app: row.app,
  ...(row.department_id !== null ? { departmentId: row.department_id } : {}),
  userId: row.user_id,
  captureMode: row.capture_mode as LearningCaptureMode,
  outcome: row.outcome as LearningOutcome,
  ...(row.model_id !== null ? { modelId: row.model_id } : {}),
  ...(row.provider !== null ? { provider: row.provider } : {}),
  capabilityIds: JSON.parse(row.capability_ids_json) as string[],
  objectTypes: JSON.parse(row.object_types_json) as string[],
  approvals: JSON.parse(row.approvals_json) as LearningApprovalStep[],
  timings: JSON.parse(row.timings_json) as LearningTimings,
  audience: row.audience as LearningAudience,
  ...(row.source_resource_type !== null ? { sourceResourceType: row.source_resource_type } : {}),
  ...(row.source_resource_id !== null ? { sourceResourceId: row.source_resource_id } : {}),
  sensitivityLabels: JSON.parse(row.sensitivity_labels_json) as LearningSensitivityTag[],
  deletedSinceCapture: Boolean(row.deleted_since_capture),
  ...(row.content_json !== null ? { content: JSON.parse(row.content_json) as LearningCaptureContent } : {}),
  createdAt: Number(row.created_at),
});
export const learningCaptureValues = (c: LearningCapture) => [
  c.workspace, c.id, c.kind, c.app, c.departmentId ?? null, c.userId, c.captureMode, c.outcome,
  c.modelId ?? null, c.provider ?? null, JSON.stringify(c.capabilityIds), JSON.stringify(c.objectTypes),
  JSON.stringify(c.approvals), JSON.stringify(c.timings), c.audience, c.sourceResourceType ?? null,
  c.sourceResourceId ?? null, JSON.stringify(c.sensitivityLabels), c.deletedSinceCapture ? 1 : 0,
  c.content !== undefined ? JSON.stringify(c.content) : null, c.createdAt,
];

export interface LearningDatasetRow {
  workspace_id: string; id: string; name: string; description: string; kinds_json: string; apps_json: string;
  departments_json: string; period_start: number | string | null; period_end: number | string | null;
  excluded_providers_json: string; deidentification_rules_json: string; ontology_version: number | string;
  version: number | string; created_at: number | string; created_by: string; updated_at: number | string; updated_by: string;
}
export const learningDatasetFromRow = (row: LearningDatasetRow): LearningDatasetDefinition => ({
  id: row.id,
  workspace: row.workspace_id,
  name: row.name,
  description: row.description,
  kinds: JSON.parse(row.kinds_json) as LearningDatasetKind[],
  apps: JSON.parse(row.apps_json) as string[],
  departments: JSON.parse(row.departments_json) as string[],
  ...(num(row.period_start) !== undefined ? { periodStart: num(row.period_start) } : {}),
  ...(num(row.period_end) !== undefined ? { periodEnd: num(row.period_end) } : {}),
  excludedProviders: JSON.parse(row.excluded_providers_json) as string[],
  deidentificationRules: JSON.parse(row.deidentification_rules_json) as DeidentificationRules,
  ontologyVersion: Number(row.ontology_version),
  version: Number(row.version),
  createdAt: Number(row.created_at),
  createdBy: row.created_by,
  updatedAt: Number(row.updated_at),
  updatedBy: row.updated_by,
});
export const learningDatasetValues = (d: LearningDatasetDefinition) => [
  d.workspace, d.id, d.name, d.description, JSON.stringify(d.kinds), JSON.stringify(d.apps),
  JSON.stringify(d.departments), d.periodStart ?? null, d.periodEnd ?? null,
  JSON.stringify(d.excludedProviders), JSON.stringify(d.deidentificationRules), d.ontologyVersion,
  d.version, d.createdAt, d.createdBy, d.updatedAt, d.updatedBy,
];

export interface LearningReleaseRow {
  workspace_id: string; id: string; dataset_id: string; release_number: number | string; status: string;
  definition_snapshot_json: string; period_start: number | string | null; period_end: number | string | null;
  ontology_version: number | string; deidentification_rules_json: string; consent_state_json: string;
  stats_json: string; reviewers_json: string; created_at: number | string; created_by: string;
  approved_at: number | string | null; exported_at: number | string | null;
}
export const learningReleaseFromRow = (row: LearningReleaseRow): LearningRelease => ({
  id: row.id,
  workspace: row.workspace_id,
  datasetId: row.dataset_id,
  releaseNumber: Number(row.release_number),
  status: row.status as LearningReleaseStatus,
  definitionSnapshot: JSON.parse(row.definition_snapshot_json) as LearningDatasetDefinition,
  ...(num(row.period_start) !== undefined ? { periodStart: num(row.period_start) } : {}),
  ...(num(row.period_end) !== undefined ? { periodEnd: num(row.period_end) } : {}),
  ontologyVersion: Number(row.ontology_version),
  deidentificationRules: JSON.parse(row.deidentification_rules_json) as DeidentificationRules,
  consentState: JSON.parse(row.consent_state_json) as LearningConsentState,
  stats: JSON.parse(row.stats_json) as LearningReleaseStats,
  reviewers: JSON.parse(row.reviewers_json) as LearningReleaseReviewer[],
  createdAt: Number(row.created_at),
  createdBy: row.created_by,
  ...(num(row.approved_at) !== undefined ? { approvedAt: num(row.approved_at) } : {}),
  ...(num(row.exported_at) !== undefined ? { exportedAt: num(row.exported_at) } : {}),
});
export const learningReleaseValues = (r: LearningRelease) => [
  r.workspace, r.id, r.datasetId, r.releaseNumber, r.status, JSON.stringify(r.definitionSnapshot),
  r.periodStart ?? null, r.periodEnd ?? null, r.ontologyVersion, JSON.stringify(r.deidentificationRules),
  JSON.stringify(r.consentState), JSON.stringify(r.stats), JSON.stringify(r.reviewers),
  r.createdAt, r.createdBy, r.approvedAt ?? null, r.exportedAt ?? null,
];

export interface LearningSampleRow {
  workspace_id: string; release_id: string; id: string; sample_kind: string; capture_id: string | null;
  source_app: string; source_department_id: string | null; capture_mode: string; payload_json: string;
  placeholders_json: string; review_status: string; reviewed_by: string | null;
  reviewed_at: number | string | null; review_note: string | null; created_at: number | string;
}
export const learningSampleFromRow = (row: LearningSampleRow): LearningReleaseSample => ({
  id: row.id,
  workspace: row.workspace_id,
  releaseId: row.release_id,
  sampleKind: row.sample_kind as LearningDatasetKind,
  ...(row.capture_id !== null ? { captureId: row.capture_id } : {}),
  sourceApp: row.source_app,
  ...(row.source_department_id !== null ? { sourceDepartmentId: row.source_department_id } : {}),
  captureMode: row.capture_mode as LearningCaptureMode,
  payload: JSON.parse(row.payload_json) as LearningSamplePayload,
  placeholders: JSON.parse(row.placeholders_json) as Record<string, number>,
  reviewStatus: row.review_status as LearningSampleReviewStatus,
  ...(row.reviewed_by !== null ? { reviewedBy: row.reviewed_by } : {}),
  ...(num(row.reviewed_at) !== undefined ? { reviewedAt: num(row.reviewed_at) } : {}),
  ...(row.review_note !== null ? { reviewNote: row.review_note } : {}),
  createdAt: Number(row.created_at),
});
export const learningSampleValues = (s: LearningReleaseSample) => [
  s.workspace, s.releaseId, s.id, s.sampleKind, s.captureId ?? null, s.sourceApp, s.sourceDepartmentId ?? null,
  s.captureMode, JSON.stringify(s.payload), JSON.stringify(s.placeholders), s.reviewStatus,
  s.reviewedBy ?? null, s.reviewedAt ?? null, s.reviewNote ?? null, s.createdAt,
];

export interface LearningContributorRow {
  workspace_id: string; release_id: string; user_id: string; sample_count: number | string;
}
export const learningContributorFromRow = (row: LearningContributorRow): LearningReleaseContributor => ({
  workspace: row.workspace_id, releaseId: row.release_id, userId: row.user_id, sampleCount: Number(row.sample_count),
});
export const learningContributorValues = (c: LearningReleaseContributor) => [c.workspace, c.releaseId, c.userId, c.sampleCount];

export interface LearningExportRow {
  workspace_id: string; id: string; release_id: string; target: string; format: string; target_config_json: string;
  status: string; task_id: string | null; archive_key: string | null; archive_size: number | string | null;
  archive_sha256: string | null; checksums_json: string | null; delivery_location: string | null; error: string | null;
  created_at: number | string; created_by: string; completed_at: number | string | null;
}
export const learningExportFromRow = (row: LearningExportRow): LearningExportJob => ({
  id: row.id,
  workspace: row.workspace_id,
  releaseId: row.release_id,
  target: row.target as LearningExportTarget,
  format: row.format as LearningExportFormat,
  targetConfig: JSON.parse(row.target_config_json) as LearningExportTargetConfig,
  status: row.status as LearningExportStatus,
  ...(row.task_id !== null ? { taskId: row.task_id } : {}),
  ...(row.archive_key !== null ? { archiveKey: row.archive_key } : {}),
  ...(num(row.archive_size) !== undefined ? { archiveSize: num(row.archive_size) } : {}),
  ...(row.archive_sha256 !== null ? { archiveSha256: row.archive_sha256 } : {}),
  ...(row.checksums_json !== null ? { checksums: JSON.parse(row.checksums_json) as Record<string, string> } : {}),
  ...(row.delivery_location !== null ? { deliveryLocation: row.delivery_location } : {}),
  ...(row.error !== null ? { error: row.error } : {}),
  createdAt: Number(row.created_at),
  createdBy: row.created_by,
  ...(num(row.completed_at) !== undefined ? { completedAt: num(row.completed_at) } : {}),
});
export const learningExportValues = (e: LearningExportJob) => [
  e.workspace, e.id, e.releaseId, e.target, e.format, JSON.stringify(e.targetConfig), e.status,
  e.taskId ?? null, e.archiveKey ?? null, e.archiveSize ?? null, e.archiveSha256 ?? null,
  e.checksums ? JSON.stringify(e.checksums) : null, e.deliveryLocation ?? null, e.error ?? null,
  e.createdAt, e.createdBy, e.completedAt ?? null,
];

export interface LearningErasureRow {
  workspace_id: string; id: string; user_id: string; requested_by: string; reason: string | null;
  affected_releases_json: string; exported_releases_json: string; admin_notice: string;
  captures_purged: number | string; created_at: number | string;
}
export const learningErasureFromRow = (row: LearningErasureRow): LearningErasureRecord => ({
  id: row.id,
  workspace: row.workspace_id,
  userId: row.user_id,
  requestedBy: row.requested_by,
  ...(row.reason !== null ? { reason: row.reason } : {}),
  affectedReleases: JSON.parse(row.affected_releases_json) as LearningAffectedRelease[],
  exportedReleases: JSON.parse(row.exported_releases_json) as LearningAffectedRelease[],
  adminNotice: row.admin_notice,
  capturesPurged: Number(row.captures_purged),
  createdAt: Number(row.created_at),
});
export const learningErasureValues = (e: LearningErasureRecord) => [
  e.workspace, e.id, e.userId, e.requestedBy, e.reason ?? null,
  JSON.stringify(e.affectedReleases), JSON.stringify(e.exportedReleases), e.adminNotice,
  e.capturesPurged, e.createdAt,
];

export interface LearningEvaluationRow {
  workspace_id: string; id: string; name: string; release_id: string; use_id: string;
  baseline_model_json: string; candidate_model_json: string; status: string;
  metrics_json: string | null; items_json: string | null; error: string | null;
  created_at: number | string; created_by: string; completed_at: number | string | null;
}
export const learningEvaluationFromRow = (row: LearningEvaluationRow): ModelEvaluationRecord => ({
  id: row.id,
  workspace: row.workspace_id,
  name: row.name,
  releaseId: row.release_id,
  useId: row.use_id,
  baselineModel: JSON.parse(row.baseline_model_json) as LearningModelRef,
  candidateModel: JSON.parse(row.candidate_model_json) as LearningModelRef,
  status: row.status as LearningEvaluationStatus,
  ...(row.metrics_json !== null ? { metrics: JSON.parse(row.metrics_json) as ModelEvaluationMetrics } : {}),
  ...(row.items_json !== null ? { items: JSON.parse(row.items_json) as ModelEvaluationItem[] } : {}),
  ...(row.error !== null ? { error: row.error } : {}),
  createdAt: Number(row.created_at),
  createdBy: row.created_by,
  ...(num(row.completed_at) !== undefined ? { completedAt: num(row.completed_at) } : {}),
});
export const learningEvaluationValues = (e: ModelEvaluationRecord) => [
  e.workspace, e.id, e.name, e.releaseId, e.useId, JSON.stringify(e.baselineModel), JSON.stringify(e.candidateModel),
  e.status, e.metrics ? JSON.stringify(e.metrics) : null, e.items ? JSON.stringify(e.items) : null,
  e.error ?? null, e.createdAt, e.createdBy, e.completedAt ?? null,
];

export interface LearningRolloutRow {
  workspace_id: string; id: string; use_id: string; department_id: string | null;
  baseline_model_json: string; candidate_model_json: string; evaluation_id: string | null;
  percentage: number | string; status: string; version: number | string;
  created_at: number | string; created_by: string; updated_at: number | string; updated_by: string;
  rolled_back_at: number | string | null; rolled_back_by: string | null;
}
export const learningRolloutFromRow = (row: LearningRolloutRow): ModelRolloutRule => ({
  id: row.id,
  workspace: row.workspace_id,
  useId: row.use_id,
  ...(row.department_id !== null ? { departmentId: row.department_id } : {}),
  baselineModel: JSON.parse(row.baseline_model_json) as LearningModelRef,
  candidateModel: JSON.parse(row.candidate_model_json) as LearningModelRef,
  ...(row.evaluation_id !== null ? { evaluationId: row.evaluation_id } : {}),
  percentage: Number(row.percentage),
  status: row.status as LearningRolloutStatus,
  version: Number(row.version),
  createdAt: Number(row.created_at),
  createdBy: row.created_by,
  updatedAt: Number(row.updated_at),
  updatedBy: row.updated_by,
  ...(num(row.rolled_back_at) !== undefined ? { rolledBackAt: num(row.rolled_back_at) } : {}),
  ...(row.rolled_back_by !== null ? { rolledBackBy: row.rolled_back_by } : {}),
});
export const learningRolloutValues = (r: ModelRolloutRule) => [
  r.workspace, r.id, r.useId, r.departmentId ?? null, JSON.stringify(r.baselineModel), JSON.stringify(r.candidateModel),
  r.evaluationId ?? null, r.percentage, r.status, r.version, r.createdAt, r.createdBy, r.updatedAt, r.updatedBy,
  r.rolledBackAt ?? null, r.rolledBackBy ?? null,
];
