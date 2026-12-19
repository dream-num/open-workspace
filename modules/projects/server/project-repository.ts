import { PROJECT_RESOURCE_TYPE } from "@open-workspace/core/projects";
import type { PinnedAnchor } from "@open-workspace/core/anchors";
import type {
  ProjectPlan,
  ProjectRole,
  ProjectState,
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
} from "@open-workspace/core/projects";
import { token } from "@open-workspace/server-core/module";

/*
 * Repository contract for Projects, Participants, Resource Bindings,
 * Asynchronous Advisor Findings, Post-Decision Watches, and Flexible Goal Reports
 * (ADR 0122; migrations 854–855 and 862–863).
 */

export interface StoredProject {
  id: string;
  workspaceId: string;
  title: string;
  summary: string | null;
  state: ProjectState;
  ownerId: string;
  deadlineAt: number | null;
  plan?: ProjectPlan;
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
  projectId: string;
  userId: string;
  role: ProjectRole;
  responsibility?: string;
  addedBy: string;
  addedAt: number;
}

export interface StoredGoalBinding {
  id: string;
  workspaceId: string;
  projectId: string;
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
  projectId: string;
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
  projectId: string;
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
  projectId: string;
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

export type SuggestionCursor = Pick<StoredProject, "updatedAt" | "id">;
export type SuggestionCandidate = Pick<StoredProject, "id" | "title" | "state" | "ownerId" | "updatedAt"> & { role?: ProjectRole };
export interface SuggestionPage {
  userId?: string;
  sharedIds: string[];
  teamIds: string[];
  recentIds: string[];
  state?: ProjectState;
  memberId?: string;
  query?: string;
  after?: SuggestionCursor;
  limit: number;
}

export interface ProjectsRepository {
  atomically<T>(work: (repo: ProjectsRepository) => Promise<T>): Promise<T>;
  insertGoal(goal: StoredProject, participants: StoredGoalParticipant[], bindings?: StoredGoalBinding[]): Promise<void>;
  getGoal(workspaceId: string, projectId: string): Promise<StoredProject | undefined>;
  updateGoal(goal: StoredProject, expectedVersion?: number): Promise<StoredProject>;
  deleteArchivedGoal(workspaceId: string, projectId: string, ownerId: string, expectedVersion: number): Promise<boolean>;
  listGoals(workspaceId: string, filter?: { state?: ProjectState; userId?: string; limit?: number }): Promise<StoredProject[]>;
  suggestionPage(workspaceId: string, page: SuggestionPage): Promise<SuggestionCandidate[]>;

  listParticipants(workspaceId: string, projectId: string): Promise<StoredGoalParticipant[]>;
  listParticipantsByUser(workspaceId: string, userId: string): Promise<StoredGoalParticipant[]>;
  replaceParticipants(workspaceId: string, projectId: string, participants: StoredGoalParticipant[]): Promise<void>;

  listBindings(workspaceId: string, projectId: string): Promise<StoredGoalBinding[]>;
  findBindingsByResource(workspaceId: string, resourceType: string, resourceId: string): Promise<StoredGoalBinding[]>;
  upsertBinding(binding: StoredGoalBinding): Promise<void>;
  deleteBinding(workspaceId: string, projectId: string, resourceType: string, resourceId: string, bindingId?: string): Promise<boolean>;

  linkDecision(workspaceId: string, projectId: string, decisionId: string): Promise<void>;
  listLinkedDecisionIds(workspaceId: string, projectId: string): Promise<string[]>;
  findProjectIdForDecision(workspaceId: string, decisionId: string): Promise<string | undefined>;

  insertFinding(finding: StoredGoalAdvisorFinding): Promise<void>;
  listFindings(workspaceId: string, projectId: string, status?: GoalAdvisorStatus): Promise<StoredGoalAdvisorFinding[]>;
  updateFindingStatus(
    workspaceId: string,
    findingId: string,
    status: GoalAdvisorStatus,
    actorId: string,
    at: number,
  ): Promise<StoredGoalAdvisorFinding | undefined>;

  insertWatch(watch: StoredGoalWatch): Promise<void>;
  getWatch(workspaceId: string, watchId: string): Promise<StoredGoalWatch | undefined>;
  listWatches(workspaceId: string, filter?: { projectId?: string; status?: GoalWatchStatus }): Promise<StoredGoalWatch[]>;
  updateWatch(watch: StoredGoalWatch): Promise<void>;

