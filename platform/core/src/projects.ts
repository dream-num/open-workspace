import type { JsonSchema } from "./capability.ts";
import { pinnedAnchorSchema, type PinnedAnchor } from "./anchors.ts";
import { resourceRefSchema, type ResourceRef } from "./resource.ts";

/*
 * Shared Project, Project access, Asynchronous Advisor, Post-Decision Watch,
 * and Flexible Goal Report contracts (ADR 0122).
 *
 * Pure TypeScript types, constants, JSON Schemas, and deterministic helpers shared across
 * page, server, worker, database, and CLI with zero Node-only or domain-module imports.
 */

export const PROJECT_RESOURCE_TYPE = "projects.project";
export const GOAL_INITIATION_POLICY_RESOURCE_TYPE = "authorization.goal_initiation_policy";

export const PROJECT_STATES = ["active", "archived", "cancelled"] as const;
export type ProjectState = (typeof PROJECT_STATES)[number];

export const PROJECT_ROLES = ["owner", "decider", "contributor", "observer"] as const;
export type ProjectRole = (typeof PROJECT_ROLES)[number];

export const COLLECTOR_GOAL_ROLES: readonly ProjectRole[] = ["owner", "decider", "contributor"];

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

export interface ProjectInitiationPolicy {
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
  responsibility?: string;
  userId: string;
  name?: string;
  email?: string;
  role: ProjectRole;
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
  retained?: boolean;
  id: string;
  projectId: string;
  resource: ResourceRef;
  bindingRole: GoalBindingRole;
  title?: string;
  communication?: PinnedAnchor;
  pinnedRevision?: string;
  pinnedNativeRevision?: number;
  addedBy: string;
  addedAt: string;
}

export interface GoalAdvisorFinding {
  id: string;
  projectId: string;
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
  projectId: string;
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
  projectId: string;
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

export interface ProjectRecord {
  canEdit?: boolean;
  canManage?: boolean;
  id: string;
  workspaceId: string;
  title: string;
  summary?: string;
  state: ProjectState;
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
  state: ProjectState;
  myRole: ProjectRole;
  canCollectEvidence: boolean;
  canDecide: boolean;
  canManageGoal: boolean;
  primaryDecisionId?: string;
  deadlineAt?: string;
  openFindingsCount: number;
  boundResources: Array<{ type: string; id: string; bindingRole: GoalBindingRole; title?: string }>;
}

export interface ProjectIdentitySnapshot {
  workspaceId: string;
  userId: string;
  canInitiateGoal: boolean;
  initiationPolicyMode: GoalInitiationMode;
  activeGoals: ActiveGoalSummary[];
  hasActiveCollectorIdentity: boolean;
  hasActiveDeciderIdentity: boolean;
  updatedAt: string;
}

export function roleCanCollectEvidence(role: ProjectRole): boolean {
  return role === "owner" || role === "decider" || role === "contributor";
}

export function roleCanManageGoal(role: ProjectRole): boolean {
  return role === "owner";
}

export function roleCanDecideGoal(role: ProjectRole): boolean {
  return role === "decider" || role === "owner";
}

export const PROJECT_CAPABILITIES = {
  policyGet: "authorization.project.policy.get",
  policySet: "authorization.project.policy.set",
  identityMe: "projects.identity.me",
  goalTransfer: "projects.project.transfer",
  goalRemove: "projects.project.remove",
  materialRead: "projects.material.read",
  goalCreate: "projects.project.create",
  goalGet: "projects.project.get",
  goalList: "projects.project.list",
  goalUpdate: "projects.project.update",
  goalParticipantsSet: "projects.project.participants.set",
  goalShareList: "projects.project.share.list",
  goalShareGrant: "projects.project.share.grant",
  goalShareRevoke: "projects.project.share.revoke",
  goalBind: "projects.project.bind",
  goalUnbind: "projects.project.unbind",
  goalApprovalStart: "projects.project.approval.start",
  goalArchive: "projects.project.archive",
  goalReopen: "projects.project.reopen",
  advisorRun: "projects.project.advisor.run",
  advisorFindingsList: "projects.project.advisor.list",
  advisorFindingUpdate: "projects.project.advisor.update",
  watchCreate: "projects.project.watch.create",
  watchList: "projects.project.watch.list",
  watchEvaluate: "projects.project.watch.evaluate",
  watchDismiss: "projects.project.watch.dismiss",
  reportGenerate: "projects.project.report.generate",
  reportList: "projects.project.report.list",
  reportForResource: "projects.project.report.resource",
} as const;

export const PROJECT_EVENTS = {
  policyUpdated: "authorization.project.policy.updated",
  goalRemoved: "projects.project.removed",
  goalCreated: "projects.project.created",
  goalUpdated: "projects.project.updated",
  goalArchived: "projects.project.archived",
  goalReopened: "projects.project.reopened",
  resourceBound: "projects.project.resource.bound",
  approvalLinked: "projects.project.approval.linked",
  advisorFindingCreated: "projects.project.advisor.finding",
  watchTriggered: "projects.project.watch.triggered",
  reportGenerated: "projects.project.report.generated",
} as const;

export const projectInitiationPolicySchema: JsonSchema = {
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
    role: { type: "string", enum: [...PROJECT_ROLES] },
    responsibility: { type: "string" },
    addedBy: { type: "string" },
    addedAt: { type: "string" },
  },
};

export const goalBindingSchema: JsonSchema = {
  type: "object",
  additionalProperties: false,
  required: ["id", "projectId", "resource", "bindingRole", "addedBy", "addedAt"],
  properties: {
    id: { type: "string" },
    projectId: { type: "string" },
    resource: resourceRefSchema,
    bindingRole: { type: "string", enum: [...GOAL_BINDING_ROLES] },
    title: { type: "string" },
    communication: pinnedAnchorSchema,
    pinnedRevision: { type: "string" },
    retained: { type: "boolean" },
    pinnedNativeRevision: { type: "integer" },
    addedBy: { type: "string" },
    addedAt: { type: "string" },
  },
};

export const goalAdvisorFindingSchema: JsonSchema = {
  type: "object",
  additionalProperties: false,
  required: ["id", "projectId", "kind", "severity", "title", "summary", "anchors", "status", "sourcePath", "createdAt", "updatedAt"],
  properties: {
    id: { type: "string" },
    projectId: { type: "string" },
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
  required: ["id", "projectId", "kind", "target", "conditionSummary", "status", "createdBy", "createdAt", "updatedAt"],
  properties: {
    id: { type: "string" },
    projectId: { type: "string" },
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
  required: ["id", "projectId", "format", "resource", "title", "companionReportIds", "evidenceRefs", "generatedByKind", "href", "createdBy", "createdAt"],
  properties: {
    id: { type: "string" },
    projectId: { type: "string" },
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

export const projectRecordSchema: JsonSchema = {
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
    state: { type: "string", enum: [...PROJECT_STATES] },
    ownerId: { type: "string" },
    deadlineAt: { type: "string" },
    canManage: { type: "boolean" },
    canEdit: { type: "boolean" },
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
    state: { type: "string", enum: [...PROJECT_STATES] },
    myRole: { type: "string", enum: [...PROJECT_ROLES] },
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

export const projectIdentitySnapshotSchema: JsonSchema = {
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
