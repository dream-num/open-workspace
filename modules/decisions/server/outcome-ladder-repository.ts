import type { DecisionOutcomeStepRecord } from "@open-workspace/core/outcomes-stages";
import {
  memoryCrossSystemOutcomes,
  type CrossSystemOutcomesRepository,
  type DecisionOutcomeStepFilter,
} from "@open-workspace/server-core/outcomes-stages";

/*
 * Narrow persistence slice for `modules/decisions` bitemporal outcome ladder steps (Z.17 E.6, migration 727).
 * Backed by `CROSS_SYSTEM_OUTCOMES_REPOSITORY` in production (SQLite + PostgreSQL) and in-memory for unit tests.
 */

export interface OutcomeLadderStore {
  putOutcomeStep(record: DecisionOutcomeStepRecord): Promise<void>;
  getOutcomeStep(workspaceId: string, id: string): Promise<DecisionOutcomeStepRecord | undefined>;
  listOutcomeSteps(
    workspaceId: string,
    decisionId: string,
    filter?: DecisionOutcomeStepFilter,
  ): Promise<DecisionOutcomeStepRecord[]>;
  supersedeOutcomeStep(workspaceId: string, id: string, supersededAt: number): Promise<boolean>;
}

export interface OutcomeLadderRepository extends OutcomeLadderStore {
  atomically<T>(work: (store: OutcomeLadderStore) => Promise<T>): Promise<T>;
}

export function outcomeLadderFromCrossSystem(
  repo: CrossSystemOutcomesRepository | undefined,
): OutcomeLadderRepository {
  return repo ?? memoryCrossSystemOutcomes();
}

export function memoryOutcomeLadder(): OutcomeLadderRepository {
  return memoryCrossSystemOutcomes();
}
