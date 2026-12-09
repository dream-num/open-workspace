import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import type {
  AttributedBusinessOutcomeLabel,
  DecisionOutcomeStepRecord,
  FailureClass,
  GradedOutcomeState,
  GradedOutcomeSummary,
  N6LabelWeightEntry,
  OutsideGradedOutcomeRecord,
  ProcessStageSummary,
  ProcessStageTimingRecord,
  StageTimeClass,
} from "@open-workspace/core/outcomes-stages";
import { token } from "./module.ts";

/*
 * Cross-module persistence & service ports for BP77:
 *   - Y.2 Separated Stage Times & Failure Classes (`process_stage_timings`)
 *   - Y.3 Graded Outcomes & Isolated `unknown` (`outside_graded_outcomes`)
 *   - Y.9 Business Outcomes as Highest-Weight Labels (`OUTCOME_LABELS_PORT`)
 *   - Z.17 E.6 Bitemporal Outcome Ladder (`decision_outcome_steps`)
 *
 * Keeps `modules/automation`, `modules/models`, `modules/decisions`, and `modules/admin`
 * strictly decoupled with zero module-to-module imports.
 */

export interface StageTimingFilter {
  correlationId?: string;
  decisionId?: string;
  flowRunId?: string;
  connectionId?: string;
  modelUse?: string;
  stageTimeClass?: StageTimeClass;
  failureClass?: FailureClass;
  sinceMs?: number;
  untilMs?: number;
  limit?: number;
}

export interface GradedOutcomeFilter {
  correlationId?: string;
  decisionId?: string;
  connectionId?: string;
  operationId?: string;
  gradedOutcome?: GradedOutcomeState;
  aiOutputId?: string;
  taskId?: string;
  includeSuperseded?: boolean;
  sinceMs?: number;
  untilMs?: number;
  limit?: number;
}

export interface DecisionOutcomeStepFilter {
  stepKey?: string;
  /** Filter rows whose record-time interval covers `knownAtMs` (`recorded_at <= knownAtMs AND (superseded_at IS NULL OR superseded_at > knownAtMs)`). */
  knownAtMs?: number;
  /** Filter rows whose valid-time interval covers `asOfMs` (`valid_from <= asOfMs AND (valid_to IS NULL OR valid_to > asOfMs)`). */
  asOfMs?: number;
  includeSuperseded?: boolean;
}

export interface CrossSystemOutcomesStore {
  // Migration 725: process_stage_timings
  putStageTiming(record: ProcessStageTimingRecord): Promise<void>;
  getStageTiming(workspaceId: string, id: string): Promise<ProcessStageTimingRecord | undefined>;
  listStageTimings(workspaceId: string, filter?: StageTimingFilter): Promise<ProcessStageTimingRecord[]>;

  // Migration 726: outside_graded_outcomes
  putGradedOutcome(record: OutsideGradedOutcomeRecord): Promise<void>;
  getGradedOutcome(workspaceId: string, id: string): Promise<OutsideGradedOutcomeRecord | undefined>;
  listGradedOutcomes(workspaceId: string, filter?: GradedOutcomeFilter): Promise<OutsideGradedOutcomeRecord[]>;
  supersedeGradedOutcomes(
    workspaceId: string,
    key: { correlationId: string; connectionId: string; operationId: string },
    supersededAt: number,
  ): Promise<number>;

  // Migration 727: decision_outcome_steps
  putOutcomeStep(record: DecisionOutcomeStepRecord): Promise<void>;
  getOutcomeStep(workspaceId: string, id: string): Promise<DecisionOutcomeStepRecord | undefined>;
  listOutcomeSteps(
    workspaceId: string,
    decisionId: string,
    filter?: DecisionOutcomeStepFilter,
  ): Promise<DecisionOutcomeStepRecord[]>;
  supersedeOutcomeStep(workspaceId: string, id: string, supersededAt: number): Promise<boolean>;
}

export interface CrossSystemOutcomesRepository extends CrossSystemOutcomesStore {
  atomically<T>(work: (store: CrossSystemOutcomesStore) => Promise<T>): Promise<T>;
}

export const CROSS_SYSTEM_OUTCOMES_REPOSITORY = token<CrossSystemOutcomesRepository>(
  "workspace.cross-system-outcomes-repository",
  "persistent storage for separated process stage timings, graded outside outcomes, and bitemporal decision outcome steps (migrations 725-727)",
);

