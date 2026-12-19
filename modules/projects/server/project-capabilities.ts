import { roles as accessRoles, type Role, type Subject } from "@open-workspace/core/access";
import { passageAnchorSchema } from "@open-workspace/core/knowledge";
import { WorkspaceError } from "@open-workspace/core/errors";
import type { projectMaterials } from "./materials.ts";
import type { Availability, CapabilityDefinition, JsonSchema } from "@open-workspace/core/capability";
import type { ExecutionContext } from "@open-workspace/core/context";
import {
  PROJECT_CAPABILITIES,
  PROJECT_EVENTS,
  PROJECT_RESOURCE_TYPE,
  PROJECT_ROLES,
  PROJECT_STATES,
  GOAL_ADVISOR_FINDING_KINDS,
  GOAL_ADVISOR_SEVERITIES,
  GOAL_ADVISOR_STATUSES,
  GOAL_BINDING_ROLES,
  GOAL_REPORT_FORMATS,
  GOAL_REPORT_GENERATOR_KINDS,
  GOAL_WATCH_KINDS,
  GOAL_WATCH_STATUSES,
  projectRecordSchema,
  projectPlanSchema,
  projectIdentitySnapshotSchema,
  goalAdvisorFindingSchema,
  goalBindingSchema,
  goalReportArtifactSchema,
  goalWatchSchema,
  type ProjectRole,
  type ProjectState,
  type GoalAdvisorStatus,
  type GoalBindingRole,
  type GoalWatchKind,
  type GoalWatchStatus,
} from "@open-workspace/core/projects";
import type { EventDefinition } from "@open-workspace/core/event";
import type { ResourceRef } from "@open-workspace/core/resource";
import type { Capability } from "@open-workspace/server-core/capabilities";
import type { GoalAdvisorService } from "./project-advisor-service.ts";
import type {
  CreateProjectInput,
  CreateGoalBindingInput,
  CreateGoalParticipantInput,
  ProjectsService,
  ListProjectsInput,
  StartGoalApprovalInput,
  UpdateProjectInput,
} from "./project-service.ts";
import type { CreateGoalWatchInput, GoalWatchService } from "./project-watch-service.ts";
import type { GenerateGoalReportInput, GoalReportService } from "./report-service.ts";

/*
 * Capability & CloudEvent declarations for Projects, Shared Project access,
 * Asynchronous Advisor, and Post-Decision Watches (ADR 0122).
 * Served identically over HTTP, MCP, CLI, and Flows.
 */

const base = { version: 1, module: "projects", execution: "inline", openWorld: false } as const;
const allChannels = ["http", "mcp", "cli", "automation"] as const;
const idProp: JsonSchema = { type: "string", minLength: 1, maxLength: 200 };
const isoProp: JsonSchema = { type: "string", minLength: 4, maxLength: 64 };
const anyObject: JsonSchema = { type: "object", additionalProperties: true };

const eventObj = (properties: Record<string, JsonSchema>, required: string[]): JsonSchema & { type: "object" } => ({
  type: "object",
  additionalProperties: false,
  required,
  properties,
});

