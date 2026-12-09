import { WorkspaceError } from "@open-workspace/core/errors";
import {
  getFeatureSuiteDefinition,
  isFeatureSuiteId,
  planFeatureSuiteToggle,
  resolveFeatureSuites,
  suiteDisabledReason,
  suiteForCapability,
  type FeatureSuiteId,
  type FeatureSuiteOverride,
  type ResolvedFeatureSuite,
  type ResolvedFeatureSuitesState,
} from "@open-workspace/core/feature-suites";
import { token } from "./module.ts";

export { disabledSuiteForCapability, suiteDisabledReason, suiteForCapability } from "@open-workspace/core/feature-suites";

/*
 * Workspace Feature Suites service and repository port (BP93).
 *
 * Persists per-workspace suite overrides in `workspace_feature_suites` (migration 800),
 * enforces lock (`workspace.core`) and dependency integrity (`decisions.core` <-> `decisions.governance`,
 * `ai.extraction`), and exposes live resolution to CapabilityRegistry, `/workspace-api/session`,
 * Admin capabilities, and background callbacks.
 */

export interface FeatureSuitesRepository {
  atomically<T>(work: (repo: FeatureSuitesRepository) => Promise<T>): Promise<T>;
  list(workspace: string): Promise<FeatureSuiteOverride[]>;
  putMany(workspace: string, overrides: readonly FeatureSuiteOverride[]): Promise<void>;
}

export interface FeatureSuitesService {
  list(workspace: string, options?: { modelsConfigured?: boolean }): Promise<ResolvedFeatureSuitesState>;
  /** Configured ON/OFF state of `suiteId` (after lock & dependency closure). Used for server enforcement. */
  isEnabled(workspace: string, suiteId: FeatureSuiteId): Promise<boolean>;
  /** Configured enabled suite IDs (ignoring `requiresModel`). */
  configuredEnabled(workspace: string): Promise<ReadonlySet<FeatureSuiteId>>;
  /** Effectively visible suites for members (`enabled && (!requiresModel || modelsConfigured)`). */
  visibleSuites(workspace: string, options?: { modelsConfigured?: boolean }): Promise<FeatureSuiteId[]>;
  set(
    workspace: string,
    suiteId: FeatureSuiteId,
    enabled: boolean,
    actorId: string,
    options?: { modelsConfigured?: boolean },
  ): Promise<ResolvedFeatureSuitesState>;
}

export const FEATURE_SUITES_REPOSITORY = token<FeatureSuitesRepository>(
  "workspace.featureSuites.repository",
  "per-workspace feature suite overrides store (BP93)",
);

export const FEATURE_SUITES = token<FeatureSuitesService>(
  "workspace.featureSuites",
  "workspace feature suites resolution and toggle service (BP93)",
);

export function createMemoryFeatureSuitesRepository(): FeatureSuitesRepository {
  const byWorkspace = new Map<string, Map<FeatureSuiteId, FeatureSuiteOverride>>();
  const repo: FeatureSuitesRepository = {
    async atomically(work) {
      return work(repo);
    },
    async list(workspace) {
      return [...(byWorkspace.get(workspace)?.values() ?? [])];
    },
    async putMany(workspace, overrides) {
      let map = byWorkspace.get(workspace);
      if (!map) {
        map = new Map();
        byWorkspace.set(workspace, map);
      }
      for (const entry of overrides) {
        map.set(entry.suiteId, { ...entry });
      }
    },
  };
  return repo;
}

export function createFeatureSuitesService(options: {
  repository: FeatureSuitesRepository;
  now?: () => number;
  modelsConfigured?: (workspace: string) => Promise<boolean>;
}): FeatureSuitesService {
  const { repository } = options;
  const now = options.now ?? Date.now;

  async function resolveModelsConfigured(workspace: string, override?: boolean): Promise<boolean> {
    if (override !== undefined) return override;
    if (!options.modelsConfigured) return false;
    try {
      return await options.modelsConfigured(workspace);
    } catch {
      return false;
    }
  }

  function buildState(
    workspace: string,
    suites: ResolvedFeatureSuite[],
    modelsConfigured: boolean,
    changedSuites?: FeatureSuiteId[],
  ): ResolvedFeatureSuitesState {
    return {
      workspace,
      modelsConfigured,
      enabledSuites: suites.filter((suite) => suite.effectiveVisible).map((suite) => suite.id),
      suites,
      ...(changedSuites ? { changedSuites } : {}),
    };
  }

  return {
    async list(workspace, opts) {
      const [overrides, modelsConfigured] = await Promise.all([
        repository.list(workspace),
        resolveModelsConfigured(workspace, opts?.modelsConfigured),
      ]);
      const suites = resolveFeatureSuites(overrides, { modelsConfigured });
      return buildState(workspace, suites, modelsConfigured);
    },

    async isEnabled(workspace, suiteId) {
      const overrides = await repository.list(workspace);
      const suites = resolveFeatureSuites(overrides, { modelsConfigured: false });
      return suites.find((suite) => suite.id === suiteId)?.enabled ?? false;
    },

    async configuredEnabled(workspace) {
      const overrides = await repository.list(workspace);
      const suites = resolveFeatureSuites(overrides, { modelsConfigured: false });
      return new Set(suites.filter((suite) => suite.enabled).map((suite) => suite.id));
    },

    async visibleSuites(workspace, opts) {
      const [overrides, modelsConfigured] = await Promise.all([
        repository.list(workspace),
        resolveModelsConfigured(workspace, opts?.modelsConfigured),
      ]);
      const suites = resolveFeatureSuites(overrides, { modelsConfigured });
      return suites.filter((suite) => suite.effectiveVisible).map((suite) => suite.id);
    },

    async set(workspace, suiteId, enabled, actorId, opts) {
      if (!isFeatureSuiteId(suiteId)) {
        throw new WorkspaceError("invalid_input", `Unknown feature suite: ${String(suiteId)}.`);
      }
      const def = getFeatureSuiteDefinition(suiteId);
      if (def.locked && !enabled) {
        throw new WorkspaceError("invalid_input", `${def.name} (${def.id}) is required and cannot be turned off.`);
      }
      const modelsConfigured = await resolveModelsConfigured(workspace, opts?.modelsConfigured);
      const { refreshed, changedSuites } = await repository.atomically(async (tx) => {
        const existing = await tx.list(workspace);
        const current = resolveFeatureSuites(existing, { modelsConfigured });
        const planned = planFeatureSuiteToggle(current, suiteId, enabled);
        const at = now();
        const toStore: FeatureSuiteOverride[] = planned.map((entry) => ({
          suiteId: entry.suiteId,
          enabled: entry.enabled,
          updatedBy: actorId,
          updatedAt: at,
        }));
        await tx.putMany(workspace, toStore);
        const after = resolveFeatureSuites(await tx.list(workspace), { modelsConfigured });
        return {
          refreshed: after,
          changedSuites: planned.map((entry) => entry.suiteId),
        };
      });
      return buildState(
        workspace,
        refreshed,
        modelsConfigured,
        changedSuites,
      );
    },
  };
}
