import type { JsonSchema } from "./capability.ts";
import { pinnedAnchorSchema, type PinnedAnchor } from "./anchors.ts";
import { resourceRefSchema, type ResourceRef } from "./resource.ts";

/*
 * Shared Decision Goal, Decision Identity, Asynchronous Advisor, Post-Decision Watch,
 * and Flexible Goal Report contracts (ADR 0117).
 *
 * Pure TypeScript types, constants, JSON Schemas, and deterministic helpers shared across
 * page, server, worker, database, and CLI with zero Node-only or domain-module imports.
 */

export const DECISION_GOAL_RESOURCE_TYPE = "decisions.goal";
export const GOAL_INITIATION_POLICY_RESOURCE_TYPE = "authorization.goal_initiation_policy";

export const DECISION_GOAL_STATES = ["active", "archived", "cancelled"] as const;
export type DecisionGoalState = (typeof DECISION_GOAL_STATES)[number];

export const DECISION_GOAL_ROLES = ["owner", "decider", "contributor", "observer"] as const;
export type DecisionGoalRole = (typeof DECISION_GOAL_ROLES)[number];

export const COLLECTOR_GOAL_ROLES: readonly DecisionGoalRole[] = ["owner", "decider", "contributor"];

export const GOAL_BINDING_ROLES = [
  "primary_artifact",
  "approval",
  "meeting",
  "chat_space",
  "folder",
  "policy",
  "supporting",
] as const;
export type GoalBindingRole = (typeof GOAL_BINDING_ROLES)[number];

export const GOAL_INITIATION_MODES = ["everyone", "scoped"] as const;
export type GoalInitiationMode = (typeof GOAL_INITIATION_MODES)[number];

export const GOAL_ADVISOR_FINDING_KINDS = [
  "consistency_mismatch",
  "policy_breach",
  "missing_input",
  "counter_argument",
  "attending_agent_recap",
  "watch_triggered",
] as const;
export type GoalAdvisorFindingKind = (typeof GOAL_ADVISOR_FINDING_KINDS)[number];

export const GOAL_ADVISOR_SEVERITIES = ["info", "warning", "high"] as const;
export type GoalAdvisorSeverity = (typeof GOAL_ADVISOR_SEVERITIES)[number];

export const GOAL_ADVISOR_STATUSES = ["open", "acknowledged", "resolved"] as const;
export type GoalAdvisorStatus = (typeof GOAL_ADVISOR_STATUSES)[number];

export const GOAL_WATCH_KINDS = [
  "date",
  "file_change",
  "smart_table_field",
  "outside_record_field",
  "review_due",
] as const;
export type GoalWatchKind = (typeof GOAL_WATCH_KINDS)[number];

export const GOAL_WATCH_STATUSES = ["watching", "triggered", "satisfied", "dismissed"] as const;
export type GoalWatchStatus = (typeof GOAL_WATCH_STATUSES)[number];

export const GOAL_REPORT_FORMATS = ["site", "smartdoc", "doc", "slide"] as const;
export type GoalReportFormat = (typeof GOAL_REPORT_FORMATS)[number];

export const GOAL_REPORT_GENERATOR_KINDS = ["template", "model", "secretary"] as const;
export type GoalReportGeneratorKind = (typeof GOAL_REPORT_GENERATOR_KINDS)[number];

export interface GoalInitiationPolicy {
  workspaceId: string;
  mode: GoalInitiationMode;
  groupIds: string[];
  departmentIds: string[];
  userIds: string[];
  updatedBy: string;
  updatedAt: string;
  version: number;
}

export interface GoalParticipant {
  userId: string;
  name?: string;
  email?: string;
  role: DecisionGoalRole;
  addedBy: string;
  addedAt: string;
}

export interface GoalShareGrantView {
  subject:
    | { kind: "user"; id: string }
    | { kind: "group"; id: string }
    | { kind: "organization.department"; id: string }
    | { kind: "members" }
    | { kind: `${string}.${string}`; id: string };
  role: "viewer" | "commenter" | "editor" | "manager";
  label?: string;
  detail?: string;
  grantedBy: string;
  grantedAt: string;
}

export interface GoalBinding {
  id: string;
  goalId: string;
  resource: ResourceRef;
  bindingRole: GoalBindingRole;
  title?: string;
  pinnedRevision?: string;
  pinnedNativeRevision?: number;
  addedBy: string;
  addedAt: string;
}