export const projectEvents: EventDefinition[] = [
  {
    type: PROJECT_EVENTS.goalRemoved, version: 1, resource: PROJECT_RESOURCE_TYPE,
    description: "The owner permanently removed an archived project.",
    data: eventObj({ id: idProp }, ["id"]),
  },
  {
    type: PROJECT_EVENTS.goalCreated,
    version: 1,
    resource: PROJECT_RESOURCE_TYPE,
    description: "A Project was created, establishing project access for its participants across workspace apps.",
    data: eventObj({
      id: { type: "string" },
      title: { type: "string" },
      ownerId: { type: "string" },
      primaryDecisionId: { type: "string" },
      participantIds: { type: "array", items: { type: "string" } },
    }, ["id", "title", "ownerId", "participantIds"]),
  },
  {
    type: PROJECT_EVENTS.goalUpdated,
    version: 1,
    resource: PROJECT_RESOURCE_TYPE,
    description: "A Project's metadata, participants, or bound workspace resources were updated.",
    data: eventObj({
      id: { type: "string" },
      state: { type: "string", enum: [...PROJECT_STATES] },
      version: { type: "integer", minimum: 1 },
      fields: { type: "array", items: { type: "string" } },
    }, ["id", "state", "version", "fields"]),
  },
  {
    type: PROJECT_EVENTS.goalArchived,
    version: 1,
    resource: PROJECT_RESOURCE_TYPE,
    description: "A Project was archived with an immutable snapshot of its decisions, bindings, and evidence count.",
    data: eventObj({
      id: { type: "string" },
      archivedBy: { type: "string" },
      archivedAt: { type: "string" },
      decisionCount: { type: "integer", minimum: 0 },
      evidenceCount: { type: "integer", minimum: 0 },
    }, ["id", "archivedBy", "archivedAt", "decisionCount", "evidenceCount"]),
  },
  {
    type: PROJECT_EVENTS.goalReopened,
    version: 1,
    resource: PROJECT_RESOURCE_TYPE,
    description: "An archived or cancelled Project was reopened to active state.",
    data: eventObj({
      id: { type: "string" },
      reopenedBy: { type: "string" },
      reason: { type: "string" },
    }, ["id", "reopenedBy"]),
  },
  {
    type: PROJECT_EVENTS.taskDiscussed,
    version: 1,
    resource: PROJECT_RESOURCE_TYPE,
    description: "A project task was linked to a scheduled discussion or a live room.",
    data: eventObj({
      projectId: { type: "string" }, taskId: { type: "string" },
      resourceType: { type: "string", enum: ["calendar.event", "meet.meeting"] }, resourceId: { type: "string" },
    }, ["projectId", "taskId", "resourceType", "resourceId"]),
  },
  {
    type: PROJECT_EVENTS.resourceBound,
    version: 1,
    resource: PROJECT_RESOURCE_TYPE,
    description: "A workspace resource (task, event, Drive file, meeting, chat conversation or OA approval request) was bound to a Project, projecting an ontology edge.",
    data: eventObj({
      projectId: { type: "string" },
      resourceType: { type: "string" },
      resourceId: { type: "string" },
      bindingRole: { type: "string", enum: [...GOAL_BINDING_ROLES] },
      title: { type: "string" },
    }, ["projectId", "resourceType", "resourceId", "bindingRole"]),
  },
  {
    type: PROJECT_EVENTS.approvalLinked,
    version: 1,
    resource: PROJECT_RESOURCE_TYPE,
    description: "An OA approval workflow request was started from or linked to a Project.",
    data: eventObj({
      projectId: { type: "string" },
      approvalRequestId: { type: "string" },
      title: { type: "string" },
      status: { type: "string" },
    }, ["projectId", "approvalRequestId", "status"]),
  },
  {
    type: PROJECT_EVENTS.advisorFindingCreated,
    version: 1,
    resource: PROJECT_RESOURCE_TYPE,
    description: "The asynchronous Decision Advisor recorded a consistency mismatch, policy breach, readiness gap, attending-agent recap, or watch trigger on a Project.",
    data: eventObj({
      projectId: { type: "string" },
      findingId: { type: "string" },
      kind: { type: "string", enum: [...GOAL_ADVISOR_FINDING_KINDS] },
      severity: { type: "string", enum: [...GOAL_ADVISOR_SEVERITIES] },
      title: { type: "string" },
    }, ["projectId", "findingId", "kind", "severity", "title"]),
  },
  {
    type: PROJECT_EVENTS.watchTriggered,
    version: 1,
    resource: PROJECT_RESOURCE_TYPE,
    description: "A project reminder became due or a linked file changed.",
    data: eventObj({
      projectId: { type: "string" },
      watchId: { type: "string" },
      kind: { type: "string", enum: [...GOAL_WATCH_KINDS] },
      reason: { type: "string" },
      linkedReviewId: { type: "string" },
    }, ["projectId", "watchId", "kind", "reason"]),
  },
  {
    type: PROJECT_EVENTS.reportGenerated,
    version: 1,
    resource: PROJECT_RESOURCE_TYPE,
    description: "An executive Briefing Site, Smart Doc, Document, or Slide deck was generated from a Project with a verified evidence chain.",
    data: eventObj({
      projectId: { type: "string" },
      reportId: { type: "string" },
      format: { type: "string", enum: [...GOAL_REPORT_FORMATS] },
      resourceType: { type: "string" },
      resourceId: { type: "string" },
      title: { type: "string" },
      evidenceCount: { type: "integer", minimum: 0 },
      generatedByKind: { type: "string", enum: [...GOAL_REPORT_GENERATOR_KINDS] },
    }, ["projectId", "reportId", "format", "resourceType", "resourceId", "title", "evidenceCount", "generatedByKind"]),
  },
];

const resourceInputSchema: JsonSchema = {
  type: "object",
  additionalProperties: false,
  required: ["type", "id"],
  properties: {
    workspace: { type: "string", maxLength: 200 },
    type: { type: "string", pattern: "^[a-z][a-z0-9]*\\.[a-z][a-zA-Z0-9]*$" },
    id: { type: "string", minLength: 1, maxLength: 200 },
  },
};

const shareSubjectSchema: JsonSchema = {
  type: "object",
  additionalProperties: false,
  required: ["kind"],
  properties: {
    kind: { type: "string", minLength: 1, maxLength: 80 },
    id: { type: "string", minLength: 1, maxLength: 200 },
  },
};

const shareGrantViewSchema: JsonSchema = {
  type: "object",
  additionalProperties: false,
  required: ["subject", "role", "grantedBy", "grantedAt"],
  properties: {
    subject: shareSubjectSchema,
    role: { type: "string", enum: [...accessRoles] },
    label: { type: "string" },
    detail: { type: "string" },
    grantedBy: { type: "string" },
    grantedAt: { type: "string" },
  },
};

const participantInputSchema: JsonSchema = {
  type: "object",
  additionalProperties: false,
  required: ["userId", "role"],
  properties: {
    userId: idProp,
    responsibility: { type: "string", maxLength: 500 },
    role: { type: "string", enum: [...PROJECT_ROLES] },
  },
};

const bindingInputSchema: JsonSchema = {
  type: "object",
  additionalProperties: false,
  required: ["resource", "bindingRole"],
  properties: {
    resource: resourceInputSchema,
    bindingRole: { type: "string", enum: [...GOAL_BINDING_ROLES] },
    title: { type: "string", maxLength: 300 },
    pinnedRevision: { type: "string", maxLength: 120 },
    pinnedNativeRevision: { type: "integer", minimum: 0 },
  },
};

