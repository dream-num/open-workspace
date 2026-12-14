import { roles as accessRoles, type Role, type Subject } from "@open-workspace/core/access";
import type { Availability, CapabilityDefinition, JsonSchema } from "@open-workspace/core/capability";
import type { ExecutionContext } from "@open-workspace/core/context";
import {
  DECISION_GOAL_CAPABILITIES,
  DECISION_GOAL_EVENTS,
  DECISION_GOAL_RESOURCE_TYPE,
  DECISION_GOAL_ROLES,
  DECISION_GOAL_STATES,
  GOAL_ADVISOR_FINDING_KINDS,
  GOAL_ADVISOR_SEVERITIES,
  GOAL_ADVISOR_STATUSES,
  GOAL_BINDING_ROLES,
  GOAL_REPORT_FORMATS,
  GOAL_REPORT_GENERATOR_KINDS,
  GOAL_WATCH_KINDS,
  GOAL_WATCH_STATUSES,
  decisionGoalRecordSchema,
  decisionIdentitySnapshotSchema,
  goalAdvisorFindingSchema,
  goalBindingSchema,
  goalReportArtifactSchema,
  goalWatchSchema,
  type DecisionGoalRole,
  type DecisionGoalState,
  type GoalAdvisorStatus,
  type GoalBindingRole,
  type GoalWatchKind,
  type GoalWatchStatus,
} from "@open-workspace/core/decision-goals";
import type { EventDefinition } from "@open-workspace/core/event";
import type { ResourceRef } from "@open-workspace/core/resource";
import type { Capability } from "@open-workspace/server-core/capabilities";
import type { GoalAdvisorService } from "./goal-advisor-service.ts";
import type {
  CreateDecisionGoalInput,
  CreateGoalBindingInput,
  CreateGoalParticipantInput,
  DecisionGoalsService,
  ListDecisionGoalsInput,
  StartGoalApprovalInput,
  UpdateDecisionGoalInput,
} from "./goal-service.ts";
import type { CreateGoalWatchInput, GoalWatchService } from "./goal-watch-service.ts";
import type { GenerateGoalReportInput, GoalReportService } from "./report-service.ts";

/*
 * Capability & CloudEvent declarations for Decision Goals, Shared Decision Identity,
 * Asynchronous Advisor, and Post-Decision Watches (ADR 0117).
 * Served identically over HTTP, MCP, CLI, and Flows.
 */

const base = { version: 1, module: "decisions", execution: "inline", openWorld: false } as const;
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