// ---------------------------------------------------------------------------
// Cross-module service ports (`on-use`)
// ---------------------------------------------------------------------------

/** Provided by `modules/models/server` (Y.9); cleanly no-ops when no model is configured (Part P.3). */
export interface OutcomeLabelsPort {
  /** Returns the extended N.6 label weight table with `completed_in_business_terms` strictly highest. */
  weightTable(): readonly N6LabelWeightEntry[];
  /**
   * Attributes a confirmed `completed_in_business_terms` outcome back via `correlationId` to leading
   * AI outputs, traces, tasks, and decisions. Strictly rejects `unknown` outcomes and cleanly no-ops
   * when no model is configured.
   */
  attributeBusinessOutcome(
    context: ExecutionContext,
    outcome: OutsideGradedOutcomeRecord,
  ): Promise<{ attributed: boolean; label?: AttributedBusinessOutcomeLabel; reason?: string }>;
  /** Lists business outcome attributions across the workspace (never includes `unknown`). */
  listAttributedLabels(
    workspaceId: string,
    filter?: { correlationId?: string; decisionId?: string; aiOutputId?: string; limit?: number },
  ): Promise<AttributedBusinessOutcomeLabel[]>;
}

export const OUTCOME_LABELS_PORT = token<OutcomeLabelsPort>(
  "models.outcome-labels",
  "attributes confirmed business outcomes via correlationId as highest-weight N.6 labels while excluding unknown outcomes and no-oping without a model",
  "on-use",
);

/** Provided by `modules/automation/server` (Y.2 / Y.3) so `models` and `decisions` can read stage & outcome summaries. */
export interface StageMetricsPort {
  summarizeStages(
    context: ExecutionContext,
    filter?: {
      correlationId?: string;
      decisionId?: string;
      flowRunId?: string;
      processId?: string;
      departmentId?: string;
      groupByDepartment?: boolean;
      sinceMs?: number;
      untilMs?: number;
    },
  ): Promise<ProcessStageSummary>;
  summarizeGradedOutcomes(
    context: ExecutionContext,
    filter?: {
      correlationId?: string;
      decisionId?: string;
      connectionId?: string;
      operationId?: string;
      processId?: string;
      departmentId?: string;
      sinceMs?: number;
      untilMs?: number;
    },
  ): Promise<GradedOutcomeSummary>;
}

export const STAGE_METRICS_PORT = token<StageMetricsPort>(
  "automation.stage-metrics",
  "reads separated stage-time & failure-class summaries and graded outcome summaries with strict unknown isolation",
  "on-use",
);

// ---------------------------------------------------------------------------
// In-memory repository fallback (for unit tests without SQLite/PostgreSQL)
// ---------------------------------------------------------------------------

const clone = <T>(v: T): T => structuredClone(v);

