import type { LearningRepository } from "@open-workspace/models-server/learning-repository";
import {
  learningCaptureFromRow, learningCaptureValues, learningContributorFromRow, learningContributorValues,
  learningDatasetFromRow, learningDatasetValues, learningErasureFromRow, learningErasureValues,
  learningEvaluationFromRow, learningEvaluationValues, learningExportFromRow, learningExportValues,
  learningOptOutFromRow, learningOptOutValues, learningPolicyFromRow, learningPolicyValues,
  learningReleaseFromRow, learningReleaseValues, learningRolloutFromRow, learningRolloutValues,
  learningSampleFromRow, learningSampleValues,
  type LearningCaptureRow, type LearningContributorRow, type LearningDatasetRow, type LearningErasureRow,
  type LearningEvaluationRow, type LearningExportRow, type LearningOptOutRow, type LearningPolicyRow,
  type LearningReleaseRow, type LearningRolloutRow, type LearningSampleRow,
} from "../schema/learning.ts";
import { repositoryOf, type SqliteDatabase } from "./database.ts";

const marks = (n: number) => Array(n).fill("?").join(", ");

export function sqliteLearning(database: SqliteDatabase): LearningRepository {
  const sql = (text: string) => database.prepare(text);

  const listPolicies = sql("SELECT * FROM models_learning_policies WHERE workspace_id = ? ORDER BY scope_type, scope_id, app");
  const getPolicy = sql("SELECT * FROM models_learning_policies WHERE workspace_id = ? AND scope_type = ? AND scope_id = ? AND app = ?");
  const putPolicy = sql(`INSERT INTO models_learning_policies (workspace_id, scope_type, scope_id, app, structure_capture, content_capture, employee_notice, version, updated_at, updated_by)
    VALUES (${marks(10)})
    ON CONFLICT (workspace_id, scope_type, scope_id, app) DO UPDATE SET
      structure_capture = excluded.structure_capture, content_capture = excluded.content_capture,
      employee_notice = excluded.employee_notice, version = excluded.version,
      updated_at = excluded.updated_at, updated_by = excluded.updated_by`);

  const getOptOut = sql("SELECT * FROM models_learning_opt_outs WHERE workspace_id = ? AND user_id = ?");
  const listOptOuts = sql("SELECT * FROM models_learning_opt_outs WHERE workspace_id = ? ORDER BY user_id");
  const putOptOut = sql(`INSERT INTO models_learning_opt_outs (workspace_id, user_id, structure_opt_out, content_opt_out, reason, updated_at)
    VALUES (${marks(6)})
    ON CONFLICT (workspace_id, user_id) DO UPDATE SET
      structure_opt_out = excluded.structure_opt_out, content_opt_out = excluded.content_opt_out,
      reason = excluded.reason, updated_at = excluded.updated_at`);

  const addCapture = sql(`INSERT INTO models_learning_captures (
      workspace_id, id, kind, app, department_id, user_id, capture_mode, outcome, model_id, provider,
      capability_ids_json, object_types_json, approvals_json, timings_json, audience,
      source_resource_type, source_resource_id, sensitivity_labels_json, deleted_since_capture, content_json, created_at
    ) VALUES (${marks(21)})`);
  const getCapture = sql("SELECT * FROM models_learning_captures WHERE workspace_id = ? AND id = ?");
  const markSourceDeleted = sql("UPDATE models_learning_captures SET deleted_since_capture = 1 WHERE workspace_id = ? AND source_resource_type = ? AND source_resource_id = ? AND deleted_since_capture = 0");
  const deleteCapture = sql("DELETE FROM models_learning_captures WHERE workspace_id = ? AND id = ?");
  const deleteCapturesByUser = sql("DELETE FROM models_learning_captures WHERE workspace_id = ? AND user_id = ?");
  const hasCaptureForSource = sql("SELECT 1 FROM models_learning_captures WHERE workspace_id = ? AND user_id = ? AND source_resource_id = ? LIMIT 1");
  const deleteSamplesByCapture = sql("DELETE FROM models_learning_release_samples WHERE workspace_id = ? AND capture_id = ?");

  const listDatasets = sql("SELECT * FROM models_learning_datasets WHERE workspace_id = ? ORDER BY updated_at DESC, id ASC");
  const getDataset = sql("SELECT * FROM models_learning_datasets WHERE workspace_id = ? AND id = ?");
  const putDataset = sql(`INSERT INTO models_learning_datasets (
      workspace_id, id, name, description, kinds_json, apps_json, departments_json, period_start, period_end,
      excluded_providers_json, deidentification_rules_json, ontology_version, version, created_at, created_by, updated_at, updated_by
    ) VALUES (${marks(17)})
    ON CONFLICT (workspace_id, id) DO UPDATE SET
      name = excluded.name, description = excluded.description, kinds_json = excluded.kinds_json,
      apps_json = excluded.apps_json, departments_json = excluded.departments_json,
      period_start = excluded.period_start, period_end = excluded.period_end,
      excluded_providers_json = excluded.excluded_providers_json,
      deidentification_rules_json = excluded.deidentification_rules_json,
      ontology_version = excluded.ontology_version, version = excluded.version,
      updated_at = excluded.updated_at, updated_by = excluded.updated_by`);
  const deleteDataset = sql("DELETE FROM models_learning_datasets WHERE workspace_id = ? AND id = ?");

  const listAllReleases = sql("SELECT * FROM models_learning_releases WHERE workspace_id = ? ORDER BY created_at DESC, release_number DESC, id ASC");
  const listDatasetReleases = sql("SELECT * FROM models_learning_releases WHERE workspace_id = ? AND dataset_id = ? ORDER BY created_at DESC, release_number DESC, id ASC");
  const getRelease = sql("SELECT * FROM models_learning_releases WHERE workspace_id = ? AND id = ?");
  const nextReleaseNumber = sql("SELECT COALESCE(MAX(release_number), 0) AS max_num FROM models_learning_releases WHERE workspace_id = ? AND dataset_id = ?");
  const putRelease = sql(`INSERT INTO models_learning_releases (
      workspace_id, id, dataset_id, release_number, status, definition_snapshot_json, period_start, period_end,
      ontology_version, deidentification_rules_json, consent_state_json, stats_json, reviewers_json,
      created_at, created_by, approved_at, exported_at
    ) VALUES (${marks(17)})
    ON CONFLICT (workspace_id, id) DO UPDATE SET
      status = excluded.status, stats_json = excluded.stats_json, reviewers_json = excluded.reviewers_json,
      approved_at = excluded.approved_at, exported_at = excluded.exported_at`);

  const putSample = sql(`INSERT INTO models_learning_release_samples (
      workspace_id, release_id, id, sample_kind, capture_id, source_app, source_department_id, capture_mode,
      payload_json, placeholders_json, review_status, reviewed_by, reviewed_at, review_note, created_at
    ) VALUES (${marks(15)})
    ON CONFLICT (workspace_id, release_id, id) DO UPDATE SET
      review_status = excluded.review_status, reviewed_by = excluded.reviewed_by,
      reviewed_at = excluded.reviewed_at, review_note = excluded.review_note`);
  const getSample = sql("SELECT * FROM models_learning_release_samples WHERE workspace_id = ? AND release_id = ? AND id = ?");
  const deleteSamplesByUser = sql(
    "DELETE FROM models_learning_release_samples WHERE workspace_id = ? AND capture_id IN (SELECT id FROM models_learning_captures WHERE workspace_id = ? AND user_id = ?)",
  );

  const putContributor = sql(`INSERT INTO models_learning_release_contributors (workspace_id, release_id, user_id, sample_count)
    VALUES (?, ?, ?, ?)
    ON CONFLICT (workspace_id, release_id, user_id) DO UPDATE SET sample_count = excluded.sample_count`);
  const listContributors = sql("SELECT * FROM models_learning_release_contributors WHERE workspace_id = ? AND release_id = ? ORDER BY user_id");
  const releasesForUser = sql(`SELECT r.*, c.sample_count
    FROM models_learning_release_contributors c
    JOIN models_learning_releases r ON r.workspace_id = c.workspace_id AND r.id = c.release_id
    WHERE c.workspace_id = ? AND c.user_id = ?
    ORDER BY r.created_at DESC, r.id ASC`);

  const putExport = sql(`INSERT INTO models_learning_exports (
      workspace_id, id, release_id, target, format, target_config_json, status, task_id,
      archive_key, archive_size, archive_sha256, checksums_json, delivery_location, error,
      created_at, created_by, completed_at
    ) VALUES (${marks(17)})
    ON CONFLICT (workspace_id, id) DO UPDATE SET
      status = excluded.status, task_id = excluded.task_id, archive_key = excluded.archive_key,
      archive_size = excluded.archive_size, archive_sha256 = excluded.archive_sha256,
      checksums_json = excluded.checksums_json, delivery_location = excluded.delivery_location,
      error = excluded.error, completed_at = excluded.completed_at`);
  const getExport = sql("SELECT * FROM models_learning_exports WHERE workspace_id = ? AND id = ?");
  const listAllExports = sql("SELECT * FROM models_learning_exports WHERE workspace_id = ? ORDER BY created_at DESC, id ASC");
  const listReleaseExports = sql("SELECT * FROM models_learning_exports WHERE workspace_id = ? AND release_id = ? ORDER BY created_at DESC, id ASC");

  const addErasure = sql(`INSERT INTO models_learning_erasures (
      workspace_id, id, user_id, requested_by, reason, affected_releases_json, exported_releases_json,
      admin_notice, captures_purged, created_at
    ) VALUES (${marks(10)})`);
  const listAllErasures = sql("SELECT * FROM models_learning_erasures WHERE workspace_id = ? ORDER BY created_at DESC, id ASC");
  const listUserErasures = sql("SELECT * FROM models_learning_erasures WHERE workspace_id = ? AND user_id = ? ORDER BY created_at DESC, id ASC");
  const isUserErased = sql("SELECT 1 AS found FROM models_learning_erasures WHERE workspace_id = ? AND user_id = ? LIMIT 1");
  const erasedUserIds = sql("SELECT DISTINCT user_id FROM models_learning_erasures WHERE workspace_id = ? ORDER BY user_id ASC");

  const putEvaluation = sql(`INSERT INTO models_learning_evaluations (
      workspace_id, id, name, release_id, use_id, baseline_model_json, candidate_model_json,
      status, metrics_json, items_json, error, created_at, created_by, completed_at
    ) VALUES (${marks(14)})
    ON CONFLICT (workspace_id, id) DO UPDATE SET
      status = excluded.status, metrics_json = excluded.metrics_json, items_json = excluded.items_json,
      error = excluded.error, completed_at = excluded.completed_at`);
  const getEvaluation = sql("SELECT * FROM models_learning_evaluations WHERE workspace_id = ? AND id = ?");
  const listAllEvaluations = sql("SELECT * FROM models_learning_evaluations WHERE workspace_id = ? ORDER BY created_at DESC, id ASC");
  const listUseEvaluations = sql("SELECT * FROM models_learning_evaluations WHERE workspace_id = ? AND use_id = ? ORDER BY created_at DESC, id ASC");

  const putRollout = sql(`INSERT INTO models_learning_rollouts (
      workspace_id, id, use_id, department_id, baseline_model_json, candidate_model_json, evaluation_id,
      percentage, status, version, created_at, created_by, updated_at, updated_by, rolled_back_at, rolled_back_by
    ) VALUES (${marks(16)})
    ON CONFLICT (workspace_id, id) DO UPDATE SET
      percentage = excluded.percentage, status = excluded.status, version = excluded.version,
      updated_at = excluded.updated_at, updated_by = excluded.updated_by,
      rolled_back_at = excluded.rolled_back_at, rolled_back_by = excluded.rolled_back_by`);
  const getRollout = sql("SELECT * FROM models_learning_rollouts WHERE workspace_id = ? AND id = ?");

  return repositoryOf<LearningRepository>(database, {
    listPolicies: (workspace) => (listPolicies.all(workspace) as LearningPolicyRow[]).map(learningPolicyFromRow),
    getPolicy: (workspace, scopeType, scopeId, app) => {
      const row = getPolicy.get(workspace, scopeType, scopeId, app) as LearningPolicyRow | undefined;
      return row ? learningPolicyFromRow(row) : undefined;
    },
    putPolicy: (policy) => { putPolicy.run(...learningPolicyValues(policy)); },

    getOptOut: (workspace, userId) => {
      const row = getOptOut.get(workspace, userId) as LearningOptOutRow | undefined;
      return row ? learningOptOutFromRow(row) : undefined;
    },
    listOptOuts: (workspace) => (listOptOuts.all(workspace) as LearningOptOutRow[]).map(learningOptOutFromRow),
    putOptOut: (optOut) => { putOptOut.run(...learningOptOutValues(optOut)); },

    addCapture: (capture) => { addCapture.run(...learningCaptureValues(capture)); },
    getCapture: (workspace, id) => {
      const row = getCapture.get(workspace, id) as LearningCaptureRow | undefined;
      return row ? learningCaptureFromRow(row) : undefined;
    },
    listCaptures: (workspace, filter = {}) => {
      const where = ["workspace_id = ?"];
      const values: unknown[] = [workspace];
      if (filter.app) { where.push("app = ?"); values.push(filter.app); }
      if (filter.departmentId) { where.push("department_id = ?"); values.push(filter.departmentId); }
      if (filter.userId) { where.push("user_id = ?"); values.push(filter.userId); }
      if (filter.captureMode) { where.push("capture_mode = ?"); values.push(filter.captureMode); }
      if (filter.outcome) { where.push("outcome = ?"); values.push(filter.outcome); }
      if (filter.provider) { where.push("provider = ?"); values.push(filter.provider); }
      if (filter.from !== undefined) { where.push("created_at >= ?"); values.push(filter.from); }
      if (filter.to !== undefined) { where.push("created_at <= ?"); values.push(filter.to); }
      const limit = filter.limit ?? 500;
      return (database.prepare(`SELECT * FROM models_learning_captures WHERE ${where.join(" AND ")} ORDER BY created_at DESC, id ASC LIMIT ?`).all(...values, limit) as LearningCaptureRow[]).map(learningCaptureFromRow);
    },
    markSourceDeleted: (workspace, resourceType, resourceId) => Number(markSourceDeleted.run(workspace, resourceType, resourceId).changes),
    deleteCapture: (workspace, id) => Number(deleteCapture.run(workspace, id).changes) > 0,
    deleteCapturesByUser: (workspace, userId) => Number(deleteCapturesByUser.run(workspace, userId).changes),
    hasCaptureForSource: (workspace, userId, sourceResourceId) => Boolean(hasCaptureForSource.get(workspace, userId, sourceResourceId)),

    listDatasets: (workspace) => (listDatasets.all(workspace) as LearningDatasetRow[]).map(learningDatasetFromRow),
    getDataset: (workspace, id) => {
      const row = getDataset.get(workspace, id) as LearningDatasetRow | undefined;
      return row ? learningDatasetFromRow(row) : undefined;
    },
    putDataset: (dataset) => { putDataset.run(...learningDatasetValues(dataset)); },
    deleteDataset: (workspace, id) => Number(deleteDataset.run(workspace, id).changes) > 0,

    listReleases: (workspace, datasetId) => ((datasetId ? listDatasetReleases.all(workspace, datasetId) : listAllReleases.all(workspace)) as LearningReleaseRow[]).map(learningReleaseFromRow),
    getRelease: (workspace, id) => {
      const row = getRelease.get(workspace, id) as LearningReleaseRow | undefined;
      return row ? learningReleaseFromRow(row) : undefined;
    },
    nextReleaseNumber: (workspace, datasetId) => Number((nextReleaseNumber.get(workspace, datasetId) as { max_num: number }).max_num) + 1,
    putRelease: (release) => { putRelease.run(...learningReleaseValues(release)); },

    putSample: (sample) => { putSample.run(...learningSampleValues(sample)); },
    getSample: (workspace, releaseId, sampleId) => {
      const row = getSample.get(workspace, releaseId, sampleId) as LearningSampleRow | undefined;
      return row ? learningSampleFromRow(row) : undefined;
    },
    listSamples: (workspace, releaseId, filter = {}) => {
      const where = ["workspace_id = ?", "release_id = ?"];
      const values: unknown[] = [workspace, releaseId];
      if (filter.reviewStatus) { where.push("review_status = ?"); values.push(filter.reviewStatus); }
      if (filter.sampleKind) { where.push("sample_kind = ?"); values.push(filter.sampleKind); }
      const limit = filter.limit ?? 500;
      return (database.prepare(`SELECT * FROM models_learning_release_samples WHERE ${where.join(" AND ")} ORDER BY created_at ASC, id ASC LIMIT ?`).all(...values, limit) as LearningSampleRow[]).map(learningSampleFromRow);
    },
    deleteSamplesByCapture: (workspace, captureId) => Number(deleteSamplesByCapture.run(workspace, captureId).changes),
    deleteSamplesByCaptures: (workspace, captureIds) => {
      if (!captureIds.length) return 0;
      const unique = [...new Set(captureIds)];
      return Number(database.prepare(
        `DELETE FROM models_learning_release_samples WHERE workspace_id = ? AND capture_id IN (${marks(unique.length)})`,
      ).run(workspace, ...unique).changes);
    },
    deleteSamplesByUser: (workspace, userId) => Number(deleteSamplesByUser.run(workspace, workspace, userId).changes),

    putContributor: (contributor) => { putContributor.run(...learningContributorValues(contributor)); },
    listContributors: (workspace, releaseId) => (listContributors.all(workspace, releaseId) as LearningContributorRow[]).map(learningContributorFromRow),
    releasesForUser: (workspace, userId) => (releasesForUser.all(workspace, userId) as (LearningReleaseRow & { sample_count: number })[]).map((row) => ({
      release: learningReleaseFromRow(row), sampleCount: Number(row.sample_count),
    })),

    putExport: (job) => { putExport.run(...learningExportValues(job)); },
    getExport: (workspace, id) => {
      const row = getExport.get(workspace, id) as LearningExportRow | undefined;
      return row ? learningExportFromRow(row) : undefined;
    },
    listExports: (workspace, releaseId) => ((releaseId ? listReleaseExports.all(workspace, releaseId) : listAllExports.all(workspace)) as LearningExportRow[]).map(learningExportFromRow),

    addErasure: (record) => { addErasure.run(...learningErasureValues(record)); },
    listErasures: (workspace, userId) => ((userId ? listUserErasures.all(workspace, userId) : listAllErasures.all(workspace)) as LearningErasureRow[]).map(learningErasureFromRow),
    isUserErased: (workspace, userId) => Boolean(isUserErased.get(workspace, userId)),
    erasedUserIds: (workspace) => (erasedUserIds.all(workspace) as { user_id: string }[]).map((r) => r.user_id),

    putEvaluation: (evaluation) => { putEvaluation.run(...learningEvaluationValues(evaluation)); },
    getEvaluation: (workspace, id) => {
      const row = getEvaluation.get(workspace, id) as LearningEvaluationRow | undefined;
      return row ? learningEvaluationFromRow(row) : undefined;
    },
    listEvaluations: (workspace, useId) => ((useId ? listUseEvaluations.all(workspace, useId) : listAllEvaluations.all(workspace)) as LearningEvaluationRow[]).map(learningEvaluationFromRow),

    putRollout: (rollout) => { putRollout.run(...learningRolloutValues(rollout)); },
    getRollout: (workspace, id) => {
      const row = getRollout.get(workspace, id) as LearningRolloutRow | undefined;
      return row ? learningRolloutFromRow(row) : undefined;
    },
    listRollouts: (workspace, filter = {}) => {
      const where = ["workspace_id = ?"];
      const values: unknown[] = [workspace];
      if (filter.useId) { where.push("use_id = ?"); values.push(filter.useId); }
      if (filter.status) { where.push("status = ?"); values.push(filter.status); }
      return (database.prepare(`SELECT * FROM models_learning_rollouts WHERE ${where.join(" AND ")} ORDER BY updated_at DESC, id ASC`).all(...values) as LearningRolloutRow[]).map(learningRolloutFromRow);
    },
  });
}
