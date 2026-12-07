import type {
  LearningCapture, LearningCaptureMode, LearningCapturePolicy, LearningDatasetDefinition, LearningDatasetKind,
  LearningErasureRecord, LearningExportJob, LearningOutcome, LearningPolicyScope, LearningRelease,
  LearningReleaseContributor, LearningReleaseSample, LearningRolloutStatus, LearningSampleReviewStatus,
  LearningUserOptOut, ModelEvaluationRecord, ModelRolloutRule,
} from "@open-workspace/core/learning";
import { token } from "@open-workspace/server-core/module";

/*
 * Persistence contract for BP54 (Learning Data for Organization's Own Models, migrations 620-624).
 * Implemented on both SQLite and PostgreSQL in `platform/database`, and in-memory for unit tests.
 */

export interface LearningCaptureFilter {
  app?: string;
  departmentId?: string;
  userId?: string;
  captureMode?: LearningCaptureMode;
  outcome?: LearningOutcome;
  provider?: string;
  from?: number;
  to?: number;
  limit?: number;
}

export interface LearningSampleFilter {
  reviewStatus?: LearningSampleReviewStatus;
  sampleKind?: LearningDatasetKind;
  limit?: number;
}

export interface LearningRolloutFilter {
  useId?: string;
  status?: LearningRolloutStatus;
}

export interface LearningStore {
  listPolicies(workspace: string): Promise<LearningCapturePolicy[]>;
  getPolicy(workspace: string, scopeType: LearningPolicyScope, scopeId: string, app: string): Promise<LearningCapturePolicy | undefined>;
  putPolicy(policy: LearningCapturePolicy): Promise<void>;

  getOptOut(workspace: string, userId: string): Promise<LearningUserOptOut | undefined>;
  listOptOuts(workspace: string): Promise<LearningUserOptOut[]>;
  putOptOut(optOut: LearningUserOptOut): Promise<void>;

  addCapture(capture: LearningCapture): Promise<void>;
  getCapture(workspace: string, id: string): Promise<LearningCapture | undefined>;
  listCaptures(workspace: string, filter?: LearningCaptureFilter): Promise<LearningCapture[]>;
  markSourceDeleted(workspace: string, resourceType: string, resourceId: string): Promise<number>;
  deleteCapture(workspace: string, id: string): Promise<boolean>;
  deleteCapturesByUser(workspace: string, userId: string): Promise<number>;
  hasCaptureForSource(workspace: string, userId: string, sourceResourceId: string): Promise<boolean>;

  listDatasets(workspace: string): Promise<LearningDatasetDefinition[]>;
  getDataset(workspace: string, id: string): Promise<LearningDatasetDefinition | undefined>;
  putDataset(dataset: LearningDatasetDefinition): Promise<void>;
  deleteDataset(workspace: string, id: string): Promise<boolean>;

  listReleases(workspace: string, datasetId?: string): Promise<LearningRelease[]>;
  getRelease(workspace: string, id: string): Promise<LearningRelease | undefined>;
  nextReleaseNumber(workspace: string, datasetId: string): Promise<number>;
  putRelease(release: LearningRelease): Promise<void>;

  putSample(sample: LearningReleaseSample): Promise<void>;
  getSample(workspace: string, releaseId: string, sampleId: string): Promise<LearningReleaseSample | undefined>;
  listSamples(workspace: string, releaseId: string, filter?: LearningSampleFilter): Promise<LearningReleaseSample[]>;
  deleteSamplesByCapture(workspace: string, captureId: string): Promise<number>;
  deleteSamplesByCaptures(workspace: string, captureIds: readonly string[]): Promise<number>;
  deleteSamplesByUser(workspace: string, userId: string): Promise<number>;

  putContributor(contributor: LearningReleaseContributor): Promise<void>;
  listContributors(workspace: string, releaseId: string): Promise<LearningReleaseContributor[]>;
  releasesForUser(workspace: string, userId: string): Promise<{ release: LearningRelease; sampleCount: number }[]>;

  putExport(job: LearningExportJob): Promise<void>;
  getExport(workspace: string, id: string): Promise<LearningExportJob | undefined>;
  listExports(workspace: string, releaseId?: string): Promise<LearningExportJob[]>;

