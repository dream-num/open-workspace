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
import { repositoryOf, type SqliteDatabase } from "./database.ts";

const marks = (n: number) => Array(n).fill("?").join(", ");

export function sqliteProcessOps(database: SqliteDatabase): ProcessOpsRepository {
  const sql = (text: string) => database.prepare(text);

  const listAiReleasesAll = sql("SELECT * FROM models_ai_releases WHERE workspace_id = ? ORDER BY version_number DESC, id ASC");
  const listAiReleasesStatus = sql("SELECT * FROM models_ai_releases WHERE workspace_id = ? AND status = ? ORDER BY version_number DESC, id ASC");
  const getAiRelease = sql("SELECT * FROM models_ai_releases WHERE workspace_id = ? AND id = ?");
  const getActiveAiRelease = sql("SELECT * FROM models_ai_releases WHERE workspace_id = ? AND status = 'active' ORDER BY version_number DESC LIMIT 1");
  const nextAiReleaseVersion = sql("SELECT COALESCE(MAX(version_number), 0) AS max_ver FROM models_ai_releases WHERE workspace_id = ?");
  const putAiRelease = sql(`INSERT INTO models_ai_releases (
      workspace_id, id, version_number, name, description, status, config_json, parent_release_id,
      created_by, created_at, promoted_at, rolled_back_at
    ) VALUES (${marks(12)})
    ON CONFLICT (workspace_id, id) DO UPDATE SET
      name = excluded.name, description = excluded.description, status = excluded.status,
      config_json = excluded.config_json, promoted_at = excluded.promoted_at, rolled_back_at = excluded.rolled_back_at`);

  const listReplaysAll = sql("SELECT * FROM models_release_replays WHERE workspace_id = ? ORDER BY ran_at DESC, id ASC");
  const listReplaysRel = sql("SELECT * FROM models_release_replays WHERE workspace_id = ? AND release_id = ? ORDER BY ran_at DESC, id ASC");
  const getReplay = sql("SELECT * FROM models_release_replays WHERE workspace_id = ? AND id = ?");
  const putReplay = sql(`INSERT INTO models_release_replays (
      workspace_id, id, release_id, baseline_release_id, status, budget_estimate_usd, actual_cost_usd,
      case_count, tolerance_json, scores_json, failing_cases_json, passed, ran_by, ran_at
    ) VALUES (${marks(14)})
    ON CONFLICT (workspace_id, id) DO UPDATE SET
      status = excluded.status, actual_cost_usd = excluded.actual_cost_usd, case_count = excluded.case_count,
      scores_json = excluded.scores_json, failing_cases_json = excluded.failing_cases_json, passed = excluded.passed`);

  const getReleaseRollout = sql("SELECT * FROM models_release_rollouts WHERE workspace_id = ? AND id = ?");
  const putReleaseRollout = sql(`INSERT INTO models_release_rollouts (
      workspace_id, id, release_id, mode, department_ids_json, ab_config_json, guardrails_json,
      status, breach_reason, started_by, started_at, ended_at
    ) VALUES (${marks(12)})
    ON CONFLICT (workspace_id, id) DO UPDATE SET
      department_ids_json = excluded.department_ids_json, ab_config_json = excluded.ab_config_json,
      guardrails_json = excluded.guardrails_json, status = excluded.status,
      breach_reason = excluded.breach_reason, ended_at = excluded.ended_at`);

  const addCallTrace = sql(`INSERT INTO models_call_traces (
      workspace_id, id, use_id, task_id, process_id, step_name, correlation_id, release_id,
      connection_id, model_id, department_id, latency_ms, tokens_in, tokens_out, cost_usd,
      status, fallback_used, redacted_io_json, created_at
    ) VALUES (${marks(19)})`);
  const getCallTrace = sql("SELECT * FROM models_call_traces WHERE workspace_id = ? AND id = ?");
  const purgeOldCallTraces = sql("DELETE FROM models_call_traces WHERE workspace_id = ? AND created_at < ?");

  const listTasksAll = sql("SELECT * FROM models_tasks WHERE workspace_id = ? ORDER BY name ASC, id ASC");
  const listTasksUse = sql("SELECT * FROM models_tasks WHERE workspace_id = ? AND use_id = ? ORDER BY name ASC, id ASC");
  const getTask = sql("SELECT * FROM models_tasks WHERE workspace_id = ? AND id = ?");
  const putTask = sql(`INSERT INTO models_tasks (
      workspace_id, id, use_id, name, description, input_schema_json, output_schema_json, metric_name,
      eval_release_id, owner_user_id, override_connection_id, override_model_id,
      fallback_connection_id, fallback_model_id, constraints_json, created_at, updated_at
    ) VALUES (${marks(17)})
    ON CONFLICT (workspace_id, id) DO UPDATE SET
      use_id = excluded.use_id, name = excluded.name, description = excluded.description,
      input_schema_json = excluded.input_schema_json, output_schema_json = excluded.output_schema_json,
      metric_name = excluded.metric_name, eval_release_id = excluded.eval_release_id,
      owner_user_id = excluded.owner_user_id, override_connection_id = excluded.override_connection_id,
      override_model_id = excluded.override_model_id, fallback_connection_id = excluded.fallback_connection_id,
      fallback_model_id = excluded.fallback_model_id, constraints_json = excluded.constraints_json,
      updated_at = excluded.updated_at`);
  const deleteTask = sql("DELETE FROM models_tasks WHERE workspace_id = ? AND id = ?");

  const listProcesses = sql("SELECT * FROM models_process_catalog WHERE workspace_id = ? ORDER BY name ASC, slug ASC");
  const getProcess = sql("SELECT * FROM models_process_catalog WHERE workspace_id = ? AND id = ?");
  const getProcessBySlug = sql("SELECT * FROM models_process_catalog WHERE workspace_id = ? AND slug = ?");
  const putProcess = sql(`INSERT INTO models_process_catalog (
      workspace_id, id, slug, name, source_kind, source_ref_id, slo_json, steps_json, metrics_cache_json, created_at, updated_at
    ) VALUES (${marks(11)})
    ON CONFLICT (workspace_id, id) DO UPDATE SET
      name = excluded.name, source_kind = excluded.source_kind, source_ref_id = excluded.source_ref_id,
      slo_json = excluded.slo_json, steps_json = excluded.steps_json,
      metrics_cache_json = excluded.metrics_cache_json, updated_at = excluded.updated_at`);

  const addProcessInstance = sql(`INSERT INTO models_process_instances (
      workspace_id, id, correlation_id, process_id, department_id, participant_count,
      started_at, completed_at, due_at, rework_count, model_cost_usd, satisfaction_score, outcome, step_durations_json
    ) VALUES (${marks(14)})
    ON CONFLICT (workspace_id, id) DO UPDATE SET
      completed_at = excluded.completed_at, rework_count = excluded.rework_count,
      model_cost_usd = excluded.model_cost_usd, satisfaction_score = excluded.satisfaction_score,
      outcome = excluded.outcome, step_durations_json = excluded.step_durations_json`);

  const getProposal = sql("SELECT * FROM models_learning_proposals WHERE workspace_id = ? AND id = ?");
  const putProposal = sql(`INSERT INTO models_learning_proposals (
      workspace_id, id, kind, target_scope, target_user_id, pattern_key, title, description,
      draft_payload_json, evidence_count, status, decided_by, decided_at, created_at
    ) VALUES (${marks(14)})
    ON CONFLICT (workspace_id, id) DO UPDATE SET
      title = excluded.title, description = excluded.description, draft_payload_json = excluded.draft_payload_json,
      evidence_count = excluded.evidence_count, status = excluded.status,
      decided_by = excluded.decided_by, decided_at = excluded.decided_at`);

  const listConsentAcks = sql("SELECT * FROM models_learning_consent_acks WHERE workspace_id = ? ORDER BY department_id ASC");
  const getConsentAck = sql("SELECT * FROM models_learning_consent_acks WHERE workspace_id = ? AND department_id = ?");
  const putConsentAck = sql(`INSERT INTO models_learning_consent_acks (
      workspace_id, department_id, acknowledged_by, eu_works_council_confirmed, jp_appi_notice_confirmed, acknowledged_at
    ) VALUES (${marks(6)})
    ON CONFLICT (workspace_id, department_id) DO UPDATE SET
      acknowledged_by = excluded.acknowledged_by,
      eu_works_council_confirmed = excluded.eu_works_council_confirmed,
      jp_appi_notice_confirmed = excluded.jp_appi_notice_confirmed,
      acknowledged_at = excluded.acknowledged_at`);

  const listAssetsAll = sql("SELECT * FROM models_trained_assets WHERE workspace_id = ? ORDER BY created_at DESC, id ASC");
  const listAssetsStatus = sql("SELECT * FROM models_trained_assets WHERE workspace_id = ? AND status = ? ORDER BY created_at DESC, id ASC");
  const getAsset = sql("SELECT * FROM models_trained_assets WHERE workspace_id = ? AND id = ?");
  const putAsset = sql(`INSERT INTO models_trained_assets (
      workspace_id, id, name, base_model, base_license, sensitivity_label_id, encrypted_ref,
      status, registered_by, evaluated_by, evaluated_at, evaluation_ref, promoted_by, retired_by, created_at
    ) VALUES (${marks(15)})
    ON CONFLICT (workspace_id, id) DO UPDATE SET
      name = excluded.name, sensitivity_label_id = excluded.sensitivity_label_id,
      status = excluded.status, evaluated_by = excluded.evaluated_by, evaluated_at = excluded.evaluated_at,
      evaluation_ref = excluded.evaluation_ref, promoted_by = excluded.promoted_by, retired_by = excluded.retired_by`);

  return repositoryOf<ProcessOpsRepository>(database, {
    listAiReleases: (workspace, status) =>
      ((status ? listAiReleasesStatus.all(workspace, status) : listAiReleasesAll.all(workspace)) as AiReleaseRow[]).map(aiReleaseFromRow),
    getAiRelease: (workspace, id) => {
      const row = getAiRelease.get(workspace, id) as AiReleaseRow | undefined;
      return row ? aiReleaseFromRow(row) : undefined;
    },
    getActiveAiRelease: (workspace) => {
      const row = getActiveAiRelease.get(workspace) as AiReleaseRow | undefined;
      return row ? aiReleaseFromRow(row) : undefined;
    },
    nextAiReleaseVersion: (workspace) => {
      const row = nextAiReleaseVersion.get(workspace) as { max_ver: number | string } | undefined;
      return Number(row?.max_ver ?? 0) + 1;
    },
    putAiRelease: (release) => { putAiRelease.run(...aiReleaseValues(release)); },

    listReplays: (workspace, releaseId) =>
      ((releaseId ? listReplaysRel.all(workspace, releaseId) : listReplaysAll.all(workspace)) as ReleaseReplayRow[]).map(releaseReplayFromRow),
    getReplay: (workspace, id) => {
      const row = getReplay.get(workspace, id) as ReleaseReplayRow | undefined;
      return row ? releaseReplayFromRow(row) : undefined;
    },
    putReplay: (replay) => { putReplay.run(...releaseReplayValues(replay)); },

    listReleaseRollouts: (workspace, filter = {}) => {
      const where = ["workspace_id = ?"];
      const values: unknown[] = [workspace];
      if (filter.releaseId) { where.push("release_id = ?"); values.push(filter.releaseId); }
      if (filter.status) { where.push("status = ?"); values.push(filter.status); }
      return (database.prepare(`SELECT * FROM models_release_rollouts WHERE ${where.join(" AND ")} ORDER BY started_at DESC, id ASC`).all(...values) as ReleaseRolloutRow[]).map(releaseRolloutFromRow);
    },
    listAllActiveReleaseRollouts: () =>
      (database.prepare("SELECT * FROM models_release_rollouts WHERE status = 'active' ORDER BY started_at DESC, id ASC").all() as ReleaseRolloutRow[]).map(releaseRolloutFromRow),
    getReleaseRollout: (workspace, id) => {
      const row = getReleaseRollout.get(workspace, id) as ReleaseRolloutRow | undefined;
      return row ? releaseRolloutFromRow(row) : undefined;
    },
    putReleaseRollout: (rollout) => { putReleaseRollout.run(...releaseRolloutValues(rollout)); },

    addCallTrace: (trace) => { addCallTrace.run(...callTraceValues(trace)); },
    getCallTrace: (workspace, id) => {
      const row = getCallTrace.get(workspace, id) as CallTraceRow | undefined;
      return row ? callTraceFromRow(row) : undefined;
    },
    listCallTraces: (workspace, filter = {}) => {
      const where = ["workspace_id = ?"];
      const values: unknown[] = [workspace];
      if (filter.useId) { where.push("use_id = ?"); values.push(filter.useId); }
      if (filter.taskId) { where.push("task_id = ?"); values.push(filter.taskId); }
      if (filter.processId) { where.push("process_id = ?"); values.push(filter.processId); }
      if (filter.releaseId) { where.push("release_id = ?"); values.push(filter.releaseId); }
      if (filter.departmentId) { where.push("department_id = ?"); values.push(filter.departmentId); }
      if (filter.correlationId) { where.push("correlation_id = ?"); values.push(filter.correlationId); }
      if (filter.status) { where.push("status = ?"); values.push(filter.status); }
      if (filter.from !== undefined) { where.push("created_at >= ?"); values.push(filter.from); }
      if (filter.to !== undefined) { where.push("created_at <= ?"); values.push(filter.to); }
      values.push(filter.limit ?? 200);
      return (database.prepare(`SELECT * FROM models_call_traces WHERE ${where.join(" AND ")} ORDER BY created_at DESC, id ASC LIMIT ?`).all(...values) as CallTraceRow[]).map(callTraceFromRow);
    },
    purgeOldCallTraces: (workspace, olderThan) => Number(purgeOldCallTraces.run(workspace, olderThan).changes ?? 0),

    listTasks: (workspace, useId) =>
      ((useId ? listTasksUse.all(workspace, useId) : listTasksAll.all(workspace)) as ModelTaskRow[]).map(modelTaskFromRow),
    getTask: (workspace, id) => {
      const row = getTask.get(workspace, id) as ModelTaskRow | undefined;
      return row ? modelTaskFromRow(row) : undefined;
    },
    putTask: (task) => { putTask.run(...modelTaskValues(task)); },
    deleteTask: (workspace, id) => Number(deleteTask.run(workspace, id).changes ?? 0) > 0,

    listProcesses: (workspace) => (listProcesses.all(workspace) as ProcessCatalogRow[]).map(processCatalogFromRow),
    getProcess: (workspace, id) => {
      const row = getProcess.get(workspace, id) as ProcessCatalogRow | undefined;
      return row ? processCatalogFromRow(row) : undefined;
    },
    getProcessBySlug: (workspace, slug) => {
      const row = getProcessBySlug.get(workspace, slug) as ProcessCatalogRow | undefined;
      return row ? processCatalogFromRow(row) : undefined;
    },
    putProcess: (process) => { putProcess.run(...processCatalogValues(process)); },

    addProcessInstance: (instance) => { addProcessInstance.run(...processInstanceValues(instance)); },
    listProcessInstances: (workspace, filter = {}) => {
      const where = ["workspace_id = ?"];
      const values: unknown[] = [workspace];
      if (filter.processId) { where.push("process_id = ?"); values.push(filter.processId); }
      if (filter.departmentId) { where.push("department_id = ?"); values.push(filter.departmentId); }
      if (filter.from !== undefined) { where.push("started_at >= ?"); values.push(filter.from); }
      if (filter.to !== undefined) { where.push("started_at <= ?"); values.push(filter.to); }
      values.push(filter.limit ?? 1000);
      return (database.prepare(`SELECT * FROM models_process_instances WHERE ${where.join(" AND ")} ORDER BY started_at DESC, id ASC LIMIT ?`).all(...values) as ProcessInstanceRow[]).map(processInstanceFromRow);
    },

    listProposals: (workspace, filter = {}) => {
      const where = ["workspace_id = ?"];
      const values: unknown[] = [workspace];
      if (filter.kind) { where.push("kind = ?"); values.push(filter.kind); }
      if (filter.targetScope) { where.push("target_scope = ?"); values.push(filter.targetScope); }
      if (filter.targetUserId) { where.push("target_user_id = ?"); values.push(filter.targetUserId); }
      if (filter.status) { where.push("status = ?"); values.push(filter.status); }
      values.push(filter.limit ?? 200);
      return (database.prepare(`SELECT * FROM models_learning_proposals WHERE ${where.join(" AND ")} ORDER BY created_at DESC, id ASC LIMIT ?`).all(...values) as LearningProposalRow[]).map(learningProposalFromRow);
    },
    getProposal: (workspace, id) => {
      const row = getProposal.get(workspace, id) as LearningProposalRow | undefined;
      return row ? learningProposalFromRow(row) : undefined;
    },
    putProposal: (proposal) => { putProposal.run(...learningProposalValues(proposal)); },

    listConsentAcks: (workspace) => (listConsentAcks.all(workspace) as LearningConsentAckRow[]).map(learningConsentAckFromRow),
    getConsentAck: (workspace, departmentId) => {
      const row = getConsentAck.get(workspace, departmentId) as LearningConsentAckRow | undefined;
      return row ? learningConsentAckFromRow(row) : undefined;
    },
    putConsentAck: (ack) => { putConsentAck.run(...learningConsentAckValues(ack)); },

    listTrainedAssets: (workspace, status) =>
      ((status ? listAssetsStatus.all(workspace, status) : listAssetsAll.all(workspace)) as TrainedAssetRow[]).map(trainedAssetFromRow),
    getTrainedAsset: (workspace, id) => {
      const row = getAsset.get(workspace, id) as TrainedAssetRow | undefined;
      return row ? trainedAssetFromRow(row) : undefined;
    },
    putTrainedAsset: (asset) => { putAsset.run(...trainedAssetValues(asset)); },
  });
}