export interface GoalAdvisorFinding {
  id: string;
  goalId: string;
  kind: GoalAdvisorFindingKind;
  severity: GoalAdvisorSeverity;
  title: string;
  summary: string;
  anchors: PinnedAnchor[];
  status: GoalAdvisorStatus;
  sourcePath: "rule" | "model" | "attending_agent";
  createdAt: string;
  updatedAt: string;
  resolvedBy?: string;
  resolvedAt?: string;
}

export interface GoalWatch {
  id: string;
  goalId: string;
  decisionId?: string;
  kind: GoalWatchKind;
  target: Record<string, unknown>;
  conditionSummary: string;
  status: GoalWatchStatus;
  triggeredAt?: string;
  triggerDetail?: Record<string, unknown>;
  linkedReviewId?: string;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
}

export interface GoalReportEvidenceRef {
  tag: string;
  evidenceId?: string;
  decisionId?: string;
  label: string;
  href: string;
  resource: ResourceRef;
  revision?: string;
  nativeRevision?: number;
  docVersion?: number;
}

export interface GoalReportArtifact {
  id: string;
  goalId: string;
  format: GoalReportFormat;
  resource: ResourceRef;
  title: string;
  audience?: string;
  prompt?: string;
  companionReportIds: string[];
  evidenceRefs: GoalReportEvidenceRef[];
  generatedByKind: GoalReportGeneratorKind;
  href: string;
  createdBy: string;
  createdAt: string;
}

export interface DecisionGoalRecord {
  id: string;
  workspaceId: string;
  title: string;
  summary?: string;
  state: DecisionGoalState;
  ownerId: string;
  deadlineAt?: string;
  primaryDecisionId?: string;
  decisionIds: string[];
  participants: GoalParticipant[];
  bindings: GoalBinding[];
  openFindingsCount: number;
  activeWatchesCount: number;
  reportsCount: number;
  archiveSnapshot?: Record<string, unknown>;
  archivedBy?: string;
  archivedAt?: string;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
  version: number;
}

export interface ActiveGoalSummary {
  id: string;
  title: string;
  state: DecisionGoalState;
  myRole: DecisionGoalRole;
  canCollectEvidence: boolean;
  canDecide: boolean;
  canManageGoal: boolean;
  primaryDecisionId?: string;
  deadlineAt?: string;
  openFindingsCount: number;
  boundResources: Array<{ type: string; id: string; bindingRole: GoalBindingRole; title?: string }>;
}

export interface DecisionIdentitySnapshot {
  workspaceId: string;
  userId: string;
  canInitiateGoal: boolean;
  initiationPolicyMode: GoalInitiationMode;
  activeGoals: ActiveGoalSummary[];
  hasActiveCollectorIdentity: boolean;
  hasActiveDeciderIdentity: boolean;
  updatedAt: string;
}

export function roleCanCollectEvidence(role: DecisionGoalRole): boolean {
  return role === "owner" || role === "decider" || role === "contributor";
}

export function roleCanManageGoal(role: DecisionGoalRole): boolean {
  return role === "owner";
}

export function roleCanDecideGoal(role: DecisionGoalRole): boolean {
  return role === "decider" || role === "owner";
}

export const DECISION_GOAL_CAPABILITIES = {
  policyGet: "authorization.goal.policy.get",
  policySet: "authorization.goal.policy.set",
  identityMe: "decisions.identity.me",
  goalCreate: "decisions.goal.create",
  goalGet: "decisions.goal.get",
  goalList: "decisions.goal.list",
  goalUpdate: "decisions.goal.update",
  goalParticipantsSet: "decisions.goal.participants.set",
  goalShareList: "decisions.goal.share.list",
  goalShareGrant: "decisions.goal.share.grant",
  goalShareRevoke: "decisions.goal.share.revoke",
  goalBind: "decisions.goal.bind",
  goalUnbind: "decisions.goal.unbind",
  goalApprovalStart: "decisions.goal.approval.start",
  goalArchive: "decisions.goal.archive",
  goalReopen: "decisions.goal.reopen",
  advisorRun: "decisions.goal.advisor.run",
  advisorFindingsList: "decisions.goal.advisor.list",
  advisorFindingUpdate: "decisions.goal.advisor.update",
  watchCreate: "decisions.goal.watch.create",
  watchList: "decisions.goal.watch.list",
  watchEvaluate: "decisions.goal.watch.evaluate",
  watchDismiss: "decisions.goal.watch.dismiss",
  reportGenerate: "decisions.goal.report.generate",
  reportList: "decisions.goal.report.list",
  reportForResource: "decisions.goal.report.resource",
} as const;