  addErasure(record: LearningErasureRecord): Promise<void>;
  listErasures(workspace: string, userId?: string): Promise<LearningErasureRecord[]>;
  isUserErased(workspace: string, userId: string): Promise<boolean>;
  erasedUserIds(workspace: string): Promise<string[]>;

  putEvaluation(evaluation: ModelEvaluationRecord): Promise<void>;
  getEvaluation(workspace: string, id: string): Promise<ModelEvaluationRecord | undefined>;
  listEvaluations(workspace: string, useId?: string): Promise<ModelEvaluationRecord[]>;

  putRollout(rollout: ModelRolloutRule): Promise<void>;
  getRollout(workspace: string, id: string): Promise<ModelRolloutRule | undefined>;
  listRollouts(workspace: string, filter?: LearningRolloutFilter): Promise<ModelRolloutRule[]>;
}

export interface LearningRepository extends LearningStore {
  atomically<T>(work: (store: LearningStore) => Promise<T>): Promise<T>;
}

export const LEARNING_REPOSITORY = token<LearningRepository>(
  "models.learning.repository",
  "where learning capture policies, captures, datasets, releases, exports, erasures, evaluations and rollouts are kept",
);

const clone = <T>(value: T): T => structuredClone(value);

/** In-memory LearningRepository for unit tests that run without SQLite or PostgreSQL. */
export function memoryLearning(): LearningRepository {
  const policies = new Map<string, LearningCapturePolicy>();
  const optOuts = new Map<string, LearningUserOptOut>();
  const captures = new Map<string, LearningCapture>();
  const datasets = new Map<string, LearningDatasetDefinition>();
  const releases = new Map<string, LearningRelease>();
  const samples = new Map<string, LearningReleaseSample>();
  const contributors = new Map<string, LearningReleaseContributor>();
  const exportsMap = new Map<string, LearningExportJob>();
  const erasures: LearningErasureRecord[] = [];
  const evaluations = new Map<string, ModelEvaluationRecord>();
  const rollouts = new Map<string, ModelRolloutRule>();

  const policyKey = (w: string, st: string, si: string, app: string) => `${w}\0${st}\0${si}\0${app}`;
  const optOutKey = (w: string, u: string) => `${w}\0${u}`;
  const scopedKey = (w: string, id: string) => `${w}\0${id}`;
  const sampleKey = (w: string, r: string, id: string) => `${w}\0${r}\0${id}`;
  const contribKey = (w: string, r: string, u: string) => `${w}\0${r}\0${u}`;

  const store: LearningStore = {
    async listPolicies(workspace) {
      return [...policies.values()].filter((p) => p.workspace === workspace).sort((a, b) =>
        a.scopeType.localeCompare(b.scopeType) || a.scopeId.localeCompare(b.scopeId) || a.app.localeCompare(b.app)).map(clone);
    },
    async getPolicy(workspace, scopeType, scopeId, app) {
      const found = policies.get(policyKey(workspace, scopeType, scopeId, app));
      return found ? clone(found) : undefined;
    },
    async putPolicy(policy) {
      policies.set(policyKey(policy.workspace, policy.scopeType, policy.scopeId, policy.app), clone(policy));
    },

    async getOptOut(workspace, userId) {
      const found = optOuts.get(optOutKey(workspace, userId));
      return found ? clone(found) : undefined;
    },
    async listOptOuts(workspace) {
      return [...optOuts.values()].filter((o) => o.workspace === workspace).sort((a, b) => a.userId.localeCompare(b.userId)).map(clone);
    },
    async putOptOut(optOut) {
      optOuts.set(optOutKey(optOut.workspace, optOut.userId), clone(optOut));
    },

    async addCapture(capture) {
      captures.set(scopedKey(capture.workspace, capture.id), clone(capture));
    },
    async getCapture(workspace, id) {
      const found = captures.get(scopedKey(workspace, id));
      return found ? clone(found) : undefined;
    },
    async listCaptures(workspace, filter = {}) {
      const limit = filter.limit ?? 500;
      return [...captures.values()]
        .filter((c) => c.workspace === workspace
          && (!filter.app || c.app === filter.app)
          && (!filter.departmentId || c.departmentId === filter.departmentId)
          && (!filter.userId || c.userId === filter.userId)
          && (!filter.captureMode || c.captureMode === filter.captureMode)
          && (!filter.outcome || c.outcome === filter.outcome)
          && (!filter.provider || c.provider === filter.provider)
          && (filter.from === undefined || c.createdAt >= filter.from)
          && (filter.to === undefined || c.createdAt <= filter.to))
        .sort((a, b) => b.createdAt - a.createdAt || a.id.localeCompare(b.id))
        .slice(0, limit)
        .map(clone);
    },
    async markSourceDeleted(workspace, resourceType, resourceId) {
      let count = 0;
      for (const entry of captures.values()) {
        if (entry.workspace === workspace && entry.sourceResourceType === resourceType && entry.sourceResourceId === resourceId && !entry.deletedSinceCapture) {
          entry.deletedSinceCapture = true;
          count++;
        }
      }
      return count;
    },
    async deleteCapture(workspace, id) {
      return captures.delete(scopedKey(workspace, id));
    },
    async deleteCapturesByUser(workspace, userId) {
      let count = 0;
      for (const [k, entry] of captures) {
        if (entry.workspace === workspace && entry.userId === userId) {
          captures.delete(k);
          count++;
        }
      }
      return count;
    },
    async hasCaptureForSource(workspace, userId, sourceResourceId) {
      for (const entry of captures.values()) {
        if (entry.workspace === workspace && entry.userId === userId && entry.sourceResourceId === sourceResourceId) {
          return true;
        }
      }
      return false;
    },

    async listDatasets(workspace) {
      return [...datasets.values()].filter((d) => d.workspace === workspace).sort((a, b) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id)).map(clone);
    },
    async getDataset(workspace, id) {
      const found = datasets.get(scopedKey(workspace, id));
      return found ? clone(found) : undefined;
    },
    async putDataset(dataset) {
      datasets.set(scopedKey(dataset.workspace, dataset.id), clone(dataset));
    },
    async deleteDataset(workspace, id) {
      const existed = datasets.delete(scopedKey(workspace, id));
      if (existed) {
        for (const [rk, rel] of releases) {
          if (rel.workspace === workspace && rel.datasetId === id) {
            releases.delete(rk);
            for (const [sk, s] of samples) if (s.workspace === workspace && s.releaseId === rel.id) samples.delete(sk);
            for (const [ck, c] of contributors) if (c.workspace === workspace && c.releaseId === rel.id) contributors.delete(ck);
            for (const [ek, e] of exportsMap) if (e.workspace === workspace && e.releaseId === rel.id) exportsMap.delete(ek);
            for (const [evk, ev] of evaluations) if (ev.workspace === workspace && ev.releaseId === rel.id) evaluations.delete(evk);
          }
        }
      }
      return existed;
    },

    async listReleases(workspace, datasetId) {
      return [...releases.values()]
        .filter((r) => r.workspace === workspace && (!datasetId || r.datasetId === datasetId))
        .sort((a, b) => b.createdAt - a.createdAt || b.releaseNumber - a.releaseNumber || a.id.localeCompare(b.id))
        .map(clone);
    },
    async getRelease(workspace, id) {
      const found = releases.get(scopedKey(workspace, id));
      return found ? clone(found) : undefined;
    },
    async nextReleaseNumber(workspace, datasetId) {
      let max = 0;
      for (const rel of releases.values()) {
        if (rel.workspace === workspace && rel.datasetId === datasetId && rel.releaseNumber > max) max = rel.releaseNumber;
      }
      return max + 1;
    },
    async putRelease(release) {
      releases.set(scopedKey(release.workspace, release.id), clone(release));
    },

    async putSample(sample) {
      samples.set(sampleKey(sample.workspace, sample.releaseId, sample.id), clone(sample));
    },
    async getSample(workspace, releaseId, sampleId) {
      const found = samples.get(sampleKey(workspace, releaseId, sampleId));
      return found ? clone(found) : undefined;
    },
    async listSamples(workspace, releaseId, filter = {}) {
      const limit = filter.limit ?? 500;
      return [...samples.values()]
        .filter((s) => s.workspace === workspace && s.releaseId === releaseId
          && (!filter.reviewStatus || s.reviewStatus === filter.reviewStatus)
          && (!filter.sampleKind || s.sampleKind === filter.sampleKind))
        .sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id))
        .slice(0, limit)
        .map(clone);
    },

    async deleteSamplesByCapture(workspace, captureId) {
      let count = 0;
      for (const [k, sample] of samples) {
        if (sample.workspace === workspace && sample.captureId === captureId) {
          samples.delete(k);
          count++;
        }
      }
      return count;
    },
    async deleteSamplesByCaptures(workspace, captureIds) {
      if (!captureIds.length) return 0;
      const set = new Set(captureIds);
      let count = 0;
      for (const [k, sample] of samples) {
        if (sample.workspace === workspace && sample.captureId && set.has(sample.captureId)) {
          samples.delete(k);
          count++;
        }
      }
      return count;
    },
    async deleteSamplesByUser(workspace, userId) {
      const userCaptureIds = new Set<string>();
      for (const cap of captures.values()) {
        if (cap.workspace === workspace && cap.userId === userId) userCaptureIds.add(cap.id);
      }
      if (!userCaptureIds.size) return 0;
      let count = 0;
      for (const [k, sample] of samples) {
        if (sample.workspace === workspace && sample.captureId && userCaptureIds.has(sample.captureId)) {
          samples.delete(k);
          count++;
        }
      }
      return count;
    },

    async putContributor(contributor) {
      contributors.set(contribKey(contributor.workspace, contributor.releaseId, contributor.userId), clone(contributor));
    },
    async listContributors(workspace, releaseId) {
      return [...contributors.values()].filter((c) => c.workspace === workspace && c.releaseId === releaseId).map(clone);
    },
    async releasesForUser(workspace, userId) {
      const out: { release: LearningRelease; sampleCount: number }[] = [];
      for (const c of contributors.values()) {
        if (c.workspace === workspace && c.userId === userId) {
          const rel = releases.get(scopedKey(workspace, c.releaseId));
          if (rel) out.push({ release: clone(rel), sampleCount: c.sampleCount });
        }
      }
      return out.sort((a, b) => b.release.createdAt - a.release.createdAt || a.release.id.localeCompare(b.release.id));
    },

    async putExport(job) {
      exportsMap.set(scopedKey(job.workspace, job.id), clone(job));
    },
    async getExport(workspace, id) {
      const found = exportsMap.get(scopedKey(workspace, id));
      return found ? clone(found) : undefined;
    },
    async listExports(workspace, releaseId) {
      return [...exportsMap.values()]
        .filter((e) => e.workspace === workspace && (!releaseId || e.releaseId === releaseId))
        .sort((a, b) => b.createdAt - a.createdAt || a.id.localeCompare(b.id))
        .map(clone);
    },

    async addErasure(record) {
      erasures.push(clone(record));
    },
    async listErasures(workspace, userId) {
      return erasures
        .filter((e) => e.workspace === workspace && (!userId || e.userId === userId))
        .sort((a, b) => b.createdAt - a.createdAt || a.id.localeCompare(b.id))
        .map(clone);
    },
    async isUserErased(workspace, userId) {
      return erasures.some((e) => e.workspace === workspace && e.userId === userId);
    },
    async erasedUserIds(workspace) {
      return [...new Set(erasures.filter((e) => e.workspace === workspace).map((e) => e.userId))].sort();
    },

    async putEvaluation(evaluation) {
      evaluations.set(scopedKey(evaluation.workspace, evaluation.id), clone(evaluation));
    },
    async getEvaluation(workspace, id) {
      const found = evaluations.get(scopedKey(workspace, id));
      return found ? clone(found) : undefined;
    },
    async listEvaluations(workspace, useId) {
      return [...evaluations.values()]
        .filter((e) => e.workspace === workspace && (!useId || e.useId === useId))
        .sort((a, b) => b.createdAt - a.createdAt || a.id.localeCompare(b.id))
        .map(clone);
    },

    async putRollout(rollout) {
      rollouts.set(scopedKey(rollout.workspace, rollout.id), clone(rollout));
    },
    async getRollout(workspace, id) {
      const found = rollouts.get(scopedKey(workspace, id));
      return found ? clone(found) : undefined;
    },
    async listRollouts(workspace, filter = {}) {
      return [...rollouts.values()]
        .filter((r) => r.workspace === workspace
          && (!filter.useId || r.useId === filter.useId)
          && (!filter.status || r.status === filter.status))
        .sort((a, b) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id))
        .map(clone);
    },
  };

  return {
    ...store,
    atomically: async (work) => work(store),
  };
}
