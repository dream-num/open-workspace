import type { PinnedAnchor } from "@open-workspace/core/anchors";
import type {
  DecisionOutcomeStepRecord,
  FailureClass,
  GradedOutcomeState,
  OutcomeLadderStepStatus,
  OutsideGradedOutcomeRecord,
  ProcessStageTimingRecord,
  StageTimeClass,
} from "@open-workspace/core/outcomes-stages";
import type { ExternalRecordReference } from "@open-workspace/core/resource";
import type { CrossSystemOutcomesRepository } from "@open-workspace/server-core/outcomes-stages";
import { repositoryOf as pgRepoOf, type PostgresDatabase } from "./postgres/database.ts";
import type { Migration } from "./schema/migration.ts";
import { repositoryOf as sqliteRepoOf, type SqliteDatabase } from "./sqlite/database.ts";

/*
 * BP77: Separated Stage Times & Failure Classes, Graded Outcomes, and Bitemporal Decision Outcome Ladder
 * (migrations 725–727, strictly additive, paired SQLite & PostgreSQL).
 * Every table carries direct or transitive ON DELETE CASCADE from `workspaces(id)`.
 */

const migration725 = (big: string) => `
  CREATE TABLE process_stage_timings (
    id TEXT NOT NULL,
    workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    correlation_id TEXT NOT NULL,
    decision_id TEXT,
    flow_run_id TEXT,
    step_key TEXT NOT NULL,
    stage_time_class TEXT NOT NULL CHECK (stage_time_class IN (
      'model_processing',
      'outside_call',
      'waiting_for_person',
      'waiting_for_approval',
      'waiting_for_outside_system',
      'queued'
    )),
    failure_class TEXT CHECK (failure_class IS NULL OR failure_class IN (
      'model_output_invalid',
      'outside_error',
      'refused_by_policy',
      'declined_by_person',
      'expired_waiting',
      'unknown'
    )),
    duration_ms ${big} NOT NULL CHECK (duration_ms >= 0),
    started_at ${big} NOT NULL,
    ended_at ${big} NOT NULL,
    connection_id TEXT,
    model_use TEXT,
    task_id TEXT,
    metadata_json TEXT,
    PRIMARY KEY (workspace_id, id)
  );
  CREATE INDEX process_stage_timings_correlation ON process_stage_timings (workspace_id, correlation_id);
  CREATE INDEX process_stage_timings_decision ON process_stage_timings (workspace_id, decision_id, started_at DESC);
  CREATE INDEX process_stage_timings_class ON process_stage_timings (workspace_id, stage_time_class, started_at DESC);
  CREATE INDEX process_stage_timings_failure ON process_stage_timings (workspace_id, failure_class, started_at DESC);
`;

const migration726 = (big: string) => `
  CREATE TABLE outside_graded_outcomes (
    id TEXT NOT NULL,
    workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    correlation_id TEXT NOT NULL,
    decision_id TEXT,
    connection_id TEXT NOT NULL,
    operation_id TEXT NOT NULL,
    confirmation_method TEXT NOT NULL,
    graded_outcome TEXT NOT NULL CHECK (graded_outcome IN (
      'sent',
      'accepted',
      'stored',
      'completed_in_business_terms',
      'unknown'
    )),
    receipt_json TEXT,
    external_record_json TEXT,
    valid_from ${big} NOT NULL,
    recorded_at ${big} NOT NULL,
    superseded_at ${big},
    ai_output_id TEXT,
    task_id TEXT,
    PRIMARY KEY (workspace_id, id)
  );
  CREATE INDEX outside_graded_outcomes_correlation ON outside_graded_outcomes (workspace_id, correlation_id);
  CREATE INDEX outside_graded_outcomes_decision ON outside_graded_outcomes (workspace_id, decision_id, recorded_at DESC);
  CREATE INDEX outside_graded_outcomes_grade ON outside_graded_outcomes (workspace_id, graded_outcome, recorded_at DESC);
  CREATE INDEX outside_graded_outcomes_conn_op ON outside_graded_outcomes (workspace_id, connection_id, operation_id, superseded_at);
`;

