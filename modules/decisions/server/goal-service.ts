import { randomUUID } from "node:crypto";
import type { Role, Subject } from "@open-workspace/core/access";
import type { PinnedAnchor } from "@open-workspace/core/anchors";
import type { ExecutionContext } from "@open-workspace/core/context";
import {
  DECISION_GOAL_EVENTS,
  DECISION_GOAL_RESOURCE_TYPE,
  DECISION_GOAL_ROLES,
  DECISION_GOAL_STATES,
  GOAL_BINDING_ROLES,
  roleCanCollectEvidence,
  roleCanDecideGoal,
  roleCanManageGoal,
  type ActiveGoalSummary,
  type DecisionGoalRecord,
  type DecisionGoalRole,
  type DecisionGoalState,
  type DecisionIdentitySnapshot,
  type GoalAdvisorFinding,
  type GoalAdvisorFindingKind,
  type GoalAdvisorSeverity,
  type GoalBinding,
  type GoalBindingRole,
  type GoalInitiationMode,
  type GoalShareGrantView,
} from "@open-workspace/core/decision-goals";
import { DECISION_RESOURCE_TYPE, type DecisionRecord } from "@open-workspace/core/decisions";
import { WorkspaceError } from "@open-workspace/core/errors";
import type { ResourceRef } from "@open-workspace/core/resource";
import { isUnrestrictedOrgAdmin, type AdminPrivilegeService } from "@open-workspace/server-core/admin-roles";
import type { Authorization, Placement } from "@open-workspace/server-core/authorization";
import type { CapabilityRegistry } from "@open-workspace/server-core/capabilities";
import type {
  DecisionIdentityPort,
  GoalInitiationPolicyPort,
} from "@open-workspace/server-core/decisions";
import type { Events } from "@open-workspace/server-core/events";
import type { Memberships } from "@open-workspace/server-core/memberships";
import {
  materializeGoalBinding,
  materializeGoalParticipant,
  type DecisionGoalsRepository,
  type StoredDecisionGoal,
  type StoredGoalBinding,
  type StoredGoalParticipant,
} from "./goal-repository.ts";
import type { DecisionEvidenceService } from "./evidence-service.ts";
import type { DecisionsRepository } from "./repository.ts";
import type { createDecisionsService } from "./service.ts";
import { ADMIN_DECISIONS_PRIVILEGE } from "./types-service.ts";

/*
 * Decision Goals & Shared Decision Identity Service (ADR 0117).
 *
 * A `DecisionGoal` is the top-level container aggregating 1..N `Decision` records
 * (auto-seeding a primary decision by default), participants with explicit roles
 * (`owner`, `decider`, `contributor`, `observer`), and bound workspace resources
 * (Drive quote sheets/docs, meetings, chat spaces, policies).
 *
 * Initiation is gated by `GOAL_INITIATION_POLICY_PORT` inside `modules/authorization`.
 * Live active goal membership drives `DecisionIdentitySnapshot`, which gates
 * cross-app decision buttons across Docs, Sheets, Slides, Drive, Chat, Meet, and Mail.
 */

const ROLE_PRECEDENCE: Record<DecisionGoalRole, number> = {
  owner: 4,
  decider: 3,
  contributor: 2,
  observer: 1,
};

export interface CreateGoalParticipantInput {
  userId: string;
  role: DecisionGoalRole;
}

export interface CreateGoalBindingInput {
  resource: ResourceRef;
  bindingRole: GoalBindingRole;
  title?: string;
  pinnedRevision?: string;
  pinnedNativeRevision?: number;
}

export interface CreateDecisionGoalInput {
  title: string;
  summary?: string;
  deadlineAt?: string;
  participants?: CreateGoalParticipantInput[];
  bindings?: CreateGoalBindingInput[];
  /** Default true: seeds one primary working Decision linked to this goal. */
  createPrimaryDecision?: boolean;
  primaryDecisionQuestion?: string;
  primaryDecisionTypeId?: string;
}

export interface UpdateDecisionGoalInput {
  goalId: string;
  title?: string;
  summary?: string | null;
  deadlineAt?: string | null;
  state?: "active" | "cancelled";
  expectedVersion?: number;
}

export type DecisionGoalListScope = "all" | "mine" | "shared" | "team";

export interface TeamMemberSummary {
  id: string;
  name: string;
  email?: string;
  title?: string;
}

export interface ListDecisionGoalsInput {
  state?: DecisionGoalState;
  role?: DecisionGoalRole;
  scope?: DecisionGoalListScope;
  memberId?: string;
  limit?: number;
}

export interface StartGoalApprovalInput {
  goalId: string;
  templateId: string;
  title?: string;
  formValues: Record<string, unknown>;
  attachments?: Array<{ fileId: string; name?: string; versionNumber?: number }>;
  copyToUserIds?: string[];
}

export interface DecisionGoalsServiceOptions {
  goalsRepository: DecisionGoalsRepository;
  decisionsRepository: DecisionsRepository;
  decisionsService: ReturnType<typeof createDecisionsService>;
  evidenceService?: DecisionEvidenceService;
  events: Events;
  authorization?: Authorization;
  capabilities?: () => CapabilityRegistry | undefined;
  memberships?: Memberships;
  isManagerVisibilityEnabled?: (workspace: string) => Promise<boolean>;
  goalPolicy: () => GoalInitiationPolicyPort | undefined;
  adminPrivileges?: () => AdminPrivilegeService | undefined;
  now?: () => number;
}

function parseDeadlineMs(raw: string | null | undefined): number | null {
  if (!raw || !raw.trim()) return null;
  const parsed = Date.parse(raw);
  if (!Number.isFinite(parsed)) {
    throw new WorkspaceError("invalid_input", `Invalid deadline timestamp: ${raw}`);
  }
  return parsed;
}

function normalizeResourceType(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed === "file") return "drive.file";
  return trimmed;
}

function assertNonGuestMember(context: ExecutionContext) {
  if (context.actor.kind === "system") return;
  if (context.role === "guest") {
    throw new WorkspaceError("forbidden", "Guests cannot access Decision Goals.");
  }
  if (context.actor.kind === "service") {
    throw new WorkspaceError("forbidden", "Service accounts cannot access member Decision Goals.");
  }
}

