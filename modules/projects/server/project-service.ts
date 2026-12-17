import { randomUUID } from "node:crypto";
import { COMMUNICATION, type CommunicationSelection, type projectCommunication } from "./communication.ts";
import type { Role, Subject } from "@open-workspace/core/access";
import type { PinnedAnchor } from "@open-workspace/core/anchors";
import type { ExecutionContext } from "@open-workspace/core/context";
import type { FileVersionsAndApprovals } from "@open-workspace/core/drive-approvals";
import {
  PROJECT_EVENTS,
  PROJECT_RESOURCE_TYPE,
  PROJECT_ROLES,
  PROJECT_STATES,
  GOAL_BINDING_ROLES,
  roleCanCollectEvidence,
  roleCanDecideGoal,
  roleCanManageGoal,
  type ActiveGoalSummary,
  type ProjectRecord,
  type ProjectRole,
  type ProjectState,
  type ProjectIdentitySnapshot,
  type GoalAdvisorFinding,
  type GoalAdvisorFindingKind,
  type GoalAdvisorSeverity,
  type GoalAdvisorStatus,
  type GoalBinding,
  type GoalBindingRole,
  type GoalInitiationMode,
  type GoalShareGrantView,
} from "@open-workspace/core/projects";
import type { DecisionRecord } from "@open-workspace/core/project-records";
import { WorkspaceError } from "@open-workspace/core/errors";
import { contentRevision } from "@open-workspace/core/files";
import type { ResourceRef } from "@open-workspace/core/resource";
import { isUnrestrictedOrgAdmin, type AdminPrivilegeService } from "@open-workspace/server-core/admin-roles";
import type { Authorization, Placement } from "@open-workspace/server-core/authorization";
import { readForConfirmation, type CapabilityRegistry } from "@open-workspace/server-core/capabilities";
import { callerOf, type Documents } from "@open-workspace/server-core/documents";
import type { RetentionPort } from "@open-workspace/server-core/retention";
import type { ProjectGovernanceRepository } from "./governance-repository.ts";
import type {
  ProjectIdentityPort,
  ProjectInitiationPolicyPort,
} from "@open-workspace/server-core/projects";
import type { Events } from "@open-workspace/server-core/events";
import type { Memberships } from "@open-workspace/server-core/memberships";
import {
  materializeGoalBinding,
  materializeGoalFinding,
  materializeGoalParticipant,
  type ProjectsRepository,
  type StoredProject,
  type StoredGoalBinding,
  type StoredGoalParticipant,
} from "./project-repository.ts";
import type { DecisionEvidenceService } from "./evidence-service.ts";
import type { ProjectRecordsRepository } from "./repository.ts";
import type { createProjectRecordsService } from "./service.ts";
import { ADMIN_PROJECT_GOVERNANCE_PRIVILEGE } from "./types-service.ts";

/*
 * Projects & Shared Project access Service (ADR 0122).
 *
 * A project can start without a decision. It brings together linked records,
 * participants with explicit roles
 * (`owner`, `decider`, `contributor`, `observer`), and bound workspace resources
 * (Drive quote sheets/docs, meetings, chat spaces, policies).
 *
 * Initiation is gated by `PROJECT_INITIATION_POLICY_PORT` inside `modules/authorization`.
 * Live active goal membership drives `ProjectIdentitySnapshot`, which gates
 * cross-app decision buttons across Docs, Sheets, Slides, Drive, Chat, Meet, and Mail.
 */

const ROLE_PRECEDENCE: Record<ProjectRole, number> = {
  owner: 4,
  decider: 3,
  contributor: 2,
  observer: 1,
};

export interface CreateGoalParticipantInput {
  userId: string;
  role: ProjectRole;
  responsibility?: string;
}

export interface CreateGoalBindingInput {
  resource: ResourceRef;
  communication?: PinnedAnchor["anchor"];
  bindingRole: GoalBindingRole;
  title?: string;
  pinnedRevision?: string;
  pinnedNativeRevision?: number;
}

export interface CreateProjectInput {
  title: string;
  summary?: string;
  deadlineAt?: string;
  participants?: CreateGoalParticipantInput[];
  bindings?: CreateGoalBindingInput[];
  /** Create a linked decision only when explicitly requested. */
  createPrimaryDecision?: boolean;
  primaryDecisionQuestion?: string;
  primaryDecisionTypeId?: string;
}

export interface UpdateProjectInput {
  projectId: string;
  title?: string;
  summary?: string | null;
  deadlineAt?: string | null;
  state?: "active" | "cancelled";
  expectedVersion?: number;
}

export type ProjectListScope = "all" | "mine" | "shared" | "team";

export interface TeamMemberSummary {
  id: string;
  name: string;
  email?: string;
  title?: string;
}

export interface ListProjectsInput {
  state?: ProjectState;
  role?: ProjectRole;
  scope?: ProjectListScope;
  memberId?: string;
  limit?: number;
}

export interface StartGoalApprovalInput {
  projectId: string;
  templateId: string;
  title?: string;
  formValues: Record<string, unknown>;
  attachments?: Array<{ fileId: string; name?: string; versionNumber?: number }>;
  copyToUserIds?: string[];
}

export interface ProjectsServiceOptions {
  goalsRepository: ProjectsRepository;
  projectRecordsRepository: ProjectRecordsRepository;
  decisionsService: ReturnType<typeof createProjectRecordsService>;
  evidenceService?: DecisionEvidenceService;
  events: Events;
  authorization?: Authorization;
  capabilities?: () => CapabilityRegistry | undefined;
  documents?: () => Documents | undefined;
  governanceRepository?: ProjectGovernanceRepository;
  retention?: () => RetentionPort | undefined;
  communication?: ReturnType<typeof projectCommunication>;
  retentionTarget?(context: ExecutionContext, binding: GoalBinding): Promise<{ app: "drive"; resourceId: string; containerId?: string; userId?: string | null } | undefined>;
  preserve?(context: ExecutionContext, binding: GoalBinding): Promise<void>;
  release?(context: ExecutionContext, binding: GoalBinding): Promise<void>;
  savedIds?(workspace: string, projectId: string): Promise<string[]>;
  memberships?: Memberships;
  isManagerVisibilityEnabled?: (workspace: string) => Promise<boolean>;
  goalPolicy: () => ProjectInitiationPolicyPort | undefined;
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
    throw new WorkspaceError("forbidden", "Guests cannot access Projects.");
  }
  if (context.actor.kind === "service") {
    throw new WorkspaceError("forbidden", "Service accounts cannot access member Projects.");
  }
}

