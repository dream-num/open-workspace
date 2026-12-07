import type {
  AiReleaseRecord,
  AiReleaseStatus,
  LearningConsentAckRecord,
  LearningProposalKind,
  LearningProposalRecord,
  LearningProposalScope,
  LearningProposalStatus,
  ModelCallTraceRecord,
  ModelTaskCard,
  ProcessCatalogEntry,
  ProcessInstanceRecord,
  ReleaseReplayRecord,
  ReleaseRolloutRecord,
  ReleaseRolloutStatus,
  TrainedAssetRecord,
  TrainedAssetStatus,
} from "@open-workspace/core/process-ops";
import { token } from "@open-workspace/server-core/module";

/*
 * Persistence contract for BP59: Part M (Process Operations / LLMOps) + Part L (Learning Loop & Specialist Models),
 * migrations 665-674. Implemented on SQLite and PostgreSQL in `platform/database`, and in-memory for unit tests.
 *
 * Privacy invariant (L.6): `ModelCallTraceFilter` intentionally exposes NO `userId` filter!
 */

export interface ModelCallTraceFilter {
  useId?: string;
  taskId?: string;
  processId?: string;
  releaseId?: string;
  departmentId?: string;
  correlationId?: string;
  status?: ModelCallTraceRecord["status"];
  from?: number;
  to?: number;
  limit?: number;
}

export interface ProcessInstanceFilter {
  processId?: string;
  departmentId?: string;
  from?: number;
  to?: number;
  limit?: number;
}

export interface LearningProposalFilter {
  kind?: LearningProposalKind;
  targetScope?: LearningProposalScope;
  targetUserId?: string;
  status?: LearningProposalStatus;
  limit?: number;
}

export interface ProcessOpsStore {
  // Releases (665)
  listAiReleases(workspace: string, status?: AiReleaseStatus): Promise<AiReleaseRecord[]>;
  getAiRelease(workspace: string, id: string): Promise<AiReleaseRecord | undefined>;
  getActiveAiRelease(workspace: string): Promise<AiReleaseRecord | undefined>;
  nextAiReleaseVersion(workspace: string): Promise<number>;
  putAiRelease(release: AiReleaseRecord): Promise<void>;

  // Replays (666)
  listReplays(workspace: string, releaseId?: string): Promise<ReleaseReplayRecord[]>;
  getReplay(workspace: string, id: string): Promise<ReleaseReplayRecord | undefined>;
  putReplay(replay: ReleaseReplayRecord): Promise<void>;

  // Release rollouts (667)
  listReleaseRollouts(workspace: string, filter?: { releaseId?: string; status?: ReleaseRolloutStatus }): Promise<ReleaseRolloutRecord[]>;
  listAllActiveReleaseRollouts(): Promise<ReleaseRolloutRecord[]>;
  getReleaseRollout(workspace: string, id: string): Promise<ReleaseRolloutRecord | undefined>;
  putReleaseRollout(rollout: ReleaseRolloutRecord): Promise<void>;

  // Call traces (668) — intentionally NO userId filter (L.6)
  addCallTrace(trace: ModelCallTraceRecord): Promise<void>;
  getCallTrace(workspace: string, id: string): Promise<ModelCallTraceRecord | undefined>;
  listCallTraces(workspace: string, filter?: ModelCallTraceFilter): Promise<ModelCallTraceRecord[]>;
  purgeOldCallTraces(workspace: string, olderThan: number): Promise<number>;

  // Tasks under uses (669)
  listTasks(workspace: string, useId?: string): Promise<ModelTaskCard[]>;
  getTask(workspace: string, id: string): Promise<ModelTaskCard | undefined>;
  putTask(task: ModelTaskCard): Promise<void>;
  deleteTask(workspace: string, id: string): Promise<boolean>;

  // Process catalog (670) & instances (671)
  listProcesses(workspace: string): Promise<ProcessCatalogEntry[]>;
  getProcess(workspace: string, id: string): Promise<ProcessCatalogEntry | undefined>;
  getProcessBySlug(workspace: string, slug: string): Promise<ProcessCatalogEntry | undefined>;
  putProcess(process: ProcessCatalogEntry): Promise<void>;

  addProcessInstance(instance: ProcessInstanceRecord): Promise<void>;
  listProcessInstances(workspace: string, filter?: ProcessInstanceFilter): Promise<ProcessInstanceRecord[]>;

  // Fast-loop learning proposals (672)
  listProposals(workspace: string, filter?: LearningProposalFilter): Promise<LearningProposalRecord[]>;
  getProposal(workspace: string, id: string): Promise<LearningProposalRecord | undefined>;
  putProposal(proposal: LearningProposalRecord): Promise<void>;

