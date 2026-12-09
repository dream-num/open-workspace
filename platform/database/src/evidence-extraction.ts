import type {
  EvidenceExtractionRunStatus,
  EvidenceExtractionSourceKind,
} from "@open-workspace/core/knowledge";
import type {
  EvidenceExtractionRepository,
  StoredEvidenceExtractionBatch,
  StoredEvidenceExtractionPlace,
  StoredEvidenceExtractionRun,
} from "@open-workspace/server-core/evidence-extraction";
import { repositoryOf as pgRepositoryOf, type PostgresDatabase } from "./postgres/database.ts";
import type { Migration } from "./schema/migration.ts";
import { repositoryOf as sqliteRepositoryOf, type SqliteDatabase } from "./sqlite/database.ts";

/*
 * BP92: Forward-Only Evidence Extraction Across Sources (Z.17 E.7, E.16; DEC-BP-107, DEC-BP-116;
 * reserved migrations 750–751).
 *
 * Strictly additive paired SQLite & PostgreSQL migrations and repository implementations:
 *   - 750: `evidence_extraction_places` (OFF by default; records server-clock `enabled_at` boundary)
 *   - 751: `evidence_extraction_runs` & `evidence_extraction_batches` (guarantees ONE batched Part K
 *          attention item per `(workspace_id, decision_id, owner_user_id, window_key)`).
 *
 * Every table carries transitive `ON DELETE CASCADE` from `workspaces (id)`.
 */

const migration750 = (big: string) => `
  CREATE TABLE evidence_extraction_places (
    workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    place_key TEXT NOT NULL,
    source_kind TEXT NOT NULL CHECK (source_kind IN ('office_comment', 'chat_message', 'mail', 'transcript_segment', 'minutes')),
    enabled INTEGER NOT NULL DEFAULT 0 CHECK (enabled IN (0, 1)),
    enabled_at ${big},
    disabled_at ${big},
    updated_by TEXT NOT NULL,
    updated_at ${big} NOT NULL,
    PRIMARY KEY (workspace_id, place_key, source_kind)
  );
  CREATE INDEX evidence_extraction_places_enabled
    ON evidence_extraction_places (workspace_id, source_kind, enabled);
`;

const migration751 = (big: string) => `
  CREATE TABLE evidence_extraction_runs (
    id TEXT NOT NULL,
    workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    place_key TEXT NOT NULL,
    model_use TEXT NOT NULL,
    model_id TEXT,
    release_id TEXT,
    status TEXT NOT NULL CHECK (status IN ('completed', 'skipped_no_model', 'skipped_disabled', 'skipped_historical', 'failed')),
    scanned_count INTEGER NOT NULL DEFAULT 0,
    skipped_historical_count INTEGER NOT NULL DEFAULT 0,
    proposed_evidence_count INTEGER NOT NULL DEFAULT 0,
    proposed_decision_count INTEGER NOT NULL DEFAULT 0,
    batched_attention_ids_json TEXT NOT NULL,
    started_at ${big} NOT NULL,
    ended_at ${big},
    PRIMARY KEY (workspace_id, id)
  );
  CREATE INDEX evidence_extraction_runs_workspace_started
    ON evidence_extraction_runs (workspace_id, started_at DESC);
  CREATE INDEX evidence_extraction_runs_place
    ON evidence_extraction_runs (workspace_id, place_key, started_at DESC);

  CREATE TABLE evidence_extraction_batches (
    id TEXT NOT NULL,
    workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    decision_id TEXT NOT NULL,
    owner_user_id TEXT NOT NULL,
    attention_item_id TEXT NOT NULL,
    window_key TEXT NOT NULL,
    proposed_evidence_ids_json TEXT NOT NULL,
    created_at ${big} NOT NULL,
    updated_at ${big} NOT NULL,
    PRIMARY KEY (workspace_id, id),
    UNIQUE (workspace_id, decision_id, owner_user_id, window_key),
    FOREIGN KEY (workspace_id, decision_id) REFERENCES decisions (workspace_id, id) ON DELETE CASCADE
  );
  CREATE INDEX evidence_extraction_batches_decision
    ON evidence_extraction_batches (workspace_id, decision_id, updated_at DESC);
  CREATE INDEX evidence_extraction_batches_owner
    ON evidence_extraction_batches (workspace_id, owner_user_id, updated_at DESC);
`;

