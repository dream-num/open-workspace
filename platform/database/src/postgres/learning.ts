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
import { repositoryOf, type PostgresDatabase } from "./database.ts";

const ph = (n: number) => Array.from({ length: n }, (_, i) => `$${i + 1}`).join(", ");

export function postgresLearning(database: PostgresDatabase): LearningRepository {
  return repositoryOf<LearningRepository>(database, {
    listPolicies: async (on, workspace) =>
      (await on.query<LearningPolicyRow>('SELECT * FROM models_learning_policies WHERE workspace_id = $1 ORDER BY scope_type COLLATE "C", scope_id COLLATE "C", app COLLATE "C"', [workspace])).rows.map(learningPolicyFromRow),
    getPolicy: async (on, workspace, scopeType, scopeId, app) => {
      const row = (await on.query<LearningPolicyRow>("SELECT * FROM models_learning_policies WHERE workspace_id = $1 AND scope_type = $2 AND scope_id = $3 AND app = $4", [workspace, scopeType, scopeId, app])).rows[0];
      return row ? learningPolicyFromRow(row) : undefined;
    },
    putPolicy: async (on, policy) => {
      await on.query(`INSERT INTO models_learning_policies (workspace_id, scope_type, scope_id, app, structure_capture, content_capture, employee_notice, version, updated_at, updated_by)
        VALUES (${ph(10)})
        ON CONFLICT (workspace_id, scope_type, scope_id, app) DO UPDATE SET
          structure_capture = excluded.structure_capture, content_capture = excluded.content_capture,
          employee_notice = excluded.employee_notice, version = excluded.version,
          updated_at = excluded.updated_at, updated_by = excluded.updated_by`, learningPolicyValues(policy));
    },

    getOptOut: async (on, workspace, userId) => {
      const row = (await on.query<LearningOptOutRow>("SELECT * FROM models_learning_opt_outs WHERE workspace_id = $1 AND user_id = $2", [workspace, userId])).rows[0];
      return row ? learningOptOutFromRow(row) : undefined;
    },
    listOptOuts: async (on, workspace) =>
      (await on.query<LearningOptOutRow>('SELECT * FROM models_learning_opt_outs WHERE workspace_id = $1 ORDER BY user_id COLLATE "C"', [workspace])).rows.map(learningOptOutFromRow),
    putOptOut: async (on, optOut) => {
      await on.query(`INSERT INTO models_learning_opt_outs (workspace_id, user_id, structure_opt_out, content_opt_out, reason, updated_at)
        VALUES (${ph(6)})
        ON CONFLICT (workspace_id, user_id) DO UPDATE SET
          structure_opt_out = excluded.structure_opt_out, content_opt_out = excluded.content_opt_out,
          reason = excluded.reason, updated_at = excluded.updated_at`, learningOptOutValues(optOut));
    },

    addCapture: async (on, capture) => {
      await on.query(`INSERT INTO models_learning_captures (
          workspace_id, id, kind, app, department_id, user_id, capture_mode, outcome, model_id, provider,
          capability_ids_json, object_types_json, approvals_json, timings_json, audience,
          source_resource_type, source_resource_id, sensitivity_labels_json, deleted_since_capture, content_json, created_at
        ) VALUES (${ph(21)})`, learningCaptureValues(capture));
    },
    getCapture: async (on, workspace, id) => {
      const row = (await on.query<LearningCaptureRow>("SELECT * FROM models_learning_captures WHERE workspace_id = $1 AND id = $2", [workspace, id])).rows[0];
      return row ? learningCaptureFromRow(row) : undefined;
    },
    listCaptures: async (on, workspace, filter = {}) => {
      const where = ["workspace_id = $1"];
      const values: unknown[] = [workspace];
      const push = (col: string, val: unknown, op = "=") => { values.push(val); where.push(`${col} ${op} $${values.length}`); };
      if (filter.app) push("app", filter.app);
      if (filter.departmentId) push("department_id", filter.departmentId);
      if (filter.userId) push("user_id", filter.userId);
      if (filter.captureMode) push("capture_mode", filter.captureMode);
      if (filter.outcome) push("outcome", filter.outcome);
      if (filter.provider) push("provider", filter.provider);
      if (filter.from !== undefined) push("created_at", filter.from, ">=");
      if (filter.to !== undefined) push("created_at", filter.to, "<=");
      values.push(filter.limit ?? 500);
      return (await on.query<LearningCaptureRow>(`SELECT * FROM models_learning_captures WHERE ${where.join(" AND ")} ORDER BY created_at DESC, id COLLATE "C" ASC LIMIT $${values.length}`, values)).rows.map(learningCaptureFromRow);
    },
    markSourceDeleted: async (on, workspace, resourceType, resourceId) => {
      const res = await on.query("UPDATE models_learning_captures SET deleted_since_capture = 1 WHERE workspace_id = $1 AND source_resource_type = $2 AND source_resource_id = $3 AND deleted_since_capture = 0", [workspace, resourceType, resourceId]);
      return res.rowCount ?? 0;
    },
    deleteCapture: async (on, workspace, id) => {
      const res = await on.query("DELETE FROM models_learning_captures WHERE workspace_id = $1 AND id = $2", [workspace, id]);
      return (res.rowCount ?? 0) > 0;
    },
    deleteCapturesByUser: async (on, workspace, userId) => {
      const res = await on.query("DELETE FROM models_learning_captures WHERE workspace_id = $1 AND user_id = $2", [workspace, userId]);
      return res.rowCount ?? 0;
    },
    hasCaptureForSource: async (on, workspace, userId, sourceResourceId) => {
      const res = await on.query(
        "SELECT 1 FROM models_learning_captures WHERE workspace_id = $1 AND user_id = $2 AND source_resource_id = $3 LIMIT 1",
        [workspace, userId, sourceResourceId],
      );
      return (res.rowCount ?? 0) > 0;
    },

    listDatasets: async (on, workspace) =>
      (await on.query<LearningDatasetRow>('SELECT * FROM models_learning_datasets WHERE workspace_id = $1 ORDER BY updated_at DESC, id COLLATE "C" ASC', [workspace])).rows.map(learningDatasetFromRow),
    getDataset: async (on, workspace, id) => {
      const row = (await on.query<LearningDatasetRow>("SELECT * FROM models_learning_datasets WHERE workspace_id = $1 AND id = $2", [workspace, id])).rows[0];
      return row ? learningDatasetFromRow(row) : undefined;
    },
    putDataset: async (on, dataset) => {
      await on.query(`INSERT INTO models_learning_datasets (
          workspace_id, id, name, description, kinds_json, apps_json, departments_json, period_start, period_end,
          excluded_providers_json, deidentification_rules_json, ontology_version, version, created_at, created_by, updated_at, updated_by
        ) VALUES (${ph(17)})
        ON CONFLICT (workspace_id, id) DO UPDATE SET
          name = excluded.name, description = excluded.description, kinds_json = excluded.kinds_json,
          apps_json = excluded.apps_json, departments_json = excluded.departments_json,
          period_start = excluded.period_start, period_end = excluded.period_end,
          excluded_providers_json = excluded.excluded_providers_json,
          deidentification_rules_json = excluded.deidentification_rules_json,
          ontology_version = excluded.ontology_version, version = excluded.version,
          updated_at = excluded.updated_at, updated_by = excluded.updated_by`, learningDatasetValues(dataset));
    },
    deleteDataset: async (on, workspace, id) => {
      const res = await on.query("DELETE FROM models_learning_datasets WHERE workspace_id = $1 AND id = $2", [workspace, id]);
      return (res.rowCount ?? 0) > 0;
    },

    listReleases: async (on, workspace, datasetId) => (datasetId
      ? await on.query<LearningReleaseRow>('SELECT * FROM models_learning_releases WHERE workspace_id = $1 AND dataset_id = $2 ORDER BY created_at DESC, release_number DESC, id COLLATE "C" ASC', [workspace, datasetId])
      : await on.query<LearningReleaseRow>('SELECT * FROM models_learning_releases WHERE workspace_id = $1 ORDER BY created_at DESC, release_number DESC, id COLLATE "C" ASC', [workspace])
    ).rows.map(learningReleaseFromRow),
    getRelease: async (on, workspace, id) => {
      const row = (await on.query<LearningReleaseRow>("SELECT * FROM models_learning_releases WHERE workspace_id = $1 AND id = $2", [workspace, id])).rows[0];
      return row ? learningReleaseFromRow(row) : undefined;
    },
    nextReleaseNumber: async (on, workspace, datasetId) => {
      const row = (await on.query<{ max_num: string | number }>("SELECT COALESCE(MAX(release_number), 0) AS max_num FROM models_learning_releases WHERE workspace_id = $1 AND dataset_id = $2", [workspace, datasetId])).rows[0];
      return Number(row?.max_num ?? 0) + 1;
    },
    putRelease: async (on, release) => {
      await on.query(`INSERT INTO models_learning_releases (
          workspace_id, id, dataset_id, release_number, status, definition_snapshot_json, period_start, period_end,
          ontology_version, deidentification_rules_json, consent_state_json, stats_json, reviewers_json,
          created_at, created_by, approved_at, exported_at
        ) VALUES (${ph(17)})
        ON CONFLICT (workspace_id, id) DO UPDATE SET
          status = excluded.status, stats_json = excluded.stats_json, reviewers_json = excluded.reviewers_json,
          approved_at = excluded.approved_at, exported_at = excluded.exported_at`, learningReleaseValues(release));
    },

    putSample: async (on, sample) => {
      await on.query(`INSERT INTO models_learning_release_samples (
          workspace_id, release_id, id, sample_kind, capture_id, source_app, source_department_id, capture_mode,
          payload_json, placeholders_json, review_status, reviewed_by, reviewed_at, review_note, created_at
        ) VALUES (${ph(15)})
        ON CONFLICT (workspace_id, release_id, id) DO UPDATE SET
          review_status = excluded.review_status, reviewed_by = excluded.reviewed_by,
          reviewed_at = excluded.reviewed_at, review_note = excluded.review_note`, learningSampleValues(sample));
    },
    getSample: async (on, workspace, releaseId, sampleId) => {
      const row = (await on.query<LearningSampleRow>("SELECT * FROM models_learning_release_samples WHERE workspace_id = $1 AND release_id = $2 AND id = $3", [workspace, releaseId, sampleId])).rows[0];
      return row ? learningSampleFromRow(row) : undefined;
    },
    listSamples: async (on, workspace, releaseId, filter = {}) => {
      const where = ["workspace_id = $1", "release_id = $2"];
      const values: unknown[] = [workspace, releaseId];
      if (filter.reviewStatus) { values.push(filter.reviewStatus); where.push(`review_status = $${values.length}`); }
      if (filter.sampleKind) { values.push(filter.sampleKind); where.push(`sample_kind = $${values.length}`); }
      values.push(filter.limit ?? 500);
      return (await on.query<LearningSampleRow>(`SELECT * FROM models_learning_release_samples WHERE ${where.join(" AND ")} ORDER BY created_at ASC, id COLLATE "C" ASC LIMIT $${values.length}`, values)).rows.map(learningSampleFromRow);
    },
    deleteSamplesByCapture: async (on, workspace, captureId) => {
      const res = await on.query(
        "DELETE FROM models_learning_release_samples WHERE workspace_id = $1 AND capture_id = $2",
        [workspace, captureId],
      );
      return res.rowCount ?? 0;
    },
    deleteSamplesByCaptures: async (on, workspace, captureIds) => {
      if (!captureIds.length) return 0;
      const unique = [...new Set(captureIds)];
      const res = await on.query(
        "DELETE FROM models_learning_release_samples WHERE workspace_id = $1 AND capture_id = ANY($2::text[])",
        [workspace, unique],
      );
      return res.rowCount ?? 0;
    },
    deleteSamplesByUser: async (on, workspace, userId) => {
      const res = await on.query(
        "DELETE FROM models_learning_release_samples WHERE workspace_id = $1 AND capture_id IN (SELECT id FROM models_learning_captures WHERE workspace_id = $1 AND user_id = $2)",
        [workspace, userId],
      );
      return res.rowCount ?? 0;
    },

    putContributor: async (on, contributor) => {
      await on.query(`INSERT INTO models_learning_release_contributors (workspace_id, release_id, user_id, sample_count)
        VALUES ($1, $2, $3, $4)
        ON CONFLICT (workspace_id, release_id, user_id) DO UPDATE SET sample_count = excluded.sample_count`, learningContributorValues(contributor));
    },
    listContributors: async (on, workspace, releaseId) =>
      (await on.query<LearningContributorRow>('SELECT * FROM models_learning_release_contributors WHERE workspace_id = $1 AND release_id = $2 ORDER BY user_id COLLATE "C"', [workspace, releaseId])).rows.map(learningContributorFromRow),
    releasesForUser: async (on, workspace, userId) =>
      (await on.query<LearningReleaseRow & { sample_count: number | string }>(`SELECT r.*, c.sample_count
        FROM models_learning_release_contributors c
        JOIN models_learning_releases r ON r.workspace_id = c.workspace_id AND r.id = c.release_id
        WHERE c.workspace_id = $1 AND c.user_id = $2
        ORDER BY r.created_at DESC, r.id COLLATE "C" ASC`, [workspace, userId])).rows.map((row) => ({
          release: learningReleaseFromRow(row), sampleCount: Number(row.sample_count),
        })),

    putExport: async (on, job) => {
      await on.query(`INSERT INTO models_learning_exports (
          workspace_id, id, release_id, target, format, target_config_json, status, task_id,
          archive_key, archive_size, archive_sha256, checksums_json, delivery_location, error,
          created_at, created_by, completed_at
        ) VALUES (${ph(17)})
        ON CONFLICT (workspace_id, id) DO UPDATE SET
          status = excluded.status, task_id = excluded.task_id, archive_key = excluded.archive_key,
          archive_size = excluded.archive_size, archive_sha256 = excluded.archive_sha256,
          checksums_json = excluded.checksums_json, delivery_location = excluded.delivery_location,
          error = excluded.error, completed_at = excluded.completed_at`, learningExportValues(job));
    },
    getExport: async (on, workspace, id) => {
      const row = (await on.query<LearningExportRow>("SELECT * FROM models_learning_exports WHERE workspace_id = $1 AND id = $2", [workspace, id])).rows[0];
      return row ? learningExportFromRow(row) : undefined;
    },
    listExports: async (on, workspace, releaseId) => (releaseId
      ? await on.query<LearningExportRow>('SELECT * FROM models_learning_exports WHERE workspace_id = $1 AND release_id = $2 ORDER BY created_at DESC, id COLLATE "C" ASC', [workspace, releaseId])
      : await on.query<LearningExportRow>('SELECT * FROM models_learning_exports WHERE workspace_id = $1 ORDER BY created_at DESC, id COLLATE "C" ASC', [workspace])
    ).rows.map(learningExportFromRow),

    addErasure: async (on, record) => {
      await on.query(`INSERT INTO models_learning_erasures (
          workspace_id, id, user_id, requested_by, reason, affected_releases_json, exported_releases_json,
          admin_notice, captures_purged, created_at
        ) VALUES (${ph(10)})`, learningErasureValues(record));
    },
    listErasures: async (on, workspace, userId) => (userId
      ? await on.query<LearningErasureRow>('SELECT * FROM models_learning_erasures WHERE workspace_id = $1 AND user_id = $2 ORDER BY created_at DESC, id COLLATE "C" ASC', [workspace, userId])
      : await on.query<LearningErasureRow>('SELECT * FROM models_learning_erasures WHERE workspace_id = $1 ORDER BY created_at DESC, id COLLATE "C" ASC', [workspace])
    ).rows.map(learningErasureFromRow),
    isUserErased: async (on, workspace, userId) =>
      (await on.query("SELECT 1 FROM models_learning_erasures WHERE workspace_id = $1 AND user_id = $2 LIMIT 1", [workspace, userId])).rows.length > 0,
    erasedUserIds: async (on, workspace) =>
      (await on.query<{ user_id: string }>('SELECT user_id FROM (SELECT DISTINCT user_id FROM models_learning_erasures WHERE workspace_id = $1) AS distinct_users ORDER BY user_id COLLATE "C" ASC', [workspace])).rows.map((r) => r.user_id),

    putEvaluation: async (on, evaluation) => {
      await on.query(`INSERT INTO models_learning_evaluations (
          workspace_id, id, name, release_id, use_id, baseline_model_json, candidate_model_json,
          status, metrics_json, items_json, error, created_at, created_by, completed_at
        ) VALUES (${ph(14)})
        ON CONFLICT (workspace_id, id) DO UPDATE SET
          status = excluded.status, metrics_json = excluded.metrics_json, items_json = excluded.items_json,
          error = excluded.error, completed_at = excluded.completed_at`, learningEvaluationValues(evaluation));
    },
    getEvaluation: async (on, workspace, id) => {
      const row = (await on.query<LearningEvaluationRow>("SELECT * FROM models_learning_evaluations WHERE workspace_id = $1 AND id = $2", [workspace, id])).rows[0];
      return row ? learningEvaluationFromRow(row) : undefined;
    },
    listEvaluations: async (on, workspace, useId) => (useId
      ? await on.query<LearningEvaluationRow>('SELECT * FROM models_learning_evaluations WHERE workspace_id = $1 AND use_id = $2 ORDER BY created_at DESC, id COLLATE "C" ASC', [workspace, useId])
      : await on.query<LearningEvaluationRow>('SELECT * FROM models_learning_evaluations WHERE workspace_id = $1 ORDER BY created_at DESC, id COLLATE "C" ASC', [workspace])
    ).rows.map(learningEvaluationFromRow),

    putRollout: async (on, rollout) => {
      await on.query(`INSERT INTO models_learning_rollouts (
          workspace_id, id, use_id, department_id, baseline_model_json, candidate_model_json, evaluation_id,
          percentage, status, version, created_at, created_by, updated_at, updated_by, rolled_back_at, rolled_back_by
        ) VALUES (${ph(16)})
        ON CONFLICT (workspace_id, id) DO UPDATE SET
          percentage = excluded.percentage, status = excluded.status, version = excluded.version,
          updated_at = excluded.updated_at, updated_by = excluded.updated_by,
          rolled_back_at = excluded.rolled_back_at, rolled_back_by = excluded.rolled_back_by`, learningRolloutValues(rollout));
    },
    getRollout: async (on, workspace, id) => {
      const row = (await on.query<LearningRolloutRow>("SELECT * FROM models_learning_rollouts WHERE workspace_id = $1 AND id = $2", [workspace, id])).rows[0];
      return row ? learningRolloutFromRow(row) : undefined;
    },
    listRollouts: async (on, workspace, filter = {}) => {
      const where = ["workspace_id = $1"];
      const values: unknown[] = [workspace];
      if (filter.useId) { values.push(filter.useId); where.push(`use_id = $${values.length}`); }
      if (filter.status) { values.push(filter.status); where.push(`status = $${values.length}`); }
      return (await on.query<LearningRolloutRow>(`SELECT * FROM models_learning_rollouts WHERE ${where.join(" AND ")} ORDER BY updated_at DESC, id COLLATE "C" ASC`, values)).rows.map(learningRolloutFromRow);
    },
  });
}