export const DECISION_GOAL_EVENTS = {
  policyUpdated: "authorization.goal.policy.updated",
  goalCreated: "decisions.goal.created",
  goalUpdated: "decisions.goal.updated",
  goalArchived: "decisions.goal.archived",
  goalReopened: "decisions.goal.reopened",
  resourceBound: "decisions.goal.resource.bound",
  approvalLinked: "decisions.goal.approval.linked",
  advisorFindingCreated: "decisions.goal.advisor.finding",
  watchTriggered: "decisions.goal.watch.triggered",
  reportGenerated: "decisions.goal.report.generated",
} as const;

export const goalInitiationPolicySchema: JsonSchema = {
  type: "object",
  additionalProperties: false,
  required: ["workspaceId", "mode", "groupIds", "departmentIds", "userIds", "updatedBy", "updatedAt", "version"],
  properties: {
    workspaceId: { type: "string" },
    mode: { type: "string", enum: [...GOAL_INITIATION_MODES] },
    groupIds: { type: "array", items: { type: "string" } },
    departmentIds: { type: "array", items: { type: "string" } },
    userIds: { type: "array", items: { type: "string" } },
    updatedBy: { type: "string" },
    updatedAt: { type: "string" },
    version: { type: "integer" },
  },
};

export const goalParticipantSchema: JsonSchema = {
  type: "object",
  additionalProperties: false,
  required: ["userId", "role", "addedBy", "addedAt"],
  properties: {
    userId: { type: "string" },
    name: { type: "string" },
    email: { type: "string" },
    role: { type: "string", enum: [...DECISION_GOAL_ROLES] },
    addedBy: { type: "string" },
    addedAt: { type: "string" },
  },
};

export const goalBindingSchema: JsonSchema = {
  type: "object",
  additionalProperties: false,
  required: ["id", "goalId", "resource", "bindingRole", "addedBy", "addedAt"],
  properties: {
    id: { type: "string" },
    goalId: { type: "string" },
    resource: resourceRefSchema,
    bindingRole: { type: "string", enum: [...GOAL_BINDING_ROLES] },
    title: { type: "string" },
    pinnedRevision: { type: "string" },
    pinnedNativeRevision: { type: "integer" },
    addedBy: { type: "string" },
    addedAt: { type: "string" },
  },
};

export const goalAdvisorFindingSchema: JsonSchema = {
  type: "object",
  additionalProperties: false,
  required: ["id", "goalId", "kind", "severity", "title", "summary", "anchors", "status", "sourcePath", "createdAt", "updatedAt"],
  properties: {
    id: { type: "string" },
    goalId: { type: "string" },
    kind: { type: "string", enum: [...GOAL_ADVISOR_FINDING_KINDS] },
    severity: { type: "string", enum: [...GOAL_ADVISOR_SEVERITIES] },
    title: { type: "string" },
    summary: { type: "string" },
    anchors: { type: "array", items: pinnedAnchorSchema },
    status: { type: "string", enum: [...GOAL_ADVISOR_STATUSES] },
    sourcePath: { type: "string", enum: ["rule", "model", "attending_agent"] },
    createdAt: { type: "string" },
    updatedAt: { type: "string" },
    resolvedBy: { type: "string" },
    resolvedAt: { type: "string" },
  },
};

export const goalWatchSchema: JsonSchema = {
  type: "object",
  additionalProperties: false,
  required: ["id", "goalId", "kind", "target", "conditionSummary", "status", "createdBy", "createdAt", "updatedAt"],
  properties: {
    id: { type: "string" },
    goalId: { type: "string" },
    decisionId: { type: "string" },
    kind: { type: "string", enum: [...GOAL_WATCH_KINDS] },
    target: { type: "object" },
    conditionSummary: { type: "string" },
    status: { type: "string", enum: [...GOAL_WATCH_STATUSES] },
    triggeredAt: { type: "string" },
    triggerDetail: { type: "object" },
    linkedReviewId: { type: "string" },
    createdBy: { type: "string" },
    createdAt: { type: "string" },
    updatedAt: { type: "string" },
  },
};