export const evidenceExtractionMigrations: Migration[] = [
  {
    id: 795,
    name: "knowledge_evidence_extraction_places",
    sqlite: migration750("INTEGER"),
    postgres: migration750("BIGINT"),
  },
  {
    id: 796,
    name: "knowledge_evidence_extraction_runs_and_batches",
    sqlite: migration751("INTEGER"),
    postgres: migration751("BIGINT"),
  },
];

export const evidenceExtractionTables = [
  "evidence_extraction_places",
  "evidence_extraction_runs",
  "evidence_extraction_batches",
] as const;

interface PlaceRow {
  workspace_id: string;
  place_key: string;
  source_kind: string;
  enabled: number | boolean;
  enabled_at: number | string | null;
  disabled_at: number | string | null;
  updated_by: string;
  updated_at: number | string;
}

interface RunRow {
  id: string;
  workspace_id: string;
  place_key: string;
  model_use: string;
  model_id: string | null;
  release_id: string | null;
  status: string;
  scanned_count: number;
  skipped_historical_count: number;
  proposed_evidence_count: number;
  proposed_decision_count: number;
  batched_attention_ids_json: string;
  started_at: number | string;
  ended_at: number | string | null;
}

interface BatchRow {
  id: string;
  workspace_id: string;
  decision_id: string;
  owner_user_id: string;
  attention_item_id: string;
  window_key: string;
  proposed_evidence_ids_json: string;
  created_at: number | string;
  updated_at: number | string;
}

function parseStringArray(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? parsed.filter((entry): entry is string => typeof entry === "string") : [];
  } catch {
    return [];
  }
}

function placeFromRow(row: PlaceRow): StoredEvidenceExtractionPlace {
  return {
    workspaceId: row.workspace_id,
    placeKey: row.place_key,
    sourceKind: row.source_kind as EvidenceExtractionSourceKind,
    enabled: Boolean(row.enabled),
    enabledAt: row.enabled_at === null ? null : Number(row.enabled_at),
    disabledAt: row.disabled_at === null ? null : Number(row.disabled_at),
    updatedBy: row.updated_by,
    updatedAt: Number(row.updated_at),
  };
}

function runFromRow(row: RunRow): StoredEvidenceExtractionRun {
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    placeKey: row.place_key,
    modelUse: row.model_use,
    modelId: row.model_id,
    releaseId: row.release_id,
    status: row.status as EvidenceExtractionRunStatus,
    scannedCount: Number(row.scanned_count),
    skippedHistoricalCount: Number(row.skipped_historical_count),
    proposedEvidenceCount: Number(row.proposed_evidence_count),
    proposedDecisionCount: Number(row.proposed_decision_count),
    batchedAttentionIds: parseStringArray(row.batched_attention_ids_json),
    startedAt: Number(row.started_at),
    endedAt: row.ended_at === null ? null : Number(row.ended_at),
  };
}

