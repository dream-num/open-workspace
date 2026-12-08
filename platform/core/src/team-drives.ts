import type { CapabilityDefinition, JsonSchema } from "./capability.ts";
import type { EventDefinition } from "./event.ts";

/** Team Drives keep the ids, paths and catalog kind of the projects they replace. */
export const teamDriveRoles = ["viewer", "commenter", "contributor", "contentManager", "manager"] as const;
export type TeamDriveRole = typeof teamDriveRoles[number];

export const teamDriveSettingKeys = ["allowGuests", "allowNonMembers", "allowViewerCopies", "creatorsManage"] as const;
export type TeamDriveSetting = typeof teamDriveSettingKeys[number];
export type TeamDriveSettings = Record<TeamDriveSetting, boolean>;

export const defaultTeamDriveSettings: Readonly<TeamDriveSettings> = {
  allowGuests: false,
  allowNonMembers: true,
  allowViewerCopies: true,
  creatorsManage: true,
};

export const teamDriveAudienceKinds = ["none", "members", "departments"] as const;
export type TeamDriveAudienceKind = (typeof teamDriveAudienceKinds)[number];

export const teamDriveDefaultAudienceRoles = ["viewer", "commenter", "contributor"] as const;
export type TeamDriveDefaultAudienceRole = (typeof teamDriveDefaultAudienceRoles)[number];

export const driveApproverSources = ["drive_managers", "department_heads", "designated", "org_admins"] as const;
export type DriveApproverSource = (typeof driveApproverSources)[number];

export interface DriveAccessApprovalPolicy {
  approverSource: DriveApproverSource;
  /** Number of distinct eligible approvers required before access is granted (1..20). */
  requiredApprovals: number;
  /** Explicit approver user ids when approverSource is "designated" (or additional approvers). */
  approverUserIds: string[];
  /** Optional department id whose heads/admins decide when approverSource is "department_heads" (defaults to ownerDepartmentId). */
  departmentId?: string | null;
  /** Whether members from other departments may request access through this approval policy. */
  allowCrossDepartmentRequests: boolean;
  /** Whether members from other organizations may request scoped guest access through this approval policy (also requires allowGuests & trustedDomains). */
  allowCrossOrganizationRequests: boolean;
}

export interface DrivePublishApprovalPolicy {
  enabled: boolean;
  approverSource: DriveApproverSource;
  /** Number of distinct eligible approvers required before publishing into this shared drive (1..20). */
  requiredApprovals: number;
  approverUserIds: string[];
  departmentId?: string | null;
  /** Optional classification label automatically attached to files published into this shared drive (e.g. Policy, Template, Report Format). */
  defaultLabelId?: string | null;
  /** Lock newly published files read-only so only drive managers/owners can unlock or supersede them. */
  lockOnPublish: boolean;
}

export interface TeamDriveGovernance {
  /** Optional department that owns this shared drive (used for department-head approvals & cross-department checks). */
  ownerDepartmentId?: string | null;
  /** Automatic read/member audience for this shared drive (new joiners automatically inherit!). */
  defaultAudience: TeamDriveAudienceKind;
  /** Role automatically granted to members matched by defaultAudience (viewer/commenter/contributor). */
  defaultAudienceRole: TeamDriveDefaultAudienceRole;
  /** Department ids automatically granted defaultAudienceRole when defaultAudience is "departments" (includes sub-departments). */
  defaultDepartmentIds: string[];
  accessApproval: DriveAccessApprovalPolicy;
  publishApproval: DrivePublishApprovalPolicy;
}

export type TeamDriveGovernancePatch = Partial<Omit<TeamDriveGovernance, "accessApproval" | "publishApproval">> & {
  accessApproval?: Partial<DriveAccessApprovalPolicy>;
  publishApproval?: Partial<DrivePublishApprovalPolicy>;
};