  insertReport(report: StoredGoalReport): Promise<void>;
  listReports(workspaceId: string, projectId: string): Promise<StoredGoalReport[]>;
  findReportByResource(workspaceId: string, resourceType: string, resourceId: string): Promise<StoredGoalReport | undefined>;
}

export const PROJECTS_REPOSITORY = token<ProjectsRepository>(
  "workspace.projects.workspace.repository",
  "storage for Projects, participants, resource bindings, advisor findings, watches, and project reports (ADR 0122, migrations 854–855 and 862–863)",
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
    ...(stored.responsibility ? { responsibility: stored.responsibility } : {}),
    addedBy: stored.addedBy,
    addedAt: new Date(stored.addedAt).toISOString(),
  };
}

export function materializeGoalBinding(stored: StoredGoalBinding): GoalBinding {
  return {
    id: stored.id,
    projectId: stored.projectId,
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
    projectId: stored.projectId,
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
    projectId: stored.projectId,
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
    projectId: stored.projectId,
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

export function memoryProjectsRepository(): ProjectsRepository {
  const goals = new Map<string, StoredProject>();
  const participants = new Map<string, StoredGoalParticipant[]>();
  const bindings = new Map<string, StoredGoalBinding[]>();
  const projectMap = new Map<string, string>();
  const findings = new Map<string, StoredGoalAdvisorFinding>();
  const watches = new Map<string, StoredGoalWatch>();
  const reports = new Map<string, StoredGoalReport>();

  const gk = (ws: string, id: string) => `${ws}\0${id}`;

  const repo: ProjectsRepository = {
    async atomically(work) {
      return work(repo);
    },
    async insertGoal(goal, parts, initialBindings = []) {
      const key = gk(goal.workspaceId, goal.id);
      goals.set(key, { ...goal });
      participants.set(key, parts.map((p) => ({ ...p })));
      bindings.set(key, initialBindings.map((b) => ({ ...b })));
      if (goal.primaryDecisionId) {
        projectMap.set(gk(goal.workspaceId, goal.primaryDecisionId), goal.id);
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
      const next: StoredProject = { ...goal, version: current.version + 1 };
      goals.set(key, next);
      return { ...next };
    },
    async deleteArchivedGoal(ws, id, ownerId, expectedVersion) {
      const key = gk(ws, id);
      const project = goals.get(key);
      if (!project || project.state !== "archived" || project.ownerId !== ownerId || project.version !== expectedVersion) return false;
      if ([...bindings.values()].some(rows => rows.some(b => b.workspaceId === ws && b.resourceType === PROJECT_RESOURCE_TYPE && b.resourceId === id))) return false;
      for (const [decision, goal] of projectMap) {
        if (goal === id && decision.startsWith(ws + "\0")) projectMap.delete(decision);
      }
      for (const records of [findings, watches, reports]) {
        for (const [rowId, row] of records) if (row.workspaceId === ws && row.projectId === id) records.delete(rowId);
      }
      participants.delete(key);
      bindings.delete(key);
      return goals.delete(key);
    },
    async suggestionPage(ws, page) {
      const rank = (id: string) => {
        const index = page.recentIds.indexOf(id);
        return index < 0 ? page.recentIds.length : index;
      };
      const compare = (a: SuggestionCursor, b: SuggestionCursor) =>
        rank(a.id) - rank(b.id) || b.updatedAt - a.updatedAt || (a.id === b.id ? 0 : a.id < b.id ? 1 : -1);
      const rows: SuggestionCandidate[] = [];
      for (const goal of goals.values()) {
        if (goal.workspaceId !== ws || (page.state && goal.state !== page.state)) continue;
        if (page.after && compare(goal, page.after) <= 0) continue;
        const { id, title, ownerId, state, updatedAt } = goal;
        const roster = participants.get(gk(ws, id)) ?? [];
        const role = roster.find(p => p.userId === page.userId)?.role;
        if (page.userId && !role && page.userId !== ownerId && !page.sharedIds.includes(id) && !page.teamIds.includes(ownerId)) continue;
        if (page.memberId && page.memberId !== ownerId && !roster.some(p => p.userId === page.memberId)) continue;
        // The service matches names after the directory lookup in this adapter.
        rows.push({ id, title, ownerId, state, updatedAt, role });
      }
      return rows.sort(compare).slice(0, page.limit);
    },
    async listGoals(ws, filter) {
      const allowedProjectIds = filter?.userId
        ? new Set(
          [...participants.values()]
            .flat()
            .filter((p) => p.workspaceId === ws && p.userId === filter.userId)
            .map((p) => p.projectId),
        )
        : undefined;
      return [...goals.values()]
        .filter((g) => g.workspaceId === ws)
        .filter((g) => (!filter?.state || g.state === filter.state))
        .filter((g) => (!allowedProjectIds || allowedProjectIds.has(g.id) || g.ownerId === filter?.userId))
        .sort((a, b) => b.updatedAt - a.updatedAt)
        .slice(0, filter?.limit ?? 100)
        .map((g) => ({ ...g }));
    },
    async listParticipants(ws, projectId) {
      return (participants.get(gk(ws, projectId)) ?? []).map((p) => ({ ...p }));
    },
    async listParticipantsByUser(ws, userId) {
      return [...participants.values()]
        .flat()
        .filter((p) => p.workspaceId === ws && p.userId === userId)
        .map((p) => ({ ...p }));
    },
    async replaceParticipants(ws, projectId, next) {
      participants.set(gk(ws, projectId), next.map((p) => ({ ...p })));
    },
    async listBindings(ws, projectId) {
      return (bindings.get(gk(ws, projectId)) ?? []).map((b) => ({ ...b }));
    },
    async findBindingsByResource(ws, resourceType, resourceId) {
      return [...bindings.values()]
        .flat()
        .filter((b) => b.workspaceId === ws && b.resourceType === resourceType && b.resourceId === resourceId)
        .map((b) => ({ ...b }));
    },
    async upsertBinding(binding) {
      const key = gk(binding.workspaceId, binding.projectId);
      const list = (bindings.get(key) ?? []).filter(
        (b) => !(b.resourceType === binding.resourceType && b.resourceId === binding.resourceId
          && b.pinnedNativeRevision === binding.pinnedNativeRevision && b.pinnedRevision === binding.pinnedRevision),
      );
      list.push({ ...binding });
      bindings.set(key, list);
    },
    async deleteBinding(ws, projectId, resourceType, resourceId, bindingId) {
      const key = gk(ws, projectId);
      const list = bindings.get(key) ?? [];
      const next = list.filter((b) => !(b.resourceType === resourceType && b.resourceId === resourceId && (bindingId === undefined || b.id === bindingId)));
      bindings.set(key, next);
      return next.length < list.length;
    },
    async linkDecision(ws, projectId, decisionId) {
      projectMap.set(gk(ws, decisionId), projectId);
    },
    async listLinkedDecisionIds(ws, projectId) {
      const out: string[] = [];
      const prefix = `${ws}\0`;
      for (const [k, gId] of projectMap) {
        if (k.startsWith(prefix) && gId === projectId) {
          out.push(k.slice(prefix.length));
        }
      }
      return out;
    },
    async findProjectIdForDecision(ws, decisionId) {
      return projectMap.get(gk(ws, decisionId));
    },
    async insertFinding(finding) {
      findings.set(gk(finding.workspaceId, finding.id), { ...finding });
    },
    async listFindings(ws, projectId, status) {
      return [...findings.values()]
        .filter((f) => f.workspaceId === ws && f.projectId === projectId && (!status || f.status === status))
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
        .filter((w) => w.workspaceId === ws && (!filter?.projectId || w.projectId === filter.projectId) && (!filter?.status || w.status === filter.status))
        .sort((a, b) => b.createdAt - a.createdAt)
        .map((w) => ({ ...w }));
    },
    async updateWatch(watch) {
      watches.set(gk(watch.workspaceId, watch.id), { ...watch });
    },
    async insertReport(report) {
      reports.set(gk(report.workspaceId, report.id), { ...report });
    },
    async listReports(ws, projectId) {
      return [...reports.values()]
        .filter((r) => r.workspaceId === ws && r.projectId === projectId)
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