const migration727 = (big: string) => `
  CREATE TABLE decision_outcome_steps (
    id TEXT NOT NULL,
    workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    decision_id TEXT NOT NULL,
    step_key TEXT NOT NULL,
    step_order INTEGER NOT NULL DEFAULT 0,
    label TEXT NOT NULL,
    graded_outcome TEXT NOT NULL CHECK (graded_outcome IN (
      'sent',
      'accepted',
      'stored',
      'completed_in_business_terms',
      'unknown'
    )),
    status TEXT NOT NULL CHECK (status IN ('pending', 'reached', 'withdrawn', 'unknown')),
    source_anchor_json TEXT,
    external_record_json TEXT,
    evidence_id TEXT,
    valid_from ${big} NOT NULL,
    valid_to ${big},
    recorded_at ${big} NOT NULL,
    superseded_at ${big},
    actor_id TEXT NOT NULL,
    actor_kind TEXT NOT NULL CHECK (actor_kind IN ('person', 'agent', 'system')),
    reason TEXT,
    metadata_json TEXT,
    PRIMARY KEY (workspace_id, id),
    FOREIGN KEY (workspace_id, decision_id) REFERENCES decisions (workspace_id, id) ON DELETE CASCADE
  );
  CREATE INDEX decision_outcome_steps_valid ON decision_outcome_steps (workspace_id, decision_id, valid_from, valid_to);
  CREATE INDEX decision_outcome_steps_known ON decision_outcome_steps (workspace_id, decision_id, recorded_at, superseded_at);
  CREATE INDEX decision_outcome_steps_key ON decision_outcome_steps (workspace_id, decision_id, step_key, recorded_at DESC);
`;

export const crossSystemOutcomeMigrations: readonly Migration[] = [
  {
    id: 725,
    name: "process_stage_timings_bp77",
    sqlite: migration725("INTEGER"),
    postgres: migration725("BIGINT"),
  },
  {
    id: 726,
    name: "outside_graded_outcomes_bp77",
    sqlite: migration726("INTEGER"),
    postgres: migration726("BIGINT"),
  },
  {
    id: 727,
    name: "decision_outcome_steps_bp77",
    sqlite: migration727("INTEGER"),
    postgres: migration727("BIGINT"),
  },
];

export const crossSystemOutcomeTables = [
  "process_stage_timings",
  "outside_graded_outcomes",
  "decision_outcome_steps",
] as const;

// ---------------------------------------------------------------------------
// Row Types & Mappers
// ---------------------------------------------------------------------------

interface StageTimingRow {
  id: string;
  workspace_id: string;
  correlation_id: string;
  decision_id: string | null;
  flow_run_id: string | null;
  step_key: string;
  stage_time_class: string;
  failure_class: string | null;
  duration_ms: number | string;
  started_at: number | string;
  ended_at: number | string;
  connection_id: string | null;
  model_use: string | null;
  task_id: string | null;
  metadata_json: string | null;
}

interface GradedOutcomeRow {
  id: string;
  workspace_id: string;
  correlation_id: string;
  decision_id: string | null;
  connection_id: string;
  operation_id: string;
  confirmation_method: string;
  graded_outcome: string;
  receipt_json: string | null;
  external_record_json: string | null;
  valid_from: number | string;
  recorded_at: number | string;
  superseded_at: number | string | null;
  ai_output_id: string | null;
  task_id: string | null;
}

interface OutcomeStepRow {
  id: string;
  workspace_id: string;
  decision_id: string;
  step_key: string;
  step_order: number | string;
  label: string;
  graded_outcome: string;
  status: string;
  source_anchor_json: string | null;
  external_record_json: string | null;
  evidence_id: string | null;
  valid_from: number | string;
  valid_to: number | string | null;
  recorded_at: number | string;
  superseded_at: number | string | null;
  actor_id: string;
  actor_kind: string;
  reason: string | null;
  metadata_json: string | null;
}

function parseJson<T>(raw: string | null | undefined): T | undefined {
  if (!raw) return undefined;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return undefined;
  }
}