function batchFromRow(row: BatchRow): StoredEvidenceExtractionBatch {
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    decisionId: row.decision_id,
    ownerUserId: row.owner_user_id,
    attentionItemId: row.attention_item_id,
    windowKey: row.window_key,
    proposedEvidenceIds: parseStringArray(row.proposed_evidence_ids_json),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

const PLACE_COLS = `workspace_id, place_key, source_kind, enabled, enabled_at, disabled_at, updated_by, updated_at`;
const RUN_COLS = `id, workspace_id, place_key, model_use, model_id, release_id, status, scanned_count, skipped_historical_count, proposed_evidence_count, proposed_decision_count, batched_attention_ids_json, started_at, ended_at`;
const BATCH_COLS = `id, workspace_id, decision_id, owner_user_id, attention_item_id, window_key, proposed_evidence_ids_json, created_at, updated_at`;

export function sqliteEvidenceExtraction(database: SqliteDatabase): EvidenceExtractionRepository {
  const sql = (text: string) => database.prepare(text);

  const getPlaceStmt = sql(
    `SELECT ${PLACE_COLS} FROM evidence_extraction_places WHERE workspace_id = ? AND place_key = ? AND source_kind = ?`,
  );
  const upsertPlaceStmt = sql(
    `INSERT INTO evidence_extraction_places (${PLACE_COLS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (workspace_id, place_key, source_kind) DO UPDATE SET
       enabled = excluded.enabled,
       enabled_at = excluded.enabled_at,
       disabled_at = excluded.disabled_at,
       updated_by = excluded.updated_by,
       updated_at = excluded.updated_at`,
  );

  const insertRunStmt = sql(
    `INSERT INTO evidence_extraction_runs (${RUN_COLS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const updateRunStmt = sql(
    `UPDATE evidence_extraction_runs SET
       model_id = ?, release_id = ?, status = ?, scanned_count = ?, skipped_historical_count = ?,
       proposed_evidence_count = ?, proposed_decision_count = ?, batched_attention_ids_json = ?, ended_at = ?
     WHERE workspace_id = ? AND id = ?`,
  );
  const getRunStmt = sql(
    `SELECT ${RUN_COLS} FROM evidence_extraction_runs WHERE workspace_id = ? AND id = ?`,
  );

  const getBatchByWindowStmt = sql(
    `SELECT ${BATCH_COLS} FROM evidence_extraction_batches
     WHERE workspace_id = ? AND decision_id = ? AND owner_user_id = ? AND window_key = ?`,
  );
  const upsertBatchStmt = sql(
    `INSERT INTO evidence_extraction_batches (${BATCH_COLS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (workspace_id, decision_id, owner_user_id, window_key) DO UPDATE SET
       attention_item_id = excluded.attention_item_id,
       proposed_evidence_ids_json = excluded.proposed_evidence_ids_json,
       updated_at = excluded.updated_at`,
  );
  const listBatchesForDecisionStmt = sql(
    `SELECT ${BATCH_COLS} FROM evidence_extraction_batches
     WHERE workspace_id = ? AND decision_id = ?
     ORDER BY updated_at DESC, id ASC LIMIT ?`,
  );
  const listBatchesForOwnerStmt = sql(
    `SELECT ${BATCH_COLS} FROM evidence_extraction_batches
     WHERE workspace_id = ? AND owner_user_id = ?
     ORDER BY updated_at DESC, id ASC LIMIT ?`,
  );

  return sqliteRepositoryOf<EvidenceExtractionRepository>(database, {
    getPlace: (workspaceId, placeKey, sourceKind) => {
      const row = getPlaceStmt.get(workspaceId, placeKey, sourceKind) as PlaceRow | undefined;
      return row ? placeFromRow(row) : undefined;
    },
    upsertPlace: (place) => {
      upsertPlaceStmt.run(
        place.workspaceId,
        place.placeKey,
        place.sourceKind,
        place.enabled ? 1 : 0,
        place.enabledAt,
        place.disabledAt,
        place.updatedBy,
        place.updatedAt,
      );
    },
    listPlaces: (workspaceId, filter = {}) => {
      const where = ["workspace_id = ?"];
      const params: unknown[] = [workspaceId];
      if (filter.placeKey) {
        where.push("place_key = ?");
        params.push(filter.placeKey);
      }
      if (filter.sourceKind) {
        where.push("source_kind = ?");
        params.push(filter.sourceKind);
      }
      if (filter.enabledOnly) {
        where.push("enabled = 1");
      }
      const rows = sql(
        `SELECT ${PLACE_COLS} FROM evidence_extraction_places WHERE ${where.join(" AND ")} ORDER BY place_key ASC, source_kind ASC`,
      ).all(...params) as PlaceRow[];
      return rows.map(placeFromRow);
    },

    insertRun: (run) => {
      insertRunStmt.run(
        run.id,
        run.workspaceId,
        run.placeKey,
        run.modelUse,
        run.modelId,
        run.releaseId,
        run.status,
        run.scannedCount,
        run.skippedHistoricalCount,
        run.proposedEvidenceCount,
        run.proposedDecisionCount,
        JSON.stringify(run.batchedAttentionIds),
        run.startedAt,
        run.endedAt,
      );
    },
    updateRun: (run) => {
      updateRunStmt.run(
        run.modelId,
        run.releaseId,
        run.status,
        run.scannedCount,
        run.skippedHistoricalCount,
        run.proposedEvidenceCount,
        run.proposedDecisionCount,
        JSON.stringify(run.batchedAttentionIds),
        run.endedAt,
        run.workspaceId,
        run.id,
      );
    },
    getRun: (workspaceId, id) => {
      const row = getRunStmt.get(workspaceId, id) as RunRow | undefined;
      return row ? runFromRow(row) : undefined;
    },
    listRuns: (workspaceId, filter = {}) => {
      const where = ["workspace_id = ?"];
      const params: unknown[] = [workspaceId];
      if (filter.placeKey) {
        where.push("place_key = ?");
        params.push(filter.placeKey);
      }
      params.push(filter.limit ?? 50);
      const rows = sql(
        `SELECT ${RUN_COLS} FROM evidence_extraction_runs WHERE ${where.join(" AND ")} ORDER BY started_at DESC, id ASC LIMIT ?`,
      ).all(...params) as RunRow[];
      return rows.map(runFromRow);
    },

    getBatchByWindow: (workspaceId, decisionId, ownerUserId, windowKey) => {
      const row = getBatchByWindowStmt.get(workspaceId, decisionId, ownerUserId, windowKey) as BatchRow | undefined;
      return row ? batchFromRow(row) : undefined;
    },
    upsertBatch: (batch) => {
      upsertBatchStmt.run(
        batch.id,
        batch.workspaceId,
        batch.decisionId,
        batch.ownerUserId,
        batch.attentionItemId,
        batch.windowKey,
        JSON.stringify(batch.proposedEvidenceIds),
        batch.createdAt,
        batch.updatedAt,
      );
    },
    listBatchesForDecision: (workspaceId, decisionId, limit = 50) =>
      (listBatchesForDecisionStmt.all(workspaceId, decisionId, limit) as BatchRow[]).map(batchFromRow),
    listBatchesForOwner: (workspaceId, ownerUserId, limit = 50) =>
      (listBatchesForOwnerStmt.all(workspaceId, ownerUserId, limit) as BatchRow[]).map(batchFromRow),
  });
}

export function postgresEvidenceExtraction(database: PostgresDatabase): EvidenceExtractionRepository {
  return pgRepositoryOf<EvidenceExtractionRepository>(database, {
    getPlace: async (on, workspaceId, placeKey, sourceKind) => {
      const row = (await on.query<PlaceRow>(
        `SELECT ${PLACE_COLS} FROM evidence_extraction_places WHERE workspace_id = $1 AND place_key = $2 AND source_kind = $3`,
        [workspaceId, placeKey, sourceKind],
      )).rows[0];
      return row ? placeFromRow(row) : undefined;
    },
    upsertPlace: async (on, place) => {
      await on.query(
        `INSERT INTO evidence_extraction_places (${PLACE_COLS}) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
         ON CONFLICT (workspace_id, place_key, source_kind) DO UPDATE SET
           enabled = excluded.enabled,
           enabled_at = excluded.enabled_at,
           disabled_at = excluded.disabled_at,
           updated_by = excluded.updated_by,
           updated_at = excluded.updated_at`,
        [
          place.workspaceId,
          place.placeKey,
          place.sourceKind,
          place.enabled ? 1 : 0,
          place.enabledAt,
          place.disabledAt,
          place.updatedBy,
          place.updatedAt,
        ],
      );
    },
    listPlaces: async (on, workspaceId, filter = {}) => {
      const where = ["workspace_id = $1"];
      const params: unknown[] = [workspaceId];
      if (filter.placeKey) {
        params.push(filter.placeKey);
        where.push(`place_key = $${params.length}`);
      }
      if (filter.sourceKind) {
        params.push(filter.sourceKind);
        where.push(`source_kind = $${params.length}`);
      }
      if (filter.enabledOnly) {
        where.push("enabled = 1");
      }
      return (await on.query<PlaceRow>(
        `SELECT ${PLACE_COLS} FROM evidence_extraction_places WHERE ${where.join(" AND ")} ORDER BY place_key COLLATE "C" ASC, source_kind COLLATE "C" ASC`,
        params,
      )).rows.map(placeFromRow);
    },

    insertRun: async (on, run) => {
      await on.query(
        `INSERT INTO evidence_extraction_runs (${RUN_COLS}) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)`,
        [
          run.id,
          run.workspaceId,
          run.placeKey,
          run.modelUse,
          run.modelId,
          run.releaseId,
          run.status,
          run.scannedCount,
          run.skippedHistoricalCount,
          run.proposedEvidenceCount,
          run.proposedDecisionCount,
          JSON.stringify(run.batchedAttentionIds),
          run.startedAt,
          run.endedAt,
        ],
      );
    },
    updateRun: async (on, run) => {
      await on.query(
        `UPDATE evidence_extraction_runs SET
           model_id = $1, release_id = $2, status = $3, scanned_count = $4, skipped_historical_count = $5,
           proposed_evidence_count = $6, proposed_decision_count = $7, batched_attention_ids_json = $8, ended_at = $9
         WHERE workspace_id = $10 AND id = $11`,
        [
          run.modelId,
          run.releaseId,
          run.status,
          run.scannedCount,
          run.skippedHistoricalCount,
          run.proposedEvidenceCount,
          run.proposedDecisionCount,
          JSON.stringify(run.batchedAttentionIds),
          run.endedAt,
          run.workspaceId,
          run.id,
        ],
      );
    },
    getRun: async (on, workspaceId, id) => {
      const row = (await on.query<RunRow>(
        `SELECT ${RUN_COLS} FROM evidence_extraction_runs WHERE workspace_id = $1 AND id = $2`,
        [workspaceId, id],
      )).rows[0];
      return row ? runFromRow(row) : undefined;
    },
    listRuns: async (on, workspaceId, filter = {}) => {
      const where = ["workspace_id = $1"];
      const params: unknown[] = [workspaceId];
      if (filter.placeKey) {
        params.push(filter.placeKey);
        where.push(`place_key = $${params.length}`);
      }
      params.push(filter.limit ?? 50);
      return (await on.query<RunRow>(
        `SELECT ${RUN_COLS} FROM evidence_extraction_runs WHERE ${where.join(" AND ")} ORDER BY started_at DESC, id COLLATE "C" ASC LIMIT $${params.length}`,
        params,
      )).rows.map(runFromRow);
    },

    getBatchByWindow: async (on, workspaceId, decisionId, ownerUserId, windowKey) => {
      const row = (await on.query<BatchRow>(
        `SELECT ${BATCH_COLS} FROM evidence_extraction_batches
         WHERE workspace_id = $1 AND decision_id = $2 AND owner_user_id = $3 AND window_key = $4`,
        [workspaceId, decisionId, ownerUserId, windowKey],
      )).rows[0];
      return row ? batchFromRow(row) : undefined;
    },
    upsertBatch: async (on, batch) => {
      await on.query(
        `INSERT INTO evidence_extraction_batches (${BATCH_COLS}) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
         ON CONFLICT (workspace_id, decision_id, owner_user_id, window_key) DO UPDATE SET
           attention_item_id = excluded.attention_item_id,
           proposed_evidence_ids_json = excluded.proposed_evidence_ids_json,
           updated_at = excluded.updated_at`,
        [
          batch.id,
          batch.workspaceId,
          batch.decisionId,
          batch.ownerUserId,
          batch.attentionItemId,
          batch.windowKey,
          JSON.stringify(batch.proposedEvidenceIds),
          batch.createdAt,
          batch.updatedAt,
        ],
      );
    },
    listBatchesForDecision: async (on, workspaceId, decisionId, limit = 50) =>
      (await on.query<BatchRow>(
        `SELECT ${BATCH_COLS} FROM evidence_extraction_batches
         WHERE workspace_id = $1 AND decision_id = $2
         ORDER BY updated_at DESC, id COLLATE "C" ASC LIMIT $3`,
        [workspaceId, decisionId, limit],
      )).rows.map(batchFromRow),
    listBatchesForOwner: async (on, workspaceId, ownerUserId, limit = 50) =>
      (await on.query<BatchRow>(
        `SELECT ${BATCH_COLS} FROM evidence_extraction_batches
         WHERE workspace_id = $1 AND owner_user_id = $2
         ORDER BY updated_at DESC, id COLLATE "C" ASC LIMIT $3`,
        [workspaceId, ownerUserId, limit],
      )).rows.map(batchFromRow),
  });
}
