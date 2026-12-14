import type { PinnedAnchor } from "@open-workspace/core/anchors";
import type {
  DecisionGoalRole,
  DecisionGoalState,
  GoalAdvisorFinding,
  GoalAdvisorFindingKind,
  GoalAdvisorSeverity,
  GoalAdvisorStatus,
  GoalBinding,
  GoalBindingRole,
  GoalParticipant,
  GoalReportArtifact,
  GoalReportEvidenceRef,
  GoalReportFormat,
  GoalReportGeneratorKind,
  GoalWatch,
  GoalWatchKind,
  GoalWatchStatus,
} from "@open-workspace/core/decision-goals";
import { token } from "@open-workspace/server-core/module";

/*
 * Repository contract for Decision Goals, Participants, Resource Bindings,
 * Asynchronous Advisor Findings, Post-Decision Watches, and Flexible Goal Reports
 * (ADR 0117; migrations 854–855).
 */

export interface StoredDecisionGoal {
  id: string;
  workspaceId: string;
  title: string;
  summary: string | null;
  state: DecisionGoalState;
  ownerId: string;
  deadlineAt: number | null;
  primaryDecisionId: string | null;
  archiveSnapshotJson: string | null;
  archivedBy: string | null;
  archivedAt: number | null;
  createdBy: string;
  createdAt: number;
  updatedAt: number;
  version: number;
}

export interface StoredGoalParticipant {
  workspaceId: string;
  goalId: string;
  userId: string;
  role: DecisionGoalRole;
  addedBy: string;
  addedAt: number;
}

export interface StoredGoalBinding {
  id: string;
  workspaceId: string;
  goalId: string;
  resourceType: string;
  resourceId: string;
  bindingRole: GoalBindingRole;
  title: string | null;
  pinnedRevision: string | null;
  pinnedNativeRevision: number | null;
  addedBy: string;
  addedAt: number;
}

export interface StoredGoalAdvisorFinding {
  id: string;
  workspaceId: string;
  goalId: string;
  kind: GoalAdvisorFindingKind;
  severity: GoalAdvisorSeverity;
  title: string;
  summary: string;
  anchorsJson: string;
  status: GoalAdvisorStatus;
  sourcePath: "rule" | "model" | "attending_agent";
  resolvedBy: string | null;
  resolvedAt: number | null;
  createdAt: number;
  updatedAt: number;
}

export interface StoredGoalWatch {
  id: string;
  workspaceId: string;
  goalId: string;
  decisionId: string | null;
  kind: GoalWatchKind;
  targetJson: string;
  conditionSummary: string;
  status: GoalWatchStatus;
  triggeredAt: number | null;
  triggerDetailJson: string | null;
  linkedReviewId: string | null;
  createdBy: string;
  createdAt: number;
  updatedAt: number;
}

export interface StoredGoalReport {
  id: string;
  workspaceId: string;
  goalId: string;
  format: GoalReportFormat;
  resourceType: string;
  resourceId: string;
  title: string;
  audience: string | null;
  prompt: string | null;
  companionReportIdsJson: string;
  evidenceRefsJson: string;
  generatedByKind: GoalReportGeneratorKind;
  href: string;
  createdBy: string;
  createdAt: number;
}

export interface DecisionGoalsRepository {
  atomically<T>(work: (repo: DecisionGoalsRepository) => Promise<T>): Promise<T>;
  insertGoal(goal: StoredDecisionGoal, participants: StoredGoalParticipant[], bindings?: StoredGoalBinding[]): Promise<void>;
  getGoal(workspaceId: string, goalId: string): Promise<StoredDecisionGoal | undefined>;
  updateGoal(goal: StoredDecisionGoal, expectedVersion?: number): Promise<StoredDecisionGoal>;
  listGoals(workspaceId: string, filter?: { state?: DecisionGoalState; userId?: string; limit?: number }): Promise<StoredDecisionGoal[]>;

  listParticipants(workspaceId: string, goalId: string): Promise<StoredGoalParticipant[]>;
  listParticipantsByUser(workspaceId: string, userId: string): Promise<StoredGoalParticipant[]>;
  replaceParticipants(workspaceId: string, goalId: string, participants: StoredGoalParticipant[]): Promise<void>;