export function memoryCrossSystemOutcomes(): CrossSystemOutcomesRepository {
  const stages = new Map<string, ProcessStageTimingRecord>();
  const outcomes = new Map<string, OutsideGradedOutcomeRecord>();
  const steps = new Map<string, DecisionOutcomeStepRecord>();
  const key = (ws: string, id: string) => `${ws}\0${id}`;

  const store: CrossSystemOutcomesStore = {
    async putStageTiming(record) {
      const k = key(record.workspaceId, record.id);
      if (stages.has(k)) {
        throw new WorkspaceError("conflict", `Stage timing "${record.id}" already exists and cannot be overwritten.`);
      }
      stages.set(k, clone(record));
    },
    async getStageTiming(workspaceId, id) {
      const found = stages.get(key(workspaceId, id));
      return found ? clone(found) : undefined;
    },
    async listStageTimings(workspaceId, filter = {}) {
      const limit = Math.max(1, Math.min(5000, filter.limit ?? 1000));
      return [...stages.values()]
        .filter((r) =>
          r.workspaceId === workspaceId
          && (!filter.correlationId || r.correlationId === filter.correlationId)
          && (!filter.decisionId || r.decisionId === filter.decisionId)
          && (!filter.flowRunId || r.flowRunId === filter.flowRunId)
          && (!filter.connectionId || r.connectionId === filter.connectionId)
          && (!filter.modelUse || r.modelUse === filter.modelUse)
          && (!filter.stageTimeClass || r.stageTimeClass === filter.stageTimeClass)
          && (!filter.failureClass || r.failureClass === filter.failureClass)
          && (filter.sinceMs === undefined || r.startedAt >= filter.sinceMs)
          && (filter.untilMs === undefined || r.endedAt <= filter.untilMs),
        )
        .sort((a, b) => b.startedAt - a.startedAt || a.id.localeCompare(b.id))
        .slice(0, limit)
        .map(clone);
    },

    async putGradedOutcome(record) {
      const k = key(record.workspaceId, record.id);
      if (outcomes.has(k)) {
        throw new WorkspaceError("conflict", `Graded outcome "${record.id}" already exists and cannot be overwritten.`);
      }
      outcomes.set(k, clone(record));
    },
    async getGradedOutcome(workspaceId, id) {
      const found = outcomes.get(key(workspaceId, id));
      return found ? clone(found) : undefined;
    },
    async listGradedOutcomes(workspaceId, filter = {}) {
      const limit = Math.max(1, Math.min(5000, filter.limit ?? 1000));
      return [...outcomes.values()]
        .filter((r) =>
          r.workspaceId === workspaceId
          && (!filter.correlationId || r.correlationId === filter.correlationId)
          && (!filter.decisionId || r.decisionId === filter.decisionId)
          && (!filter.connectionId || r.connectionId === filter.connectionId)
          && (!filter.operationId || r.operationId === filter.operationId)
          && (!filter.gradedOutcome || r.gradedOutcome === filter.gradedOutcome)
          && (!filter.aiOutputId || r.aiOutputId === filter.aiOutputId)
          && (!filter.taskId || r.taskId === filter.taskId)
          && (filter.includeSuperseded === true || r.supersededAt === undefined)
          && (filter.sinceMs === undefined || r.recordedAt >= filter.sinceMs)
          && (filter.untilMs === undefined || r.recordedAt <= filter.untilMs),
        )
        .sort((a, b) => b.recordedAt - a.recordedAt || a.id.localeCompare(b.id))
        .slice(0, limit)
        .map(clone);
    },
    async supersedeGradedOutcomes(workspaceId, match, supersededAt) {
      let changed = 0;
      for (const r of outcomes.values()) {
        if (
          r.workspaceId === workspaceId
          && r.correlationId === match.correlationId
          && r.connectionId === match.connectionId
          && r.operationId === match.operationId
          && r.supersededAt === undefined
        ) {
          r.supersededAt = supersededAt;
          changed += 1;
        }
      }
      return changed;
    },

    async putOutcomeStep(record) {
      const k = key(record.workspaceId, record.id);
      if (steps.has(k)) {
        throw new WorkspaceError("conflict", `Outcome step "${record.id}" already exists and cannot be overwritten.`);
      }
      steps.set(k, clone(record));
    },
    async getOutcomeStep(workspaceId, id) {
      const found = steps.get(key(workspaceId, id));
      return found ? clone(found) : undefined;
    },
    async listOutcomeSteps(workspaceId, decisionId, filter = {}) {
      return [...steps.values()]
        .filter((r) => {
          if (r.workspaceId !== workspaceId || r.decisionId !== decisionId) return false;
          if (filter.stepKey && r.stepKey !== filter.stepKey) return false;
          if (filter.knownAtMs !== undefined) {
            if (r.recordedAt > filter.knownAtMs) return false;
            if (r.supersededAt !== undefined && r.supersededAt <= filter.knownAtMs) return false;
          } else if (filter.includeSuperseded !== true) {
            if (r.supersededAt !== undefined) return false;
          }
          if (filter.asOfMs !== undefined) {
            if (r.validFrom > filter.asOfMs) return false;
            if (r.validTo !== undefined && r.validTo <= filter.asOfMs) return false;
          }
          return true;
        })
        .sort((a, b) => a.stepOrder - b.stepOrder || a.validFrom - b.validFrom || a.recordedAt - b.recordedAt || a.id.localeCompare(b.id))
        .map(clone);
    },
    async supersedeOutcomeStep(workspaceId, id, supersededAt) {
      const found = steps.get(key(workspaceId, id));
      if (!found || found.supersededAt !== undefined) return false;
      found.supersededAt = supersededAt;
      return true;
    },
  };

  return {
    ...store,
    atomically: async (work) => work(store),
  };
}
