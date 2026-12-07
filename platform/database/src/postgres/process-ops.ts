import type { ProcessOpsRepository } from "@open-workspace/models-server/process-ops-repository";
import {
  aiReleaseFromRow, aiReleaseValues,
  callTraceFromRow, callTraceValues,
  learningConsentAckFromRow, learningConsentAckValues,
  learningProposalFromRow, learningProposalValues,
  modelTaskFromRow, modelTaskValues,
  processCatalogFromRow, processCatalogValues,
  processInstanceFromRow, processInstanceValues,
  releaseReplayFromRow, releaseReplayValues,
  releaseRolloutFromRow, releaseRolloutValues,
  trainedAssetFromRow, trainedAssetValues,
  type AiReleaseRow, type CallTraceRow, type LearningConsentAckRow, type LearningProposalRow,
  type ModelTaskRow, type ProcessCatalogRow, type ProcessInstanceRow, type ReleaseReplayRow,
  type ReleaseRolloutRow, type TrainedAssetRow,
} from "../schema/process-ops.ts";
import { repositoryOf, type PostgresDatabase } from "./database.ts";

const ph = (n: number) => Array.from({ length: n }, (_, i) => `$${i + 1}`).join(", ");

export function postgresProcessOps(database: PostgresDatabase): ProcessOpsRepository {
  return repositoryOf<ProcessOpsRepository>(database, {
    listAiReleases: async (on, workspace, status) => {
      if (status) {
        return (await on.query<AiReleaseRow>('SELECT * FROM models_ai_releases WHERE workspace_id = $1 AND status = $2 ORDER BY version_number DESC, id COLLATE "C" ASC', [workspace, status])).rows.map(aiReleaseFromRow);
      }
      return (await on.query<AiReleaseRow>('SELECT * FROM models_ai_releases WHERE workspace_id = $1 ORDER BY version_number DESC, id COLLATE "C" ASC', [workspace])).rows.map(aiReleaseFromRow);
    },
    getAiRelease: async (on, workspace, id) => {
      const row = (await on.query<AiReleaseRow>("SELECT * FROM models_ai_releases WHERE workspace_id = $1 AND id = $2", [workspace, id])).rows[0];
      return row ? aiReleaseFromRow(row) : undefined;
    },
    getActiveAiRelease: async (on, workspace) => {
      const row = (await on.query<AiReleaseRow>("SELECT * FROM models_ai_releases WHERE workspace_id = $1 AND status = 'active' ORDER BY version_number DESC LIMIT 1", [workspace])).rows[0];
      return row ? aiReleaseFromRow(row) : undefined;
    },
    nextAiReleaseVersion: async (on, workspace) => {
      const row = (await on.query<{ max_ver: number | string }>("SELECT COALESCE(MAX(version_number), 0) AS max_ver FROM models_ai_releases WHERE workspace_id = $1", [workspace])).rows[0];
      return Number(row?.max_ver ?? 0) + 1;
    },
    putAiRelease: async (on, release) => {
      await on.query(`INSERT INTO models_ai_releases (
          workspace_id, id, version_number, name, description, status, config_json, parent_release_id,
          created_by, created_at, promoted_at, rolled_back_at
        ) VALUES (${ph(12)})
        ON CONFLICT (workspace_id, id) DO UPDATE SET
          name = excluded.name, description = excluded.description, status = excluded.status,
          config_json = excluded.config_json, promoted_at = excluded.promoted_at, rolled_back_at = excluded.rolled_back_at`, aiReleaseValues(release));
    },

    listReplays: async (on, workspace, releaseId) => {
      if (releaseId) {
        return (await on.query<ReleaseReplayRow>('SELECT * FROM models_release_replays WHERE workspace_id = $1 AND release_id = $2 ORDER BY ran_at DESC, id COLLATE "C" ASC', [workspace, releaseId])).rows.map(releaseReplayFromRow);
      }
      return (await on.query<ReleaseReplayRow>('SELECT * FROM models_release_replays WHERE workspace_id = $1 ORDER BY ran_at DESC, id COLLATE "C" ASC', [workspace])).rows.map(releaseReplayFromRow);
    },
    getReplay: async (on, workspace, id) => {
      const row = (await on.query<ReleaseReplayRow>("SELECT * FROM models_release_replays WHERE workspace_id = $1 AND id = $2", [workspace, id])).rows[0];
      return row ? releaseReplayFromRow(row) : undefined;
    },
    putReplay: async (on, replay) => {
      await on.query(`INSERT INTO models_release_replays (
          workspace_id, id, release_id, baseline_release_id, status, budget_estimate_usd, actual_cost_usd,
          case_count, tolerance_json, scores_json, failing_cases_json, passed, ran_by, ran_at
        ) VALUES (${ph(14)})
        ON CONFLICT (workspace_id, id) DO UPDATE SET
          status = excluded.status, actual_cost_usd = excluded.actual_cost_usd, case_count = excluded.case_count,
          scores_json = excluded.scores_json, failing_cases_json = excluded.failing_cases_json, passed = excluded.passed`, releaseReplayValues(replay));
    },

    listReleaseRollouts: async (on, workspace, filter = {}) => {
      const where = ["workspace_id = $1"];
      const values: unknown[] = [workspace];
      if (filter.releaseId) { values.push(filter.releaseId); where.push(`release_id = $${values.length}`); }
      if (filter.status) { values.push(filter.status); where.push(`status = $${values.length}`); }
      return (await on.query<ReleaseRolloutRow>(`SELECT * FROM models_release_rollouts WHERE ${where.join(" AND ")} ORDER BY started_at DESC, id COLLATE "C" ASC`, values)).rows.map(releaseRolloutFromRow);
    },
    listAllActiveReleaseRollouts: async (on) =>
      (await on.query<ReleaseRolloutRow>('SELECT * FROM models_release_rollouts WHERE status = \'active\' ORDER BY started_at DESC, id COLLATE "C" ASC')).rows.map(releaseRolloutFromRow),
    getReleaseRollout: async (on, workspace, id) => {
      const row = (await on.query<ReleaseRolloutRow>("SELECT * FROM models_release_rollouts WHERE workspace_id = $1 AND id = $2", [workspace, id])).rows[0];
      return row ? releaseRolloutFromRow(row) : undefined;
    },
    putReleaseRollout: async (on, rollout) => {
      await on.query(`INSERT INTO models_release_rollouts (
          workspace_id, id, release_id, mode, department_ids_json, ab_config_json, guardrails_json,
          status, breach_reason, started_by, started_at, ended_at
        ) VALUES (${ph(12)})
        ON CONFLICT (workspace_id, id) DO UPDATE SET
          department_ids_json = excluded.department_ids_json, ab_config_json = excluded.ab_config_json,
          guardrails_json = excluded.guardrails_json, status = excluded.status,
          breach_reason = excluded.breach_reason, ended_at = excluded.ended_at`, releaseRolloutValues(rollout));
    },

    addCallTrace: async (on, trace) => {
      await on.query(`INSERT INTO models_call_traces (
          workspace_id, id, use_id, task_id, process_id, step_name, correlation_id, release_id,
          connection_id, model_id, department_id, latency_ms, tokens_in, tokens_out, cost_usd,
          status, fallback_used, redacted_io_json, created_at
        ) VALUES (${ph(19)})`, callTraceValues(trace));
    },
    getCallTrace: async (on, workspace, id) => {
      const row = (await on.query<CallTraceRow>("SELECT * FROM models_call_traces WHERE workspace_id = $1 AND id = $2", [workspace, id])).rows[0];
      return row ? callTraceFromRow(row) : undefined;
    },
    listCallTraces: async (on, workspace, filter = {}) => {
      const where = ["workspace_id = $1"];
      const values: unknown[] = [workspace];
      const push = (col: string, val: unknown, op = "=") => { values.push(val); where.push(`${col} ${op} $${values.length}`); };
      if (filter.useId) push("use_id", filter.useId);
      if (filter.taskId) push("task_id", filter.taskId);
      if (filter.processId) push("process_id", filter.processId);
      if (filter.releaseId) push("release_id", filter.releaseId);
      if (filter.departmentId) push("department_id", filter.departmentId);
      if (filter.correlationId) push("correlation_id", filter.correlationId);
      if (filter.status) push("status", filter.status);
      if (filter.from !== undefined) push("created_at", filter.from, ">=");
      if (filter.to !== undefined) push("created_at", filter.to, "<=");
      values.push(filter.limit ?? 200);
      return (await on.query<CallTraceRow>(`SELECT * FROM models_call_traces WHERE ${where.join(" AND ")} ORDER BY created_at DESC, id COLLATE "C" ASC LIMIT $${values.length}`, values)).rows.map(callTraceFromRow);
    },
    purgeOldCallTraces: async (on, workspace, olderThan) => {
      const res = await on.query("DELETE FROM models_call_traces WHERE workspace_id = $1 AND created_at < $2", [workspace, olderThan]);
      return res.rowCount ?? 0;
    },

    listTasks: async (on, workspace, useId) => {
      if (useId) {
        return (await on.query<ModelTaskRow>('SELECT * FROM models_tasks WHERE workspace_id = $1 AND use_id = $2 ORDER BY name COLLATE "C" ASC, id COLLATE "C" ASC', [workspace, useId])).rows.map(modelTaskFromRow);
      }
      return (await on.query<ModelTaskRow>('SELECT * FROM models_tasks WHERE workspace_id = $1 ORDER BY name COLLATE "C" ASC, id COLLATE "C" ASC', [workspace])).rows.map(modelTaskFromRow);
    },
    getTask: async (on, workspace, id) => {
      const row = (await on.query<ModelTaskRow>("SELECT * FROM models_tasks WHERE workspace_id = $1 AND id = $2", [workspace, id])).rows[0];
      return row ? modelTaskFromRow(row) : undefined;
    },
    putTask: async (on, task) => {
      await on.query(`INSERT INTO models_tasks (
          workspace_id, id, use_id, name, description, input_schema_json, output_schema_json, metric_name,
          eval_release_id, owner_user_id, override_connection_id, override_model_id,
          fallback_connection_id, fallback_model_id, constraints_json, created_at, updated_at
        ) VALUES (${ph(17)})
        ON CONFLICT (workspace_id, id) DO UPDATE SET
          use_id = excluded.use_id, name = excluded.name, description = excluded.description,
          input_schema_json = excluded.input_schema_json, output_schema_json = excluded.output_schema_json,
          metric_name = excluded.metric_name, eval_release_id = excluded.eval_release_id,
          owner_user_id = excluded.owner_user_id, override_connection_id = excluded.override_connection_id,
          override_model_id = excluded.override_model_id, fallback_connection_id = excluded.fallback_connection_id,
          fallback_model_id = excluded.fallback_model_id, constraints_json = excluded.constraints_json,
          updated_at = excluded.updated_at`, modelTaskValues(task));
    },
    deleteTask: async (on, workspace, id) => {
      const res = await on.query("DELETE FROM models_tasks WHERE workspace_id = $1 AND id = $2", [workspace, id]);
      return (res.rowCount ?? 0) > 0;
    },

    listProcesses: async (on, workspace) =>
      (await on.query<ProcessCatalogRow>('SELECT * FROM models_process_catalog WHERE workspace_id = $1 ORDER BY name COLLATE "C" ASC, slug COLLATE "C" ASC', [workspace])).rows.map(processCatalogFromRow),
    getProcess: async (on, workspace, id) => {
      const row = (await on.query<ProcessCatalogRow>("SELECT * FROM models_process_catalog WHERE workspace_id = $1 AND id = $2", [workspace, id])).rows[0];
      return row ? processCatalogFromRow(row) : undefined;
    },
    getProcessBySlug: async (on, workspace, slug) => {
      const row = (await on.query<ProcessCatalogRow>("SELECT * FROM models_process_catalog WHERE workspace_id = $1 AND slug = $2", [workspace, slug])).rows[0];
      return row ? processCatalogFromRow(row) : undefined;
    },
    putProcess: async (on, process) => {
      await on.query(`INSERT INTO models_process_catalog (
          workspace_id, id, slug, name, source_kind, source_ref_id, slo_json, steps_json, metrics_cache_json, created_at, updated_at
        ) VALUES (${ph(11)})
        ON CONFLICT (workspace_id, id) DO UPDATE SET
          name = excluded.name, source_kind = excluded.source_kind, source_ref_id = excluded.source_ref_id,
          slo_json = excluded.slo_json, steps_json = excluded.steps_json,
          metrics_cache_json = excluded.metrics_cache_json, updated_at = excluded.updated_at`, processCatalogValues(process));
    },

    addProcessInstance: async (on, instance) => {
      await on.query(`INSERT INTO models_process_instances (
          workspace_id, id, correlation_id, process_id, department_id, participant_count,
          started_at, completed_at, due_at, rework_count, model_cost_usd, satisfaction_score, outcome, step_durations_json
        ) VALUES (${ph(14)})
        ON CONFLICT (workspace_id, id) DO UPDATE SET
          completed_at = excluded.completed_at, rework_count = excluded.rework_count,
          model_cost_usd = excluded.model_cost_usd, satisfaction_score = excluded.satisfaction_score,
          outcome = excluded.outcome, step_durations_json = excluded.step_durations_json`, processInstanceValues(instance));
    },
    listProcessInstances: async (on, workspace, filter = {}) => {
      const where = ["workspace_id = $1"];
      const values: unknown[] = [workspace];
      const push = (col: string, val: unknown, op = "=") => { values.push(val); where.push(`${col} ${op} $${values.length}`); };
      if (filter.processId) push("process_id", filter.processId);
      if (filter.departmentId) push("department_id", filter.departmentId);
      if (filter.from !== undefined) push("started_at", filter.from, ">=");
      if (filter.to !== undefined) push("started_at", filter.to, "<=");
      values.push(filter.limit ?? 1000);
      return (await on.query<ProcessInstanceRow>(`SELECT * FROM models_process_instances WHERE ${where.join(" AND ")} ORDER BY started_at DESC, id COLLATE "C" ASC LIMIT $${values.length}`, values)).rows.map(processInstanceFromRow);
    },

    listProposals: async (on, workspace, filter = {}) => {
      const where = ["workspace_id = $1"];
      const values: unknown[] = [workspace];
      const push = (col: string, val: unknown) => { values.push(val); where.push(`${col} = $${values.length}`); };
      if (filter.kind) push("kind", filter.kind);
      if (filter.targetScope) push("target_scope", filter.targetScope);
      if (filter.targetUserId) push("target_user_id", filter.targetUserId);
      if (filter.status) push("status", filter.status);
      values.push(filter.limit ?? 200);
      return (await on.query<LearningProposalRow>(`SELECT * FROM models_learning_proposals WHERE ${where.join(" AND ")} ORDER BY created_at DESC, id COLLATE "C" ASC LIMIT $${values.length}`, values)).rows.map(learningProposalFromRow);
    },
    getProposal: async (on, workspace, id) => {
      const row = (await on.query<LearningProposalRow>("SELECT * FROM models_learning_proposals WHERE workspace_id = $1 AND id = $2", [workspace, id])).rows[0];
      return row ? learningProposalFromRow(row) : undefined;
    },
    putProposal: async (on, proposal) => {
      await on.query(`INSERT INTO models_learning_proposals (
          workspace_id, id, kind, target_scope, target_user_id, pattern_key, title, description,
          draft_payload_json, evidence_count, status, decided_by, decided_at, created_at
        ) VALUES (${ph(14)})
        ON CONFLICT (workspace_id, id) DO UPDATE SET
          title = excluded.title, description = excluded.description, draft_payload_json = excluded.draft_payload_json,
          evidence_count = excluded.evidence_count, status = excluded.status,
          decided_by = excluded.decided_by, decided_at = excluded.decided_at`, learningProposalValues(proposal));
    },

    listConsentAcks: async (on, workspace) =>
      (await on.query<LearningConsentAckRow>('SELECT * FROM models_learning_consent_acks WHERE workspace_id = $1 ORDER BY department_id COLLATE "C" ASC', [workspace])).rows.map(learningConsentAckFromRow),
    getConsentAck: async (on, workspace, departmentId) => {
      const row = (await on.query<LearningConsentAckRow>("SELECT * FROM models_learning_consent_acks WHERE workspace_id = $1 AND department_id = $2", [workspace, departmentId])).rows[0];
      return row ? learningConsentAckFromRow(row) : undefined;
    },
    putConsentAck: async (on, ack) => {
      await on.query(`INSERT INTO models_learning_consent_acks (
          workspace_id, department_id, acknowledged_by, eu_works_council_confirmed, jp_appi_notice_confirmed, acknowledged_at
        ) VALUES (${ph(6)})
        ON CONFLICT (workspace_id, department_id) DO UPDATE SET
          acknowledged_by = excluded.acknowledged_by,
          eu_works_council_confirmed = excluded.eu_works_council_confirmed,
          jp_appi_notice_confirmed = excluded.jp_appi_notice_confirmed,
          acknowledged_at = excluded.acknowledged_at`, learningConsentAckValues(ack));
    },

    listTrainedAssets: async (on, workspace, status) => {
      if (status) {
        return (await on.query<TrainedAssetRow>('SELECT * FROM models_trained_assets WHERE workspace_id = $1 AND status = $2 ORDER BY created_at DESC, id COLLATE "C" ASC', [workspace, status])).rows.map(trainedAssetFromRow);
      }
      return (await on.query<TrainedAssetRow>('SELECT * FROM models_trained_assets WHERE workspace_id = $1 ORDER BY created_at DESC, id COLLATE "C" ASC', [workspace])).rows.map(trainedAssetFromRow);
    },
    getTrainedAsset: async (on, workspace, id) => {
      const row = (await on.query<TrainedAssetRow>("SELECT * FROM models_trained_assets WHERE workspace_id = $1 AND id = $2", [workspace, id])).rows[0];
      return row ? trainedAssetFromRow(row) : undefined;
    },
    putTrainedAsset: async (on, asset) => {
      await on.query(`INSERT INTO models_trained_assets (
          workspace_id, id, name, base_model, base_license, sensitivity_label_id, encrypted_ref,
          status, registered_by, evaluated_by, evaluated_at, evaluation_ref, promoted_by, retired_by, created_at
        ) VALUES (${ph(15)})
        ON CONFLICT (workspace_id, id) DO UPDATE SET
          name = excluded.name, sensitivity_label_id = excluded.sensitivity_label_id,
          status = excluded.status, evaluated_by = excluded.evaluated_by, evaluated_at = excluded.evaluated_at,
          evaluation_ref = excluded.evaluation_ref, promoted_by = excluded.promoted_by, retired_by = excluded.retired_by`, trainedAssetValues(asset));
    },
  });
}