export const defaultTeamDriveGovernance: Readonly<TeamDriveGovernance> = {
  ownerDepartmentId: null,
  defaultAudience: "none",
  defaultAudienceRole: "viewer",
  defaultDepartmentIds: [],
  accessApproval: {
    approverSource: "drive_managers",
    requiredApprovals: 1,
    approverUserIds: [],
    departmentId: null,
    allowCrossDepartmentRequests: true,
    allowCrossOrganizationRequests: false,
  },
  publishApproval: {
    enabled: false,
    approverSource: "drive_managers",
    requiredApprovals: 1,
    approverUserIds: [],
    departmentId: null,
    defaultLabelId: null,
    lockOnPublish: true,
  },
};

function normalizeNullableId(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed ? trimmed : null;
}

function normalizeIdList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of value) {
    if (typeof item !== "string") continue;
    const trimmed = item.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

function normalizeRequiredApprovals(value: unknown, fallback: number): number {
  const num = typeof value === "number" && Number.isFinite(value) ? Math.trunc(value) : fallback;
  return Math.min(20, Math.max(1, num));
}

function normalizeApproverSource(value: unknown, fallback: DriveApproverSource): DriveApproverSource {
  return typeof value === "string" && (driveApproverSources as readonly string[]).includes(value)
    ? value as DriveApproverSource
    : fallback;
}

export function normalizeTeamDriveGovernance(raw?: TeamDriveGovernancePatch | null): TeamDriveGovernance {
  const source = raw && typeof raw === "object" ? raw : {};
  const accessRaw = source.accessApproval && typeof source.accessApproval === "object" ? source.accessApproval : {};
  const publishRaw = source.publishApproval && typeof source.publishApproval === "object" ? source.publishApproval : {};
  const defaultAudience = typeof source.defaultAudience === "string" && (teamDriveAudienceKinds as readonly string[]).includes(source.defaultAudience)
    ? source.defaultAudience as TeamDriveAudienceKind
    : defaultTeamDriveGovernance.defaultAudience;
  const defaultAudienceRole = typeof source.defaultAudienceRole === "string" && (teamDriveDefaultAudienceRoles as readonly string[]).includes(source.defaultAudienceRole)
    ? source.defaultAudienceRole as TeamDriveDefaultAudienceRole
    : defaultTeamDriveGovernance.defaultAudienceRole;
  return {
    ownerDepartmentId: normalizeNullableId(source.ownerDepartmentId),
    defaultAudience,
    defaultAudienceRole,
    defaultDepartmentIds: normalizeIdList(source.defaultDepartmentIds),
    accessApproval: {
      approverSource: normalizeApproverSource(accessRaw.approverSource, defaultTeamDriveGovernance.accessApproval.approverSource),
      requiredApprovals: normalizeRequiredApprovals(accessRaw.requiredApprovals, defaultTeamDriveGovernance.accessApproval.requiredApprovals),
      approverUserIds: normalizeIdList(accessRaw.approverUserIds),
      departmentId: normalizeNullableId(accessRaw.departmentId),
      allowCrossDepartmentRequests: typeof accessRaw.allowCrossDepartmentRequests === "boolean"
        ? accessRaw.allowCrossDepartmentRequests
        : defaultTeamDriveGovernance.accessApproval.allowCrossDepartmentRequests,
      allowCrossOrganizationRequests: typeof accessRaw.allowCrossOrganizationRequests === "boolean"
        ? accessRaw.allowCrossOrganizationRequests
        : defaultTeamDriveGovernance.accessApproval.allowCrossOrganizationRequests,
    },
    publishApproval: {
      enabled: typeof publishRaw.enabled === "boolean" ? publishRaw.enabled : defaultTeamDriveGovernance.publishApproval.enabled,
      approverSource: normalizeApproverSource(publishRaw.approverSource, defaultTeamDriveGovernance.publishApproval.approverSource),
      requiredApprovals: normalizeRequiredApprovals(publishRaw.requiredApprovals, defaultTeamDriveGovernance.publishApproval.requiredApprovals),
      approverUserIds: normalizeIdList(publishRaw.approverUserIds),
      departmentId: normalizeNullableId(publishRaw.departmentId),
      defaultLabelId: normalizeNullableId(publishRaw.defaultLabelId),
      lockOnPublish: typeof publishRaw.lockOnPublish === "boolean"
        ? publishRaw.lockOnPublish
        : defaultTeamDriveGovernance.publishApproval.lockOnPublish,
    },
  };
}

export const drivePublishStatuses = ["waiting", "approved", "declined", "cancelled"] as const;
export type DrivePublishStatus = (typeof drivePublishStatuses)[number];

export interface DrivePublishSubmission {
  id: string;
  workspace: string;
  requestId: string;
  sourceFileId: string;
  sourceFileName: string;
  sourceRevision: number;
  targetDriveId: string;
  targetDriveName: string;
  targetFolderId?: string | null;
  labelId?: string | null;
  supersedesFileId?: string | null;
  publishedFileId?: string | null;
  submitterId: string;
  submitterName: string;
  note?: string;
  status: DrivePublishStatus;
  requiredApprovals: number;
  approvedCount: number;
  createdAt: number;
  updatedAt: number;
  decidedAt?: number;
}

export interface TeamDriveMember {
  userId: string;
  role: TeamDriveRole;
  name?: string;
  /**
   * Set for a service account of the organization (decision 0056), which a shared drive takes as an internal member
   * with a role, whether or not the drive allows organization guests. Absent for a person.
   */
  kind?: "service";
}

export interface TeamDriveServiceAccount {
  id: string;
  name: string;
}

export interface TeamDrive {
  id: string;
  name: string;
  settings: TeamDriveSettings;
  settingsVersion: number;
  locks: Partial<Record<TeamDriveSetting, { reason: string; by: string; at: number }>>;
  /** Optional universal governance policy (audience, access approvals, controlled publishing). */
  governance?: TeamDriveGovernance;
  /** The caller's Drive role, independent of their role on any individual file. */
  role?: TeamDriveRole;
  members?: TeamDriveMember[];
  memberCount?: number;
}

export interface TeamDrivePatch {
  id: string;
  name?: string;
  settings?: Partial<TeamDriveSettings>;
  expectedVersion?: number;
}

export interface TeamDriveMemberChange {
  id: string;
  userId: string;
  role: TeamDriveRole;
}

const idSchema = { type: "string", minLength: 1 };
const nameSchema = { type: "string", minLength: 1, pattern: "\\S" };
const roleSchema = { enum: [...teamDriveRoles] };
const versionSchema = { type: "integer", minimum: 0 };
const settingProperties = Object.fromEntries(teamDriveSettingKeys.map((key) => [key, { type: "boolean" }]));
const shape = (properties: Record<string, JsonSchema>, required: string[]) =>
  ({ type: "object", properties, required, additionalProperties: false } as const);
const settingLock = shape({ reason: nameSchema, by: idSchema, at: { type: "number" } }, ["reason", "by", "at"]);
const nullableIdSchema: JsonSchema = { type: ["string", "null"] };
const idListSchema: JsonSchema = { type: "array", items: idSchema };
const requiredApprovalsSchema: JsonSchema = { type: "integer", minimum: 1, maximum: 20 };
const approverSourceSchema: JsonSchema = { enum: [...driveApproverSources] };

export const driveAccessApprovalPolicySchema = shape({
  approverSource: approverSourceSchema,
  requiredApprovals: requiredApprovalsSchema,
  approverUserIds: idListSchema,
  departmentId: nullableIdSchema,
  allowCrossDepartmentRequests: { type: "boolean" },
  allowCrossOrganizationRequests: { type: "boolean" },
}, ["approverSource", "requiredApprovals", "approverUserIds", "allowCrossDepartmentRequests", "allowCrossOrganizationRequests"]);

export const drivePublishApprovalPolicySchema = shape({
  enabled: { type: "boolean" },
  approverSource: approverSourceSchema,
  requiredApprovals: requiredApprovalsSchema,
  approverUserIds: idListSchema,
  departmentId: nullableIdSchema,
  defaultLabelId: nullableIdSchema,
  lockOnPublish: { type: "boolean" },
}, ["enabled", "approverSource", "requiredApprovals", "approverUserIds", "lockOnPublish"]);

export const teamDriveGovernanceSchema = shape({
  ownerDepartmentId: nullableIdSchema,
  defaultAudience: { enum: [...teamDriveAudienceKinds] },
  defaultAudienceRole: { enum: [...teamDriveDefaultAudienceRoles] },
  defaultDepartmentIds: idListSchema,
  accessApproval: driveAccessApprovalPolicySchema,
  publishApproval: drivePublishApprovalPolicySchema,
}, ["defaultAudience", "defaultAudienceRole", "defaultDepartmentIds", "accessApproval", "publishApproval"]);

const driveAccessApprovalPolicyPatchSchema = shape({
  approverSource: approverSourceSchema,
  requiredApprovals: requiredApprovalsSchema,
  approverUserIds: idListSchema,
  departmentId: nullableIdSchema,
  allowCrossDepartmentRequests: { type: "boolean" },
  allowCrossOrganizationRequests: { type: "boolean" },
}, []);

const drivePublishApprovalPolicyPatchSchema = shape({
  enabled: { type: "boolean" },
  approverSource: approverSourceSchema,
  requiredApprovals: requiredApprovalsSchema,
  approverUserIds: idListSchema,
  departmentId: nullableIdSchema,
  defaultLabelId: nullableIdSchema,
  lockOnPublish: { type: "boolean" },
}, []);

export const teamDriveGovernanceInputSchema = shape({
  ownerDepartmentId: nullableIdSchema,
  defaultAudience: { enum: [...teamDriveAudienceKinds] },
  defaultAudienceRole: { enum: [...teamDriveDefaultAudienceRoles] },
  defaultDepartmentIds: idListSchema,
  accessApproval: driveAccessApprovalPolicyPatchSchema,
  publishApproval: drivePublishApprovalPolicyPatchSchema,
}, []);

export const drivePublishSubmissionSchema = shape({
  id: idSchema,
  workspace: idSchema,
  requestId: idSchema,
  sourceFileId: idSchema,
  sourceFileName: { type: "string" },
  sourceRevision: { type: "number" },
  targetDriveId: idSchema,
  targetDriveName: { type: "string" },
  targetFolderId: nullableIdSchema,
  labelId: nullableIdSchema,
  supersedesFileId: nullableIdSchema,
  publishedFileId: nullableIdSchema,
  submitterId: idSchema,
  submitterName: { type: "string" },
  note: { type: "string" },
  status: { enum: [...drivePublishStatuses] },
  requiredApprovals: requiredApprovalsSchema,
  approvedCount: { type: "integer", minimum: 0 },
  createdAt: { type: "number" },
  updatedAt: { type: "number" },
  decidedAt: { type: "number" },
}, ["id", "workspace", "requestId", "sourceFileId", "sourceFileName", "sourceRevision", "targetDriveId", "targetDriveName", "submitterId", "submitterName", "status", "requiredApprovals", "approvedCount", "createdAt", "updatedAt"]);

export const teamDriveSchema = shape({
  id: idSchema,
  name: { type: "string" },
  settings: shape(settingProperties, [...teamDriveSettingKeys]),
  settingsVersion: versionSchema,
  locks: shape(Object.fromEntries(teamDriveSettingKeys.map((key) => [key, settingLock])), []),
  governance: teamDriveGovernanceSchema,
  role: roleSchema,
  memberCount: { type: "integer", minimum: 0 },
  members: { type: "array", items: shape({ userId: idSchema, role: roleSchema, name: { type: "string" }, kind: { const: "service" } }, ["userId", "role"]) },
}, ["id", "name", "settings", "settingsVersion", "locks"]);

const byId = shape({ id: idSchema }, ["id"]);
const member = shape({ id: idSchema, userId: idSchema, role: roleSchema }, ["id", "userId", "role"]);
const driveUpdate = shape({
  id: idSchema, name: nameSchema, settings: { ...shape(settingProperties, []), minProperties: 1 }, expectedVersion: versionSchema,
}, ["id"]);

/** The HTTP capability route takes the same operation ids and arguments as MCP and the CLI. */
export const teamDriveOperations = {
  create: {
    id: "drive.drive.create", acts: [{ act: "create", resource: "drive.drive", undo: "drive.drive.delete" }],
    input: shape({ name: nameSchema }, ["name"]), output: teamDriveSchema,
  },
  list: {
    id: "drive.drive.list", acts: [{ act: "reach", resource: "drive.drive" }],
    input: shape({ includeMemberCounts: { type: "boolean" } }, []), output: { type: "array", items: teamDriveSchema },
  },
  get: {
    id: "drive.drive.get", acts: [{ act: "read", resource: "drive.drive" }],
    input: byId, output: teamDriveSchema,
  },
  update: {
    id: "drive.drive.update", acts: [{ act: "manage_access", resource: "drive.drive", reaches: ["people"] }],
    input: driveUpdate, output: teamDriveSchema,
  },
  delete: {
    id: "drive.drive.delete", acts: [{ act: "trash", resource: "drive.drive", undo: "drive.file.restore" }],
    input: byId, output: byId,
  },
  addMember: {
    id: "drive.drive.member.add", acts: [{ act: "add_member", resource: "drive.drive", reaches: ["people"] }],
    input: member, output: teamDriveSchema,
  },
  updateMember: {
    id: "drive.drive.member.update", acts: [{ act: "change_role", resource: "drive.drive", reaches: ["people"] }],
    input: member, output: teamDriveSchema,
  },
  removeMember: {
    id: "drive.drive.member.remove", acts: [{ act: "remove_member", resource: "drive.drive" }],
    input: shape({ id: idSchema, userId: idSchema }, ["id", "userId"]), output: byId,
  },
  serviceAccounts: {
    id: "drive.drive.serviceaccount.list", acts: [{ act: "read", resource: "drive.drive" }],
    input: byId,
    output: shape({ accounts: { type: "array", items: shape({ id: idSchema, name: { type: "string" } }, ["id", "name"]) } }, ["accounts"]),
  },
} as const satisfies Record<string, Pick<CapabilityDefinition, "acts" | "id" | "input" | "output">>;

const event = (type: string, description: string, data: EventDefinition["data"]) =>
  ({ type, description, data, version: 1, resource: "drive.file" });

/** The event subject is the existing project root, whose id and authorization apply to the Drive. */
export const teamDriveEvents = {
  created: event("drive.drive.created", "An organization created a shared drive.", byId),
  changed: event("drive.drive.changed", "The settings, name, membership role, or trash state of a shared drive changed.",
    shape({ id: idSchema, fields: { type: "array", items: { enum: ["name", "settings", "members", "trashedAt"] }, minItems: 1, uniqueItems: true } }, ["id", "fields"])),
  memberAdded: event("drive.drive.member.added", "A person or a service account joined a shared drive, with the role they were given in it. kind is service for a service account.",
    shape({ id: idSchema, userId: idSchema, role: roleSchema, kind: { const: "service" } }, ["id", "userId", "role"])),
  memberRemoved: event("drive.drive.member.removed", "A person's or a service account's membership of a shared drive ended.",
    shape({ id: idSchema, userId: idSchema }, ["id", "userId"])),
} as const satisfies Record<string, EventDefinition>;

const governanceBase = {
  version: 1,
  module: "drive",
  execution: "inline",
  channels: ["http", "mcp", "cli", "automation"],
  openWorld: false,
} as const;

export const teamDriveGovernanceOperations = {
  get: {
    ...governanceBase,
    id: "drive.drive.governance.get",
    kind: "query",
    effect: "none",
    idempotent: true,
    requires: { scopes: ["read"] },
    acts: [{ act: "read", resource: "drive.drive", target: "id" }],
    description: "Reads a shared drive's governance policy, including its owning department, default automatic audience, cross-department and cross-organization access approval quorum, and controlled publishing settings.",
    input: byId,
    output: shape({
      id: idSchema,
      governance: teamDriveGovernanceSchema,
      settingsVersion: versionSchema,
    }, ["id", "governance", "settingsVersion"]),
  },
  update: {
    ...governanceBase,
    id: "drive.drive.governance.update",
    kind: "command",
    effect: "write",
    idempotent: true,
    requires: { scopes: ["write"] },
    acts: [{ act: "manage_access", resource: "drive.drive", target: "id", reaches: ["people"] }],
    description: "Updates a shared drive's governance policy (owning department, automatic default audience, access approval quorum, and controlled publishing settings) using optimistic concurrency on expectedVersion.",
    input: shape({
      id: idSchema,
      governance: teamDriveGovernanceInputSchema,
      expectedVersion: versionSchema,
    }, ["id", "governance", "expectedVersion"]),
    output: teamDriveSchema,
  },
} as const satisfies Record<string, CapabilityDefinition>;

export const drivePublishOperations = {
  request: {
    ...governanceBase,
    id: "drive.publish.request",
    kind: "command",
    effect: "write",
    idempotent: false,
    requires: { scopes: ["write"] },
    acts: [
      { act: "read", resource: "drive.file", target: "sourceFileId" },
      { act: "publish", resource: "drive.drive", target: "targetDriveId" },
    ],
    description: "Submits a Drive file for controlled publishing into a governed shared drive, creating a multi-approver publication request bound to the source file's current revision, optional target folder, label, and superseded file.",
    input: shape({
      sourceFileId: idSchema,
      targetDriveId: idSchema,
      targetFolderId: nullableIdSchema,
      labelId: nullableIdSchema,
      supersedesFileId: nullableIdSchema,
      note: { type: "string", maxLength: 1000 },
    }, ["sourceFileId", "targetDriveId"]),
    output: drivePublishSubmissionSchema,
  },
  list: {
    ...governanceBase,
    id: "drive.publish.list",
    kind: "query",
    effect: "none",
    idempotent: true,
    requires: { scopes: ["read"] },
    acts: [{ act: "reach", resource: "drive.drive", target: "targetDriveId" }],
    description: "Lists controlled Drive publish submissions visible to the caller, optionally filtered by target shared drive id and submission status, ordered newest first.",
    input: shape({
      targetDriveId: idSchema,
      status: { enum: [...drivePublishStatuses] },
    }, []),
    output: shape({
      submissions: { type: "array", items: drivePublishSubmissionSchema },
    }, ["submissions"]),
  },
  get: {
    ...governanceBase,
    id: "drive.publish.get",
    kind: "query",
    effect: "none",
    idempotent: true,
    requires: { scopes: ["read"] },
    acts: [{ act: "read", resource: "drive.file" }],
    description: "Reads one controlled Drive publish submission by id, including its source file revision, target shared drive, approval progress, current status, and resulting published file id.",
    input: byId,
    output: drivePublishSubmissionSchema,
  },
} as const satisfies Record<string, CapabilityDefinition>;

export const teamDriveGovernanceEvents = {
  governanceChanged: event(
    "drive.drive.governance.changed",
    "A shared drive's governance policy (default audience, access approval quorum, or controlled publishing settings) changed.",
    shape({ id: idSchema, settingsVersion: versionSchema }, ["id", "settingsVersion"]),
  ),
  publishRequested: event(
    "drive.publish.requested",
    "A file was submitted for controlled publishing into a governed shared drive and waits for its required approvers.",
    shape({
      id: idSchema,
      requestId: idSchema,
      sourceFileId: idSchema,
      targetDriveId: idSchema,
      submitterId: idSchema,
    }, ["id", "requestId", "sourceFileId", "targetDriveId", "submitterId"]),
  ),
  publishCompleted: event(
    "drive.publish.completed",
    "A controlled Drive publish submission reached its required approvals and published a file into the target shared drive.",
    shape({
      id: idSchema,
      requestId: idSchema,
      sourceFileId: idSchema,
      targetDriveId: idSchema,
      publishedFileId: idSchema,
    }, ["id", "requestId", "sourceFileId", "targetDriveId", "publishedFileId"]),
  ),
  publishDeclined: event(
    "drive.publish.declined",
    "A controlled Drive publish submission was declined or cancelled before publishing.",
    shape({
      id: idSchema,
      requestId: idSchema,
      sourceFileId: idSchema,
      targetDriveId: idSchema,
      status: { enum: ["declined", "cancelled"] },
    }, ["id", "requestId", "sourceFileId", "targetDriveId", "status"]),
  ),
} as const satisfies Record<string, EventDefinition>;