  listBindings(workspaceId: string, goalId: string): Promise<StoredGoalBinding[]>;
  findBindingsByResource(workspaceId: string, resourceType: string, resourceId: string): Promise<StoredGoalBinding[]>;
  upsertBinding(binding: StoredGoalBinding): Promise<void>;
  deleteBinding(workspaceId: string, goalId: string, resourceType: string, resourceId: string): Promise<boolean>;

  linkDecision(workspaceId: string, goalId: string, decisionId: string): Promise<void>;
  listLinkedDecisionIds(workspaceId: string, goalId: string): Promise<string[]>;
  findGoalIdForDecision(workspaceId: string, decisionId: string): Promise<string | undefined>;

  insertFinding(finding: StoredGoalAdvisorFinding): Promise<void>;
  listFindings(workspaceId: string, goalId: string, status?: GoalAdvisorStatus): Promise<StoredGoalAdvisorFinding[]>;
  updateFindingStatus(
    workspaceId: string,
    findingId: string,
    status: GoalAdvisorStatus,
    actorId: string,
    at: number,
  ): Promise<StoredGoalAdvisorFinding | undefined>;

  insertWatch(watch: StoredGoalWatch): Promise<void>;
  getWatch(workspaceId: string, watchId: string): Promise<StoredGoalWatch | undefined>;
  listWatches(workspaceId: string, filter?: { goalId?: string; status?: GoalWatchStatus }): Promise<StoredGoalWatch[]>;
  updateWatch(watch: StoredGoalWatch): Promise<void>;

  insertReport(report: StoredGoalReport): Promise<void>;
  listReports(workspaceId: string, goalId: string): Promise<StoredGoalReport[]>;
  findReportByResource(workspaceId: string, resourceType: string, resourceId: string): Promise<StoredGoalReport | undefined>;
}

export const DECISION_GOALS_REPOSITORY = token<DecisionGoalsRepository>(
  "workspace.decisions.goals.repository",
  "storage for Decision Goals, participants, resource bindings, advisor findings, watches, and goal reports (ADR 0117, migrations 854–855)",
);

function safeJson<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export function materializeGoalParticipant(
  stored: StoredGoalParticipant,
  directory?: Map<string, { name?: string; email?: string }>,
): GoalParticipant {
  const person = directory?.get(stored.userId);
  return {
    userId: stored.userId,
    ...(person?.name ? { name: person.name } : {}),
    ...(person?.email ? { email: person.email } : {}),
    role: stored.role,
    addedBy: stored.addedBy,
    addedAt: new Date(stored.addedAt).toISOString(),
  };
}

export function materializeGoalBinding(stored: StoredGoalBinding): GoalBinding {
  return {
    id: stored.id,
    goalId: stored.goalId,
    resource: { workspace: stored.workspaceId, type: stored.resourceType, id: stored.resourceId },
    bindingRole: stored.bindingRole,
    ...(stored.title ? { title: stored.title } : {}),
    ...(stored.pinnedRevision ? { pinnedRevision: stored.pinnedRevision } : {}),
    ...(stored.pinnedNativeRevision !== null ? { pinnedNativeRevision: stored.pinnedNativeRevision } : {}),
    addedBy: stored.addedBy,
    addedAt: new Date(stored.addedAt).toISOString(),
  };
}

export function materializeGoalFinding(stored: StoredGoalAdvisorFinding): GoalAdvisorFinding {
  return {
    id: stored.id,
    goalId: stored.goalId,
    kind: stored.kind,
    severity: stored.severity,
    title: stored.title,
    summary: stored.summary,
    anchors: safeJson<PinnedAnchor[]>(stored.anchorsJson, []),
    status: stored.status,
    sourcePath: stored.sourcePath,
    createdAt: new Date(stored.createdAt).toISOString(),
    updatedAt: new Date(stored.updatedAt).toISOString(),
    ...(stored.resolvedBy ? { resolvedBy: stored.resolvedBy } : {}),
    ...(stored.resolvedAt !== null ? { resolvedAt: new Date(stored.resolvedAt).toISOString() } : {}),
  };
}

