import type { ExecutionContext } from "@open-workspace/core/context";
import type {
  EvidenceExtractionRunStatus,
  EvidenceExtractionSourceKind,
} from "@open-workspace/core/knowledge";
import { token } from "./module.ts";

/*
 * Forward-Only Evidence Extraction Across Sources (BP92; Z.17 E.7, E.16; DEC-BP-107, DEC-BP-116).
 *
 * Shared repository contract (`EVIDENCE_EXTRACTION_REPOSITORY`) and cross-module intake port
 * (`DECISION_EXTRACTION_INTAKE_PORT`) keeping `modules/knowledge`, `modules/decisions`, and
 * `platform/database` strictly decoupled with zero module-to-module imports.
 */

export interface StoredEvidenceExtractionPlace {
  workspaceId: string;
  placeKey: string;
  sourceKind: EvidenceExtractionSourceKind;
  enabled: boolean;
  /** Strictly server-stamped epoch ms when forward-only extraction was enabled (zero retroactive history mining). */
  enabledAt: number | null;
  disabledAt: number | null;
  updatedBy: string;
  updatedAt: number;
}

export interface StoredEvidenceExtractionRun {
  id: string;
  workspaceId: string;
  placeKey: string;
  modelUse: string;
  modelId: string | null;
  releaseId: string | null;
  status: EvidenceExtractionRunStatus;
  scannedCount: number;
  skippedHistoricalCount: number;
  proposedEvidenceCount: number;
  proposedDecisionCount: number;
  batchedAttentionIds: string[];
  startedAt: number;
  endedAt: number | null;
}

export interface StoredEvidenceExtractionBatch {
  id: string;
  workspaceId: string;
  decisionId: string;
  ownerUserId: string;
  attentionItemId: string;
  windowKey: string;
  proposedEvidenceIds: string[];
  createdAt: number;
  updatedAt: number;
}

export interface EvidenceExtractionRepository {
  atomically<T>(work: (store: EvidenceExtractionRepository) => Promise<T>): Promise<T>;

  // Places (migration 750)
  getPlace(
    workspaceId: string,
    placeKey: string,
    sourceKind: EvidenceExtractionSourceKind,
  ): Promise<StoredEvidenceExtractionPlace | undefined>;
  upsertPlace(place: StoredEvidenceExtractionPlace): Promise<void>;
  listPlaces(
    workspaceId: string,
    filter?: {
      placeKey?: string;
      sourceKind?: EvidenceExtractionSourceKind;
      enabledOnly?: boolean;
    },
  ): Promise<StoredEvidenceExtractionPlace[]>;

  // Runs (migration 751)
  insertRun(run: StoredEvidenceExtractionRun): Promise<void>;
  updateRun(run: StoredEvidenceExtractionRun): Promise<void>;
  getRun(workspaceId: string, id: string): Promise<StoredEvidenceExtractionRun | undefined>;
  listRuns(
    workspaceId: string,
    filter?: {
      placeKey?: string;
      limit?: number;
    },
  ): Promise<StoredEvidenceExtractionRun[]>;

  // Batches (migration 751) — guarantees ONE Part K attention item per (decisionId, ownerUserId, windowKey)
  getBatchByWindow(
    workspaceId: string,
    decisionId: string,
    ownerUserId: string,
    windowKey: string,
  ): Promise<StoredEvidenceExtractionBatch | undefined>;
  upsertBatch(batch: StoredEvidenceExtractionBatch): Promise<void>;
  listBatchesForDecision(
    workspaceId: string,
    decisionId: string,
    limit?: number,
  ): Promise<StoredEvidenceExtractionBatch[]>;
  listBatchesForOwner(
    workspaceId: string,
    ownerUserId: string,
    limit?: number,
  ): Promise<StoredEvidenceExtractionBatch[]>;
}

export const EVIDENCE_EXTRACTION_REPOSITORY = token<EvidenceExtractionRepository>(
  "knowledge.evidence-extraction.repository",
  "persists forward-only evidence extraction places, runs, and batched Part K owner attention records (BP92)",
);

export interface RecordBatchedExtractionProposalsInput {
  decisionId: string;
  proposedEvidenceIds: string[];
  runId: string;
  windowKey?: string;
  sourceKind?: EvidenceExtractionSourceKind;
  placeKey?: string;
}

export interface RecordBatchedExtractionProposalsResult {
  batch: StoredEvidenceExtractionBatch;
  createdNewAttentionItem: boolean;
}

/**
 * Provided by `modules/decisions/server`; consumed optionally (`on-use`) by `modules/knowledge/server`
 * so forward-only extraction runs deliver ONE batched Part K attention item per decision owner per window.
 */
export interface DecisionExtractionIntakePort {
  recordBatchedProposals(
    context: ExecutionContext,
    input: RecordBatchedExtractionProposalsInput,
  ): Promise<RecordBatchedExtractionProposalsResult | undefined>;
}

export const DECISION_EXTRACTION_INTAKE_PORT = token<DecisionExtractionIntakePort>(
  "decisions.extraction-intake",
  "batches inferred evidence extraction proposals into one Part K attention item per decision owner per window",
  "on-use",
);