export function createProjectCapabilities(options: {
  materials: ReturnType<typeof projectMaterials>;
  goalsService: ProjectsService;
  advisorService: GoalAdvisorService;
  watchService: GoalWatchService;
  reportService?: GoalReportService;
  memberAvailability: (context: ExecutionContext) => Availability;
}): Capability[] {
  const { goalsService, advisorService, watchService, reportService, memberAvailability } = options;

  const define = <Input,>(
    definition: CapabilityDefinition,
    run: (input: Input, context: ExecutionContext) => Promise<unknown>,
    availability: (context: ExecutionContext) => Availability = memberAvailability,
  ): Capability => ({
    definition,
    availability,
    run: run as Capability["run"],
  });

  return [
    define<{ bindingTargets?: { type: string; id: string }[] }>({
      ...base,
      id: PROJECT_CAPABILITIES.identityMe,
      kind: "query",
      effect: "none",
      idempotent: true,
      channels: [...allChannels],
      requires: { scopes: ["read"] },
      acts: [{ act: "read", resource: PROJECT_RESOURCE_TYPE }],
      description: "Returns the caller's live Project access snapshot: whether they may initiate Projects under the admin policy, their active projects and roles, and whether decision-collection controls should appear across workspace apps (ADR 0122).",
      input: { type: "object", additionalProperties: false, properties: {
        bindingTargets: { type: "array", maxItems: 100, items: eventObj({ type: idProp, id: idProp }, ["type", "id"]),
          description: "Limit boundResources to these readable references. An empty array asks for roles alone. Omit for all readable references." },
      } },
      output: projectIdentitySnapshotSchema,
    }, (input, context) => goalsService.identityFor(context, input.bindingTargets), () => ({ state: "ready" })),

    define<{ projectId: string; bindingId: string }>({
      ...base, id: PROJECT_CAPABILITIES.materialRead,
      kind: "query", effect: "none", idempotent: true, audited: true,
      channels: [...allChannels], requires: { scopes: ["read"] },
      acts: [{ act: "read", resource: PROJECT_RESOURCE_TYPE, target: "projectId" }],
      description: "Open the exact saved file version from a project binding. The caller needs current access to both the project and original file.",
      input: eventObj({ projectId: idProp, bindingId: idProp }, ["projectId", "bindingId"]),
      output: { type: "object", additionalProperties: true, required: ["fileId", "kind", "revision"],
        properties: { fileId: idProp, kind: idProp, revision: idProp } },
    }, async ({ projectId, bindingId }, context) => {
      const record = await goalsService.getGoal(context, projectId);
      const binding = record.bindings.find(b => b.id === bindingId);
      if (!binding) throw new WorkspaceError("not_found", "The linked material is unavailable.");
      return options.materials.read(context, binding);
    }),

    define<{ projectId: string; newOwnerId: string; expectedVersion: number }>({
      ...base, id: PROJECT_CAPABILITIES.goalTransfer,
      kind: "command", effect: "destructive", idempotent: false, audited: true,
      channels: [...allChannels], requires: { scopes: ["write"] },
      acts: [{ act: "manage_access", resource: PROJECT_RESOURCE_TYPE, target: "projectId" }],
      description: "Transfer the project to an existing participant. Only its current owner can transfer ownership at the expected version.",
      input: eventObj({ projectId: idProp, newOwnerId: idProp, expectedVersion: { type: "integer", minimum: 1 } },
        ["projectId", "newOwnerId", "expectedVersion"]),
      output: projectRecordSchema,
    }, ({ projectId, newOwnerId, expectedVersion }, context) =>
      goalsService.transferGoal(context, projectId, newOwnerId, expectedVersion)),

    define<{ projectId: string; expectedVersion: number }>({
      ...base, id: PROJECT_CAPABILITIES.goalRemove,
      kind: "command", effect: "destructive", idempotent: false, audited: true,
      channels: [...allChannels], requires: { scopes: ["write"] },
      acts: [{ act: "delete", resource: PROJECT_RESOURCE_TYPE, target: "projectId" }],
      description: "Remove an archived project as its owner at the expected version. Retention rules, holds and saved material protected by reports or approvals prevent removal.",
      input: eventObj({ projectId: idProp, expectedVersion: { type: "integer", minimum: 1 } }, ["projectId", "expectedVersion"]),
      output: eventObj({ id: idProp }, ["id"]),
    }, ({ projectId, expectedVersion }, context) => goalsService.removeGoal(context, projectId, expectedVersion)),

    define<CreateProjectInput>({
      ...base,
      id: PROJECT_CAPABILITIES.goalCreate,
      kind: "command",
      effect: "write",
      idempotent: false,
      audited: true,
      channels: [...allChannels],
      requires: { scopes: ["write"] },
      acts: [{ act: "create", resource: PROJECT_RESOURCE_TYPE }],
      description: "Creates a new Project (subject to the organization's project creation policy), assigns participant roles, binds initial resources, and optionally links a working decision (ADR 0122).",
      input: {
        type: "object",
        additionalProperties: false,
        required: ["title"],
        properties: {
          title: { type: "string", minLength: 1, maxLength: 240 },
          summary: { type: "string", maxLength: 4000 },
          plan: projectPlanSchema,
          deadlineAt: isoProp,
          participants: { type: "array", items: participantInputSchema },
          bindings: { type: "array", items: bindingInputSchema },
          createPrimaryDecision: { type: "boolean" },
          primaryDecisionQuestion: { type: "string", minLength: 1, maxLength: 1000 },
          primaryDecisionTypeId: idProp,
        },
      },
      output: projectRecordSchema,
    }, (input, context) => goalsService.createGoal(context, input)),

    define<{ projectId: string; scheduleZone?: string }>({
      ...base,
      id: PROJECT_CAPABILITIES.goalGet,
      kind: "query",
      effect: "none",
      idempotent: true,
      channels: [...allChannels],
      requires: { scopes: ["read"] },
      acts: [{ act: "read", resource: PROJECT_RESOURCE_TYPE, target: "projectId" }],
      description: "Reads a Project including its participants, bound resources, linked decisions, open advisor findings count, active watches count, and archive snapshot.",
      input: {
        type: "object",
        additionalProperties: false,
        required: ["projectId"],
        properties: { projectId: idProp, scheduleZone: { type: "string", minLength: 1, maxLength: 128,
          description: "Include readable task and event schedules in this IANA time zone, and group conversation participants without message previews." } },
      },
      output: projectRecordSchema,
    }, ({ projectId, scheduleZone }, context) => goalsService.getGoal(context, projectId, scheduleZone)),

    define<{ projectId: string; summarize?: boolean }>({
      ...base, id: PROJECT_CAPABILITIES.digest, kind: "query", effect: "none", idempotent: true,
      channels: [...allChannels], requires: { scopes: ["read"] },
      acts: [{ act: "read", resource: PROJECT_RESOURCE_TYPE, target: "projectId" }],
      description: "Return recent readable discussion excerpts grouped by progress, open questions and risks. Optional summaries follow the reader's project model policy. No project record or notification is created.",
      input: eventObj({ projectId: idProp, summarize: { type: "boolean" } }, ["projectId"]),
      output: eventObj({
        partial: { type: "boolean" },
        signals: { type: "array", items: eventObj({
          kind: { type: "string", enum: ["progress", "difference", "risk"] },
          text: { type: "string" }, href: { type: "string" }, at: { type: "number" },
          author: { type: "string" }, authorId: { type: "string" }, authorPicture: { type: "string" }, summary: { type: "string" },
        }, ["kind", "text", "href", "at"]) },
      }, ["partial", "signals"]),
    }, ({ projectId, summarize }, context) => advisorService.digest(context, projectId, summarize)),

    define<ListProjectsInput>({
      ...base,
      id: PROJECT_CAPABILITIES.goalList,
      kind: "query",
      effect: "none",
      idempotent: true,
      channels: [...allChannels],
      requires: { scopes: ["read"] },
      acts: [{ act: "read", resource: PROJECT_RESOURCE_TYPE }],
      description: "Lists Projects visible to the caller (their own, explicitly shared with them, or owned by direct/indirect reports in the org chart), optionally filtered by state, role, scope, or memberId.",
      input: {
        type: "object",
        additionalProperties: false,
        properties: {
          state: { type: "string", enum: [...PROJECT_STATES] },
          role: { type: "string", enum: [...PROJECT_ROLES] },
          cards: { type: "boolean", description: "Return list cards with title, summary and date, without opening linked sources. Suggestions take precedence." },
          suggest: { type: "boolean", description: "Return lightweight suggestions instead of records." },
          suggestionCursor: { type: "object", additionalProperties: false, required: ["updatedAt", "id"],
            properties: { updatedAt: { type: "integer", minimum: 0, maximum: Number.MAX_SAFE_INTEGER }, id: idProp },
            description: "Continue ordinary suggestions using the last page's nextCursor and the same filters." },
          recentIds: { type: "array", items: idProp, maxItems: 6, description: "Prefer these recent projects in order, subject to the same access checks." },
          suggestionOffset: { type: "integer", minimum: 0, description: "Skip this many authorized matching suggestions." },
          relatedTo: { ...idProp, description: "Only suggest projects with a visible direct link, common resource or another participant in common." },
          query: { type: "string", maxLength: 240, description: "Match a project title or, for ordinary suggestions, the owner's display name." },
          scope: { type: "string", enum: ["all", "mine", "shared", "team"] },
          memberId: idProp,
          limit: { type: "integer", minimum: 1, maximum: 200 },
        },
      },
      output: {
        type: "object",
        additionalProperties: false,
        required: ["goals"],
        properties: {
          goals: { type: "array", items: projectRecordSchema },
          cards: { type: "array", items: {
            type: "object", additionalProperties: false, required: ["id", "title", "updatedAt"],
            properties: { id: idProp, title: { type: "string" }, summary: { type: "string" }, updatedAt: { type: "string" } },
          } },
          nextCursor: { type: "object", additionalProperties: false, required: ["updatedAt", "id"],
            properties: { updatedAt: { type: "integer" }, id: idProp } },
          suggestions: { type: "array", items: {
            type: "object", additionalProperties: false, required: ["id", "title", "state", "scope"],
            properties: {
              id: idProp, title: { type: "string" }, state: { type: "string", enum: [...PROJECT_STATES] },
              owner: { type: "string" }, scope: { type: "string", enum: ["mine", "shared", "team"] },
              reasons: { type: "array", items: { type: "string", enum: ["member", "resource", "linked"] } },
            },
          } },
          teamMembers: {
            type: "array",
            items: {
              type: "object",
              additionalProperties: false,
              required: ["id", "name"],
              properties: {
                id: { type: "string" },
                name: { type: "string" },
                email: { type: "string" },
                title: { type: "string" },
              },
            },
          },
        },
      },
    }, async (input, context) => goalsService.listGoalsWithMeta(context, input)),

    define<UpdateProjectInput>({
      ...base,
      id: PROJECT_CAPABILITIES.goalUpdate,
      kind: "command",
      effect: "write",
      idempotent: true,
      audited: true,
      channels: [...allChannels],
      requires: { scopes: ["write"] },
      acts: [{ act: "edit", resource: PROJECT_RESOURCE_TYPE, target: "projectId" }],
      description: "Project editors can update schedules, milestones and dependencies. Only managers change project details, objectives or state. Supply expectedVersion to detect concurrent edits.",
      input: {
        type: "object",
        additionalProperties: false,
        required: ["projectId"],
        properties: {
          projectId: idProp,
          title: { type: "string", minLength: 1, maxLength: 240 },
          summary: { type: ["string", "null"], maxLength: 4000 },
          plan: projectPlanSchema,
          deadlineAt: { type: ["string", "null"], maxLength: 64 },
          state: { type: "string", enum: ["active", "cancelled"] },
          expectedVersion: { type: "integer", minimum: 1 },
        },
      },
      output: projectRecordSchema,
    }, (input, context) => goalsService.updateGoal(context, input)),

    define<{ projectId: string; participants: CreateGoalParticipantInput[] }>({
      ...base,
      id: PROJECT_CAPABILITIES.goalParticipantsSet,
      kind: "command",
      effect: "write",
      idempotent: true,
      audited: true,
      channels: [...allChannels],
      requires: { scopes: ["write"] },
      acts: [{ act: "edit", resource: PROJECT_RESOURCE_TYPE, target: "projectId" }],
      description: "Replaces the participant list and roles (owner, decider, contributor, observer) on a Project and syncs roles to its primary decision.",
      input: {
        type: "object",
        additionalProperties: false,
        required: ["projectId", "participants"],
        properties: {
          projectId: idProp,
          participants: { type: "array", items: participantInputSchema },
        },
      },
      output: projectRecordSchema,
    }, ({ projectId, participants }, context) => goalsService.setParticipants(context, projectId, participants)),

    define<{
      projectId: string;
      resource: ResourceRef;
      bindingRole: GoalBindingRole;
      communication?: CreateGoalBindingInput["communication"];
      title?: string;
      pinnedRevision?: string;
      pinnedNativeRevision?: number;
    }>({
      ...base,
      id: PROJECT_CAPABILITIES.goalBind,
      kind: "command",
      effect: "write",
      idempotent: true,
      audited: true,
      channels: [...allChannels],
      requires: { scopes: ["write"] },
      acts: [{ act: "edit", resource: PROJECT_RESOURCE_TYPE, target: "projectId" }],
      description: "Link a readable resource or a single quoted chat message, email passage or Office comment. A communication requires its source resource, supporting role and communication anchor.",
      input: {
        type: "object",
        additionalProperties: false,
        required: ["projectId", "resource", "bindingRole"],
        properties: {
          projectId: idProp,
          resource: resourceInputSchema,
          communication: passageAnchorSchema,
          bindingRole: { type: "string", enum: [...GOAL_BINDING_ROLES] },
          title: { type: "string", maxLength: 300 },
          pinnedRevision: { type: "string", maxLength: 120 },
          pinnedNativeRevision: { type: "integer", minimum: 0 },
        },
      },
      output: goalBindingSchema,
    }, ({ projectId, ...binding }: { projectId: string } & CreateGoalBindingInput, context) =>
      goalsService.bindResource(context, projectId, binding)),

    define<{ projectId: string; resource: ResourceRef; bindingId?: string }>({
      ...base,
      id: PROJECT_CAPABILITIES.goalUnbind,
      kind: "command",
      effect: "write",
      idempotent: true,
      audited: true,
      channels: [...allChannels],
      requires: { scopes: ["write"] },
      acts: [{ act: "edit", resource: PROJECT_RESOURCE_TYPE, target: "projectId" }],
      description: "Unlink a readable project reference subject to retention rules and legal holds. Projects with reports or approvals keep their saved materials and associated approvals.",
      input: {
        type: "object",
        additionalProperties: false,
        required: ["projectId", "resource"],
        properties: {
          bindingId: idProp,
          projectId: idProp,
          resource: resourceInputSchema,
        },
      },
      output: {
        type: "object",
        additionalProperties: false,
        required: ["removed"],
        properties: { removed: { type: "boolean" } },
      },
    }, ({ projectId, resource, bindingId }, context) => goalsService.unbindResource(context, projectId, resource, bindingId)),

    define<{ projectId: string; note?: string }>({
      ...base,
      id: PROJECT_CAPABILITIES.goalArchive,
      kind: "command",
      effect: "write",
      idempotent: true,
      audited: true,
      channels: [...allChannels],
      requires: { scopes: ["write"] },
      acts: [{ act: "approve", resource: PROJECT_RESOURCE_TYPE, target: "projectId" }],
      description: "Archives a completed Project with an immutable snapshot of its decisions, pinned bindings, and evidence chain.",
      input: {
        type: "object",
        additionalProperties: false,
        required: ["projectId"],
        properties: {
          projectId: idProp,
          note: { type: "string", maxLength: 2000 },
        },
      },
      output: projectRecordSchema,
    }, ({ projectId, note }, context) => goalsService.archiveGoal(context, projectId, note)),

    define<{ projectId: string; reason?: string }>({
      ...base,
      id: PROJECT_CAPABILITIES.goalReopen,
      kind: "command",
      effect: "write",
      idempotent: true,
      audited: true,
      channels: [...allChannels],
      requires: { scopes: ["write"] },
      acts: [{ act: "edit", resource: PROJECT_RESOURCE_TYPE, target: "projectId" }],
      description: "Reopens an archived or cancelled Project back to active state so participants regain active project access, returning the updated project record.",
      input: {
        type: "object",
        additionalProperties: false,
        required: ["projectId"],
        properties: {
          projectId: idProp,
          reason: { type: "string", maxLength: 2000 },
        },
      },
      output: projectRecordSchema,
    }, ({ projectId, reason }, context) => goalsService.reopenGoal(context, projectId, reason)),

    define<{ projectId: string }>({
      ...base,
      id: PROJECT_CAPABILITIES.advisorRun,
      kind: "command",
      effect: "write",
      idempotent: true,
      channels: [...allChannels],
      requires: { scopes: ["write"] },
      acts: [{ act: "edit", resource: PROJECT_RESOURCE_TYPE, target: "projectId" }],
      description: "Runs the asynchronous Decision Advisor on a Project to check cross-source consistency, policy thresholds, pre-decision readiness, and counter-arguments (works deterministically with or without an AI model).",
      input: {
        type: "object",
        additionalProperties: false,
        required: ["projectId"],
        properties: { projectId: idProp },
      },
      output: {
        type: "object",
        additionalProperties: false,
        required: ["created", "findings"],
        properties: {
          created: { type: "array", items: goalAdvisorFindingSchema },
          findings: { type: "array", items: goalAdvisorFindingSchema },
          usedModel: { type: "boolean" },
        },
      },
    }, ({ projectId }, context) => advisorService.runAdvisor(context, projectId)),

    define<{ projectId: string; status?: GoalAdvisorStatus }>({
      ...base,
      id: PROJECT_CAPABILITIES.advisorFindingsList,
      kind: "query",
      effect: "none",
      idempotent: true,
      channels: [...allChannels],
      requires: { scopes: ["read"] },
      acts: [{ act: "read", resource: PROJECT_RESOURCE_TYPE, target: "projectId" }],
      description: "Lists asynchronous Decision Advisor findings (consistency mismatches, policy breaches, readiness gaps, attending-agent recaps, and watch triggers) recorded on a Project.",
      input: {
        type: "object",
        additionalProperties: false,
        required: ["projectId"],
        properties: {
          projectId: idProp,
          status: { type: "string", enum: [...GOAL_ADVISOR_STATUSES] },
        },
      },
      output: {
        type: "object",
        additionalProperties: false,
        required: ["findings"],
        properties: { findings: { type: "array", items: goalAdvisorFindingSchema } },
      },
    }, async ({ projectId, status }, context) => ({
      findings: await advisorService.listFindings(context, projectId, status),
    })),

    define<{ projectId: string; findingId: string; status: GoalAdvisorStatus }>({
      ...base,
      id: PROJECT_CAPABILITIES.advisorFindingUpdate,
      kind: "command",
      effect: "write",
      idempotent: true,
      channels: [...allChannels],
      requires: { scopes: ["write"] },
      acts: [{ act: "edit", resource: PROJECT_RESOURCE_TYPE, target: "projectId" }],
      description: "Updates the status of a Decision Advisor finding on a Project to open, acknowledged, or resolved and returns the updated finding record.",
      input: {
        type: "object",
        additionalProperties: false,
        required: ["projectId", "findingId", "status"],
        properties: {
          projectId: idProp,
          findingId: idProp,
          status: { type: "string", enum: [...GOAL_ADVISOR_STATUSES] },
        },
      },
      output: goalAdvisorFindingSchema,
    }, ({ projectId, findingId, status }, context) =>
      advisorService.updateFindingStatus(context, projectId, findingId, status)),

    define<CreateGoalWatchInput>({
      ...base,
      id: PROJECT_CAPABILITIES.watchCreate,
      kind: "command",
      effect: "write",
      idempotent: false,
      audited: true,
      channels: [...allChannels],
      requires: { scopes: ["write"] },
      acts: [{ act: "edit", resource: PROJECT_RESOURCE_TYPE, target: "projectId" }],
      description: "Creates a project reminder for a date or a change to a linked, readable file. A linked decision may also need a review.",
      input: {
        type: "object",
        additionalProperties: false,
        required: ["projectId", "kind", "target", "conditionSummary"],
        properties: {
          projectId: idProp,
          decisionId: idProp,
          kind: { type: "string", enum: [...GOAL_WATCH_KINDS] },
          target: anyObject,
          conditionSummary: { type: "string", minLength: 1, maxLength: 500 },
        },
      },
      output: goalWatchSchema,
    }, (input, context) => watchService.createWatch(context, input)),

    define<{ projectId: string; status?: GoalWatchStatus }>({
      ...base,
      id: PROJECT_CAPABILITIES.watchList,
      kind: "query",
      effect: "none",
      idempotent: true,
      channels: [...allChannels],
      requires: { scopes: ["read"] },
      acts: [{ act: "read", resource: PROJECT_RESOURCE_TYPE, target: "projectId" }],
      description: "Lists reminders visible to the caller on the selected project, optionally filtered by status. Includes linked files only while the caller can read them.",
      input: {
        type: "object",
        additionalProperties: false,
        required: ["projectId"],
        properties: {
          projectId: idProp,
          status: { type: "string", enum: [...GOAL_WATCH_STATUSES] },
        },
      },
      output: {
        type: "object",
        additionalProperties: false,
        required: ["watches"],
        properties: { watches: { type: "array", items: goalWatchSchema } },
      },
    }, async ({ projectId, status }, context) => ({
      watches: await watchService.listWatches(context, projectId, status),
    })),

    define<{ projectId: string }>({
      ...base,
      id: PROJECT_CAPABILITIES.watchEvaluate,
      kind: "command",
      effect: "write",
      idempotent: true,
      channels: [...allChannels],
      requires: { scopes: ["write"] },
      acts: [{ act: "edit", resource: PROJECT_RESOURCE_TYPE, target: "projectId" }],
      description: "Evaluates due reminders on one active project and returns the reminders triggered by this check.",
      input: {
        type: "object",
        additionalProperties: false,
        required: ["projectId"],
        properties: { projectId: idProp },
      },
      output: {
        type: "object",
        additionalProperties: false,
        required: ["evaluated", "triggered"],
        properties: {
          evaluated: { type: "integer", minimum: 0 },
          triggered: { type: "array", items: goalWatchSchema },
        },
      },
    }, ({ projectId }, context) => watchService.evaluateWatches(context, projectId)),

    define<{ projectId: string; watchId: string }>({
      ...base,
      id: PROJECT_CAPABILITIES.watchDismiss,
      kind: "command",
      effect: "write",
      idempotent: true,
      channels: [...allChannels],
      requires: { scopes: ["write"] },
      acts: [{ act: "edit", resource: PROJECT_RESOURCE_TYPE, target: "projectId" }],
      description: "Dismisses one reminder by project ID and reminder ID. Requires permission to contribute to the project and returns the updated reminder.",
      input: {
        type: "object",
        additionalProperties: false,
        required: ["projectId", "watchId"],
        properties: {
          projectId: idProp,
          watchId: idProp,
        },
      },
      output: goalWatchSchema,
    }, ({ projectId, watchId }, context) => watchService.dismissWatch(context, projectId, watchId)),

    define<{ projectId: string }>({
      ...base,
      id: PROJECT_CAPABILITIES.goalShareList,
      kind: "query",
      effect: "none",
      idempotent: true,
      channels: [...allChannels],
      requires: { scopes: ["read"] },
      acts: [{ act: "read", resource: PROJECT_RESOURCE_TYPE, target: "projectId" }],
      description: "Lists unified authorization share grants (individuals, groups, departments, or organization members) on a Project (ADR 0076 / ADR 0122).",
      input: {
        type: "object",
        additionalProperties: false,
        required: ["projectId"],
        properties: { projectId: idProp },
      },
      output: {
        type: "object",
        additionalProperties: false,
        required: ["ownerId", "grants"],
        properties: {
          ownerId: { type: "string" },
          grants: { type: "array", items: shareGrantViewSchema },
        },
      },
    }, ({ projectId }, context) => goalsService.listGoalShares(context, projectId)),

    define<{ projectId: string; subject: Subject; role: Role }>({
      ...base,
      id: PROJECT_CAPABILITIES.goalShareGrant,
      kind: "command",
      effect: "write",
      idempotent: true,
      audited: true,
      channels: [...allChannels],
      requires: { scopes: ["write"] },
      acts: [{ act: "share", resource: PROJECT_RESOURCE_TYPE, target: "projectId" }],
      description: "Shares a Project with an individual user, organization group, department (`organization.department`), or all members through the unified authorization service, mirroring access to linked decisions without escalating underlying Drive file permissions.",
      input: {
        type: "object",
        additionalProperties: false,
        required: ["projectId", "subject", "role"],
        properties: {
          projectId: idProp,
          subject: shareSubjectSchema,
          role: { type: "string", enum: [...accessRoles] },
        },
      },
      output: {
        type: "object",
        additionalProperties: false,
        required: ["goal", "grants"],
        properties: {
          goal: projectRecordSchema,
          grants: { type: "array", items: shareGrantViewSchema },
        },
      },
    }, ({ projectId, subject, role }, context) => goalsService.grantGoalShare(context, projectId, subject, role)),

    define<{ projectId: string; subject: Subject }>({
      ...base,
      id: PROJECT_CAPABILITIES.goalShareRevoke,
      kind: "command",
      effect: "write",
      idempotent: true,
      audited: true,
      channels: [...allChannels],
      requires: { scopes: ["write"] },
      acts: [{ act: "share", resource: PROJECT_RESOURCE_TYPE, target: "projectId" }],
      description: "Revokes a user, group, department, or members share grant from a Project through the unified authorization service.",
      input: {
        type: "object",
        additionalProperties: false,
        required: ["projectId", "subject"],
        properties: {
          projectId: idProp,
          subject: shareSubjectSchema,
        },
      },
      output: {
        type: "object",
        additionalProperties: false,
        required: ["goal", "grants"],
        properties: {
          goal: projectRecordSchema,
          grants: { type: "array", items: shareGrantViewSchema },
        },
      },
    }, ({ projectId, subject }, context) => goalsService.revokeGoalShare(context, projectId, subject)),

    define<StartGoalApprovalInput>({
      ...base,
      id: PROJECT_CAPABILITIES.goalApprovalStart,
      kind: "command",
      effect: "write",
      idempotent: false,
      audited: true,
      channels: [...allChannels],
      requires: { scopes: ["write"] },
      acts: [{ act: "create", resource: PROJECT_RESOURCE_TYPE, target: "projectId" }],
      description: "Starts a template approval and links it to the project. Only explicitly selected Drive versions matching readable project materials are attached. Omit attachments to send none.",
      input: {
        type: "object",
        additionalProperties: false,
        required: ["projectId", "templateId", "formValues"],
        properties: {
          projectId: idProp,
          templateId: idProp,
          title: { type: "string", maxLength: 300 },
          formValues: anyObject,
          attachments: {
            type: "array",
            items: {
              type: "object", additionalProperties: false, required: ["fileId", "versionNumber"],
              properties: {
                fileId: idProp,
                versionNumber: { type: "integer", minimum: 1, description: "Drive save number from drive.file.versions." },
                name: { type: "string", description: "Optional display hint. Drive supplies the submitted name." },
              },
            },
          },
          copyToUserIds: { type: "array", items: idProp },
        },
      },
      output: {
        type: "object",
        additionalProperties: false,
        required: ["approval", "binding"],
        properties: {
          approval: anyObject,
          binding: goalBindingSchema,
        },
      },
    }, (input, context) => goalsService.startGoalApproval(context, input)),

    ...(reportService
      ? [
          define<GenerateGoalReportInput>({
            ...base,
            id: PROJECT_CAPABILITIES.reportGenerate,
            kind: "command",
            effect: "write",
            idempotent: false,
            audited: true,
            channels: [...allChannels],
            requires: { scopes: ["write"] },
            acts: [{ act: "create", resource: PROJECT_RESOURCE_TYPE, target: "projectId" }],
            description: "Generates an executive Briefing Site, Smart Doc, Document, or Slide deck from a Project with server-verified clickable [E#] evidence links and optional companion materials.",
            input: {
              type: "object",
              additionalProperties: false,
              required: ["projectId", "format"],
              properties: {
                projectId: idProp,
                format: { type: "string", enum: [...GOAL_REPORT_FORMATS] },
                title: { type: "string", minLength: 1, maxLength: 200 },
                audience: { type: "string", maxLength: 200 },
                prompt: { type: "string", maxLength: 2000 },
                companionReportIds: { type: "array", items: idProp, maxItems: 12 },
                generatedByKind: { type: "string", enum: [...GOAL_REPORT_GENERATOR_KINDS] },
              },
            },
            output: goalReportArtifactSchema,
          }, (input, context) => reportService.generateReport(context, input)),

          define<{ projectId: string }>({
            ...base,
            id: PROJECT_CAPABILITIES.reportList,
            kind: "query",
            effect: "none",
            idempotent: true,
            channels: [...allChannels],
            requires: { scopes: ["read"] },
            acts: [{ act: "read", resource: PROJECT_RESOURCE_TYPE, target: "projectId" }],
            description: "Lists generated Briefing Sites, Smart Docs, Documents, and Slide decks linked to a Project along with their verified [E#] evidence chains.",
            input: {
              type: "object",
              additionalProperties: false,
              required: ["projectId"],
              properties: { projectId: idProp },
            },
            output: {
              type: "object",
              additionalProperties: false,
              required: ["reports"],
              properties: { reports: { type: "array", items: goalReportArtifactSchema } },
            },
          }, async ({ projectId }, context) => ({
            reports: await reportService.listReports(context, projectId),
          })),

          define<{ resource: { workspace?: string; type: string; id: string } }>({
            ...base,
            id: PROJECT_CAPABILITIES.reportForResource,
            kind: "query",
            effect: "none",
            idempotent: true,
            channels: [...allChannels],
            requires: { scopes: ["read"] },
            acts: [{ act: "read", resource: PROJECT_RESOURCE_TYPE }],
            description: "Looks up whether an opened Drive document, presentation, or Site is a generated Project report and returns its verified [E#] evidence chain for a reader of both the project and the report. Only readable citations are included.",
            input: {
              type: "object",
              additionalProperties: false,
              required: ["resource"],
              properties: { resource: resourceInputSchema },
            },
            output: {
              type: "object",
              additionalProperties: false,
              properties: { report: goalReportArtifactSchema },
            },
          }, ({ resource }, context) => reportService.reportForResource(context, resource)),
        ]
      : []),
  ];
}