export function materializeGoalWatch(stored: StoredGoalWatch): GoalWatch {
  return {
    id: stored.id,
    goalId: stored.goalId,
    ...(stored.decisionId ? { decisionId: stored.decisionId } : {}),
    kind: stored.kind,
    target: safeJson<Record<string, unknown>>(stored.targetJson, {}),
    conditionSummary: stored.conditionSummary,
    status: stored.status,
    ...(stored.triggeredAt !== null ? { triggeredAt: new Date(stored.triggeredAt).toISOString() } : {}),
    ...(stored.triggerDetailJson ? { triggerDetail: safeJson<Record<string, unknown>>(stored.triggerDetailJson, {}) } : {}),
    ...(stored.linkedReviewId ? { linkedReviewId: stored.linkedReviewId } : {}),
    createdBy: stored.createdBy,
    createdAt: new Date(stored.createdAt).toISOString(),
    updatedAt: new Date(stored.updatedAt).toISOString(),
  };
}

export function materializeGoalReport(stored: StoredGoalReport): GoalReportArtifact {
  return {
    id: stored.id,
    goalId: stored.goalId,
    format: stored.format,
    resource: { workspace: stored.workspaceId, type: stored.resourceType, id: stored.resourceId },
    title: stored.title,
    ...(stored.audience ? { audience: stored.audience } : {}),
    ...(stored.prompt ? { prompt: stored.prompt } : {}),
    companionReportIds: safeJson<string[]>(stored.companionReportIdsJson, []),
    evidenceRefs: safeJson<GoalReportEvidenceRef[]>(stored.evidenceRefsJson, []),
    generatedByKind: stored.generatedByKind,
    href: stored.href,
    createdBy: stored.createdBy,
    createdAt: new Date(stored.createdAt).toISOString(),
  };
}

