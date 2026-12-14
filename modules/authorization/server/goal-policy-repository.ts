import type { GoalInitiationMode, GoalInitiationPolicy } from "@open-workspace/core/decision-goals";
import { token } from "@open-workspace/server-core/module";

/*
 * Repository contract for organization Decision Goal initiation policies (ADR 0117, migration 853).
 * Lives inside `modules/authorization` so every initiation scope check passes through the single
 * authorization service (ADR 0076).
 */

export interface StoredGoalInitiationPolicy {
  workspaceId: string;
  mode: GoalInitiationMode;
  groupIdsJson: string;
  departmentIdsJson: string;
  userIdsJson: string;
  updatedBy: string;
  updatedAt: number;
  version: number;
}

export interface GoalInitiationPolicyRepository {
  atomically<T>(work: (repo: GoalInitiationPolicyRepository) => Promise<T>): Promise<T>;
  get(workspaceId: string): Promise<StoredGoalInitiationPolicy | undefined>;
  put(record: StoredGoalInitiationPolicy, expectedVersion?: number): Promise<StoredGoalInitiationPolicy>;
}

export const GOAL_INITIATION_POLICY_REPOSITORY = token<GoalInitiationPolicyRepository>(
  "authorization.goal-initiation-policy.repository",
  "storage for organization Decision Goal initiation policies (migration 853)",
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

export function materializeGoalInitiationPolicy(
  workspaceId: string,
  stored: StoredGoalInitiationPolicy | undefined,
): GoalInitiationPolicy {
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

export function memoryGoalInitiationPolicyRepository(): GoalInitiationPolicyRepository {
  const rows = new Map<string, StoredGoalInitiationPolicy>();
  const repo: GoalInitiationPolicyRepository = {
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
      const next: StoredGoalInitiationPolicy = { ...record, version: currentVersion + 1 };
      rows.set(record.workspaceId, next);
      return { ...next };
    },
  };
  return repo;
}