function stageFromRow(row: StageTimingRow): ProcessStageTimingRecord {
  const metadata = parseJson<Record<string, unknown>>(row.metadata_json);
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    correlationId: row.correlation_id,
    ...(row.decision_id ? { decisionId: row.decision_id } : {}),
    ...(row.flow_run_id ? { flowRunId: row.flow_run_id } : {}),
    stepKey: row.step_key,
    stageTimeClass: row.stage_time_class as StageTimeClass,
    ...(row.failure_class ? { failureClass: row.failure_class as FailureClass } : {}),
    durationMs: Number(row.duration_ms),
    startedAt: Number(row.started_at),
    endedAt: Number(row.ended_at),
    ...(row.connection_id ? { connectionId: row.connection_id } : {}),
    ...(row.model_use ? { modelUse: row.model_use } : {}),
    ...(row.task_id ? { taskId: row.task_id } : {}),
    ...(metadata ? { metadata } : {}),
  };
}

function stageValues(r: ProcessStageTimingRecord): unknown[] {
  return [
    r.id,
    r.workspaceId,
    r.correlationId,
    r.decisionId ?? null,
    r.flowRunId ?? null,
    r.stepKey,
    r.stageTimeClass,
    r.failureClass ?? null,
    r.durationMs,
    r.startedAt,
    r.endedAt,
    r.connectionId ?? null,
    r.modelUse ?? null,
    r.taskId ?? null,
    r.metadata ? JSON.stringify(r.metadata) : null,
  ];
}

function outcomeFromRow(row: GradedOutcomeRow): OutsideGradedOutcomeRecord {
  const receipt = parseJson<Record<string, unknown>>(row.receipt_json);
  const externalRecord = parseJson<ExternalRecordReference>(row.external_record_json);
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    correlationId: row.correlation_id,
    ...(row.decision_id ? { decisionId: row.decision_id } : {}),
    connectionId: row.connection_id,
    operationId: row.operation_id,
    confirmationMethod: row.confirmation_method,
    gradedOutcome: row.graded_outcome as GradedOutcomeState,
    ...(receipt ? { receipt } : {}),
    ...(externalRecord ? { externalRecord } : {}),
    validFrom: Number(row.valid_from),
    recordedAt: Number(row.recorded_at),
    ...(row.superseded_at !== null && row.superseded_at !== undefined ? { supersededAt: Number(row.superseded_at) } : {}),
    ...(row.ai_output_id ? { aiOutputId: row.ai_output_id } : {}),
    ...(row.task_id ? { taskId: row.task_id } : {}),
  };
}

function outcomeValues(r: OutsideGradedOutcomeRecord): unknown[] {
  return [
    r.id,
    r.workspaceId,
    r.correlationId,
    r.decisionId ?? null,
    r.connectionId,
    r.operationId,
    r.confirmationMethod,
    r.gradedOutcome,
    r.receipt ? JSON.stringify(r.receipt) : null,
    r.externalRecord ? JSON.stringify(r.externalRecord) : null,
    r.validFrom,
    r.recordedAt,
    r.supersededAt ?? null,
    r.aiOutputId ?? null,
    r.taskId ?? null,
  ];
}

function stepFromRow(row: OutcomeStepRow): DecisionOutcomeStepRecord {
  const sourceAnchor = parseJson<PinnedAnchor>(row.source_anchor_json);
  const externalRecord = parseJson<ExternalRecordReference>(row.external_record_json);
  const metadata = parseJson<Record<string, unknown>>(row.metadata_json);
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    decisionId: row.decision_id,
    stepKey: row.step_key,
    stepOrder: Number(row.step_order),
    label: row.label,
    gradedOutcome: row.graded_outcome as GradedOutcomeState,
    status: row.status as OutcomeLadderStepStatus,
    ...(sourceAnchor ? { sourceAnchor } : {}),
    ...(externalRecord ? { externalRecord } : {}),
    ...(row.evidence_id ? { evidenceId: row.evidence_id } : {}),
    validFrom: Number(row.valid_from),
    ...(row.valid_to !== null && row.valid_to !== undefined ? { validTo: Number(row.valid_to) } : {}),
    recordedAt: Number(row.recorded_at),
    ...(row.superseded_at !== null && row.superseded_at !== undefined ? { supersededAt: Number(row.superseded_at) } : {}),
    actorId: row.actor_id,
    actorKind: row.actor_kind as DecisionOutcomeStepRecord["actorKind"],
    ...(row.reason ? { reason: row.reason } : {}),
    ...(metadata ? { metadata } : {}),
  };
}