export const decisionGoalEvents: EventDefinition[] = [
  {
    type: DECISION_GOAL_EVENTS.goalCreated,
    version: 1,
    resource: DECISION_GOAL_RESOURCE_TYPE,
    description: "A Decision Goal was created, establishing decision identity for its participants across workspace apps.",
    data: eventObj({
      id: { type: "string" },
      title: { type: "string" },
      ownerId: { type: "string" },
      primaryDecisionId: { type: "string" },
      participantIds: { type: "array", items: { type: "string" } },
    }, ["id", "title", "ownerId", "participantIds"]),
  },
  {
    type: DECISION_GOAL_EVENTS.goalUpdated,
    version: 1,
    resource: DECISION_GOAL_RESOURCE_TYPE,
    description: "A Decision Goal's metadata, participants, or bound workspace resources were updated.",
    data: eventObj({
      id: { type: "string" },
      state: { type: "string", enum: [...DECISION_GOAL_STATES] },
      version: { type: "integer", minimum: 1 },
      fields: { type: "array", items: { type: "string" } },
    }, ["id", "state", "version", "fields"]),
  },
  {
    type: DECISION_GOAL_EVENTS.goalArchived,
    version: 1,
    resource: DECISION_GOAL_RESOURCE_TYPE,
    description: "A Decision Goal was archived with an immutable snapshot of its decisions, bindings, and evidence count.",
    data: eventObj({
      id: { type: "string" },
      archivedBy: { type: "string" },
      archivedAt: { type: "string" },
      decisionCount: { type: "integer", minimum: 0 },
      evidenceCount: { type: "integer", minimum: 0 },
    }, ["id", "archivedBy", "archivedAt", "decisionCount", "evidenceCount"]),
  },
  {
    type: DECISION_GOAL_EVENTS.goalReopened,
    version: 1,
    resource: DECISION_GOAL_RESOURCE_TYPE,
    description: "An archived or cancelled Decision Goal was reopened to active state.",
    data: eventObj({
      id: { type: "string" },
      reopenedBy: { type: "string" },
      reason: { type: "string" },
    }, ["id", "reopenedBy"]),
  },
  {
    type: DECISION_GOAL_EVENTS.resourceBound,
    version: 1,
    resource: DECISION_GOAL_RESOURCE_TYPE,
    description: "A workspace resource (Drive file, meeting, chat conversation, or OA approval request) was bound to a Decision Goal, projecting an ontology edge.",
    data: eventObj({
      goalId: { type: "string" },
      resourceType: { type: "string" },
      resourceId: { type: "string" },
      bindingRole: { type: "string", enum: [...GOAL_BINDING_ROLES] },
      title: { type: "string" },
    }, ["goalId", "resourceType", "resourceId", "bindingRole"]),
  },
  {
    type: DECISION_GOAL_EVENTS.approvalLinked,
    version: 1,
    resource: DECISION_GOAL_RESOURCE_TYPE,
    description: "An OA approval workflow request was started from or linked to a Decision Goal.",
    data: eventObj({
      goalId: { type: "string" },
      approvalRequestId: { type: "string" },
      title: { type: "string" },
      status: { type: "string" },
    }, ["goalId", "approvalRequestId", "title", "status"]),
  },
  {
    type: DECISION_GOAL_EVENTS.advisorFindingCreated,
    version: 1,
    resource: DECISION_GOAL_RESOURCE_TYPE,
    description: "The asynchronous Decision Advisor recorded a consistency mismatch, policy breach, readiness gap, attending-agent recap, or watch trigger on a Decision Goal.",
    data: eventObj({
      goalId: { type: "string" },
      findingId: { type: "string" },
      kind: { type: "string", enum: [...GOAL_ADVISOR_FINDING_KINDS] },
      severity: { type: "string", enum: [...GOAL_ADVISOR_SEVERITIES] },
      title: { type: "string" },
    }, ["goalId", "findingId", "kind", "severity", "title"]),
  },
  {
    type: DECISION_GOAL_EVENTS.watchTriggered,
    version: 1,
    resource: DECISION_GOAL_RESOURCE_TYPE,
    description: "A post-decision watch on a Decision Goal triggered and brought forward a post-decision review.",
    data: eventObj({
      goalId: { type: "string" },
      watchId: { type: "string" },
      kind: { type: "string", enum: [...GOAL_WATCH_KINDS] },
      reason: { type: "string" },
      linkedReviewId: { type: "string" },
    }, ["goalId", "watchId", "kind", "reason"]),
  },
  {
    type: DECISION_GOAL_EVENTS.reportGenerated,
    version: 1,
    resource: DECISION_GOAL_RESOURCE_TYPE,
    description: "An executive Briefing Site, Smart Doc, Document, or Slide deck was generated from a Decision Goal with a verified evidence chain.",
    data: eventObj({
      goalId: { type: "string" },
      reportId: { type: "string" },
      format: { type: "string", enum: [...GOAL_REPORT_FORMATS] },
      resourceType: { type: "string" },
      resourceId: { type: "string" },
      title: { type: "string" },
      evidenceCount: { type: "integer", minimum: 0 },
      generatedByKind: { type: "string", enum: [...GOAL_REPORT_GENERATOR_KINDS] },
    }, ["goalId", "reportId", "format", "resourceType", "resourceId", "title", "evidenceCount", "generatedByKind"]),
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
    role: { type: "string", enum: [...DECISION_GOAL_ROLES] },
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

export function createDecisionGoalCapabilities(options: {
  goalsService: DecisionGoalsService;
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
    define<Record<string, never>>({
      ...base,
      id: DECISION_GOAL_CAPABILITIES.identityMe,
      kind: "query",
      effect: "none",
      idempotent: true,
      channels: [...allChannels],
      requires: { scopes: ["read"] },
      acts: [{ act: "read", resource: DECISION_GOAL_RESOURCE_TYPE }],
      description: "Returns the caller's live Decision Identity snapshot: whether they may initiate Decision Goals under the admin policy, their active goals and roles, and whether decision-collection controls should appear across workspace apps (ADR 0117).",
      input: { type: "object", additionalProperties: false, properties: {} },
      output: decisionIdentitySnapshotSchema,
    }, (_input, context) => goalsService.identityFor(context), () => ({ state: "ready" })),

    define<CreateDecisionGoalInput>({
      ...base,
      id: DECISION_GOAL_CAPABILITIES.goalCreate,
      kind: "command",
      effect: "write",
      idempotent: false,
      audited: true,
      channels: [...allChannels],
      requires: { scopes: ["write"] },
      acts: [{ act: "create", resource: DECISION_GOAL_RESOURCE_TYPE }],
      description: "Creates a new Decision Goal (subject to the organization's goal-initiation policy), assigns participant roles, binds initial resources, and by default seeds a primary linked working Decision (ADR 0117).",
      input: {
        type: "object",
        additionalProperties: false,
        required: ["title"],
        properties: {
          title: { type: "string", minLength: 1, maxLength: 240 },
          summary: { type: "string", maxLength: 4000 },
          deadlineAt: isoProp,
          participants: { type: "array", items: participantInputSchema },
          bindings: { type: "array", items: bindingInputSchema },
          createPrimaryDecision: { type: "boolean" },
          primaryDecisionQuestion: { type: "string", minLength: 1, maxLength: 1000 },
          primaryDecisionTypeId: idProp,
        },
      },
      output: decisionGoalRecordSchema,
    }, (input, context) => goalsService.createGoal(context, input)),

    define<{ goalId: string }>({
      ...base,
      id: DECISION_GOAL_CAPABILITIES.goalGet,
      kind: "query",
      effect: "none",
      idempotent: true,
      channels: [...allChannels],
      requires: { scopes: ["read"] },
      acts: [{ act: "read", resource: DECISION_GOAL_RESOURCE_TYPE, target: "goalId" }],
      description: "Reads a Decision Goal including its participants, bound resources, linked decisions, open advisor findings count, active watches count, and archive snapshot.",
      input: {
        type: "object",
        additionalProperties: false,
        required: ["goalId"],
        properties: { goalId: idProp },
      },
      output: decisionGoalRecordSchema,
    }, ({ goalId }, context) => goalsService.getGoal(context, goalId)),

    define<ListDecisionGoalsInput>({
      ...base,
      id: DECISION_GOAL_CAPABILITIES.goalList,
      kind: "query",
      effect: "none",
      idempotent: true,
      channels: [...allChannels],
      requires: { scopes: ["read"] },
      acts: [{ act: "read", resource: DECISION_GOAL_RESOURCE_TYPE }],
      description: "Lists Decision Goals visible to the caller (their own, explicitly shared with them, or owned by direct/indirect reports in the org chart), optionally filtered by state, role, scope, or memberId.",
      input: {
        type: "object",
        additionalProperties: false,
        properties: {
          state: { type: "string", enum: [...DECISION_GOAL_STATES] },
          role: { type: "string", enum: [...DECISION_GOAL_ROLES] },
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
          goals: { type: "array", items: decisionGoalRecordSchema },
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

    define<UpdateDecisionGoalInput>({
      ...base,
      id: DECISION_GOAL_CAPABILITIES.goalUpdate,
      kind: "command",
      effect: "write",
      idempotent: true,
      audited: true,
      channels: [...allChannels],
      requires: { scopes: ["write"] },
      acts: [{ act: "edit", resource: DECISION_GOAL_RESOURCE_TYPE, target: "goalId" }],
      description: "Updates a Decision Goal's title, summary, or deadline, or cancels the goal, enforcing optimistic version locking and returning the updated Decision Goal record (owner only).",
      input: {
        type: "object",
        additionalProperties: false,
        required: ["goalId"],
        properties: {
          goalId: idProp,
          title: { type: "string", minLength: 1, maxLength: 240 },
          summary: { type: ["string", "null"], maxLength: 4000 },
          deadlineAt: { type: ["string", "null"], maxLength: 64 },
          state: { type: "string", enum: ["active", "cancelled"] },
          expectedVersion: { type: "integer", minimum: 1 },
        },
      },
      output: decisionGoalRecordSchema,
    }, (input, context) => goalsService.updateGoal(context, input)),

    define<{ goalId: string; participants: CreateGoalParticipantInput[] }>({
      ...base,
      id: DECISION_GOAL_CAPABILITIES.goalParticipantsSet,
      kind: "command",
      effect: "write",
      idempotent: true,
      audited: true,
      channels: [...allChannels],
      requires: { scopes: ["write"] },
      acts: [{ act: "edit", resource: DECISION_GOAL_RESOURCE_TYPE, target: "goalId" }],
      description: "Replaces the participant list and roles (owner, decider, contributor, observer) on a Decision Goal and syncs roles to its primary decision.",
      input: {
        type: "object",
        additionalProperties: false,
        required: ["goalId", "participants"],
        properties: {
          goalId: idProp,
          participants: { type: "array", items: participantInputSchema },
        },
      },
      output: decisionGoalRecordSchema,
    }, ({ goalId, participants }, context) => goalsService.setParticipants(context, goalId, participants)),

    define<{
      goalId: string;
      resource: ResourceRef;
      bindingRole: GoalBindingRole;
      title?: string;
      pinnedRevision?: string;
      pinnedNativeRevision?: number;
    }>({
      ...base,
      id: DECISION_GOAL_CAPABILITIES.goalBind,
      kind: "command",
      effect: "write",
      idempotent: true,
      audited: true,
      channels: [...allChannels],
      requires: { scopes: ["write"] },
      acts: [{ act: "edit", resource: DECISION_GOAL_RESOURCE_TYPE, target: "goalId" }],
      description: "Binds a Drive file, meeting, chat conversation, folder, or policy to a Decision Goal with an optional pinned revision.",
      input: {
        type: "object",
        additionalProperties: false,
        required: ["goalId", "resource", "bindingRole"],
        properties: {
          goalId: idProp,
          resource: resourceInputSchema,
          bindingRole: { type: "string", enum: [...GOAL_BINDING_ROLES] },
          title: { type: "string", maxLength: 300 },
          pinnedRevision: { type: "string", maxLength: 120 },
          pinnedNativeRevision: { type: "integer", minimum: 0 },
        },
      },
      output: goalBindingSchema,
    }, ({ goalId, ...binding }: { goalId: string } & CreateGoalBindingInput, context) =>
      goalsService.bindResource(context, goalId, binding)),

    define<{ goalId: string; resource: ResourceRef }>({
      ...base,
      id: DECISION_GOAL_CAPABILITIES.goalUnbind,
      kind: "command",
      effect: "write",
      idempotent: true,
      audited: true,
      channels: [...allChannels],
      requires: { scopes: ["write"] },
      acts: [{ act: "edit", resource: DECISION_GOAL_RESOURCE_TYPE, target: "goalId" }],
      description: "Removes a previously bound Drive file, meeting, chat conversation, folder, or policy from a Decision Goal and returns whether a binding was removed.",
      input: {
        type: "object",
        additionalProperties: false,
        required: ["goalId", "resource"],
        properties: {
          goalId: idProp,
          resource: resourceInputSchema,
        },
      },
      output: {
        type: "object",
        additionalProperties: false,
        required: ["removed"],
        properties: { removed: { type: "boolean" } },
      },
    }, ({ goalId, resource }, context) => goalsService.unbindResource(context, goalId, resource)),

    define<{ goalId: string; note?: string }>({
      ...base,
      id: DECISION_GOAL_CAPABILITIES.goalArchive,
      kind: "command",
      effect: "write",
      idempotent: true,
      audited: true,
      channels: [...allChannels],
      requires: { scopes: ["write"] },
      acts: [{ act: "approve", resource: DECISION_GOAL_RESOURCE_TYPE, target: "goalId" }],
      description: "Archives a completed Decision Goal with an immutable snapshot of its decisions, pinned bindings, and evidence chain.",
      input: {
        type: "object",
        additionalProperties: false,
        required: ["goalId"],
        properties: {
          goalId: idProp,
          note: { type: "string", maxLength: 2000 },
        },
      },
      output: decisionGoalRecordSchema,
    }, ({ goalId, note }, context) => goalsService.archiveGoal(context, goalId, note)),

    define<{ goalId: string; reason?: string }>({
      ...base,
      id: DECISION_GOAL_CAPABILITIES.goalReopen,
      kind: "command",
      effect: "write",
      idempotent: true,
      audited: true,
      channels: [...allChannels],
      requires: { scopes: ["write"] },
      acts: [{ act: "edit", resource: DECISION_GOAL_RESOURCE_TYPE, target: "goalId" }],
      description: "Reopens an archived or cancelled Decision Goal back to active state so participants regain active decision identity, returning the updated goal record.",
      input: {
        type: "object",
        additionalProperties: false,
        required: ["goalId"],
        properties: {
          goalId: idProp,
          reason: { type: "string", maxLength: 2000 },
        },
      },
      output: decisionGoalRecordSchema,
    }, ({ goalId, reason }, context) => goalsService.reopenGoal(context, goalId, reason)),

    define<{ goalId: string }>({
      ...base,
      id: DECISION_GOAL_CAPABILITIES.advisorRun,
      kind: "command",
      effect: "write",
      idempotent: true,
      channels: [...allChannels],
      requires: { scopes: ["write"] },
      acts: [{ act: "edit", resource: DECISION_GOAL_RESOURCE_TYPE, target: "goalId" }],
      description: "Runs the asynchronous Decision Advisor on a Decision Goal to check cross-source consistency, policy thresholds, pre-decision readiness, and counter-arguments (works deterministically with or without an AI model).",
      input: {
        type: "object",
        additionalProperties: false,
        required: ["goalId"],
        properties: { goalId: idProp },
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
    }, ({ goalId }, context) => advisorService.runAdvisor(context, goalId)),

    define<{ goalId: string; status?: GoalAdvisorStatus }>({
      ...base,
      id: DECISION_GOAL_CAPABILITIES.advisorFindingsList,
      kind: "query",
      effect: "none",
      idempotent: true,
      channels: [...allChannels],
      requires: { scopes: ["read"] },
      acts: [{ act: "read", resource: DECISION_GOAL_RESOURCE_TYPE, target: "goalId" }],
      description: "Lists asynchronous Decision Advisor findings (consistency mismatches, policy breaches, readiness gaps, attending-agent recaps, and watch triggers) recorded on a Decision Goal.",
      input: {
        type: "object",
        additionalProperties: false,
        required: ["goalId"],
        properties: {
          goalId: idProp,
          status: { type: "string", enum: [...GOAL_ADVISOR_STATUSES] },
        },
      },
      output: {
        type: "object",
        additionalProperties: false,
        required: ["findings"],
        properties: { findings: { type: "array", items: goalAdvisorFindingSchema } },
      },
    }, async ({ goalId, status }, context) => ({
      findings: await advisorService.listFindings(context, goalId, status),
    })),

    define<{ goalId: string; findingId: string; status: GoalAdvisorStatus }>({
      ...base,
      id: DECISION_GOAL_CAPABILITIES.advisorFindingUpdate,
      kind: "command",
      effect: "write",
      idempotent: true,
      channels: [...allChannels],
      requires: { scopes: ["write"] },
      acts: [{ act: "edit", resource: DECISION_GOAL_RESOURCE_TYPE, target: "goalId" }],
      description: "Updates the status of a Decision Advisor finding on a Decision Goal to open, acknowledged, or resolved and returns the updated finding record.",
      input: {
        type: "object",
        additionalProperties: false,
        required: ["goalId", "findingId", "status"],
        properties: {
          goalId: idProp,
          findingId: idProp,
          status: { type: "string", enum: [...GOAL_ADVISOR_STATUSES] },
        },
      },
      output: goalAdvisorFindingSchema,
    }, ({ goalId, findingId, status }, context) =>
      advisorService.updateFindingStatus(context, goalId, findingId, status)),

    define<CreateGoalWatchInput>({
      ...base,
      id: DECISION_GOAL_CAPABILITIES.watchCreate,
      kind: "command",
      effect: "write",
      idempotent: false,
      audited: true,
      channels: [...allChannels],
      requires: { scopes: ["write"] },
      acts: [{ act: "edit", resource: DECISION_GOAL_RESOURCE_TYPE, target: "goalId" }],
      description: "Creates a post-decision watch on a Decision Goal (date, approved file change, smart table field, or review due) that brings forward a post-decision review when triggered.",
      input: {
        type: "object",
        additionalProperties: false,
        required: ["goalId", "kind", "target", "conditionSummary"],
        properties: {
          goalId: idProp,
          decisionId: idProp,
          kind: { type: "string", enum: [...GOAL_WATCH_KINDS] },
          target: anyObject,
          conditionSummary: { type: "string", minLength: 1, maxLength: 500 },
        },
      },
      output: goalWatchSchema,
    }, (input, context) => watchService.createWatch(context, input)),

    define<{ goalId: string; status?: GoalWatchStatus }>({
      ...base,
      id: DECISION_GOAL_CAPABILITIES.watchList,
      kind: "query",
      effect: "none",
      idempotent: true,
      channels: [...allChannels],
      requires: { scopes: ["read"] },
      acts: [{ act: "read", resource: DECISION_GOAL_RESOURCE_TYPE, target: "goalId" }],
      description: "Lists post-decision watches configured on a Decision Goal (optionally filtered by status), returning each watch target, condition summary, and linked review.",
      input: {
        type: "object",
        additionalProperties: false,
        required: ["goalId"],
        properties: {
          goalId: idProp,
          status: { type: "string", enum: [...GOAL_WATCH_STATUSES] },
        },
      },
      output: {
        type: "object",
        additionalProperties: false,
        required: ["watches"],
        properties: { watches: { type: "array", items: goalWatchSchema } },
      },
    }, async ({ goalId, status }, context) => ({
      watches: await watchService.listWatches(context, goalId, status),
    })),

    define<{ goalId?: string }>({
      ...base,
      id: DECISION_GOAL_CAPABILITIES.watchEvaluate,
      kind: "command",
      effect: "write",
      idempotent: true,
      channels: [...allChannels],
      requires: { scopes: ["write"] },
      acts: [{ act: "edit", resource: DECISION_GOAL_RESOURCE_TYPE }],
      description: "Evaluates active post-decision watches and brings forward BP76 post-decision reviews for any watch whose trigger condition has been reached.",
      input: {
        type: "object",
        additionalProperties: false,
        properties: { goalId: idProp },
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
    }, ({ goalId }, context) => watchService.evaluateWatches(context, goalId)),

    define<{ goalId: string; watchId: string }>({
      ...base,
      id: DECISION_GOAL_CAPABILITIES.watchDismiss,
      kind: "command",
      effect: "write",
      idempotent: true,
      channels: [...allChannels],
      requires: { scopes: ["write"] },
      acts: [{ act: "edit", resource: DECISION_GOAL_RESOURCE_TYPE, target: "goalId" }],
      description: "Dismisses an active post-decision watch on a Decision Goal so it no longer triggers reviews, returning the updated watch record.",
      input: {
        type: "object",
        additionalProperties: false,
        required: ["goalId", "watchId"],
        properties: {
          goalId: idProp,
          watchId: idProp,
        },
      },
      output: goalWatchSchema,
    }, ({ goalId, watchId }, context) => watchService.dismissWatch(context, goalId, watchId)),

    define<{ goalId: string }>({
      ...base,
      id: DECISION_GOAL_CAPABILITIES.goalShareList,
      kind: "query",
      effect: "none",
      idempotent: true,
      channels: [...allChannels],
      requires: { scopes: ["read"] },
      acts: [{ act: "read", resource: DECISION_GOAL_RESOURCE_TYPE, target: "goalId" }],
      description: "Lists unified authorization share grants (individuals, groups, departments, or organization members) on a Decision Goal (ADR 0076 / ADR 0117).",
      input: {
        type: "object",
        additionalProperties: false,
        required: ["goalId"],
        properties: { goalId: idProp },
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
    }, ({ goalId }, context) => goalsService.listGoalShares(context, goalId)),

    define<{ goalId: string; subject: Subject; role: Role }>({
      ...base,
      id: DECISION_GOAL_CAPABILITIES.goalShareGrant,
      kind: "command",
      effect: "write",
      idempotent: true,
      audited: true,
      channels: [...allChannels],
      requires: { scopes: ["write"] },
      acts: [{ act: "share", resource: DECISION_GOAL_RESOURCE_TYPE, target: "goalId" }],
      description: "Shares a Decision Goal with an individual user, organization group, department (`organization.department`), or all members through the unified authorization service, mirroring access to linked decisions without escalating underlying Drive file permissions.",
      input: {
        type: "object",
        additionalProperties: false,
        required: ["goalId", "subject", "role"],
        properties: {
          goalId: idProp,
          subject: shareSubjectSchema,
          role: { type: "string", enum: [...accessRoles] },
        },
      },
      output: {
        type: "object",
        additionalProperties: false,
        required: ["goal", "grants"],
        properties: {
          goal: decisionGoalRecordSchema,
          grants: { type: "array", items: shareGrantViewSchema },
        },
      },
    }, ({ goalId, subject, role }, context) => goalsService.grantGoalShare(context, goalId, subject, role)),

    define<{ goalId: string; subject: Subject }>({
      ...base,
      id: DECISION_GOAL_CAPABILITIES.goalShareRevoke,
      kind: "command",
      effect: "write",
      idempotent: true,
      audited: true,
      channels: [...allChannels],
      requires: { scopes: ["write"] },
      acts: [{ act: "share", resource: DECISION_GOAL_RESOURCE_TYPE, target: "goalId" }],
      description: "Revokes a user, group, department, or members share grant from a Decision Goal through the unified authorization service.",
      input: {
        type: "object",
        additionalProperties: false,
        required: ["goalId", "subject"],
        properties: {
          goalId: idProp,
          subject: shareSubjectSchema,
        },
      },
      output: {
        type: "object",
        additionalProperties: false,
        required: ["goal", "grants"],
        properties: {
          goal: decisionGoalRecordSchema,
          grants: { type: "array", items: shareGrantViewSchema },
        },
      },
    }, ({ goalId, subject }, context) => goalsService.revokeGoalShare(context, goalId, subject)),

    define<StartGoalApprovalInput>({
      ...base,
      id: DECISION_GOAL_CAPABILITIES.goalApprovalStart,
      kind: "command",
      effect: "write",
      idempotent: false,
      audited: true,
      channels: [...allChannels],
      requires: { scopes: ["write"] },
      acts: [{ act: "create", resource: DECISION_GOAL_RESOURCE_TYPE, target: "goalId" }],
      description: "Starts an OA approval workflow request (`approvals.request.create`) directly from a Decision Goal, auto-attaching primary bound Drive files when omitted, binding the approval request to the goal, and projecting it into the ontology graph.",
      input: {
        type: "object",
        additionalProperties: false,
        required: ["goalId", "templateId", "formValues"],
        properties: {
          goalId: idProp,
          templateId: idProp,
          title: { type: "string", maxLength: 300 },
          formValues: anyObject,
          attachments: { type: "array", items: anyObject },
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
            id: DECISION_GOAL_CAPABILITIES.reportGenerate,
            kind: "command",
            effect: "write",
            idempotent: false,
            audited: true,
            channels: [...allChannels],
            requires: { scopes: ["write"] },
            acts: [{ act: "create", resource: DECISION_GOAL_RESOURCE_TYPE, target: "goalId" }],
            description: "Generates an executive Briefing Site, Smart Doc, Document, or Slide deck from a Decision Goal with server-verified clickable [E#] evidence links and optional companion materials.",
            input: {
              type: "object",
              additionalProperties: false,
              required: ["goalId", "format"],
              properties: {
                goalId: idProp,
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

          define<{ goalId: string }>({
            ...base,
            id: DECISION_GOAL_CAPABILITIES.reportList,
            kind: "query",
            effect: "none",
            idempotent: true,
            channels: [...allChannels],
            requires: { scopes: ["read"] },
            acts: [{ act: "read", resource: DECISION_GOAL_RESOURCE_TYPE, target: "goalId" }],
            description: "Lists generated Briefing Sites, Smart Docs, Documents, and Slide decks linked to a Decision Goal along with their verified [E#] evidence chains.",
            input: {
              type: "object",
              additionalProperties: false,
              required: ["goalId"],
              properties: { goalId: idProp },
            },
            output: {
              type: "object",
              additionalProperties: false,
              required: ["reports"],
              properties: { reports: { type: "array", items: goalReportArtifactSchema } },
            },
          }, async ({ goalId }, context) => ({
            reports: await reportService.listReports(context, goalId),
          })),

          define<{ resource: { workspace?: string; type: string; id: string } }>({
            ...base,
            id: DECISION_GOAL_CAPABILITIES.reportForResource,
            kind: "query",
            effect: "none",
            idempotent: true,
            channels: [...allChannels],
            requires: { scopes: ["read"] },
            acts: [{ act: "read", resource: DECISION_GOAL_RESOURCE_TYPE }],
            description: "Looks up whether an opened Drive document, presentation, or Site is a generated Decision Goal report and returns its verified [E#] evidence chain when the caller can read the goal.",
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