  // Regional duty acknowledgments (673)
  listConsentAcks(workspace: string): Promise<LearningConsentAckRecord[]>;
  getConsentAck(workspace: string, departmentId: string): Promise<LearningConsentAckRecord | undefined>;
  putConsentAck(ack: LearningConsentAckRecord): Promise<void>;

  // Trained specialist model assets (674)
  listTrainedAssets(workspace: string, status?: TrainedAssetStatus): Promise<TrainedAssetRecord[]>;
  getTrainedAsset(workspace: string, id: string): Promise<TrainedAssetRecord | undefined>;
  putTrainedAsset(asset: TrainedAssetRecord): Promise<void>;
}

export interface ProcessOpsRepository extends ProcessOpsStore {
  atomically<T>(work: (store: ProcessOpsStore) => Promise<T>): Promise<T>;
}

export const PROCESS_OPS_REPOSITORY = token<ProcessOpsRepository>(
  "models.process-ops.repository",
  "where AI configuration releases, sandbox replays, release rollouts, call traces, tasks, processes, learning proposals, consent acks and trained assets are kept",
);

const clone = <T>(v: T): T => structuredClone(v);

export function memoryProcessOps(): ProcessOpsRepository {
  const releases = new Map<string, AiReleaseRecord>();
  const replays = new Map<string, ReleaseReplayRecord>();
  const rollouts = new Map<string, ReleaseRolloutRecord>();
  const traces = new Map<string, ModelCallTraceRecord>();
  const tasks = new Map<string, ModelTaskCard>();
  const processes = new Map<string, ProcessCatalogEntry>();
  const instances = new Map<string, ProcessInstanceRecord>();
  const proposals = new Map<string, LearningProposalRecord>();
  const consents = new Map<string, LearningConsentAckRecord>();
  const assets = new Map<string, TrainedAssetRecord>();

  const k = (w: string, id: string) => `${w}\0${id}`;

  const store: ProcessOpsStore = {
    async listAiReleases(workspace, status) {
      return [...releases.values()]
        .filter((r) => r.workspace === workspace && (!status || r.status === status))
        .sort((a, b) => b.versionNumber - a.versionNumber || a.id.localeCompare(b.id))
        .map(clone);
    },
    async getAiRelease(workspace, id) {
      const f = releases.get(k(workspace, id));
      return f ? clone(f) : undefined;
    },
    async getActiveAiRelease(workspace) {
      const active = [...releases.values()]
        .filter((r) => r.workspace === workspace && r.status === "active")
        .sort((a, b) => b.versionNumber - a.versionNumber)[0];
      return active ? clone(active) : undefined;
    },
    async nextAiReleaseVersion(workspace) {
      let max = 0;
      for (const r of releases.values()) {
        if (r.workspace === workspace && r.versionNumber > max) max = r.versionNumber;
      }
      return max + 1;
    },
    async putAiRelease(release) {
      releases.set(k(release.workspace, release.id), clone(release));
    },

    async listReplays(workspace, releaseId) {
      return [...replays.values()]
        .filter((r) => r.workspace === workspace && (!releaseId || r.releaseId === releaseId))
        .sort((a, b) => b.ranAt - a.ranAt || a.id.localeCompare(b.id))
        .map(clone);
    },
    async getReplay(workspace, id) {
      const f = replays.get(k(workspace, id));
      return f ? clone(f) : undefined;
    },
    async putReplay(replay) {
      replays.set(k(replay.workspace, replay.id), clone(replay));
    },

    async listReleaseRollouts(workspace, filter = {}) {
      return [...rollouts.values()]
        .filter((r) => r.workspace === workspace
          && (!filter.releaseId || r.releaseId === filter.releaseId)
          && (!filter.status || r.status === filter.status))
        .sort((a, b) => b.startedAt - a.startedAt || a.id.localeCompare(b.id))
        .map(clone);
    },
    async listAllActiveReleaseRollouts() {
      return [...rollouts.values()]
        .filter((r) => r.status === "active")
        .sort((a, b) => b.startedAt - a.startedAt || a.id.localeCompare(b.id))
        .map(clone);
    },
    async getReleaseRollout(workspace, id) {
      const f = rollouts.get(k(workspace, id));
      return f ? clone(f) : undefined;
    },
    async putReleaseRollout(rollout) {
      rollouts.set(k(rollout.workspace, rollout.id), clone(rollout));
    },

    async addCallTrace(trace) {
      traces.set(k(trace.workspace, trace.id), clone(trace));
    },
    async getCallTrace(workspace, id) {
      const f = traces.get(k(workspace, id));
      return f ? clone(f) : undefined;
    },
    async listCallTraces(workspace, filter = {}) {
      const limit = filter.limit ?? 200;
      return [...traces.values()]
        .filter((t) => t.workspace === workspace
          && (!filter.useId || t.useId === filter.useId)
          && (!filter.taskId || t.taskId === filter.taskId)
          && (!filter.processId || t.processId === filter.processId)
          && (!filter.releaseId || t.releaseId === filter.releaseId)
          && (!filter.departmentId || t.departmentId === filter.departmentId)
          && (!filter.correlationId || t.correlationId === filter.correlationId)
          && (!filter.status || t.status === filter.status)
          && (filter.from === undefined || t.createdAt >= filter.from)
          && (filter.to === undefined || t.createdAt <= filter.to))
        .sort((a, b) => b.createdAt - a.createdAt || a.id.localeCompare(b.id))
        .slice(0, limit)
        .map(clone);
    },
    async purgeOldCallTraces(workspace, olderThan) {
      let n = 0;
      for (const [key, trace] of traces) {
        if (trace.workspace === workspace && trace.createdAt < olderThan) {
          traces.delete(key);
          n += 1;
        }
      }
      return n;
    },

    async listTasks(workspace, useId) {
      return [...tasks.values()]
        .filter((t) => t.workspace === workspace && (!useId || t.useId === useId))
        .sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id))
        .map(clone);
    },
    async getTask(workspace, id) {
      const f = tasks.get(k(workspace, id));
      return f ? clone(f) : undefined;
    },
    async putTask(task) {
      tasks.set(k(task.workspace, task.id), clone(task));
    },
    async deleteTask(workspace, id) {
      return tasks.delete(k(workspace, id));
    },

    async listProcesses(workspace) {
      return [...processes.values()]
        .filter((p) => p.workspace === workspace)
        .sort((a, b) => a.name.localeCompare(b.name) || a.slug.localeCompare(b.slug))
        .map(clone);
    },
    async getProcess(workspace, id) {
      const f = processes.get(k(workspace, id));
      return f ? clone(f) : undefined;
    },
    async getProcessBySlug(workspace, slug) {
      const f = [...processes.values()].find((p) => p.workspace === workspace && p.slug === slug);
      return f ? clone(f) : undefined;
    },
    async putProcess(process) {
      processes.set(k(process.workspace, process.id), clone(process));
    },

    async addProcessInstance(instance) {
      instances.set(k(instance.workspace, instance.id), clone(instance));
    },
    async listProcessInstances(workspace, filter = {}) {
      const limit = filter.limit ?? 1000;
      return [...instances.values()]
        .filter((i) => i.workspace === workspace
          && (!filter.processId || i.processId === filter.processId)
          && (!filter.departmentId || i.departmentId === filter.departmentId)
          && (filter.from === undefined || i.startedAt >= filter.from)
          && (filter.to === undefined || i.startedAt <= filter.to))
        .sort((a, b) => b.startedAt - a.startedAt || a.id.localeCompare(b.id))
        .slice(0, limit)
        .map(clone);
    },

    async listProposals(workspace, filter = {}) {
      const limit = filter.limit ?? 200;
      return [...proposals.values()]
        .filter((p) => p.workspace === workspace
          && (!filter.kind || p.kind === filter.kind)
          && (!filter.targetScope || p.targetScope === filter.targetScope)
          && (!filter.targetUserId || p.targetUserId === filter.targetUserId)
          && (!filter.status || p.status === filter.status))
        .sort((a, b) => b.createdAt - a.createdAt || a.id.localeCompare(b.id))
        .slice(0, limit)
        .map(clone);
    },
    async getProposal(workspace, id) {
      const f = proposals.get(k(workspace, id));
      return f ? clone(f) : undefined;
    },
    async putProposal(proposal) {
      proposals.set(k(proposal.workspace, proposal.id), clone(proposal));
    },

    async listConsentAcks(workspace) {
      return [...consents.values()]
        .filter((c) => c.workspace === workspace)
        .sort((a, b) => a.departmentId.localeCompare(b.departmentId))
        .map(clone);
    },
    async getConsentAck(workspace, departmentId) {
      const f = consents.get(k(workspace, departmentId));
      return f ? clone(f) : undefined;
    },
    async putConsentAck(ack) {
      consents.set(k(ack.workspace, ack.departmentId), clone(ack));
    },

    async listTrainedAssets(workspace, status) {
      return [...assets.values()]
        .filter((a) => a.workspace === workspace && (!status || a.status === status))
        .sort((a, b) => b.createdAt - a.createdAt || a.id.localeCompare(b.id))
        .map(clone);
    },
    async getTrainedAsset(workspace, id) {
      const f = assets.get(k(workspace, id));
      return f ? clone(f) : undefined;
    },
    async putTrainedAsset(asset) {
      assets.set(k(asset.workspace, asset.id), clone(asset));
    },
  };

  return {
    ...store,
    atomically: async (work) => work(store),
  };
}