function stepValues(r: DecisionOutcomeStepRecord): unknown[] {
  return [
    r.id,
    r.workspaceId,
    r.decisionId,
    r.stepKey,
    r.stepOrder,
    r.label,
    r.gradedOutcome,
    r.status,
    r.sourceAnchor ? JSON.stringify(r.sourceAnchor) : null,
    r.externalRecord ? JSON.stringify(r.externalRecord) : null,
    r.evidenceId ?? null,
    r.validFrom,
    r.validTo ?? null,
    r.recordedAt,
    r.supersededAt ?? null,
    r.actorId,
    r.actorKind,
    r.reason ?? null,
    r.metadata ? JSON.stringify(r.metadata) : null,
  ];
}

const marks = (n: number) => Array(n).fill("?").join(", ");
const ph = (n: number) => Array.from({ length: n }, (_, i) => `$${i + 1}`).join(", ");

// ---------------------------------------------------------------------------
// SQLite Repository
// ---------------------------------------------------------------------------

export function sqliteCrossSystemOutcomes(database: SqliteDatabase): CrossSystemOutcomesRepository {
  const sql = (text: string) => database.prepare(text);

  const putStageTiming = sql(`INSERT INTO process_stage_timings (
      id, workspace_id, correlation_id, decision_id, flow_run_id, step_key,
      stage_time_class, failure_class, duration_ms, started_at, ended_at,
      connection_id, model_use, task_id, metadata_json
    ) VALUES (${marks(15)})
    ON CONFLICT (workspace_id, id) DO UPDATE SET
      correlation_id = excluded.correlation_id, decision_id = excluded.decision_id,
      flow_run_id = excluded.flow_run_id, step_key = excluded.step_key,
      stage_time_class = excluded.stage_time_class, failure_class = excluded.failure_class,
      duration_ms = excluded.duration_ms, started_at = excluded.started_at, ended_at = excluded.ended_at,
      connection_id = excluded.connection_id, model_use = excluded.model_use,
      task_id = excluded.task_id, metadata_json = excluded.metadata_json`);
  const getStageTiming = sql("SELECT * FROM process_stage_timings WHERE workspace_id = ? AND id = ?");

  const putGradedOutcome = sql(`INSERT INTO outside_graded_outcomes (
      id, workspace_id, correlation_id, decision_id, connection_id, operation_id,
      confirmation_method, graded_outcome, receipt_json, external_record_json,
      valid_from, recorded_at, superseded_at, ai_output_id, task_id
    ) VALUES (${marks(15)})
    ON CONFLICT (workspace_id, id) DO UPDATE SET
      decision_id = excluded.decision_id, confirmation_method = excluded.confirmation_method,
      graded_outcome = excluded.graded_outcome, receipt_json = excluded.receipt_json,
      external_record_json = excluded.external_record_json, valid_from = excluded.valid_from,
      recorded_at = excluded.recorded_at, superseded_at = excluded.superseded_at,
      ai_output_id = excluded.ai_output_id, task_id = excluded.task_id`);
  const getGradedOutcome = sql("SELECT * FROM outside_graded_outcomes WHERE workspace_id = ? AND id = ?");
  const supersedeGradedOutcomes = sql(`UPDATE outside_graded_outcomes
    SET superseded_at = ?
    WHERE workspace_id = ? AND correlation_id = ? AND connection_id = ? AND operation_id = ? AND superseded_at IS NULL`);

  const putOutcomeStep = sql(`INSERT INTO decision_outcome_steps (
      id, workspace_id, decision_id, step_key, step_order, label, graded_outcome, status,
      source_anchor_json, external_record_json, evidence_id, valid_from, valid_to,
      recorded_at, superseded_at, actor_id, actor_kind, reason, metadata_json
    ) VALUES (${marks(19)})
    ON CONFLICT (workspace_id, id) DO UPDATE SET
      step_order = excluded.step_order, label = excluded.label,
      graded_outcome = excluded.graded_outcome, status = excluded.status,
      source_anchor_json = excluded.source_anchor_json, external_record_json = excluded.external_record_json,
      evidence_id = excluded.evidence_id, valid_from = excluded.valid_from, valid_to = excluded.valid_to,
      recorded_at = excluded.recorded_at, superseded_at = excluded.superseded_at,
      actor_id = excluded.actor_id, actor_kind = excluded.actor_kind,
      reason = excluded.reason, metadata_json = excluded.metadata_json`);
  const getOutcomeStep = sql("SELECT * FROM decision_outcome_steps WHERE workspace_id = ? AND id = ?");
  const supersedeOutcomeStep = sql(`UPDATE decision_outcome_steps
    SET superseded_at = ?
    WHERE workspace_id = ? AND id = ? AND superseded_at IS NULL`);

  return sqliteRepoOf<CrossSystemOutcomesRepository>(database, {
    putStageTiming(record) {
      putStageTiming.run(...stageValues(record));
    },
    getStageTiming(workspaceId, id) {
      const row = getStageTiming.get(workspaceId, id) as StageTimingRow | undefined;
      return row ? stageFromRow(row) : undefined;
    },
    listStageTimings(workspaceId, filter = {}) {
      const where = ["workspace_id = ?"];
      const params: unknown[] = [workspaceId];
      if (filter.correlationId) { where.push("correlation_id = ?"); params.push(filter.correlationId); }
      if (filter.decisionId) { where.push("decision_id = ?"); params.push(filter.decisionId); }
      if (filter.flowRunId) { where.push("flow_run_id = ?"); params.push(filter.flowRunId); }
      if (filter.connectionId) { where.push("connection_id = ?"); params.push(filter.connectionId); }
      if (filter.modelUse) { where.push("model_use = ?"); params.push(filter.modelUse); }
      if (filter.stageTimeClass) { where.push("stage_time_class = ?"); params.push(filter.stageTimeClass); }
      if (filter.failureClass) { where.push("failure_class = ?"); params.push(filter.failureClass); }
      if (filter.sinceMs !== undefined) { where.push("started_at >= ?"); params.push(filter.sinceMs); }
      if (filter.untilMs !== undefined) { where.push("ended_at <= ?"); params.push(filter.untilMs); }
      params.push(Math.max(1, Math.min(5000, filter.limit ?? 1000)));
      const rows = database.prepare(
        `SELECT * FROM process_stage_timings WHERE ${where.join(" AND ")} ORDER BY started_at DESC, id ASC LIMIT ?`,
      ).all(...params) as StageTimingRow[];
      return rows.map(stageFromRow);
    },

    putGradedOutcome(record) {
      putGradedOutcome.run(...outcomeValues(record));
    },
    getGradedOutcome(workspaceId, id) {
      const row = getGradedOutcome.get(workspaceId, id) as GradedOutcomeRow | undefined;
      return row ? outcomeFromRow(row) : undefined;
    },
    listGradedOutcomes(workspaceId, filter = {}) {
      const where = ["workspace_id = ?"];
      const params: unknown[] = [workspaceId];
      if (filter.correlationId) { where.push("correlation_id = ?"); params.push(filter.correlationId); }
      if (filter.decisionId) { where.push("decision_id = ?"); params.push(filter.decisionId); }
      if (filter.connectionId) { where.push("connection_id = ?"); params.push(filter.connectionId); }
      if (filter.operationId) { where.push("operation_id = ?"); params.push(filter.operationId); }
      if (filter.gradedOutcome) { where.push("graded_outcome = ?"); params.push(filter.gradedOutcome); }
      if (filter.aiOutputId) { where.push("ai_output_id = ?"); params.push(filter.aiOutputId); }
      if (filter.taskId) { where.push("task_id = ?"); params.push(filter.taskId); }
      if (filter.includeSuperseded !== true) { where.push("superseded_at IS NULL"); }
      if (filter.sinceMs !== undefined) { where.push("recorded_at >= ?"); params.push(filter.sinceMs); }
      if (filter.untilMs !== undefined) { where.push("recorded_at <= ?"); params.push(filter.untilMs); }
      params.push(Math.max(1, Math.min(5000, filter.limit ?? 1000)));
      const rows = database.prepare(
        `SELECT * FROM outside_graded_outcomes WHERE ${where.join(" AND ")} ORDER BY recorded_at DESC, id ASC LIMIT ?`,
      ).all(...params) as GradedOutcomeRow[];
      return rows.map(outcomeFromRow);
    },
    supersedeGradedOutcomes(workspaceId, match, supersededAt) {
      const res = supersedeGradedOutcomes.run(
        supersededAt,
        workspaceId,
        match.correlationId,
        match.connectionId,
        match.operationId,
      );
      return Number(res.changes ?? 0);
    },

    putOutcomeStep(record) {
      putOutcomeStep.run(...stepValues(record));
    },
    getOutcomeStep(workspaceId, id) {
      const row = getOutcomeStep.get(workspaceId, id) as OutcomeStepRow | undefined;
      return row ? stepFromRow(row) : undefined;
    },
    listOutcomeSteps(workspaceId, decisionId, filter = {}) {
      const where = ["workspace_id = ?", "decision_id = ?"];
      const params: unknown[] = [workspaceId, decisionId];
      if (filter.stepKey) { where.push("step_key = ?"); params.push(filter.stepKey); }
      if (filter.knownAtMs !== undefined) {
        where.push("recorded_at <= ? AND (superseded_at IS NULL OR superseded_at > ?)");
        params.push(filter.knownAtMs, filter.knownAtMs);
      } else if (filter.includeSuperseded !== true) {
        where.push("superseded_at IS NULL");
      }
      if (filter.asOfMs !== undefined) {
        where.push("valid_from <= ? AND (valid_to IS NULL OR valid_to > ?)");
        params.push(filter.asOfMs, filter.asOfMs);
      }
      const rows = database.prepare(
        `SELECT * FROM decision_outcome_steps WHERE ${where.join(" AND ")} ORDER BY step_order ASC, valid_from ASC, recorded_at ASC, id ASC`,
      ).all(...params) as OutcomeStepRow[];
      return rows.map(stepFromRow);
    },
    supersedeOutcomeStep(workspaceId, id, supersededAt) {
      const res = supersedeOutcomeStep.run(supersededAt, workspaceId, id);
      return Number(res.changes ?? 0) > 0;
    },
  });
}

