import type { GoalInitiationMode, ProjectInitiationPolicy } from "@open-workspace/core/projects";
import { token } from "@open-workspace/server-core/module";

/*
 * Repository contract for organization Project initiation policies (ADR 0117, migration 853).
 * Lives inside `modules/authorization` so every initiation scope check passes through the single
 * authorization service (ADR 0076).
 */

export interface StoredProjectInitiationPolicy {
  workspaceId: string;
  mode: GoalInitiationMode;
  groupIdsJson: string;
  departmentIdsJson: string;
  userIdsJson: string;
  updatedBy: string;
  updatedAt: number;
  version: number;
}

export interface ProjectInitiationPolicyRepository {
  atomically<T>(work: (repo: ProjectInitiationPolicyRepository) => Promise<T>): Promise<T>;
  get(workspaceId: string): Promise<StoredProjectInitiationPolicy | undefined>;
  put(record: StoredProjectInitiationPolicy, expectedVersion?: number): Promise<StoredProjectInitiationPolicy>;
}

export const GOAL_INITIATION_POLICY_REPOSITORY = token<ProjectInitiationPolicyRepository>(
  "authorization.goal-initiation-policy.repository",
  "storage for organization Project initiation policies (migration 853)",
);

function parseIds(raw: string): string[] {
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return [...new Set(parsed.filter((entry): entry is string => typeof entry === "string" && entry.trim().length > 0))];
  } catch {
    return [];
  }
}

export function materializeProjectInitiationPolicy(
  workspaceId: string,
  stored: StoredProjectInitiationPolicy | undefined,
): ProjectInitiationPolicy {
  if (!stored) {
    return {
      workspaceId,
      mode: "everyone",
      groupIds: [],
      departmentIds: [],
      userIds: [],
      updatedBy: "system",
      updatedAt: new Date(0).toISOString(),
      version: 0,
    };
  }
  return {
    workspaceId: stored.workspaceId,
    mode: stored.mode,
    groupIds: parseIds(stored.groupIdsJson),
    departmentIds: parseIds(stored.departmentIdsJson),
    userIds: parseIds(stored.userIdsJson),
    updatedBy: stored.updatedBy,
    updatedAt: new Date(stored.updatedAt).toISOString(),
    version: stored.version,
  };
}

export function memoryProjectInitiationPolicyRepository(): ProjectInitiationPolicyRepository {
  const rows = new Map<string, StoredProjectInitiationPolicy>();
  const repo: ProjectInitiationPolicyRepository = {
    async atomically(work) {
      return work(repo);
    },
    async get(workspaceId) {
      const found = rows.get(workspaceId);
      return found ? { ...found } : undefined;
    },
    async put(record, expectedVersion) {
      const existing = rows.get(record.workspaceId);
      const currentVersion = existing?.version ?? 0;
      if (expectedVersion !== undefined && currentVersion !== expectedVersion) {
        throw new Error(`GOAL_POLICY_VERSION_CONFLICT:${currentVersion}`);
      }
      const next: StoredProjectInitiationPolicy = { ...record, version: currentVersion + 1 };
      rows.set(record.workspaceId, next);
      return { ...next };
    },
  };
  return repo;
}
