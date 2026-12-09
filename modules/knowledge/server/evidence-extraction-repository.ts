import type {
  EvidenceExtractionRepository,
  StoredEvidenceExtractionBatch,
  StoredEvidenceExtractionPlace,
  StoredEvidenceExtractionRun,
} from "@open-workspace/server-core/evidence-extraction";
import { EVIDENCE_EXTRACTION_REPOSITORY } from "@open-workspace/server-core/evidence-extraction";

export {
  EVIDENCE_EXTRACTION_REPOSITORY,
  type EvidenceExtractionRepository,
  type StoredEvidenceExtractionBatch,
  type StoredEvidenceExtractionPlace,
  type StoredEvidenceExtractionRun,
};

/*
 * In-memory implementation of `EvidenceExtractionRepository` for isolated unit tests and
 * deployments starting without a database-bound repository (BP92).
 */

export function memoryEvidenceExtractionRepository(): EvidenceExtractionRepository {
  const places = new Map<string, StoredEvidenceExtractionPlace>();
  const runs = new Map<string, StoredEvidenceExtractionRun>();
  const batches = new Map<string, StoredEvidenceExtractionBatch>();

  const placeKeyOf = (workspaceId: string, placeKey: string, sourceKind: string) =>
    `${workspaceId}\u0000${placeKey}\u0000${sourceKind}`;
  const runKeyOf = (workspaceId: string, id: string) => `${workspaceId}\u0000${id}`;
  const batchWindowKeyOf = (workspaceId: string, decisionId: string, ownerUserId: string, windowKey: string) =>
    `${workspaceId}\u0000${decisionId}\u0000${ownerUserId}\u0000${windowKey}`;

  const clonePlace = (p: StoredEvidenceExtractionPlace): StoredEvidenceExtractionPlace => ({ ...p });
  const cloneRun = (r: StoredEvidenceExtractionRun): StoredEvidenceExtractionRun => ({
    ...r,
    batchedAttentionIds: [...r.batchedAttentionIds],
  });
  const cloneBatch = (b: StoredEvidenceExtractionBatch): StoredEvidenceExtractionBatch => ({
    ...b,
    proposedEvidenceIds: [...b.proposedEvidenceIds],
  });

  let queue: Promise<void> = Promise.resolve();
  const repo: EvidenceExtractionRepository = {
    async atomically<T>(work: (store: EvidenceExtractionRepository) => Promise<T>): Promise<T> {
      const prev = queue;
      let release!: () => void;
      queue = new Promise<void>((resolve) => {
        release = resolve;
      });
      await prev;
      try {
        return await work(repo);
      } finally {
        release();
      }
    },

    async getPlace(workspaceId, placeKey, sourceKind) {
      const found = places.get(placeKeyOf(workspaceId, placeKey, sourceKind));
      return found ? clonePlace(found) : undefined;
    },

    async upsertPlace(place) {
      places.set(placeKeyOf(place.workspaceId, place.placeKey, place.sourceKind), clonePlace(place));
    },

    async listPlaces(workspaceId, filter = {}) {
      const out: StoredEvidenceExtractionPlace[] = [];
      for (const entry of places.values()) {
        if (entry.workspaceId !== workspaceId) continue;
        if (filter.placeKey && entry.placeKey !== filter.placeKey) continue;
        if (filter.sourceKind && entry.sourceKind !== filter.sourceKind) continue;
        if (filter.enabledOnly && !entry.enabled) continue;
        out.push(clonePlace(entry));
      }
      return out.sort((a, b) => a.placeKey.localeCompare(b.placeKey) || a.sourceKind.localeCompare(b.sourceKind));
    },

    async insertRun(run) {
      runs.set(runKeyOf(run.workspaceId, run.id), cloneRun(run));
    },

    async updateRun(run) {
      const key = runKeyOf(run.workspaceId, run.id);
      if (runs.has(key)) runs.set(key, cloneRun(run));
    },

    async getRun(workspaceId, id) {
      const found = runs.get(runKeyOf(workspaceId, id));
      return found ? cloneRun(found) : undefined;
    },

    async listRuns(workspaceId, filter = {}) {
      const out: StoredEvidenceExtractionRun[] = [];
      for (const entry of runs.values()) {
        if (entry.workspaceId !== workspaceId) continue;
        if (filter.placeKey && entry.placeKey !== filter.placeKey) continue;
        out.push(cloneRun(entry));
      }
      out.sort((a, b) => b.startedAt - a.startedAt || a.id.localeCompare(b.id));
      return out.slice(0, filter.limit ?? 50);
    },

    async getBatchByWindow(workspaceId, decisionId, ownerUserId, windowKey) {
      const found = batches.get(batchWindowKeyOf(workspaceId, decisionId, ownerUserId, windowKey));
      return found ? cloneBatch(found) : undefined;
    },

    async upsertBatch(batch) {
      const key = batchWindowKeyOf(batch.workspaceId, batch.decisionId, batch.ownerUserId, batch.windowKey);
      const existing = batches.get(key);
      if (existing) {
        batches.set(key, cloneBatch({
          ...existing,
          attentionItemId: batch.attentionItemId,
          proposedEvidenceIds: [...batch.proposedEvidenceIds],
          updatedAt: batch.updatedAt,
        }));
      } else {
        batches.set(key, cloneBatch(batch));
      }
    },

    async listBatchesForDecision(workspaceId, decisionId, limit = 50) {
      const out: StoredEvidenceExtractionBatch[] = [];
      for (const entry of batches.values()) {
        if (entry.workspaceId !== workspaceId || entry.decisionId !== decisionId) continue;
        out.push(cloneBatch(entry));
      }
      out.sort((a, b) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id));
      return out.slice(0, limit);
    },

    async listBatchesForOwner(workspaceId, ownerUserId, limit = 50) {
      const out: StoredEvidenceExtractionBatch[] = [];
      for (const entry of batches.values()) {
        if (entry.workspaceId !== workspaceId || entry.ownerUserId !== ownerUserId) continue;
        out.push(cloneBatch(entry));
      }
      out.sort((a, b) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id));
      return out.slice(0, limit);
    },
  };

  return repo;
}