function deduplicateParticipants(
  workspaceId: string,
  goalId: string,
  ownerId: string,
  entries: readonly CreateGoalParticipantInput[] | undefined,
  actorId: string,
  at: number,
): StoredGoalParticipant[] {
  const byUser = new Map<string, StoredGoalParticipant>();
  byUser.set(ownerId, {
    workspaceId,
    goalId,
    userId: ownerId,
    role: "owner",
    addedBy: actorId,
    addedAt: at,
  });
  for (const entry of entries ?? []) {
    const uid = entry.userId?.trim();
    if (!uid) continue;
    if (!DECISION_GOAL_ROLES.includes(entry.role)) {
      throw new WorkspaceError("invalid_input", `Unsupported participant role: ${String(entry.role)}`);
    }
    const existing = byUser.get(uid);
    if (!existing || ROLE_PRECEDENCE[entry.role] > ROLE_PRECEDENCE[existing.role]) {
      byUser.set(uid, {
        workspaceId,
        goalId,
        userId: uid,
        role: entry.role,
        addedBy: actorId,
        addedAt: at,
      });
    }
  }
  return [...byUser.values()];
}

export function createDecisionGoalsService(options: DecisionGoalsServiceOptions) {
  const now = options.now ?? Date.now;
  const { goalsRepository, decisionsRepository, decisionsService, events, memberships, authorization } = options;

  const coreRoleForGoalRole = (role: DecisionGoalRole): Role =>
    role === "owner" ? "manager" : role === "decider" ? "editor" : role === "contributor" ? "commenter" : "viewer";

  const goalRoleForCoreRole = (role: Role): DecisionGoalRole =>
    role === "manager" || role === "editor" ? "decider" : role === "commenter" ? "contributor" : "observer";

  // Register Decision Goal inside the single unified authorization service (ADR 0076, ADR 0117).
  authorization?.register({
    type: DECISION_GOAL_RESOURCE_TYPE,
    reviewActions: ["read", "comment", "edit", "manage_access"],
    async reviewResources({ workspace }, id) {
      if (id) {
        const item = await goalsRepository.getGoal(workspace, id);
        return new Map(item ? [[id, item.title]] : []);
      }
      const items = await goalsRepository.listGoals(workspace, { limit: Number.MAX_SAFE_INTEGER });
      return new Map(items.map(item => [item.id, item.title]));
    },
    async resolve(workspace, ids, context) {
      const placements = new Map<string, Placement>();
      for (const id of ids) {
        const goal = await goalsRepository.getGoal(workspace, id);
        if (!goal) continue;
        if (context.actor.kind === "system") {
          placements.set(id, { owner: goal.ownerId, parents: [], boundary: { id, role: "manager" } });
          continue;
        }
        if (context.role === "guest" || context.actor.kind === "service") {
          placements.set(id, { owner: goal.ownerId, parents: [], boundary: { id, hidden: true } });
          continue;
        }
        if (goal.ownerId === context.actor.id) {
          placements.set(id, { owner: goal.ownerId, parents: [] });
          continue;
        }
        const participants = await goalsRepository.listParticipants(workspace, goal.id);
        const found = participants.find((p) => p.userId === context.actor.id);
        if (found) {
          placements.set(id, {
            owner: goal.ownerId,
            parents: [],
            boundary: { id: goal.id, reviewSource: "participant", role: coreRoleForGoalRole(found.role) },
          });
          continue;
        }
        if ((await isGoalAdmin(context)) || (await isManagerOf(workspace, context.actor.id, goal.ownerId))) {
          placements.set(id, {
            owner: goal.ownerId,
            parents: [],
            boundary: { id: goal.id, role: "viewer" },
          });
          continue;
        }
        // Unhidden placement with no boundary role lets explicit authorization grants (users, groups, departments) apply.
        placements.set(id, { owner: goal.ownerId, parents: [] });
      }
      return placements;
    },
  });

  let recordAdvisorFindingHook:
    | ((
        context: ExecutionContext,
        input: {
          goalId: string;
          kind: GoalAdvisorFindingKind;
          severity: GoalAdvisorSeverity;
          title: string;
          summary: string;
          anchors?: PinnedAnchor[];
          sourcePath?: "rule" | "model" | "attending_agent";
        },
      ) => Promise<GoalAdvisorFinding>)
    | undefined;

  let onResourceChangedHook:
    | ((
        workspaceId: string,
        resource: ResourceRef,
        detail: {
          revision?: string;
          nativeRevision?: number;
          versionNumber?: number;
          actorId?: string;
          eventType: string;
          summary?: string;
        },
      ) => Promise<void>)
    | undefined;

  async function directoryMap(workspaceId: string, userIds: readonly string[]) {
    const out = new Map<string, { name?: string; email?: string }>();
    if (!memberships || userIds.length === 0) return out;
    const unique = [...new Set(userIds)];
    try {
      const people = await memberships.people(workspaceId, unique);
      for (const person of people) {
        out.set(person.id, {
          ...(person.name ? { name: person.name } : {}),
          ...(person.email ? { email: person.email } : {}),
        });
      }
    } catch {
      // Directory lookup is best-effort enrichment.
    }
    return out;
  }

  async function isGoalAdmin(context: ExecutionContext): Promise<boolean> {
    if (context.actor.kind === "system") return true;
    if (context.role === "owner" || context.role === "admin" || isUnrestrictedOrgAdmin(context)) return true;
    const privileges = options.adminPrivileges?.();
    if (privileges) {
      try {
        const assignments = await privileges.assignmentsForUser(context.workspace, context.actor.id);
        if (assignments.some((a) => (a.effectivePrivileges ?? []).includes(ADMIN_DECISIONS_PRIVILEGE))) {
          return true;
        }
      } catch {
        // Fall through.
      }
    }
    return false;
  }

  async function roleOfCallerInGoal(
    context: ExecutionContext,
    goal: StoredDecisionGoal,
    participants?: StoredGoalParticipant[],
  ): Promise<DecisionGoalRole | null> {
    if (context.actor.kind === "system") return "owner";
    const list = participants ?? (await goalsRepository.listParticipants(context.workspace, goal.id));
    const found = list.find((p) => p.userId === context.actor.id);
    if (found) return found.role;
    if (goal.ownerId === context.actor.id) return "owner";
    return null;
  }

  async function managerVisibilityOn(workspaceId: string): Promise<boolean> {
    if (!options.isManagerVisibilityEnabled) return true;
    return options.isManagerVisibilityEnabled(workspaceId).catch(() => true);
  }

  async function reportingSubtreeOf(workspaceId: string, managerUserId: string): Promise<TeamMemberSummary[]> {
    if (!memberships?.memberProfiles) return [];
    if (!(await managerVisibilityOn(workspaceId))) return [];
    let profiles: Awaited<ReturnType<NonNullable<Memberships["memberProfiles"]>>>;
    try {
      const ids = await memberships.reportIds?.(workspaceId, managerUserId);
      if (ids && !ids.length) return [];
      profiles = await memberships.memberProfiles(workspaceId, ids);
    } catch {
      return [];
    }
    const childrenByManager = new Map<string, string[]>();
    for (const profile of profiles.values()) {
      const mgr = profile.managerId?.trim();
      if (!mgr || mgr === profile.userId) continue;
      const list = childrenByManager.get(mgr) ?? [];
      list.push(profile.userId);
      childrenByManager.set(mgr, list);
    }
    const visited = new Set<string>([managerUserId]);
    const queue: string[] = [...(childrenByManager.get(managerUserId) ?? [])];
    const team: TeamMemberSummary[] = [];
    while (queue.length > 0) {
      const uid = queue.shift()!;
      if (visited.has(uid)) continue;
      visited.add(uid);
      const profile = profiles.get(uid);
      if (profile) {
        team.push({
          id: profile.userId,
          name: profile.name,
          ...(profile.email ? { email: profile.email } : {}),
          ...(profile.title ? { title: profile.title } : {}),
        });
      }
      for (const child of childrenByManager.get(uid) ?? []) {
        if (!visited.has(child)) queue.push(child);
      }
    }
    team.sort((a, b) => a.name.localeCompare(b.name));
    return team;
  }

  async function isManagerOf(workspaceId: string, managerUserId: string, targetUserId: string): Promise<boolean> {
    if (managerUserId === targetUserId) return false;
    if (!(await managerVisibilityOn(workspaceId))) return false;
    if (memberships?.memberProfiles) {
      const team = await reportingSubtreeOf(workspaceId, managerUserId);
      return team.some((m) => m.id === targetUserId);
    }
    if (memberships?.managerOf) {
      let current: string | undefined = targetUserId;
      const seen = new Set<string>([targetUserId]);
      for (let depth = 0; depth < 12 && current; depth++) {
        const mgr: string | undefined = await memberships.managerOf(workspaceId, current).catch(() => undefined);
        if (!mgr) return false;
        if (mgr === managerUserId) return true;
        if (seen.has(mgr)) return false;
        seen.add(mgr);
        current = mgr;
      }
    }
    return false;
  }

  async function requireGoalAccess(
    context: ExecutionContext,
    goalId: string,
    requirement: "read" | "collect" | "decide" | "manage",
  ): Promise<{ goal: StoredDecisionGoal; participants: StoredGoalParticipant[]; myRole: DecisionGoalRole }> {
    assertNonGuestMember(context);
    const goal = await goalsRepository.getGoal(context.workspace, goalId);
    if (!goal) {
      throw new WorkspaceError("not_found", `Decision Goal "${goalId}" was not found.`);
    }
    const participants = await goalsRepository.listParticipants(context.workspace, goal.id);
    const directRole = await roleOfCallerInGoal(context, goal, participants);

    if (authorization && context.actor.kind !== "system") {
      const action =
        requirement === "read"
          ? "read"
          : requirement === "collect"
            ? "comment"
            : requirement === "decide"
              ? "edit"
              : "manage_access";
      try {
        const reach = await authorization.check(
          context,
          { workspace: context.workspace, type: DECISION_GOAL_RESOURCE_TYPE, id: goal.id },
          action,
        );
        const effectiveRole: DecisionGoalRole = directRole ?? goalRoleForCoreRole(reach.role);
        return { goal, participants, myRole: effectiveRole };
      } catch (err) {
        if (err instanceof WorkspaceError && err.code === "not_found") {
          throw new WorkspaceError("forbidden", "You do not have access to this Decision Goal.");
        }
        throw err;
      }
    }

    if (!directRole) {
      if (
        requirement === "read" &&
        ((await isGoalAdmin(context)) || (await isManagerOf(context.workspace, context.actor.id, goal.ownerId)))
      ) {
        return { goal, participants, myRole: "observer" };
      }
      throw new WorkspaceError("forbidden", "You are not a participant of this Decision Goal.");
    }
    if (requirement === "collect" && !roleCanCollectEvidence(directRole)) {
      throw new WorkspaceError("forbidden", "Only goal owners, deciders, or contributors can modify materials or bindings.");
    }
    if (requirement === "decide" && !roleCanDecideGoal(directRole)) {
      throw new WorkspaceError("forbidden", "Only goal owners or deciders can perform this action.");
    }
    if (requirement === "manage" && !roleCanManageGoal(directRole)) {
      throw new WorkspaceError("forbidden", "Only the Decision Goal owner can manage participants or settings.");
    }
    return { goal, participants, myRole: directRole };
  }

  async function hydrateGoal(
    workspaceId: string,
    goal: StoredDecisionGoal,
    preloadedParticipants?: StoredGoalParticipant[],
  ): Promise<DecisionGoalRecord> {
    const [participants, bindings, decisionIds, openFindings, activeWatches, reports] = await Promise.all([
      preloadedParticipants ? Promise.resolve(preloadedParticipants) : goalsRepository.listParticipants(workspaceId, goal.id),
      goalsRepository.listBindings(workspaceId, goal.id),
      goalsRepository.listLinkedDecisionIds(workspaceId, goal.id),
      goalsRepository.listFindings(workspaceId, goal.id, "open"),
      goalsRepository.listWatches(workspaceId, { goalId: goal.id, status: "watching" }),
      goalsRepository.listReports(workspaceId, goal.id),
    ]);
    const dir = await directoryMap(workspaceId, participants.map((p) => p.userId));
    const mergedDecisionIds = [...new Set([
      ...(goal.primaryDecisionId ? [goal.primaryDecisionId] : []),
      ...decisionIds,
    ])];
    let archiveSnapshot: Record<string, unknown> | undefined;
    if (goal.archiveSnapshotJson) {
      try {
        archiveSnapshot = JSON.parse(goal.archiveSnapshotJson) as Record<string, unknown>;
      } catch {
        archiveSnapshot = undefined;
      }
    }
    return {
      id: goal.id,
      workspaceId: goal.workspaceId,
      title: goal.title,
      ...(goal.summary ? { summary: goal.summary } : {}),
      state: goal.state,
      ownerId: goal.ownerId,
      ...(goal.deadlineAt !== null ? { deadlineAt: new Date(goal.deadlineAt).toISOString() } : {}),
      ...(goal.primaryDecisionId ? { primaryDecisionId: goal.primaryDecisionId } : {}),
      decisionIds: mergedDecisionIds,
      participants: participants.map((p) => materializeGoalParticipant(p, dir)),
      bindings: bindings.map(materializeGoalBinding),
      openFindingsCount: openFindings.length,
      activeWatchesCount: activeWatches.length,
      reportsCount: reports.length,
      ...(archiveSnapshot ? { archiveSnapshot } : {}),
      ...(goal.archivedBy ? { archivedBy: goal.archivedBy } : {}),
      ...(goal.archivedAt !== null ? { archivedAt: new Date(goal.archivedAt).toISOString() } : {}),
      createdBy: goal.createdBy,
      createdAt: new Date(goal.createdAt).toISOString(),
      updatedAt: new Date(goal.updatedAt).toISOString(),
      version: goal.version,
    };
  }

  async function publishGoalEvent(
    type: string,
    context: ExecutionContext,
    goalId: string,
    data: Record<string, unknown>,
  ) {
    await events.publish(context, type, data, { subject: goalId });
  }

  async function createGoal(
    context: ExecutionContext,
    input: CreateDecisionGoalInput,
  ): Promise<DecisionGoalRecord> {
    assertNonGuestMember(context);
    const title = input.title?.trim();
    if (!title) {
      throw new WorkspaceError("invalid_input", "Decision Goal title is required.");
    }
    if (title.length > 240) {
      throw new WorkspaceError("invalid_input", "Decision Goal title must be 240 characters or fewer.");
    }

    const policyPort = options.goalPolicy();
    if (policyPort) {
      const check = await policyPort.canInitiateGoal(context);
      if (!check.allowed) {
        throw new WorkspaceError(
          "forbidden",
          check.reason ?? "You are not allowed to initiate Decision Goals under the current workspace policy.",
        );
      }
    }

    const at = now();
    const goalId = randomUUID();
    const ownerId = context.actor.id;
    const deadlineAtMs = parseDeadlineMs(input.deadlineAt);
    const participants = deduplicateParticipants(
      context.workspace,
      goalId,
      ownerId,
      input.participants,
      context.actor.id,
      at,
    );

    const initialBindings: StoredGoalBinding[] = [];
    const seenBindingKeys = new Set<string>();
    for (const b of input.bindings ?? []) {
      const resourceType = normalizeResourceType(b.resource.type);
      const resourceId = b.resource.id.trim();
      if (!resourceType || !resourceId) continue;
      if (!GOAL_BINDING_ROLES.includes(b.bindingRole)) {
        throw new WorkspaceError("invalid_input", `Unsupported binding role: ${String(b.bindingRole)}`);
      }
      const key = `${resourceType}\0${resourceId}`;
      if (seenBindingKeys.has(key)) continue;
      seenBindingKeys.add(key);
      initialBindings.push({
        id: randomUUID(),
        workspaceId: context.workspace,
        goalId,
        resourceType,
        resourceId,
        bindingRole: b.bindingRole,
        title: b.title?.trim() || null,
        pinnedRevision: b.pinnedRevision?.trim() || null,
        pinnedNativeRevision: typeof b.pinnedNativeRevision === "number" ? Math.trunc(b.pinnedNativeRevision) : null,
        addedBy: context.actor.id,
        addedAt: at,
      });
    }

    let primaryDecisionId: string | null = null;
    if (input.createPrimaryDecision !== false) {
      const deciderIds = participants.filter((p) => p.role === "decider").map((p) => p.userId);
      const consultedIds = participants.filter((p) => p.role === "contributor").map((p) => p.userId);
      const informedIds = participants.filter((p) => p.role === "observer").map((p) => p.userId);
      const createdDecision = await decisionsService.createDecision(context, {
        question: (input.primaryDecisionQuestion?.trim() || title).slice(0, 1000),
        ...(input.primaryDecisionTypeId ? { typeId: input.primaryDecisionTypeId } : {}),
        ownerId,
        deciderIds: deciderIds.length > 0 ? deciderIds : [ownerId],
        consultedIds,
        informedIds,
        ...(deadlineAtMs !== null ? { deadlineAt: new Date(deadlineAtMs).toISOString() } : {}),
      });
      primaryDecisionId = createdDecision.id;
    }

    const stored: StoredDecisionGoal = {
      id: goalId,
      workspaceId: context.workspace,
      title,
      summary: input.summary?.trim() || null,
      state: "active",
      ownerId,
      deadlineAt: deadlineAtMs,
      primaryDecisionId,
      archiveSnapshotJson: null,
      archivedBy: null,
      archivedAt: null,
      createdBy: context.actor.id,
      createdAt: at,
      updatedAt: at,
      version: 1,
    };

    await goalsRepository.insertGoal(stored, participants, initialBindings);
    if (primaryDecisionId) {
      await goalsRepository.linkDecision(context.workspace, goalId, primaryDecisionId);
    }

    await publishGoalEvent(DECISION_GOAL_EVENTS.goalCreated, context, goalId, {
      id: goalId,
      title,
      ownerId,
      ...(primaryDecisionId ? { primaryDecisionId } : {}),
      participantIds: participants.map((p) => p.userId),
    });
    for (const b of initialBindings) {
      await publishGoalEvent(DECISION_GOAL_EVENTS.resourceBound, context, goalId, {
        goalId,
        resourceType: b.resourceType,
        resourceId: b.resourceId,
        bindingRole: b.bindingRole,
        ...(b.title ? { title: b.title } : {}),
      });
    }

    return hydrateGoal(context.workspace, stored, participants);
  }

  async function getGoal(context: ExecutionContext, goalId: string): Promise<DecisionGoalRecord> {
    const { goal, participants } = await requireGoalAccess(context, goalId, "read");
    return hydrateGoal(context.workspace, goal, participants);
  }

  async function listGoalsWithMeta(
    context: ExecutionContext,
    input: ListDecisionGoalsInput = {},
  ): Promise<{ goals: DecisionGoalRecord[]; teamMembers: TeamMemberSummary[] }> {
    assertNonGuestMember(context);
    if (input.state && !DECISION_GOAL_STATES.includes(input.state)) {
      throw new WorkspaceError("invalid_input", `Unsupported goal state: ${String(input.state)}`);
    }
    const scope: DecisionGoalListScope = input.scope ?? "all";
    const limit = input.limit ?? 100;
    const memberFilter = input.memberId?.trim() || undefined;
    const teamMembers = context.actor.kind === "system" ? [] : await reportingSubtreeOf(context.workspace, context.actor.id);
    const teamIds = new Set(teamMembers.map((m) => m.id));
    const sharedGoalIds = authorization && context.actor.kind !== "system"
      ? await authorization.sharedWith(context, DECISION_GOAL_RESOURCE_TYPE).then((ids) => new Set(ids)).catch(() => new Set<string>())
      : new Set<string>();
    const callerIsAdmin = await isGoalAdmin(context);

    // Fetch direct participating goals; also scan workspace goals when caller has shared grants, manages a team, or queries a member.
    const needsBroadScan =
      context.actor.kind === "system" ||
      sharedGoalIds.size > 0 ||
      (scope === "team" && teamIds.size > 0) ||
      (scope === "all" && teamIds.size > 0) ||
      (Boolean(memberFilter) && (teamIds.has(memberFilter!) || callerIsAdmin));

    const storedGoals = await goalsRepository.listGoals(context.workspace, {
      ...(input.state ? { state: input.state } : {}),
      ...(!needsBroadScan && context.actor.kind !== "system" ? { userId: context.actor.id } : {}),
      limit: needsBroadScan ? Math.max(limit * 3, 200) : limit,
    });

    const out: DecisionGoalRecord[] = [];
    for (const stored of storedGoals) {
      if (out.length >= limit) break;
      const hydrated = await hydrateGoal(context.workspace, stored);
      const myPart = context.actor.kind === "system"
        ? undefined
        : hydrated.participants.find((p) => p.userId === context.actor.id);
      const isDirectParticipant = Boolean(myPart) || hydrated.ownerId === context.actor.id;
      const isGrantedShare = sharedGoalIds.has(hydrated.id);
      const isTeamOwned = teamIds.has(hydrated.ownerId);

      // Fail-closed visibility check: caller must participate, hold a unified authorization grant, manage the owner, or be system/admin.
      if (context.actor.kind !== "system" && !isDirectParticipant && !isGrantedShare && !isTeamOwned && !callerIsAdmin) {
        continue;
      }

      if (scope === "mine") {
        const myRole = myPart?.role ?? (hydrated.ownerId === context.actor.id ? "owner" : undefined);
        if (!myRole || myRole === "observer") continue;
      } else if (scope === "shared") {
        if ((!isDirectParticipant && !isGrantedShare) || hydrated.ownerId === context.actor.id) continue;
      } else if (scope === "team") {
        if (!isTeamOwned) continue;
      } else if (context.actor.kind !== "system") {
        // Default "all": goals you participate in + goals shared via unified authorization + goals owned by your reporting team.
        if (!isDirectParticipant && !isGrantedShare && !isTeamOwned) continue;
      }

      if (input.role && context.actor.kind !== "system") {
        if (!myPart || myPart.role !== input.role) continue;
      }
      if (memberFilter) {
        const involvesMember =
          hydrated.ownerId === memberFilter || hydrated.participants.some((p) => p.userId === memberFilter);
        if (!involvesMember) continue;
      }
      out.push(hydrated);
    }
    return { goals: out, teamMembers };
  }

  async function listGoals(
    context: ExecutionContext,
    input: ListDecisionGoalsInput = {},
  ): Promise<DecisionGoalRecord[]> {
    const res = await listGoalsWithMeta(context, input);
    return res.goals;
  }

  async function updateGoal(
    context: ExecutionContext,
    input: UpdateDecisionGoalInput,
  ): Promise<DecisionGoalRecord> {
    const { goal, participants } = await requireGoalAccess(context, input.goalId, "manage");
    const at = now();
    const nextTitle = input.title !== undefined ? input.title.trim() : goal.title;
    if (!nextTitle) {
      throw new WorkspaceError("invalid_input", "Decision Goal title cannot be empty.");
    }
    const nextSummary = input.summary === undefined ? goal.summary : (input.summary?.trim() || null);
    const nextDeadline = input.deadlineAt === undefined ? goal.deadlineAt : parseDeadlineMs(input.deadlineAt);
    const nextState: DecisionGoalState = input.state ?? goal.state;
    const fields: string[] = [];
    if (nextTitle !== goal.title) fields.push("title");
    if (nextSummary !== goal.summary) fields.push("summary");
    if (nextDeadline !== goal.deadlineAt) fields.push("deadlineAt");
    if (nextState !== goal.state) fields.push("state");

    let saved: StoredDecisionGoal;
    try {
      saved = await goalsRepository.updateGoal(
        {
          ...goal,
          title: nextTitle,
          summary: nextSummary,
          deadlineAt: nextDeadline,
          state: nextState,
          updatedAt: at,
        },
        input.expectedVersion,
      );
    } catch (error) {
      if (error instanceof Error && error.message.startsWith("GOAL_VERSION_CONFLICT:")) {
        throw new WorkspaceError("precondition_failed", "Decision Goal was modified by someone else. Reload and try again.");
      }
      throw error;
    }

    await publishGoalEvent(DECISION_GOAL_EVENTS.goalUpdated, context, saved.id, {
      id: saved.id,
      state: saved.state,
      version: saved.version,
      fields,
    });
    return hydrateGoal(context.workspace, saved, participants);
  }

  async function setParticipants(
    context: ExecutionContext,
    goalId: string,
    entries: readonly CreateGoalParticipantInput[],
  ): Promise<DecisionGoalRecord> {
    const { goal } = await requireGoalAccess(context, goalId, "manage");
    const at = now();
    const next = deduplicateParticipants(context.workspace, goal.id, goal.ownerId, entries, context.actor.id, at);
    await goalsRepository.replaceParticipants(context.workspace, goal.id, next);
    const saved = await goalsRepository.updateGoal({ ...goal, updatedAt: at });

    // Best-effort role sync to all linked decisions so shared observers/contributors/deciders can read them.
    const linkedIds = await goalsRepository.listLinkedDecisionIds(context.workspace, goal.id);
    const syncIds = [...new Set([...(goal.primaryDecisionId ? [goal.primaryDecisionId] : []), ...linkedIds])];
    const deciderIds = next.filter((p) => p.role === "decider").map((p) => p.userId);
    const consultedIds = next.filter((p) => p.role === "contributor").map((p) => p.userId);
    const informedIds = next.filter((p) => p.role === "observer").map((p) => p.userId);
    for (const dId of syncIds) {
      await decisionsService
        .updateDecision(context, {
          id: dId,
          deciderIds: deciderIds.length > 0 ? deciderIds : [goal.ownerId],
          consultedIds,
          informedIds,
        })
        .catch(() => undefined);
    }

    await publishGoalEvent(DECISION_GOAL_EVENTS.goalUpdated, context, saved.id, {
      id: saved.id,
      state: saved.state,
      version: saved.version,
      fields: ["participants"],
    });
    return hydrateGoal(context.workspace, saved, next);
  }

  async function bindResource(
    context: ExecutionContext,
    goalId: string,
    input: CreateGoalBindingInput,
  ): Promise<GoalBinding> {
    const { goal } = await requireGoalAccess(context, goalId, "collect");
    const resourceType = normalizeResourceType(input.resource.type);
    const resourceId = input.resource.id.trim();
    if (!resourceType || !resourceId) {
      throw new WorkspaceError("invalid_input", "Resource type and id are required to bind a resource.");
    }
    if (!GOAL_BINDING_ROLES.includes(input.bindingRole)) {
      throw new WorkspaceError("invalid_input", `Unsupported binding role: ${String(input.bindingRole)}`);
    }
    const at = now();
    const binding: StoredGoalBinding = {
      id: randomUUID(),
      workspaceId: context.workspace,
      goalId: goal.id,
      resourceType,
      resourceId,
      bindingRole: input.bindingRole,
      title: input.title?.trim() || null,
      pinnedRevision: input.pinnedRevision?.trim() || null,
      pinnedNativeRevision: typeof input.pinnedNativeRevision === "number" ? Math.trunc(input.pinnedNativeRevision) : null,
      addedBy: context.actor.id,
      addedAt: at,
    };
    await goalsRepository.upsertBinding(binding);
    const saved = await goalsRepository.updateGoal({ ...goal, updatedAt: at });

    await publishGoalEvent(DECISION_GOAL_EVENTS.goalUpdated, context, saved.id, {
      id: saved.id,
      state: saved.state,
      version: saved.version,
      fields: ["bindings"],
    });
    await publishGoalEvent(DECISION_GOAL_EVENTS.resourceBound, context, saved.id, {
      goalId: saved.id,
      resourceType,
      resourceId,
      bindingRole: input.bindingRole,
      ...(binding.title ? { title: binding.title } : {}),
    });
    return materializeGoalBinding(binding);
  }

  async function enrichGrantSubjects(workspaceId: string, grants: readonly { subject: Subject; role: Role; grantedBy: string; grantedAt: number }[]): Promise<GoalShareGrantView[]> {
    const userIds = grants.filter((g) => g.subject.kind === "user").map((g) => (g.subject as { kind: "user"; id: string }).id);
    const [dir, depts] = await Promise.all([
      directoryMap(workspaceId, userIds),
      memberships?.listDepartments ? memberships.listDepartments(workspaceId).catch(() => []) : Promise.resolve([]),
    ]);
    const deptById = new Map(depts.map((d) => [d.id, d]));
    const out: GoalShareGrantView[] = [];
    for (const g of grants) {
      let label: string | undefined;
      let detail: string | undefined;
      if (g.subject.kind === "user") {
        const p = dir.get(g.subject.id);
        label = p?.name ?? g.subject.id;
        detail = p?.email;
      } else if (g.subject.kind === "organization.department") {
        const d = deptById.get(g.subject.id);
        label = d?.name ?? g.subject.id;
        detail = d?.displayPath;
      } else if (g.subject.kind === "members") {
        label = "All organization members";
      } else {
        label = g.subject.id;
      }
      out.push({
        subject: g.subject,
        role: g.role,
        ...(label ? { label } : {}),
        ...(detail ? { detail } : {}),
        grantedBy: g.grantedBy,
        grantedAt: new Date(g.grantedAt).toISOString(),
      });
    }
    return out;
  }

  async function listGoalShares(
    context: ExecutionContext,
    goalId: string,
  ): Promise<{ ownerId: string; grants: GoalShareGrantView[] }> {
    const { goal } = await requireGoalAccess(context, goalId, "read");
    if (!authorization) {
      return { ownerId: goal.ownerId, grants: [] };
    }
    try {
      const access = await authorization.access(context, {
        workspace: context.workspace,
        type: DECISION_GOAL_RESOURCE_TYPE,
        id: goal.id,
      });
      const grants = await enrichGrantSubjects(context.workspace, access.grants);
      return { ownerId: goal.ownerId, grants };
    } catch {
      return { ownerId: goal.ownerId, grants: [] };
    }
  }

  async function grantGoalShare(
    context: ExecutionContext,
    goalId: string,
    subject: Subject,
    role: Role,
  ): Promise<{ goal: DecisionGoalRecord; grants: GoalShareGrantView[] }> {
    const { goal, participants } = await requireGoalAccess(context, goalId, "manage");
    const goalRef: ResourceRef = { workspace: context.workspace, type: DECISION_GOAL_RESOURCE_TYPE, id: goal.id };
    let grants: GoalShareGrantView[] = [];
    if (authorization) {
      const access = await authorization.grant(context, goalRef, subject, role);
      grants = await enrichGrantSubjects(context.workspace, access.grants);
      // Mirror group/department/members grants onto linked decisions so recipients can read the full decision chain.
      if (subject.kind !== "user") {
        const linkedIds = await goalsRepository.listLinkedDecisionIds(context.workspace, goal.id);
        const syncIds = [...new Set([...(goal.primaryDecisionId ? [goal.primaryDecisionId] : []), ...linkedIds])];
        for (const dId of syncIds) {
          await authorization
            .grant(context, { workspace: context.workspace, type: DECISION_RESOURCE_TYPE, id: dId }, subject, role)
            .catch(() => undefined);
        }
      }
    }
    if (subject.kind === "user") {
      const mappedRole = goalRoleForCoreRole(role);
      const next = [
        ...participants.filter((p) => p.userId !== subject.id).map((p) => ({ userId: p.userId, role: p.role })),
        { userId: subject.id, role: mappedRole },
      ];
      const updatedGoal = await setParticipants(context, goal.id, next);
      return { goal: updatedGoal, grants };
    }
    const hydrated = await hydrateGoal(context.workspace, goal, participants);
    return { goal: hydrated, grants };
  }

  async function revokeGoalShare(
    context: ExecutionContext,
    goalId: string,
    subject: Subject,
  ): Promise<{ goal: DecisionGoalRecord; grants: GoalShareGrantView[] }> {
    const { goal, participants } = await requireGoalAccess(context, goalId, "manage");
    const goalRef: ResourceRef = { workspace: context.workspace, type: DECISION_GOAL_RESOURCE_TYPE, id: goal.id };
    let grants: GoalShareGrantView[] = [];
    if (authorization) {
      const access = await authorization.revoke(context, goalRef, subject).catch(() => undefined);
      if (access) grants = await enrichGrantSubjects(context.workspace, access.grants);
      const linkedIds = await goalsRepository.listLinkedDecisionIds(context.workspace, goal.id);
      const syncIds = [...new Set([...(goal.primaryDecisionId ? [goal.primaryDecisionId] : []), ...linkedIds])];
      for (const dId of syncIds) {
        await authorization
          .revoke(context, { workspace: context.workspace, type: DECISION_RESOURCE_TYPE, id: dId }, subject)
          .catch(() => undefined);
      }
    }
    if (subject.kind === "user" && subject.id !== goal.ownerId) {
      const next = participants.filter((p) => p.userId !== subject.id).map((p) => ({ userId: p.userId, role: p.role }));
      const updatedGoal = await setParticipants(context, goal.id, next);
      return { goal: updatedGoal, grants };
    }
    const hydrated = await hydrateGoal(context.workspace, goal, participants);
    return { goal: hydrated, grants };
  }

  async function startGoalApproval(
    context: ExecutionContext,
    input: StartGoalApprovalInput,
  ): Promise<{ approval: Record<string, unknown>; binding: GoalBinding }> {
    const { goal } = await requireGoalAccess(context, input.goalId, "collect");
    const registry = options.capabilities?.();
    if (!registry) {
      throw new WorkspaceError("unavailable", "Approvals capability registry is not available.");
    }
    const existingBindings = await goalsRepository.listBindings(context.workspace, goal.id);
    const defaultAttachments =
      input.attachments && input.attachments.length > 0
        ? input.attachments
        : existingBindings
            .filter((b) => b.resourceType === "drive.file")
            .slice(0, 3)
            .map((b) => ({ fileId: b.resourceId, ...(b.title ? { name: b.title } : {}) }));

    const { idempotencyKey: outerKey, ...childBase } = context;
    const childContext: ExecutionContext = {
      ...childBase,
      ...(outerKey ? { idempotencyKey: `${outerKey}:goal-approval` } : {}),
    };
    const created = (await registry.execute(
      "approvals.request.create",
      {
        templateId: input.templateId,
        ...(input.title?.trim() ? { title: input.title.trim() } : { title: `${goal.title} — Approval` }),
        formValues: input.formValues ?? {},
        ...(defaultAttachments.length ? { attachments: defaultAttachments } : {}),
        ...(input.copyToUserIds?.length ? { copyToUserIds: input.copyToUserIds } : {}),
      },
      childContext,
    )) as Record<string, unknown>;

    const approvalId = String(created.id ?? created.requestId ?? "");
    const approvalTitle = String(created.title ?? input.title ?? `${goal.title} — Approval`);
    if (!approvalId) {
      throw new WorkspaceError("internal", "Approval workflow did not return a request id.");
    }
    const binding = await bindResource(context, goal.id, {
      resource: { workspace: context.workspace, type: "approvals.request", id: approvalId },
      bindingRole: "approval",
      title: approvalTitle,
    });
    await publishGoalEvent(DECISION_GOAL_EVENTS.approvalLinked, context, goal.id, {
      goalId: goal.id,
      approvalRequestId: approvalId,
      title: approvalTitle,
      status: String(created.status ?? "pending"),
    });
    return { approval: created, binding };
  }

  async function unbindResource(
    context: ExecutionContext,
    goalId: string,
    resource: ResourceRef,
  ): Promise<{ removed: boolean }> {
    const { goal } = await requireGoalAccess(context, goalId, "collect");
    const removed = await goalsRepository.deleteBinding(
      context.workspace,
      goal.id,
      normalizeResourceType(resource.type),
      resource.id.trim(),
    );
    if (removed) {
      const saved = await goalsRepository.updateGoal({ ...goal, updatedAt: now() });
      await publishGoalEvent(DECISION_GOAL_EVENTS.goalUpdated, context, saved.id, {
        id: saved.id,
        state: saved.state,
        version: saved.version,
        fields: ["bindings"],
      });
    }
    return { removed };
  }

  async function archiveGoal(
    context: ExecutionContext,
    goalId: string,
    note?: string,
  ): Promise<DecisionGoalRecord> {
    const { goal, participants } = await requireGoalAccess(context, goalId, "decide");
    const at = now();
    const [bindings, decisionIds, findings, watches] = await Promise.all([
      goalsRepository.listBindings(context.workspace, goal.id),
      goalsRepository.listLinkedDecisionIds(context.workspace, goal.id),
      goalsRepository.listFindings(context.workspace, goal.id),
      goalsRepository.listWatches(context.workspace, { goalId: goal.id }),
    ]);
    const allDecisionIds = [...new Set([
      ...(goal.primaryDecisionId ? [goal.primaryDecisionId] : []),
      ...decisionIds,
    ])];

    const decisionSnapshots: Array<Record<string, unknown>> = [];
    let totalEvidenceCount = 0;
    for (const dId of allDecisionIds) {
      let hydrated: DecisionRecord | undefined;
      try {
        hydrated = await decisionsService.getDecision(context, dId);
      } catch {
        const raw = await decisionsRepository.getDecision(context.workspace, dId);
        if (raw) {
          decisionSnapshots.push({
            id: raw.id,
            question: raw.question,
            state: raw.state,
            decidedBy: raw.decidedBy,
            decidedAt: raw.decidedAt,
          });
        }
        continue;
      }
      const evidenceList = options.evidenceService
        ? await options.evidenceService.listEvidenceDetailed(context, { decisionId: dId }).catch(() => undefined)
        : undefined;
      const evidenceCount = evidenceList?.items.length ?? 0;
      totalEvidenceCount += evidenceCount;
      decisionSnapshots.push({
        id: hydrated.id,
        question: hydrated.question,
        state: hydrated.state,
        chosenOptionId: hydrated.choice?.optionId,
        chosenOptionVersion: hydrated.choice?.optionVersion,
        decidedBy: hydrated.choice?.decidedBy,
        decidedAt: hydrated.choice?.decidedAt,
        rationale: hydrated.choice?.rationale,
        conditions: hydrated.choice?.conditions ?? [],
        materialsCount: hydrated.materials.length,
        evidenceCount,
      });
    }

    const snapshot: Record<string, unknown> = {
      archivedAt: new Date(at).toISOString(),
      archivedBy: context.actor.id,
      ...(note?.trim() ? { note: note.trim() } : {}),
      decisions: decisionSnapshots,
      bindings: bindings.map((b) => ({
        resourceType: b.resourceType,
        resourceId: b.resourceId,
        bindingRole: b.bindingRole,
        title: b.title,
        pinnedRevision: b.pinnedRevision,
        pinnedNativeRevision: b.pinnedNativeRevision,
      })),
      totalEvidenceCount,
      openFindingsAtArchive: findings.filter((f) => f.status === "open").length,
      activeWatchesAtArchive: watches.filter((w) => w.status === "watching").length,
    };

    const saved = await goalsRepository.updateGoal({
      ...goal,
      state: "archived",
      archiveSnapshotJson: JSON.stringify(snapshot),
      archivedBy: context.actor.id,
      archivedAt: at,
      updatedAt: at,
    });

    await publishGoalEvent(DECISION_GOAL_EVENTS.goalArchived, context, saved.id, {
      id: saved.id,
      archivedBy: context.actor.id,
      archivedAt: new Date(at).toISOString(),
      decisionCount: decisionSnapshots.length,
      evidenceCount: totalEvidenceCount,
    });
    return hydrateGoal(context.workspace, saved, participants);
  }

  async function reopenGoal(
    context: ExecutionContext,
    goalId: string,
    reason?: string,
  ): Promise<DecisionGoalRecord> {
    const { goal, participants } = await requireGoalAccess(context, goalId, "manage");
    const at = now();
    const saved = await goalsRepository.updateGoal({
      ...goal,
      state: "active",
      updatedAt: at,
    });
    await publishGoalEvent(DECISION_GOAL_EVENTS.goalReopened, context, saved.id, {
      id: saved.id,
      reopenedBy: context.actor.id,
      ...(reason?.trim() ? { reason: reason.trim() } : {}),
    });
    return hydrateGoal(context.workspace, saved, participants);
  }

  async function linkDecisionToGoal(
    context: ExecutionContext,
    goalId: string,
    decisionId: string,
  ): Promise<void> {
    const { goal } = await requireGoalAccess(context, goalId, "collect");
    const decision = await decisionsRepository.getDecision(context.workspace, decisionId);
    if (!decision) {
      throw new WorkspaceError("not_found", `Decision "${decisionId}" was not found.`);
    }
    await goalsRepository.linkDecision(context.workspace, goal.id, decision.id);
    if (!goal.primaryDecisionId) {
      await goalsRepository.updateGoal({ ...goal, primaryDecisionId: decision.id, updatedAt: now() });
    }
  }

  async function buildActiveGoalSummary(
    workspaceId: string,
    goal: StoredDecisionGoal,
    myRole: DecisionGoalRole,
  ): Promise<ActiveGoalSummary> {
    const [bindings, openFindings] = await Promise.all([
      goalsRepository.listBindings(workspaceId, goal.id),
      goalsRepository.listFindings(workspaceId, goal.id, "open"),
    ]);
    return {
      id: goal.id,
      title: goal.title,
      state: goal.state,
      myRole,
      canCollectEvidence: roleCanCollectEvidence(myRole),
      canDecide: roleCanDecideGoal(myRole),
      canManageGoal: roleCanManageGoal(myRole),
      ...(goal.primaryDecisionId ? { primaryDecisionId: goal.primaryDecisionId } : {}),
      ...(goal.deadlineAt !== null ? { deadlineAt: new Date(goal.deadlineAt).toISOString() } : {}),
      openFindingsCount: openFindings.length,
      boundResources: bindings.map((b) => ({
        type: b.resourceType,
        id: b.resourceId,
        bindingRole: b.bindingRole,
        ...(b.title ? { title: b.title } : {}),
      })),
    };
  }

  async function identityFor(context: ExecutionContext): Promise<DecisionIdentitySnapshot> {
    const atIso = new Date(now()).toISOString();
    if (context.role === "guest" || context.actor.kind === "service") {
      return {
        workspaceId: context.workspace,
        userId: context.actor.id,
        canInitiateGoal: false,
        initiationPolicyMode: "scoped",
        activeGoals: [],
        hasActiveCollectorIdentity: false,
        hasActiveDeciderIdentity: false,
        updatedAt: atIso,
      };
    }

    let canInitiateGoal = true;
    let initiationPolicyMode: GoalInitiationMode = "everyone";
    const policyPort = options.goalPolicy();
    if (policyPort) {
      const check = await policyPort.canInitiateGoal(context);
      canInitiateGoal = check.allowed;
      initiationPolicyMode = check.mode;
    }

    const [participantRows, activeGoalRows] = await Promise.all([
      goalsRepository.listParticipantsByUser(context.workspace, context.actor.id),
      goalsRepository.listGoals(context.workspace, { state: "active", userId: context.actor.id, limit: 200 }),
    ]);

    const roleByGoalId = new Map<string, DecisionGoalRole>();
    for (const p of participantRows) {
      roleByGoalId.set(p.goalId, p.role);
    }

    const activeGoals: ActiveGoalSummary[] = [];
    for (const goal of activeGoalRows) {
      if (goal.state !== "active") continue;
      const myRole = roleByGoalId.get(goal.id) ?? (goal.ownerId === context.actor.id ? "owner" : undefined);
      if (!myRole) continue;
      activeGoals.push(await buildActiveGoalSummary(context.workspace, goal, myRole));
    }

    const hasActiveCollectorIdentity = activeGoals.some((g) => g.canCollectEvidence);
    const hasActiveDeciderIdentity = activeGoals.some((g) => g.canDecide);

    return {
      workspaceId: context.workspace,
      userId: context.actor.id,
      canInitiateGoal,
      initiationPolicyMode,
      activeGoals,
      hasActiveCollectorIdentity,
      hasActiveDeciderIdentity,
      updatedAt: atIso,
    };
  }

  async function goalsForResource(
    context: ExecutionContext,
    resource: ResourceRef,
  ): Promise<ActiveGoalSummary[]> {
    if (context.role === "guest" || context.actor.kind === "service") return [];
    const normType = normalizeResourceType(resource.type);
    const bindings = await goalsRepository.findBindingsByResource(context.workspace, normType, resource.id);
    if (bindings.length === 0) return [];
    const seen = new Set<string>();
    const out: ActiveGoalSummary[] = [];
    for (const b of bindings) {
      if (seen.has(b.goalId)) continue;
      seen.add(b.goalId);
      const goal = await goalsRepository.getGoal(context.workspace, b.goalId);
      if (!goal || goal.state !== "active") continue;
      const myRole = await roleOfCallerInGoal(context, goal);
      if (!myRole) continue;
      out.push(await buildActiveGoalSummary(context.workspace, goal, myRole));
    }
    return out;
  }

  const identityPort: DecisionIdentityPort = {
    identityFor,
    goalsForResource,
    async recordAdvisorFinding(context, input) {
      if (!recordAdvisorFindingHook) {
        throw new WorkspaceError("unavailable", "Goal advisor service is not initialized.");
      }
      return recordAdvisorFindingHook(context, input);
    },
    linkDecisionToGoal,
    async onResourceChanged(workspaceId, resource, detail) {
      if (!onResourceChangedHook) return;
      await onResourceChangedHook(workspaceId, resource, detail);
    },
  };

  return {
    createGoal,
    getGoal,
    listGoals,
    listGoalsWithMeta,
    updateGoal,
    setParticipants,
    listGoalShares,
    grantGoalShare,
    revokeGoalShare,
    bindResource,
    unbindResource,
    startGoalApproval,
    archiveGoal,
    reopenGoal,
    linkDecisionToGoal,
    identityFor,
    goalsForResource,
    requireGoalAccess,
    hydrateGoal,
    identityPort,
    attachAdvisorHook(fn: typeof recordAdvisorFindingHook) {
      recordAdvisorFindingHook = fn;
    },
    attachWatchHook(fn: typeof onResourceChangedHook) {
      onResourceChangedHook = fn;
    },
  };
}

export type DecisionGoalsService = ReturnType<typeof createDecisionGoalsService>;