function deduplicateParticipants(
  workspaceId: string,
  projectId: string,
  ownerId: string,
  entries: readonly CreateGoalParticipantInput[] | undefined,
  actorId: string,
  at: number,
): StoredGoalParticipant[] {
  const byUser = new Map<string, StoredGoalParticipant>();
  byUser.set(ownerId, {
    workspaceId,
    projectId,
    userId: ownerId,
    role: "owner",
    addedBy: actorId,
    addedAt: at,
  });
  for (const entry of entries ?? []) {
    const uid = entry.userId?.trim();
    if (!uid) continue;
    if (!PROJECT_ROLES.includes(entry.role)) {
      throw new WorkspaceError("invalid_input", `Unsupported participant role: ${String(entry.role)}`);
    }
    if (entry.role === "owner" && uid !== ownerId) {
      throw new WorkspaceError("invalid_input", "Use ownership transfer to change the project owner.");
    }
    const responsibility = entry.responsibility?.trim();
    if (responsibility && responsibility.length > 500) throw new WorkspaceError("invalid_input", "A responsibility may contain up to 500 characters.");
    if (uid === ownerId) {
      if (responsibility) byUser.get(ownerId)!.responsibility = responsibility;
      continue;
    }
    const existing = byUser.get(uid);
    if (!existing || ROLE_PRECEDENCE[entry.role] > ROLE_PRECEDENCE[existing.role]) {
      byUser.set(uid, {
        workspaceId,
        projectId,
        userId: uid,
        role: entry.role,
        ...(responsibility ? { responsibility } : {}),
        addedBy: actorId,
        addedAt: at,
      });
    }
  }
  return [...byUser.values()];
}