export function memoryDecisionGoalsRepository(): DecisionGoalsRepository {
  const goals = new Map<string, StoredDecisionGoal>();
  const participants = new Map<string, StoredGoalParticipant[]>();
  const bindings = new Map<string, StoredGoalBinding[]>();
  const decisionGoalMap = new Map<string, string>();
  const findings = new Map<string, StoredGoalAdvisorFinding>();
  const watches = new Map<string, StoredGoalWatch>();
  const reports = new Map<string, StoredGoalReport>();

  const gk = (ws: string, id: string) => `${ws}\0${id}`;

  const repo: DecisionGoalsRepository = {
    async atomically(work) {
      return work(repo);
    },
    async insertGoal(goal, parts, initialBindings = []) {
      const key = gk(goal.workspaceId, goal.id);
      goals.set(key, { ...goal });
      participants.set(key, parts.map((p) => ({ ...p })));
      bindings.set(key, initialBindings.map((b) => ({ ...b })));
      if (goal.primaryDecisionId) {
        decisionGoalMap.set(gk(goal.workspaceId, goal.primaryDecisionId), goal.id);
      }
    },
    async getGoal(ws, id) {
      const found = goals.get(gk(ws, id));
      return found ? { ...found } : undefined;
    },
    async updateGoal(goal, expectedVersion) {
      const key = gk(goal.workspaceId, goal.id);
      const current = goals.get(key);
      if (!current) throw new Error("GOAL_NOT_FOUND");
      if (expectedVersion !== undefined && current.version !== expectedVersion) {
        throw new Error(`GOAL_VERSION_CONFLICT:${current.version}`);
      }
      const next: StoredDecisionGoal = { ...goal, version: current.version + 1 };
      goals.set(key, next);
      return { ...next };
    },
    async listGoals(ws, filter) {
      const allowedGoalIds = filter?.userId
        ? new Set(
          [...participants.values()]
            .flat()
            .filter((p) => p.workspaceId === ws && p.userId === filter.userId)
            .map((p) => p.goalId),
        )
        : undefined;
      return [...goals.values()]
        .filter((g) => g.workspaceId === ws)
        .filter((g) => (!filter?.state || g.state === filter.state))
        .filter((g) => (!allowedGoalIds || allowedGoalIds.has(g.id) || g.ownerId === filter?.userId))
        .sort((a, b) => b.updatedAt - a.updatedAt)
        .slice(0, filter?.limit ?? 100)
        .map((g) => ({ ...g }));
    },
    async listParticipants(ws, goalId) {
      return (participants.get(gk(ws, goalId)) ?? []).map((p) => ({ ...p }));
    },
    async listParticipantsByUser(ws, userId) {
      return [...participants.values()]
        .flat()
        .filter((p) => p.workspaceId === ws && p.userId === userId)
        .map((p) => ({ ...p }));
    },
    async replaceParticipants(ws, goalId, next) {
      participants.set(gk(ws, goalId), next.map((p) => ({ ...p })));
    },
    async listBindings(ws, goalId) {
      return (bindings.get(gk(ws, goalId)) ?? []).map((b) => ({ ...b }));
    },
    async findBindingsByResource(ws, resourceType, resourceId) {
      return [...bindings.values()]
        .flat()
        .filter((b) => b.workspaceId === ws && b.resourceType === resourceType && b.resourceId === resourceId)
        .map((b) => ({ ...b }));
    },
    async upsertBinding(binding) {
      const key = gk(binding.workspaceId, binding.goalId);
      const list = (bindings.get(key) ?? []).filter(
        (b) => !(b.resourceType === binding.resourceType && b.resourceId === binding.resourceId),
      );
      list.push({ ...binding });
      bindings.set(key, list);
    },
    async deleteBinding(ws, goalId, resourceType, resourceId) {
      const key = gk(ws, goalId);
      const list = bindings.get(key) ?? [];
      const next = list.filter((b) => !(b.resourceType === resourceType && b.resourceId === resourceId));
      bindings.set(key, next);
      return next.length < list.length;
    },
    async linkDecision(ws, goalId, decisionId) {
      decisionGoalMap.set(gk(ws, decisionId), goalId);
    },
    async listLinkedDecisionIds(ws, goalId) {
      const out: string[] = [];
      const prefix = `${ws}\0`;
      for (const [k, gId] of decisionGoalMap) {
        if (k.startsWith(prefix) && gId === goalId) {
          out.push(k.slice(prefix.length));
        }
      }
      return out;
    },
    async findGoalIdForDecision(ws, decisionId) {
      return decisionGoalMap.get(gk(ws, decisionId));
    },
    async insertFinding(finding) {
      findings.set(gk(finding.workspaceId, finding.id), { ...finding });
    },
    async listFindings(ws, goalId, status) {
      return [...findings.values()]
        .filter((f) => f.workspaceId === ws && f.goalId === goalId && (!status || f.status === status))
        .sort((a, b) => b.createdAt - a.createdAt)
        .map((f) => ({ ...f }));
    },
    async updateFindingStatus(ws, findingId, status, actorId, at) {
      const key = gk(ws, findingId);
      const existing = findings.get(key);
      if (!existing) return undefined;
      const next: StoredGoalAdvisorFinding = {
        ...existing,
        status,
        resolvedBy: status === "open" ? null : actorId,
        resolvedAt: status === "open" ? null : at,
        updatedAt: at,
      };
      findings.set(key, next);
      return { ...next };
    },
    async insertWatch(watch) {
      watches.set(gk(watch.workspaceId, watch.id), { ...watch });
    },
    async getWatch(ws, watchId) {
      const found = watches.get(gk(ws, watchId));
      return found ? { ...found } : undefined;
    },
    async listWatches(ws, filter) {
      return [...watches.values()]
        .filter((w) => w.workspaceId === ws && (!filter?.goalId || w.goalId === filter.goalId) && (!filter?.status || w.status === filter.status))
        .sort((a, b) => b.createdAt - a.createdAt)
        .map((w) => ({ ...w }));
    },
    async updateWatch(watch) {
      watches.set(gk(watch.workspaceId, watch.id), { ...watch });
    },
    async insertReport(report) {
      reports.set(gk(report.workspaceId, report.id), { ...report });
    },
    async listReports(ws, goalId) {
      return [...reports.values()]
        .filter((r) => r.workspaceId === ws && r.goalId === goalId)
        .sort((a, b) => b.createdAt - a.createdAt)
        .map((r) => ({ ...r }));
    },
    async findReportByResource(ws, resourceType, resourceId) {
      const matches = [...reports.values()]
        .filter((r) => r.workspaceId === ws && r.resourceType === resourceType && r.resourceId === resourceId)
        .sort((a, b) => b.createdAt - a.createdAt);
      return matches[0] ? { ...matches[0] } : undefined;
    },
  };
  return repo;
}