// ---------------------------------------------------------------------------
// PostgreSQL Repository
// ---------------------------------------------------------------------------

export function postgresCrossSystemOutcomes(database: PostgresDatabase): CrossSystemOutcomesRepository {
  return pgRepoOf<CrossSystemOutcomesRepository>(database, {
    putStageTiming: async (on, record) => {
      await on.query(`INSERT INTO process_stage_timings (
          id, workspace_id, correlation_id, decision_id, flow_run_id, step_key,
          stage_time_class, failure_class, duration_ms, started_at, ended_at,
          connection_id, model_use, task_id, metadata_json
        ) VALUES (${ph(15)})
        ON CONFLICT (workspace_id, id) DO UPDATE SET
          correlation_id = excluded.correlation_id, decision_id = excluded.decision_id,
          flow_run_id = excluded.flow_run_id, step_key = excluded.step_key,
          stage_time_class = excluded.stage_time_class, failure_class = excluded.failure_class,
          duration_ms = excluded.duration_ms, started_at = excluded.started_at, ended_at = excluded.ended_at,
          connection_id = excluded.connection_id, model_use = excluded.model_use,
          task_id = excluded.task_id, metadata_json = excluded.metadata_json`, stageValues(record));
    },
    getStageTiming: async (on, workspaceId, id) => {
      const row = (await on.query<StageTimingRow>(
        "SELECT * FROM process_stage_timings WHERE workspace_id = $1 AND id = $2",
        [workspaceId, id],
      )).rows[0];
      return row ? stageFromRow(row) : undefined;
    },
    listStageTimings: async (on, workspaceId, filter = {}) => {
      const where = ["workspace_id = $1"];
      const params: unknown[] = [workspaceId];
      if (filter.correlationId) { params.push(filter.correlationId); where.push(`correlation_id = $${params.length}`); }
      if (filter.decisionId) { params.push(filter.decisionId); where.push(`decision_id = $${params.length}`); }
      if (filter.flowRunId) { params.push(filter.flowRunId); where.push(`flow_run_id = $${params.length}`); }
      if (filter.connectionId) { params.push(filter.connectionId); where.push(`connection_id = $${params.length}`); }
      if (filter.modelUse) { params.push(filter.modelUse); where.push(`model_use = $${params.length}`); }
      if (filter.stageTimeClass) { params.push(filter.stageTimeClass); where.push(`stage_time_class = $${params.length}`); }
      if (filter.failureClass) { params.push(filter.failureClass); where.push(`failure_class = $${params.length}`); }
      if (filter.sinceMs !== undefined) { params.push(filter.sinceMs); where.push(`started_at >= $${params.length}`); }
      if (filter.untilMs !== undefined) { params.push(filter.untilMs); where.push(`ended_at <= $${params.length}`); }
      params.push(Math.max(1, Math.min(5000, filter.limit ?? 1000)));
      return (await on.query<StageTimingRow>(
        `SELECT * FROM process_stage_timings WHERE ${where.join(" AND ")} ORDER BY started_at DESC, id COLLATE "C" ASC LIMIT $${params.length}`,
        params,
      )).rows.map(stageFromRow);
    },

    putGradedOutcome: async (on, record) => {
      await on.query(`INSERT INTO outside_graded_outcomes (
          id, workspace_id, correlation_id, decision_id, connection_id, operation_id,
          confirmation_method, graded_outcome, receipt_json, external_record_json,
          valid_from, recorded_at, superseded_at, ai_output_id, task_id
        ) VALUES (${ph(15)})
        ON CONFLICT (workspace_id, id) DO UPDATE SET
          decision_id = excluded.decision_id, confirmation_method = excluded.confirmation_method,
          graded_outcome = excluded.graded_outcome, receipt_json = excluded.receipt_json,
          external_record_json = excluded.external_record_json, valid_from = excluded.valid_from,
          recorded_at = excluded.recorded_at, superseded_at = excluded.superseded_at,
          ai_output_id = excluded.ai_output_id, task_id = excluded.task_id`, outcomeValues(record));
    },
    getGradedOutcome: async (on, workspaceId, id) => {
      const row = (await on.query<GradedOutcomeRow>(
        "SELECT * FROM outside_graded_outcomes WHERE workspace_id = $1 AND id = $2",
        [workspaceId, id],
      )).rows[0];
      return row ? outcomeFromRow(row) : undefined;
    },
    listGradedOutcomes: async (on, workspaceId, filter = {}) => {
      const where = ["workspace_id = $1"];
      const params: unknown[] = [workspaceId];
      if (filter.correlationId) { params.push(filter.correlationId); where.push(`correlation_id = $${params.length}`); }
      if (filter.decisionId) { params.push(filter.decisionId); where.push(`decision_id = $${params.length}`); }
      if (filter.connectionId) { params.push(filter.connectionId); where.push(`connection_id = $${params.length}`); }
      if (filter.operationId) { params.push(filter.operationId); where.push(`operation_id = $${params.length}`); }
      if (filter.gradedOutcome) { params.push(filter.gradedOutcome); where.push(`graded_outcome = $${params.length}`); }
      if (filter.aiOutputId) { params.push(filter.aiOutputId); where.push(`ai_output_id = $${params.length}`); }
      if (filter.taskId) { params.push(filter.taskId); where.push(`task_id = $${params.length}`); }
      if (filter.includeSuperseded !== true) { where.push("superseded_at IS NULL"); }
      if (filter.sinceMs !== undefined) { params.push(filter.sinceMs); where.push(`recorded_at >= $${params.length}`); }
      if (filter.untilMs !== undefined) { params.push(filter.untilMs); where.push(`recorded_at <= $${params.length}`); }
      params.push(Math.max(1, Math.min(5000, filter.limit ?? 1000)));
      return (await on.query<GradedOutcomeRow>(
        `SELECT * FROM outside_graded_outcomes WHERE ${where.join(" AND ")} ORDER BY recorded_at DESC, id COLLATE "C" ASC LIMIT $${params.length}`,
        params,
      )).rows.map(outcomeFromRow);
    },
    supersedeGradedOutcomes: async (on, workspaceId, match, supersededAt) => {
      const res = await on.query(
        `UPDATE outside_graded_outcomes
         SET superseded_at = $1
         WHERE workspace_id = $2 AND correlation_id = $3 AND connection_id = $4 AND operation_id = $5 AND superseded_at IS NULL`,
        [supersededAt, workspaceId, match.correlationId, match.connectionId, match.operationId],
      );
      return res.rowCount ?? 0;
    },

    putOutcomeStep: async (on, record) => {
      await on.query(`INSERT INTO decision_outcome_steps (
          id, workspace_id, decision_id, step_key, step_order, label, graded_outcome, status,
          source_anchor_json, external_record_json, evidence_id, valid_from, valid_to,
          recorded_at, superseded_at, actor_id, actor_kind, reason, metadata_json
        ) VALUES (${ph(19)})
        ON CONFLICT (workspace_id, id) DO UPDATE SET
          step_order = excluded.step_order, label = excluded.label,
          graded_outcome = excluded.graded_outcome, status = excluded.status,
          source_anchor_json = excluded.source_anchor_json, external_record_json = excluded.external_record_json,
          evidence_id = excluded.evidence_id, valid_from = excluded.valid_from, valid_to = excluded.valid_to,
          recorded_at = excluded.recorded_at, superseded_at = excluded.superseded_at,
          actor_id = excluded.actor_id, actor_kind = excluded.actor_kind,
          reason = excluded.reason, metadata_json = excluded.metadata_json`, stepValues(record));
    },
    getOutcomeStep: async (on, workspaceId, id) => {
      const row = (await on.query<OutcomeStepRow>(
        "SELECT * FROM decision_outcome_steps WHERE workspace_id = $1 AND id = $2",
        [workspaceId, id],
      )).rows[0];
      return row ? stepFromRow(row) : undefined;
    },
    listOutcomeSteps: async (on, workspaceId, decisionId, filter = {}) => {
      const where = ["workspace_id = $1", "decision_id = $2"];
      const params: unknown[] = [workspaceId, decisionId];
      if (filter.stepKey) { params.push(filter.stepKey); where.push(`step_key = $${params.length}`); }
      if (filter.knownAtMs !== undefined) {
        params.push(filter.knownAtMs);
        const k = params.length;
        where.push(`recorded_at <= $${k} AND (superseded_at IS NULL OR superseded_at > $${k})`);
      } else if (filter.includeSuperseded !== true) {
        where.push("superseded_at IS NULL");
      }
      if (filter.asOfMs !== undefined) {
        params.push(filter.asOfMs);
        const a = params.length;
        where.push(`valid_from <= $${a} AND (valid_to IS NULL OR valid_to > $${a})`);
      }
      return (await on.query<OutcomeStepRow>(
        `SELECT * FROM decision_outcome_steps WHERE ${where.join(" AND ")} ORDER BY step_order ASC, valid_from ASC, recorded_at ASC, id COLLATE "C" ASC`,
        params,
      )).rows.map(stepFromRow);
    },
    supersedeOutcomeStep: async (on, workspaceId, id, supersededAt) => {
      const res = await on.query(
        "UPDATE decision_outcome_steps SET superseded_at = $1 WHERE workspace_id = $2 AND id = $3 AND superseded_at IS NULL",
        [supersededAt, workspaceId, id],
      );
      return (res.rowCount ?? 0) > 0;
    },
  });
}