export const goalReportEvidenceRefSchema: JsonSchema = {
  type: "object",
  additionalProperties: false,
  required: ["tag", "label", "href", "resource"],
  properties: {
    tag: { type: "string" },
    evidenceId: { type: "string" },
    decisionId: { type: "string" },
    label: { type: "string" },
    href: { type: "string" },
    resource: resourceRefSchema,
    revision: { type: "string" },
    nativeRevision: { type: "integer" },
    docVersion: { type: "integer" },
  },
};

export const goalReportArtifactSchema: JsonSchema = {
  type: "object",
  additionalProperties: false,
  required: ["id", "goalId", "format", "resource", "title", "companionReportIds", "evidenceRefs", "generatedByKind", "href", "createdBy", "createdAt"],
  properties: {
    id: { type: "string" },
    goalId: { type: "string" },
    format: { type: "string", enum: [...GOAL_REPORT_FORMATS] },
    resource: resourceRefSchema,
    title: { type: "string" },
    audience: { type: "string" },
    prompt: { type: "string" },
    companionReportIds: { type: "array", items: { type: "string" } },
    evidenceRefs: { type: "array", items: goalReportEvidenceRefSchema },
    generatedByKind: { type: "string", enum: [...GOAL_REPORT_GENERATOR_KINDS] },
    href: { type: "string" },
    createdBy: { type: "string" },
    createdAt: { type: "string" },
  },
};

export const decisionGoalRecordSchema: JsonSchema = {
  type: "object",
  additionalProperties: false,
  required: [
    "id", "workspaceId", "title", "state", "ownerId", "decisionIds",
    "participants", "bindings", "openFindingsCount", "activeWatchesCount", "reportsCount",
    "createdBy", "createdAt", "updatedAt", "version",
  ],
  properties: {
    id: { type: "string" },
    workspaceId: { type: "string" },
    title: { type: "string" },
    summary: { type: "string" },
    state: { type: "string", enum: [...DECISION_GOAL_STATES] },
    ownerId: { type: "string" },
    deadlineAt: { type: "string" },
    primaryDecisionId: { type: "string" },
    decisionIds: { type: "array", items: { type: "string" } },
    participants: { type: "array", items: goalParticipantSchema },
    bindings: { type: "array", items: goalBindingSchema },
    openFindingsCount: { type: "integer" },
    activeWatchesCount: { type: "integer" },
    reportsCount: { type: "integer" },
    archiveSnapshot: { type: "object" },
    archivedBy: { type: "string" },
    archivedAt: { type: "string" },
    createdBy: { type: "string" },
    createdAt: { type: "string" },
    updatedAt: { type: "string" },
    version: { type: "integer" },
  },
};

export const activeGoalSummarySchema: JsonSchema = {
  type: "object",
  additionalProperties: false,
  required: [
    "id", "title", "state", "myRole", "canCollectEvidence", "canDecide",
    "canManageGoal", "openFindingsCount", "boundResources",
  ],
  properties: {
    id: { type: "string" },
    title: { type: "string" },
    state: { type: "string", enum: [...DECISION_GOAL_STATES] },
    myRole: { type: "string", enum: [...DECISION_GOAL_ROLES] },
    canCollectEvidence: { type: "boolean" },
    canDecide: { type: "boolean" },
    canManageGoal: { type: "boolean" },
    primaryDecisionId: { type: "string" },
    deadlineAt: { type: "string" },
    openFindingsCount: { type: "integer" },
    boundResources: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["type", "id", "bindingRole"],
        properties: {
          type: { type: "string" },
          id: { type: "string" },
          bindingRole: { type: "string", enum: [...GOAL_BINDING_ROLES] },
          title: { type: "string" },
        },
      },
    },
  },
};

export const decisionIdentitySnapshotSchema: JsonSchema = {
  type: "object",
  additionalProperties: false,
  required: [
    "workspaceId", "userId", "canInitiateGoal", "initiationPolicyMode",
    "activeGoals", "hasActiveCollectorIdentity", "hasActiveDeciderIdentity", "updatedAt",
  ],
  properties: {
    workspaceId: { type: "string" },
    userId: { type: "string" },
    canInitiateGoal: { type: "boolean" },
    initiationPolicyMode: { type: "string", enum: [...GOAL_INITIATION_MODES] },
    activeGoals: { type: "array", items: activeGoalSummarySchema },
    hasActiveCollectorIdentity: { type: "boolean" },
    hasActiveDeciderIdentity: { type: "boolean" },
    updatedAt: { type: "string" },
  },
};