export function createProjectsService(options: ProjectsServiceOptions) {
  const now = options.now ?? Date.now;
  const { goalsRepository, projectRecordsRepository, decisionsService, events, memberships, authorization } = options;

  const coreRoleForGoalRole = (role: ProjectRole): Role =>
    role === "owner" ? "manager" : role === "decider" ? "editor" : role === "contributor" ? "commenter" : "viewer";

  const goalRoleForCoreRole = (role: Role): ProjectRole =>
    role === "manager" || role === "editor" ? "decider" : role === "commenter" ? "contributor" : "observer";

  // Register Project inside the single unified authorization service (ADR 0076, ADR 0122).
  authorization?.register({
    type: PROJECT_RESOURCE_TYPE,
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
            boundary: { id: goal.id, reviewSource: "participant", role: coreRoleForGoalRole(found.role === "owner" ? "contributor" : found.role) },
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
          projectId: string;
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
        if (assignments.some((a) => (a.effectivePrivileges ?? []).includes(ADMIN_PROJECT_GOVERNANCE_PRIVILEGE))) {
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
    goal: StoredProject,
    participants?: StoredGoalParticipant[],
  ): Promise<ProjectRole | null> {
    if (context.actor.kind === "system") return "owner";
    const list = participants ?? (await goalsRepository.listParticipants(context.workspace, goal.id));
    const found = list.find((p) => p.userId === context.actor.id);
    if (goal.ownerId === context.actor.id) return "owner";
    if (found) return found.role === "owner" ? "contributor" : found.role;
    return null;
  }

  async function managerVisibilityOn(workspaceId: string): Promise<boolean> {
    if (!options.isManagerVisibilityEnabled) return true;
    return options.isManagerVisibilityEnabled(workspaceId).catch(() => false);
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
    projectId: string,
    requirement: "read" | "collect" | "decide" | "manage",
  ): Promise<{ goal: StoredProject; participants: StoredGoalParticipant[]; myRole: ProjectRole }> {
    assertNonGuestMember(context);
    const goal = await goalsRepository.getGoal(context.workspace, projectId);
    if (!goal) {
      throw new WorkspaceError("not_found", `Project "${projectId}" was not found.`);
    }
    const participants = await goalsRepository.listParticipants(context.workspace, goal.id);
    const directRole = await roleOfCallerInGoal(context, goal, participants);
    if (requirement === "collect") requireActive(goal);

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
          { workspace: context.workspace, type: PROJECT_RESOURCE_TYPE, id: goal.id },
          action,
        );
        const effectiveRole: ProjectRole = directRole ?? goalRoleForCoreRole(reach.role);
        return { goal, participants, myRole: effectiveRole };
      } catch (err) {
        if (err instanceof WorkspaceError && err.code === "not_found") {
          throw new WorkspaceError("forbidden", "You do not have access to this Project.");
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
      throw new WorkspaceError("forbidden", "You are not a participant of this Project.");
    }
    if (requirement === "collect" && !roleCanCollectEvidence(directRole)) {
      throw new WorkspaceError("forbidden", "Only goal owners, deciders, or contributors can modify materials or bindings.");
    }
    if (requirement === "decide" && !roleCanDecideGoal(directRole)) {
      throw new WorkspaceError("forbidden", "Only goal owners or deciders can perform this action.");
    }
    if (requirement === "manage" && !roleCanManageGoal(directRole)) {
      throw new WorkspaceError("forbidden", "Only the Project owner can manage participants or settings.");
    }
    return { goal, participants, myRole: directRole };
  }

  function requireActive(goal: StoredProject) {
    if (goal.state !== "active") throw new WorkspaceError("precondition_failed", "Only an active project can be changed.");
  }

  // Read via each source's own capability. A resource name supplied by a client never proves access.
  async function readSource(context: ExecutionContext, type: string, id: string): Promise<{ name?: string; kind?: string; revision?: number }> {
    const registry = options.capabilities?.();
    if (!registry || !context.scopes.includes("read")) throw new WorkspaceError("forbidden", "Source read access is required.");
    const resource = { workspace: context.workspace, type, id };
    const denied = () => new WorkspaceError("not_found", "The source is unavailable.");
    if (!await registry.grantAllows(context, resource, "read")) throw denied();
    if (type === "drive.file") {
      const documents = options.documents?.();
      if (!documents || !authorization) throw new WorkspaceError("not_enabled", "Drive access is unavailable.");
      await authorization.check(context, resource, "read");
      const caller = callerOf(context);
      const file = await documents.find(caller, id);
      if (!file || !await documents.allowed(caller, id, "read")) throw denied();
      if (file.protected) await documents.protect?.(caller, id, "open");
      return { name: file.name, kind: file.kind, revision: contentRevision(file) };
    }
    if (type === PROJECT_RESOURCE_TYPE) {
      const { goal } = await requireGoalAccess(context, id, "read");
      return { name: goal.title };
    }
    const read = (capability: string, input: Record<string, unknown>) => readForConfirmation(registry, capability, input, context);
    if (type === "organization.group") {
      const groups = await read("organization.group.list", {}) as { id: string }[];
      if (!groups.some(group => group.id === id)) throw denied();
      return {};
    }
    if (type === "calendar.calendar") {
      const list = await read("calendar.calendar.list", {}) as { id: string; access: string }[];
      if (!list.some(calendar => calendar.id === id && calendar.access !== "freeBusy")) throw denied();
      return {};
    }
    let result: unknown;
    switch (type) {
      case "sites.site":
        result = await read("sites.project.get", { site: id });
        break;
      case "chat.conversation":
        result = await read("chat.conversation.get", { conversation: id, omitPreview: true });
        if ((result as { kind?: string }).kind === "ephemeral") throw denied();
        break;
      case "meet.meeting":
        result = (await read("meet.meeting.get", { meeting: id }) as { meeting?: unknown }).meeting;
        break;
      case "todos.item":
        result = await read("todos.item.get", { item: id });
        break;
      case "calendar.event":
        result = await read("calendar.event.get", { event: id });
        break;
      case "automation.flow":
        result = await read("automation.flow.get", { id });
        break;
      case "approvals.request":
        result = await read("approvals.request.get", { id });
        break;
      default:
        throw new WorkspaceError("invalid_input", "This source does not support project references.");
    }
    if (!result || (result as { id?: string }).id !== id) throw denied();
    return {};
  }

  async function prepareBinding(context: ExecutionContext, projectId: string, input: CreateGoalBindingInput): Promise<StoredGoalBinding> {
    const resourceType = normalizeResourceType(input.resource.type);
    const resourceId = input.resource.id.trim();
    if (!resourceId || input.resource.workspace !== context.workspace || !GOAL_BINDING_ROLES.includes(input.bindingRole)) {
      throw new WorkspaceError("invalid_input", "Select a resource in this organization and its purpose.");
    }
    if (resourceType === PROJECT_RESOURCE_TYPE && resourceId === projectId) {
      throw new WorkspaceError("invalid_input", "A project cannot reference itself.");
    }
    if ((resourceType === "approvals.request") !== (input.bindingRole === "approval")) {
      throw new WorkspaceError("invalid_input", "Only an approval request may be linked as an approval.");
    }
    const source = await readSource(context, resourceType, resourceId);
    const office = source.kind && ["doc", "smartdoc", "sheet", "slide", "base", "board"].includes(source.kind);
    let revision: number | null = null;
    let pinnedRevision: string | null = null;
    if (office) {
      const registry = options.capabilities?.();
      if (!registry) throw new WorkspaceError("not_enabled", "Office history is unavailable.");
      const supplied = input.pinnedRevision;
      let native = input.pinnedNativeRevision;
      if (native === undefined && supplied === undefined) {
        const current = await readForConfirmation(registry, "office.version.current", { id: resourceId }, context) as {
          fileId: string; kind: string; nativeRevision?: number;
        };
        if (current.fileId !== resourceId || current.kind !== source.kind || current.nativeRevision === undefined) {
          throw new WorkspaceError("not_found", "The current Office revision is unavailable.");
        }
        native = current.nativeRevision;
      }
      if (native === undefined && supplied?.startsWith("collab:")) native = Number(supplied.slice(7));
      if (native === undefined || !Number.isSafeInteger(native) || native < 1 || native > 2147483647 || (supplied !== undefined && supplied !== "collab:" + native)) {
        throw new WorkspaceError("invalid_input", "Choose an exact Office revision.");
      }
      if (!options.preserve) {
        const result = await readForConfirmation(registry, "office.version.snapshot", { id: resourceId, nativeRevision: native }, context) as {
          fileId: string; kind: string; nativeRevision: number; currentRevision: number; snapshot: unknown;
        };
        if (result.fileId !== resourceId || result.nativeRevision !== native || result.kind !== source.kind || result.currentRevision < native || !result.snapshot) {
          throw new WorkspaceError("not_found", "The requested Office revision is not available.");
        }
      }
      revision = native;
      pinnedRevision = "collab:" + native;
    } else if (resourceType === "drive.file") {
      if (input.pinnedNativeRevision !== undefined || (input.pinnedRevision !== undefined && input.pinnedRevision !== String(source.revision))) {
        throw new WorkspaceError("invalid_input", "The selected Drive version is not current.");
      }
      pinnedRevision = String(source.revision);
    } else if (input.pinnedRevision !== undefined || input.pinnedNativeRevision !== undefined) {
      throw new WorkspaceError("invalid_input", "This source does not provide native Office revisions.");
    }
    return {
      id: randomUUID(), workspaceId: context.workspace, projectId, resourceType, resourceId, bindingRole: input.bindingRole,
      title: source.name ?? null, pinnedRevision,
      pinnedNativeRevision: revision, addedBy: context.actor.id, addedAt: now(),
    };
  }

  async function visibleBindings(context: ExecutionContext, projectId: string) {
    const result: (StoredGoalBinding & { communication?: PinnedAnchor })[] = [];
    const readable = new Map<string, Promise<boolean>>();
    for (const binding of await goalsRepository.listBindings(context.workspace, projectId)) {
      if (binding.resourceType === COMMUNICATION) {
        const communication = await options.communication?.visible(context, materializeGoalBinding(binding)).catch(() => undefined);
        if (communication) result.push({ ...binding, communication });
        continue;
      }
      const key = JSON.stringify([binding.resourceType, binding.resourceId]);
      if (!readable.has(key)) {
        readable.set(key, readSource(context, binding.resourceType, binding.resourceId).then(() => true, () => false));
      }
      if (await readable.get(key)) result.push(binding);
    }
    return result;
  }

  // Approval events may outlive both a grant and the binding. Check the original source
  // even on historical findings, before counting them or passing them to a model.
  async function visibleFindings(context: ExecutionContext, projectId: string, status?: GoalAdvisorStatus) {
    const rows = await goalsRepository.listFindings(context.workspace, projectId, status);
    const approvals = new Map<string, Promise<boolean>>();
    const result = [];
    for (const row of rows) {
      const { anchors } = materializeGoalFinding(row);
      let visible = true;
      for (const { resource } of anchors) {
        if (resource.type !== "approvals.request") continue;
        if (!approvals.has(resource.id)) {
          approvals.set(resource.id, readSource(context, resource.type, resource.id).then(() => true, () => false));
        }
        if (resource.workspace !== context.workspace || !await approvals.get(resource.id)) {
          visible = false;
          break;
        }
      }
      if (visible) result.push(row);
    }
    return result;
  }

  async function readableBindings(context: ExecutionContext, projectId: string) {
    await requireGoalAccess(context, projectId, "read");
    return visibleBindings(context, projectId);
  }

  async function withPreserved<T>(
    context: ExecutionContext, bindings: StoredGoalBinding[], write: () => Promise<T>,
    communication?: CommunicationSelection,
  ): Promise<T> {
    const kept: StoredGoalBinding[] = [];
    try {
      for (const binding of bindings) {
        if (binding.resourceType === COMMUNICATION) {
          if (!communication || !options.communication) throw new WorkspaceError("not_enabled", "Communication storage is unavailable.");
          await options.communication.preserve(materializeGoalBinding(binding), communication);
        } else if (binding.resourceType === "drive.file" && binding.pinnedRevision !== null && options.preserve) {
          await options.preserve(context, materializeGoalBinding(binding));
        } else continue;
        kept.push(binding);
      }
      return await write();
    } catch (error) {
      await Promise.all(kept.map(binding => release(context, binding)));
      throw error;
    }
  }

  function isMaterialPin(binding: StoredGoalBinding) {
    return binding.resourceType === COMMUNICATION || (binding.resourceType === "drive.file" && binding.pinnedRevision !== null);
  }

  async function release(context: ExecutionContext, binding: StoredGoalBinding) {
    if (isMaterialPin(binding)) {
      await options.release?.(context, materializeGoalBinding(binding));
    }
  }

  async function hydrateGoal(
    context: ExecutionContext,
    goal: StoredProject,
    preloadedParticipants?: StoredGoalParticipant[],
  ): Promise<ProjectRecord> {
    const workspaceId = context.workspace;
    const [participants, bindings, decisionIds, openFindings, activeWatches, reports, saved] = await Promise.all([
      preloadedParticipants ? Promise.resolve(preloadedParticipants) : goalsRepository.listParticipants(workspaceId, goal.id),
      visibleBindings(context, goal.id),
      goalsRepository.listLinkedDecisionIds(workspaceId, goal.id),
      visibleFindings(context, goal.id, "open"),
      goalsRepository.listWatches(workspaceId, { projectId: goal.id, status: "watching" }),
      goalsRepository.listReports(workspaceId, goal.id),
      options.savedIds?.(workspaceId, goal.id),
    ]);
    const dir = await directoryMap(workspaceId, participants.map((p) => p.userId));
    const role = await roleOfCallerInGoal(context, goal, participants);
    const access = context.actor.kind !== "system" ? await authorization?.check(context, {
      workspace: context.workspace, type: PROJECT_RESOURCE_TYPE, id: goal.id,
    }, "read") : undefined;
    const writable = context.scopes.includes("write");
    const canManage = writable && (access ? access.capabilities.canManageAccess : role === "owner");
    const canEdit = writable && goal.state === "active" && (access ? access.capabilities.canComment : !!role && roleCanCollectEvidence(role));
    const recordIds = [...new Set([
      ...(goal.primaryDecisionId ? [goal.primaryDecisionId] : []),
      ...decisionIds,
    ])];
    const mergedDecisionIds: string[] = [];
    for (const id of recordIds) {
      if (await decisionsService.getDecision(context, id).catch(() => undefined)) mergedDecisionIds.push(id);
    }
    let archiveSnapshot: Record<string, unknown> | undefined;
    if (goal.archiveSnapshotJson) {
      try {
        const snapshot = JSON.parse(goal.archiveSnapshotJson) as Record<string, unknown>;
        // The historical manifest is not a grant. Match the exact reference, never another revision of the file.
        const visible = Array.isArray(snapshot.bindings) ? snapshot.bindings.filter(item => bindings.some(binding =>
          item.resourceType === binding.resourceType && item.resourceId === binding.resourceId &&
          item.pinnedNativeRevision === binding.pinnedNativeRevision && item.pinnedRevision === binding.pinnedRevision)) : [];
        const decisions = [];
        if (Array.isArray(snapshot.decisions)) {
          for (const entry of snapshot.decisions) {
            if (mergedDecisionIds.includes(entry.id)) decisions.push(entry);
          }
        }
        archiveSnapshot = {
          ...snapshot, decisions, bindings: visible,
          totalEvidenceCount: decisions.reduce((sum, item) => sum + (item.evidenceCount ?? 0), 0),
        };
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
      canEdit, canManage,
      ownerId: goal.ownerId,
      ...(goal.deadlineAt !== null ? { deadlineAt: new Date(goal.deadlineAt).toISOString() } : {}),
      ...(goal.primaryDecisionId && mergedDecisionIds.includes(goal.primaryDecisionId) ? { primaryDecisionId: goal.primaryDecisionId } : {}),
      decisionIds: mergedDecisionIds,
      participants: participants.map((p) => materializeGoalParticipant(p, dir)),
      bindings: bindings.map(binding => ({
        ...materializeGoalBinding(binding), ...(saved?.includes(binding.id) ? { retained: true } : {}),
        ...(binding.communication ? { communication: binding.communication } : {}),
      })),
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
    projectId: string,
    data: Record<string, unknown>,
  ) {
    await events.publish(context, type, data, { subject: projectId });
  }

  async function createGoal(
    context: ExecutionContext,
    input: CreateProjectInput,
  ): Promise<ProjectRecord> {
    assertNonGuestMember(context);
    const title = input.title?.trim();
    if (!title) {
      throw new WorkspaceError("invalid_input", "Project title is required.");
    }
    if (title.length > 240) {
      throw new WorkspaceError("invalid_input", "Project title must be 240 characters or fewer.");
    }

    const policyPort = options.goalPolicy();
    if (policyPort) {
      const check = await policyPort.canInitiateGoal(context);
      if (!check.allowed) {
        throw new WorkspaceError(
          "forbidden",
          check.reason ?? "You are not allowed to initiate Projects under the current workspace policy.",
        );
      }
    }

    const at = now();
    const projectId = randomUUID();
    const ownerId = context.actor.id;
    const deadlineAtMs = parseDeadlineMs(input.deadlineAt);
    const participants = deduplicateParticipants(
      context.workspace,
      projectId,
      ownerId,
      input.participants,
      context.actor.id,
      at,
    );

    const initialBindings: StoredGoalBinding[] = [];
    const seenBindingKeys = new Set<string>();
    for (const inputBinding of input.bindings ?? []) {
      const binding = await prepareBinding(context, projectId, inputBinding);
      const key = JSON.stringify([binding.resourceType, binding.resourceId, binding.pinnedRevision]);
      if (seenBindingKeys.has(key)) continue;
      seenBindingKeys.add(key);
      initialBindings.push(binding);
    }

    let primaryDecisionId: string | null = null;
    if (input.createPrimaryDecision === true) {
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

    const stored: StoredProject = {
      id: projectId,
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

    await withPreserved(context, initialBindings, () =>
      goalsRepository.atomically(store => store.insertGoal(stored, participants, initialBindings)));

    await publishGoalEvent(PROJECT_EVENTS.goalCreated, context, projectId, {
      id: projectId,
      title,
      ownerId,
      ...(primaryDecisionId ? { primaryDecisionId } : {}),
      participantIds: participants.map((p) => p.userId),
    });
    for (const b of initialBindings) {
      await publishGoalEvent(PROJECT_EVENTS.resourceBound, context, projectId, {
        projectId,
        resourceType: b.resourceType,
        resourceId: b.resourceId,
        bindingRole: b.bindingRole,
      });
    }

    return hydrateGoal(context, stored, participants);
  }

  async function getGoal(context: ExecutionContext, projectId: string): Promise<ProjectRecord> {
    const { goal, participants } = await requireGoalAccess(context, projectId, "read");
    return hydrateGoal(context, goal, participants);
  }

  async function listGoalsWithMeta(
    context: ExecutionContext,
    input: ListProjectsInput = {},
  ): Promise<{ goals: ProjectRecord[]; teamMembers: TeamMemberSummary[] }> {
    assertNonGuestMember(context);
    if (input.state && !PROJECT_STATES.includes(input.state)) {
      throw new WorkspaceError("invalid_input", `Unsupported goal state: ${String(input.state)}`);
    }
    const scope: ProjectListScope = input.scope ?? "all";
    const limit = input.limit ?? 100;
    const memberFilter = input.memberId?.trim() || undefined;
    const teamMembers = context.actor.kind === "system" ? [] : await reportingSubtreeOf(context.workspace, context.actor.id);
    const teamIds = new Set(teamMembers.map((m) => m.id));
    const sharedProjectIds = authorization && context.actor.kind !== "system"
      ? await authorization.sharedWith(context, PROJECT_RESOURCE_TYPE).then((ids) => new Set(ids)).catch(() => new Set<string>())
      : new Set<string>();
    const callerIsAdmin = await isGoalAdmin(context);

    // Fetch direct participating goals; also scan workspace goals when caller has shared grants, manages a team, or queries a member.
    const needsBroadScan =
      context.actor.kind === "system" ||
      sharedProjectIds.size > 0 ||
      (scope === "team" && teamIds.size > 0) ||
      (scope === "all" && teamIds.size > 0) ||
      (Boolean(memberFilter) && (teamIds.has(memberFilter!) || callerIsAdmin));

    const storedGoals = await goalsRepository.listGoals(context.workspace, {
      ...(input.state ? { state: input.state } : {}),
      ...(!needsBroadScan && context.actor.kind !== "system" ? { userId: context.actor.id } : {}),
      limit: needsBroadScan ? Math.max(limit * 3, 200) : limit,
    });

    const out: ProjectRecord[] = [];
    for (const stored of storedGoals) {
      if (out.length >= limit) break;
      const participants = await goalsRepository.listParticipants(context.workspace, stored.id);
      const myPart = context.actor.kind === "system"
        ? undefined
        : participants.find((p) => p.userId === context.actor.id);
      const isDirectParticipant = Boolean(myPart) || stored.ownerId === context.actor.id;
      const isGrantedShare = sharedProjectIds.has(stored.id);
      const isTeamOwned = teamIds.has(stored.ownerId);

      // Fail-closed visibility check: caller must participate, hold a unified authorization grant, manage the owner, or be system/admin.
      if (context.actor.kind !== "system" && !isDirectParticipant && !isGrantedShare && !isTeamOwned && !callerIsAdmin) {
        continue;
      }

      if (scope === "mine") {
        const myRole = myPart?.role ?? (stored.ownerId === context.actor.id ? "owner" : undefined);
        if (!myRole || myRole === "observer") continue;
      } else if (scope === "shared") {
        if ((!isDirectParticipant && !isGrantedShare) || stored.ownerId === context.actor.id) continue;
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
          stored.ownerId === memberFilter || participants.some((p) => p.userId === memberFilter);
        if (!involvesMember) continue;
      }
      try {
        out.push(await hydrateGoal(context, stored, participants));
      } catch (error) {
        if (!(error instanceof WorkspaceError) || (error.code !== "forbidden" && error.code !== "not_found")) throw error;
      }
    }
    return { goals: out, teamMembers };
  }

  async function listGoals(
    context: ExecutionContext,
    input: ListProjectsInput = {},
  ): Promise<ProjectRecord[]> {
    const res = await listGoalsWithMeta(context, input);
    return res.goals;
  }

  async function updateGoal(
    context: ExecutionContext,
    input: UpdateProjectInput,
  ): Promise<ProjectRecord> {
    const { goal, participants } = await requireGoalAccess(context, input.projectId, "manage");
    const at = now();
    if (goal.state === "archived") throw new WorkspaceError("precondition_failed", "Reopen the archived project before editing it.");
    const nextTitle = input.title !== undefined ? input.title.trim() : goal.title;
    if (!nextTitle) {
      throw new WorkspaceError("invalid_input", "Project title cannot be empty.");
    }
    const nextSummary = input.summary === undefined ? goal.summary : (input.summary?.trim() || null);
    const nextDeadline = input.deadlineAt === undefined ? goal.deadlineAt : parseDeadlineMs(input.deadlineAt);
    const nextState: ProjectState = input.state ?? goal.state;
    const fields: string[] = [];
    if (nextTitle !== goal.title) fields.push("title");
    if (nextSummary !== goal.summary) fields.push("summary");
    if (nextDeadline !== goal.deadlineAt) fields.push("deadlineAt");
    if (nextState !== goal.state) fields.push("state");

    let saved: StoredProject;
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
        input.expectedVersion ?? goal.version,
      );
    } catch (error) {
      if (error instanceof Error && error.message.startsWith("GOAL_VERSION_CONFLICT:")) {
        throw new WorkspaceError("precondition_failed", "Project was modified by someone else. Reload and try again.");
      }
      throw error;
    }

    await publishGoalEvent(PROJECT_EVENTS.goalUpdated, context, saved.id, {
      id: saved.id,
      state: saved.state,
      version: saved.version,
      fields,
    });
    return hydrateGoal(context, saved, participants);
  }

  async function saveParticipants(goal: StoredProject, next: StoredGoalParticipant[], at: number) {
    return goalsRepository.atomically(async store => {
      const saved = await store.updateGoal({ ...goal, updatedAt: at }, goal.version);
      await store.replaceParticipants(goal.workspaceId, goal.id, next);
      return saved;
    });
  }

  function requireOwner(context: ExecutionContext, goal: StoredProject, expectedVersion?: number) {
    if (context.actor.kind !== "person" || goal.ownerId !== context.actor.id) {
      throw new WorkspaceError("forbidden", "Only the current project owner can do that.");
    }
    if (expectedVersion !== undefined && expectedVersion !== goal.version) {
      throw new WorkspaceError("precondition_failed", "The project changed. Reload it before continuing.");
    }
  }

  async function transferGoal(context: ExecutionContext, projectId: string, newOwnerId: string, expectedVersion?: number) {
    const { goal, participants } = await requireGoalAccess(context, projectId, "manage");
    requireOwner(context, goal, expectedVersion);
    requireActive(goal);
    if (newOwnerId === goal.ownerId || !participants.some(person => person.userId === newOwnerId)) {
      throw new WorkspaceError("invalid_input", "Choose another project participant as the new owner.");
    }
    const member = await memberships?.membership?.(context.workspace, newOwnerId);
    const role = member ? (member.state === "active" ? member.role : undefined)
      : (await memberships?.roles?.(context.workspace, [newOwnerId]))?.get(newOwnerId);
    if (!role || role === "guest") throw new WorkspaceError("forbidden", "The new owner must be an active organization member.");
    const next = participants.map((person): StoredGoalParticipant => {
      if (person.userId === newOwnerId) return { ...person, role: "owner" };
      if (person.role === "owner" || person.userId === goal.ownerId) return { ...person, role: "contributor" };
      return person;
    });
    const saved = await saveParticipants({ ...goal, ownerId: newOwnerId }, next, now());
    await publishGoalEvent(PROJECT_EVENTS.goalUpdated, context, projectId, {
      id: projectId, state: saved.state, version: saved.version, fields: ["ownerId", "participants"],
    });
    return hydrateGoal(context, saved, next);
  }

  async function checkRemoval(
    context: ExecutionContext, goal: StoredProject, participants: StoredGoalParticipant[], selection?: StoredGoalBinding,
  ) {
    const projectId = goal.id;
    const retention = options.retention?.();
    const governance = options.governanceRepository;
    if (!retention || !governance) throw new WorkspaceError("unavailable", "Project retention could not be verified.");
    const workspace = context.workspace;
    const [bindings, linked, findings, watches, reports, savedIds] = await Promise.all([
      goalsRepository.listBindings(workspace, projectId),
      goalsRepository.listLinkedDecisionIds(workspace, projectId),
      selection ? [] : goalsRepository.listFindings(workspace, projectId),
      selection ? [] : goalsRepository.listWatches(workspace, { projectId }),
      goalsRepository.listReports(workspace, projectId),
      options.savedIds?.(workspace, projectId),
    ]);
    const saved = new Set(savedIds);
    const referenceOnly = (binding: StoredGoalBinding) => binding.resourceType === "drive.file" && savedIds !== undefined && !saved.has(binding.id);
    const retained = (binding: StoredGoalBinding) => isMaterialPin(binding) && !referenceOnly(binding);
    const held = () => new WorkspaceError("conflict", "This project or one of its records is subject to retention.");
    // Check the full project, not just the caller's visible rows. Removing the approval first must not
    // allow the next unlink to discard the material that accompanied it.
    const targets = selection ? [selection] : bindings;
    const approval = (item: StoredGoalBinding) => item.resourceType === "approvals.request";
    if (bindings.some(retained) && (reports.length || bindings.some(approval)) &&
        targets.some(item => retained(item) || approval(item))) throw held();
    if ((await governance.listRetentionHolds(workspace, { projectId, activeOnly: true })).length) throw held();
    const userIds = [...new Set([goal.ownerId, goal.createdBy, ...participants.map(person => person.userId)])];
    const check = async (resourceId: string, createdAt?: number) => {
      const result = await retention.canDeleteByPolicy(context, {
        app: "projects", resourceId, containerId: projectId, scope: projectId, userIds, createdAt, asOf: now(),
      });
      if (!result.allowed) throw held();
    };
    await check(projectId, goal.createdAt);
    if (!selection) for (const child of [...findings, ...watches, ...reports]) await check(child.id, child.createdAt);
    for (const binding of targets) {
      await check(binding.id, binding.addedAt);
      if (!isMaterialPin(binding)) continue;
      // Earlier clients stored only a revision pointer. It still carries source holds,
      // but an absent historical payload is not itself a hold.
      const ref = materializeGoalBinding(binding);
      const source = referenceOnly(binding)
        ? { app: "drive" as const, resourceId: binding.resourceId, containerId: undefined }
        : binding.resourceType === COMMUNICATION
          ? await options.communication?.retentionTarget(context, ref)
          : await options.retentionTarget?.(context, ref);
      if (!source) throw held();
      const entry = source.app === "drive" ? await options.documents?.()?.entry(workspace, source.resourceId) : undefined;
      const custodian = "userId" in source ? source.userId : undefined;
      const owners = [...userIds, binding.addedBy];
      if (custodian) owners.push(custodian);
      if (entry?.owner) owners.push(entry.owner);
      // A move or a change of ownership must not bypass holds on either drive.
      const containers = new Set([source.containerId]);
      if (entry) containers.add(entry.sharedDriveId ?? entry.driveId);
      for (const containerId of containers) {
        const result = await retention.canDeleteByPolicy(context, {
          app: source.app, resourceId: source.resourceId, containerId, scope: containerId,
          userIds: owners, createdAt: binding.addedAt, asOf: now(),
        });
        if (!result.allowed) throw held();
      }
    }
    const decisions = new Set(goal.primaryDecisionId ? [goal.primaryDecisionId, ...linked] : linked);
    for (const id of decisions) {
      const source = await projectRecordsRepository.getDecision(workspace, id);
      if (!source || (await governance.listActiveHoldsForDecisionOrProject(workspace, id, source.projectId)).length) throw held();
      const result = await retention.canDeleteByPolicy(context, {
        app: "projects", resourceId: id, containerId: source.projectId ?? undefined, userIds, createdAt: source.createdAt, asOf: now(),
      });
      if (!result.allowed) throw held();
    }
    return bindings;
  }

  async function removeGoal(context: ExecutionContext, projectId: string, expectedVersion?: number) {
    const { goal, participants } = await requireGoalAccess(context, projectId, "manage");
    requireOwner(context, goal, expectedVersion);
    if (goal.state !== "archived") throw new WorkspaceError("precondition_failed", "Archive this project before deleting it.");
    const workspace = context.workspace;
    const bindings = await checkRemoval(context, goal, participants);
    // The provider owns every original. Only the parent, its own children and the relationship to a decision are removed.
    const removed = await goalsRepository.atomically(store => store.deleteArchivedGoal(workspace, projectId, goal.ownerId, goal.version));
    if (!removed) throw new WorkspaceError("conflict", "The project changed or another project still references it.");
    await authorization?.forget(workspace, PROJECT_RESOURCE_TYPE, [projectId]);
    await publishGoalEvent(PROJECT_EVENTS.goalRemoved, context, projectId, { id: projectId });
    for (const binding of bindings) await release(context, binding);
    return { id: projectId };
  }

  async function setParticipants(
    context: ExecutionContext,
    projectId: string,
    entries: readonly CreateGoalParticipantInput[],
  ): Promise<ProjectRecord> {
    const { goal } = await requireGoalAccess(context, projectId, "manage");
    const at = now();
    requireActive(goal);
    const next = deduplicateParticipants(context.workspace, goal.id, goal.ownerId, entries, context.actor.id, at);
    const saved = await saveParticipants(goal, next, at);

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

    await publishGoalEvent(PROJECT_EVENTS.goalUpdated, context, saved.id, {
      id: saved.id,
      state: saved.state,
      version: saved.version,
      fields: ["participants"],
    });
    return hydrateGoal(context, saved, next);
  }

  async function bindResource(
    context: ExecutionContext,
    projectId: string,
    input: CreateGoalBindingInput,
  ): Promise<GoalBinding> {
    const { goal } = await requireGoalAccess(context, projectId, "collect");
    requireActive(goal);
    let communication: CommunicationSelection | undefined;
    if (input.communication) {
      if (!options.communication || input.bindingRole !== "supporting" || input.pinnedNativeRevision !== undefined) {
        throw new WorkspaceError("invalid_input", "Select one supported communication.");
      }
      communication = await options.communication.prepare(context, {
        resource: input.resource, anchor: input.communication, revision: input.pinnedRevision,
      });
    }
    const binding: StoredGoalBinding = communication ? {
      id: randomUUID(), workspaceId: context.workspace, projectId, resourceType: COMMUNICATION, resourceId: communication.digest,
      bindingRole: "supporting", title: null, pinnedRevision: communication.pinned.revision, pinnedNativeRevision: null,
      addedBy: context.actor.id, addedAt: now(),
    } : await prepareBinding(context, projectId, input);
    const { resourceType, resourceId } = binding;
    const existing = (await goalsRepository.listBindings(context.workspace, projectId)).find(item =>
      item.resourceType === resourceType && item.resourceId === resourceId && item.pinnedNativeRevision === binding.pinnedNativeRevision
      && item.pinnedRevision === binding.pinnedRevision);
    const needsCopy = existing && resourceType === "drive.file" && options.savedIds && options.preserve
      && !(await options.savedIds(context.workspace, projectId)).includes(existing.id);
    if (existing?.bindingRole === binding.bindingRole && !needsCopy) return materializeGoalBinding(existing);
    if (existing) {
      binding.id = existing.id;
      binding.addedBy = existing.addedBy;
      binding.addedAt = existing.addedAt;
    }
    const saved = await withPreserved(context, existing && !needsCopy ? [] : [binding], () =>
      goalsRepository.atomically(async store => {
        const changed = await store.updateGoal({ ...goal, updatedAt: now() }, goal.version);
        await store.upsertBinding(binding);
        return changed;
      }), communication);

    await publishGoalEvent(PROJECT_EVENTS.goalUpdated, context, saved.id, {
      id: saved.id,
      state: saved.state,
      version: saved.version,
      fields: ["bindings"],
    });
    await publishGoalEvent(PROJECT_EVENTS.resourceBound, context, saved.id, {
      projectId: saved.id,
      resourceType,
      resourceId,
      bindingRole: input.bindingRole,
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
    projectId: string,
  ): Promise<{ ownerId: string; grants: GoalShareGrantView[] }> {
    const { goal } = await requireGoalAccess(context, projectId, "read");
    if (!authorization) {
      return { ownerId: goal.ownerId, grants: [] };
    }
    try {
      const access = await authorization.access(context, {
        workspace: context.workspace,
        type: PROJECT_RESOURCE_TYPE,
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
    projectId: string,
    subject: Subject,
    role: Role,
  ): Promise<{ goal: ProjectRecord; grants: GoalShareGrantView[] }> {
    const { goal, participants } = await requireGoalAccess(context, projectId, "manage");
    const goalRef: ResourceRef = { workspace: context.workspace, type: PROJECT_RESOURCE_TYPE, id: goal.id };
    if (!authorization) throw new WorkspaceError("unavailable", "Sharing is unavailable.");
    if (subject.kind === "members" && role !== "viewer") {
      throw new WorkspaceError("invalid_input", "Organization-wide project sharing is view-only.");
    }
    const access = await authorization.grant(context, goalRef, subject, role);
    const grants = await enrichGrantSubjects(context.workspace, access.grants);
    const hydrated = await hydrateGoal(context, goal, participants);
    return { goal: hydrated, grants };
  }

  async function revokeGoalShare(
    context: ExecutionContext,
    projectId: string,
    subject: Subject,
  ): Promise<{ goal: ProjectRecord; grants: GoalShareGrantView[] }> {
    const { goal, participants } = await requireGoalAccess(context, projectId, "manage");
    const goalRef: ResourceRef = { workspace: context.workspace, type: PROJECT_RESOURCE_TYPE, id: goal.id };
    if (!authorization) throw new WorkspaceError("unavailable", "Sharing is unavailable.");
    const access = await authorization.revoke(context, goalRef, subject);
    const grants = await enrichGrantSubjects(context.workspace, access.grants);
    const hydrated = await hydrateGoal(context, goal, participants);
    return { goal: hydrated, grants };
  }

  async function approvalAttachments(
    context: ExecutionContext,
    registry: CapabilityRegistry,
    projectId: string,
    requested: StartGoalApprovalInput["attachments"],
  ) {
    if (!requested?.length) return [];
    const bindings = await goalsRepository.listBindings(context.workspace, projectId);
    const histories = new Map<string, FileVersionsAndApprovals>();
    const verified: Array<{ fileId: string; versionNumber: number; name: string }> = [];
    const unavailable = () => new WorkspaceError("not_found", "The selected project file version is unavailable.");
    for (const { fileId, versionNumber } of requested) {
      if (!fileId || versionNumber === undefined || !Number.isSafeInteger(versionNumber) || versionNumber < 1) {
        throw new WorkspaceError("invalid_input", "Select a Drive version for each attachment.");
      }
      const pins = bindings.filter(binding => binding.resourceType === "drive.file" && binding.resourceId === fileId);
      if (!pins.length) throw unavailable();
      let history = histories.get(fileId);
      if (!history) {
        await readSource(context, "drive.file", fileId);
        history = await readForConfirmation(registry, "drive.file.versions", { id: fileId }, context) as FileVersionsAndApprovals;
        if (history?.fileId !== fileId) throw unavailable();
        histories.set(fileId, history);
      }
      const version = history.versions.find(entry => entry.fileId === fileId && entry.versionNumber === versionNumber);
      if (!version) throw unavailable();
      // Only Drive's recorded collaboration tag connects a save number to an Office revision.
      const native = /^collab:(\d+)(?: ·|$)/.exec(version.note ?? "")?.[1];
      const matches = pins.some(pin => {
        if (pin.pinnedNativeRevision === null) return pin.pinnedRevision === String(version.contentRevision);
        return native === String(pin.pinnedNativeRevision) && pin.pinnedRevision === "collab:" + native;
      });
      if (!matches) throw unavailable();
      verified.push({ fileId, name: history.fileName, versionNumber });
    }
    return verified;
  }

  async function startGoalApproval(
    context: ExecutionContext,
    input: StartGoalApprovalInput,
  ): Promise<{ approval: Record<string, unknown>; binding: GoalBinding }> {
    const { goal } = await requireGoalAccess(context, input.projectId, "collect");
    const registry = options.capabilities?.();
    if (!registry) {
      throw new WorkspaceError("unavailable", "Approvals capability registry is not available.");
    }
    requireActive(goal);
    const attachments = await approvalAttachments(context, registry, goal.id, input.attachments);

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
        ...(attachments.length ? { attachments } : {}),
        ...(input.copyToUserIds?.length ? { copyToUserIds: input.copyToUserIds } : {}),
      },
      childContext,
    )) as Record<string, unknown>;

    const approvalId = String(created.id ?? created.requestId ?? "");
    if (!approvalId) {
      throw new WorkspaceError("internal", "Approval workflow did not return a request id.");
    }
    const binding = await bindResource(context, goal.id, {
      resource: { workspace: context.workspace, type: "approvals.request", id: approvalId },
      bindingRole: "approval",
    });
    await publishGoalEvent(PROJECT_EVENTS.approvalLinked, context, goal.id, {
      projectId: goal.id,
      approvalRequestId: approvalId,
      status: String(created.status ?? "pending"),
    });
    return { approval: created, binding };
  }

  async function unbindResource(
    context: ExecutionContext,
    projectId: string,
    resource: ResourceRef,
    bindingId?: string,
  ): Promise<{ removed: boolean }> {
    const { goal, participants } = await requireGoalAccess(context, projectId, "collect");
    requireActive(goal);
    if (resource.workspace !== context.workspace) throw new WorkspaceError("invalid_input", "Use a resource in this organization.");
    const matches = (await visibleBindings(context, projectId)).filter(binding =>
      binding.resourceType === normalizeResourceType(resource.type) && binding.resourceId === resource.id.trim()
      && (bindingId === undefined || binding.id === bindingId));
    if (!matches.length) return { removed: false };
    if (matches.length > 1) throw new WorkspaceError("invalid_input", "Select the specific revision to unlink.");
    const [binding] = matches;
    await checkRemoval(context, goal, participants, binding);
    const saved = await goalsRepository.atomically(async store => {
      const updated = await store.updateGoal({ ...goal, updatedAt: now() }, goal.version);
      if (!await store.deleteBinding(context.workspace, projectId, binding.resourceType, binding.resourceId, binding.id)) {
        throw new WorkspaceError("conflict", "This reference changed. Reload the project.");
      }
      return updated;
    });
    await publishGoalEvent(PROJECT_EVENTS.goalUpdated, context, saved.id, {
      id: saved.id, state: saved.state, version: saved.version, fields: ["bindings"],
    });
    await release(context, binding);
    return { removed: true };
  }

  async function archiveGoal(
    context: ExecutionContext,
    projectId: string,
    note?: string,
  ): Promise<ProjectRecord> {
    const { goal, participants } = await requireGoalAccess(context, projectId, "decide");
    requireActive(goal);
    const at = now();
    const [bindings, decisionIds, findings, watches] = await Promise.all([
      visibleBindings(context, goal.id),
      goalsRepository.listLinkedDecisionIds(context.workspace, goal.id),
      visibleFindings(context, goal.id),
      goalsRepository.listWatches(context.workspace, { projectId: goal.id }),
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
    }, goal.version);

    await publishGoalEvent(PROJECT_EVENTS.goalArchived, context, saved.id, {
      id: saved.id,
      archivedBy: context.actor.id,
      archivedAt: new Date(at).toISOString(),
      decisionCount: decisionSnapshots.length,
      evidenceCount: totalEvidenceCount,
    });
    return hydrateGoal(context, saved, participants);
  }

  async function reopenGoal(
    context: ExecutionContext,
    projectId: string,
    reason?: string,
  ): Promise<ProjectRecord> {
    const { goal, participants } = await requireGoalAccess(context, projectId, "manage");
    if (goal.state !== "archived") throw new WorkspaceError("precondition_failed", "Only an archived project can be reopened.");
    const at = now();
    const saved = await goalsRepository.updateGoal({
      ...goal,
      state: "active",
      updatedAt: at,
    }, goal.version);
    await publishGoalEvent(PROJECT_EVENTS.goalReopened, context, saved.id, {
      id: saved.id,
      reopenedBy: context.actor.id,
      ...(reason?.trim() ? { reason: reason.trim() } : {}),
    });
    return hydrateGoal(context, saved, participants);
  }

  async function linkDecisionToGoal(
    context: ExecutionContext,
    projectId: string,
    decisionId: string,
  ): Promise<void> {
    const { goal } = await requireGoalAccess(context, projectId, "collect");
    requireActive(goal);
    await decisionsService.getDecision(context, decisionId);
    const decision = await projectRecordsRepository.getDecision(context.workspace, decisionId);
    if (!decision) {
      throw new WorkspaceError("not_found", `Decision "${decisionId}" was not found.`);
    }
    await goalsRepository.atomically(async store => {
      await store.updateGoal({ ...goal, primaryDecisionId: goal.primaryDecisionId ?? decision.id, updatedAt: now() }, goal.version);
      await store.linkDecision(context.workspace, goal.id, decision.id);
    });
  }

  async function buildActiveGoalSummary(
    context: ExecutionContext,
    goal: StoredProject,
    myRole: ProjectRole,
  ): Promise<ActiveGoalSummary> {
    const [bindings, openFindings] = await Promise.all([
      visibleBindings(context, goal.id),
      visibleFindings(context, goal.id, "open"),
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

  async function identityFor(context: ExecutionContext): Promise<ProjectIdentitySnapshot> {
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

    const roleByProjectId = new Map<string, ProjectRole>();
    for (const p of participantRows) {
      roleByProjectId.set(p.projectId, p.role);
    }

    const activeGoals: ActiveGoalSummary[] = [];
    for (const goal of activeGoalRows) {
      if (goal.state !== "active") continue;
      const myRole = roleByProjectId.get(goal.id) ?? (goal.ownerId === context.actor.id ? "owner" : undefined);
      if (!myRole) continue;
      activeGoals.push(await buildActiveGoalSummary(context, goal, myRole));
    }

    // A contributor using a direct or inherited grant can collect from other apps too.
    // Verify the effective role now. Never infer project participation from group membership alone.
    if (authorization) {
      const seen = new Set(activeGoals.map(item => item.id));
      const shared = await authorization.sharedWith?.(context, PROJECT_RESOURCE_TYPE).catch(() => []) ?? [];
      for (const id of shared) {
        if (activeGoals.length >= 200) break;
        if (seen.has(id)) continue;
        const goal = await goalsRepository.getGoal(context.workspace, id);
        if (!goal || goal.state !== "active") continue;
        const ref = { workspace: context.workspace, type: PROJECT_RESOURCE_TYPE, id };
        const access = await authorization.check(context, ref, "read").catch(() => undefined);
        if (!access?.capabilities.canComment) continue;
        const summary = await buildActiveGoalSummary(context, goal, goalRoleForCoreRole(access.role));
        activeGoals.push({ ...summary, canManageGoal: access.capabilities.canManageAccess });
        seen.add(id);
      }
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
    if (resource.workspace !== context.workspace || !await readSource(context, normType, resource.id).catch(() => undefined)) return [];
    const bindings = await goalsRepository.findBindingsByResource(context.workspace, normType, resource.id);
    if (bindings.length === 0) return [];
    const seen = new Set<string>();
    const out: ActiveGoalSummary[] = [];
    for (const b of bindings) {
      if (seen.has(b.projectId)) continue;
      seen.add(b.projectId);
      const goal = await goalsRepository.getGoal(context.workspace, b.projectId);
      if (!goal || goal.state !== "active") continue;
      const myRole = await roleOfCallerInGoal(context, goal);
      if (!myRole) continue;
      out.push(await buildActiveGoalSummary(context, goal, myRole));
    }
    return out;
  }

  const identityPort: ProjectIdentityPort = {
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
    transferGoal,
    removeGoal,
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
    readableBindings,
    visibleFindings,
    async canReadReport(context: ExecutionContext, type: string, id: string) {
      if (type !== "drive.file" && type !== "sites.site") return false;
      return readSource(context, type, id).then(() => true, () => false);
    },
    identityPort,
    attachAdvisorHook(fn: typeof recordAdvisorFindingHook) {
      recordAdvisorFindingHook = fn;
    },
    attachWatchHook(fn: typeof onResourceChangedHook) {
      onResourceChangedHook = fn;
    },
  };
}

export type ProjectsService = ReturnType<typeof createProjectsService>;
