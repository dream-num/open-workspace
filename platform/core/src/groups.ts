import type { EventDefinition } from "./event.ts";

/*
 * Groups for Business (BP25; GRP-001 to GRP-012): business roles on groups (owner, manager, member),
 * group creation policy, group settings (joining, posting, archive visibility, discoverability,
 * collaborative inbox, moderation, email distribution), discussion topics & posts, join requests,
 * transitive nested membership expansion, and admin-managed preset target audiences.
 *
 * Business roles (owner/manager) govern a group's own members, posting, joining, moderation and mail,
 * and NEVER affect IT policy (decision 0074). Groups carrying IT policy exceptions (directly or
 * transitively via a parent group) have their membership locked to IT administrators.
 */

export const groupRoles = ["owner", "manager", "member"] as const;
export type GroupRole = (typeof groupRoles)[number];

export const groupJoinPolicies = ["open", "ask", "invited_only"] as const;
export type GroupJoinPolicy = (typeof groupJoinPolicies)[number];

export const groupPostPolicies = ["owners", "managers", "members", "organization", "anyone"] as const;
export type GroupPostPolicy = (typeof groupPostPolicies)[number];

export const groupArchiveVisibilities = ["owners_only", "managers", "members", "organization"] as const;
export type GroupArchiveVisibility = (typeof groupArchiveVisibilities)[number];

export const groupModerationPolicies = ["none", "new_members", "all_messages"] as const;
export type GroupModerationPolicy = (typeof groupModerationPolicies)[number];

export const groupMemberCreationPolicies = ["admins_only", "members"] as const;
export type GroupMemberCreationPolicy = (typeof groupMemberCreationPolicies)[number];

export const groupTopicStatuses = ["open", "in_progress", "resolved", "duplicate"] as const;
export type GroupTopicStatus = (typeof groupTopicStatuses)[number];

export const groupModerationStates = ["approved", "pending", "rejected"] as const;
export type GroupModerationState = (typeof groupModerationStates)[number];

export const groupJoinRequestStates = ["pending", "approved", "rejected"] as const;
export type GroupJoinRequestState = (typeof groupJoinRequestStates)[number];

/** Authorization subject kind for admin-managed preset target audiences (`organization.audience`). */
export const TARGET_AUDIENCE_SUBJECT = "organization.audience" as const;

export const groupBusinessSettingKeys = {
  memberCreation: "organization.groups.memberCreation",
} as const;

export interface GroupSettings {
  groupId: string;
  workspace: string;
  joinPolicy: GroupJoinPolicy;
  postPolicy: GroupPostPolicy;
  archiveVisibility: GroupArchiveVisibility;
  discoverable: boolean;
  collaborativeInbox: boolean;
  moderationPolicy: GroupModerationPolicy;
  distributionEnabled: boolean;
  updatedAt: number;
  updatedBy?: string;
}

export type GroupSettingsValues = Omit<GroupSettings, "groupId" | "workspace" | "updatedAt" | "updatedBy">;

export const defaultGroupSettings: GroupSettingsValues = {
  joinPolicy: "invited_only",
  postPolicy: "members",
  archiveVisibility: "members",
  discoverable: true,
  collaborativeInbox: false,
  moderationPolicy: "none",
  distributionEnabled: true,
};

export const groupSubscriptions = ["each", "digest", "abridged", "none"] as const;
export type GroupSubscription = (typeof groupSubscriptions)[number];
export interface GroupPreference {
  subscription?: GroupSubscription;
  favorite?: boolean;
  lastVisit?: number;
  starred?: string[];
  digestSince?: number;
}

export function collaborationGroup(group: { kind?: string; policyOnly?: boolean; email?: string; includeDescendants?: boolean }) {
  return !group.policyOnly && (group.kind !== "department" || Boolean(group.includeDescendants && group.email));
}

export interface GroupDetail {
  /** Custom thumbnail on a single group's profile. Browse omits image data. */
  picture?: string;
  preference?: GroupPreference;
  joinedAt?: number;
  automatic?: boolean;
  departmentId?: string;
  id: string;
  workspace: string;
  name: string;
  email?: string;
  description?: string;
  createdAt: number;
  memberCount: number;
  membershipLocked: boolean;
  membershipLockSettings?: string[];
  settings: GroupSettingsValues;
  myRole?: GroupRole;
  isMember: boolean;
  hasPendingJoinRequest?: boolean;
  pendingJoinRequestsCount?: number;
  pendingModerationCount?: number;
}

export interface ExpandedGroupMember {
  userId: string;
  name: string;
  email?: string;
  role?: GroupRole;
  direct: boolean;
  viaGroups: { id: string; name: string }[];
}

export interface GroupTopic {
  id: string;
  workspace: string;
  groupId: string;
  subject: string;
  authorId: string;
  authorName: string;
  authorEmail?: string;
  moderationState: GroupModerationState;
  moderatedBy?: string;
  moderatedAt?: number;
  rejectionReason?: string;
  status: GroupTopicStatus;
  assigneeId?: string;
  assigneeName?: string;
  resolutionNote?: string;
  postCount: number;
  createdAt: number;
  updatedAt: number;
  lastPostAt: number;
}

export interface GroupPost {
  distribute?: boolean;
  id: string;
  workspace: string;
  groupId: string;
  topicId: string;
  authorId: string;
  authorName: string;
  authorEmail?: string;
  body: string;
  source: "web" | "email";
  moderationState: GroupModerationState;
  moderatedBy?: string;
  moderatedAt?: number;
  rejectionReason?: string;
  createdAt: number;
}

export interface GroupJoinRequest {
  id: string;
  workspace: string;
  groupId: string;
  userId: string;
  userName: string;
  userEmail?: string;
  message?: string;
  state: GroupJoinRequestState;
  reviewedBy?: string;
  reviewedAt?: number;
  createdAt: number;
}

export interface TargetAudienceDepartmentTarget {
  departmentId: string;
  includeDescendants: boolean;
}

export interface TargetAudience {
  id: string;
  workspace: string;
  name: string;
  description?: string;
  groupIds: string[];
  departmentTargets: TargetAudienceDepartmentTarget[];
  entireOrganization: boolean;
  isDefault: boolean;
  createdBy: string;
  createdAt: number;
  updatedAt: number;
}

/** A space may take membership from several independent groups alongside direct invitations. */
export interface GroupSpaceSettings {
  mode: "incremental" | "strict";
  add: boolean;
  remove: boolean;
}

export interface GroupSpaceOption {
  id: string;
  name: string;
  link?: GroupSpaceSettings;
  exclusive: boolean;
}

export interface GroupSpacePlan {
  groupId: string;
  conversation?: string;
  name?: string;
  mode: GroupSpaceSettings["mode"] | "unlink";
  add: boolean;
  remove: boolean;
}

export interface GroupSpacePreview {
  token: string;
  existing: number;
  adding: number;
  keeping: number;
  removing: { id: string; name: string }[];
  invite: boolean;
}

export const groupBusinessEvents = {
  directoryChanged: {
    type: "organization.group.directory.changed", version: 1, resource: "organization.group",
    description: "A directory update, deletion or provisioning change requires consumers to refresh transitive group membership.",
    data: { type: "object", required: ["groupId"], properties: { groupId: { type: "string" } } },
  },
  preferenceChanged: {
    type: "organization.group.preference.changed", resource: "organization.group", version: 1,
    description: "A member changed private group preferences. Preference values remain private.",
    data: { type: "object", properties: { groupId: { type: "string" } }, required: ["groupId"] },
  },
  groupCreated: {
    type: "organization.group.created",
    version: 1,
    resource: "organization.group",
    description: "A group was created by an administrator or by a member under the organization's group creation policy.",
    data: {
      type: "object",
      required: ["groupId", "name", "createdBy"],
      properties: {
        groupId: { type: "string" },
        name: { type: "string" },
        email: { type: "string" },
        createdBy: { type: "string" },
      },
    },
  },
  groupSettingsChanged: {
    type: "organization.group.settings.changed",
    version: 1,
    resource: "organization.group",
    description: "A group's profile, joining, posting, archive, moderation, collaborative inbox or distribution settings changed.",
    data: {
      type: "object",
      required: ["groupId", "fields"],
      properties: {
        groupId: { type: "string" },
        fields: { type: "array", items: { type: "string" } },
      },
    },
  },
  groupMemberChanged: {
    type: "organization.group.member.changed",
    version: 1,
    resource: "organization.group",
    description: "A person or nested group was added to, removed from, or assigned a business role in a group.",
    data: {
      type: "object",
      required: ["groupId", "action", "kind", "memberId"],
      properties: {
        groupId: { type: "string" },
        action: { enum: ["added", "removed", "role_changed"] },
        kind: { enum: ["user", "group"] },
        memberId: { type: "string" },
        role: { enum: [...groupRoles] },
      },
    },
  },
  groupTopicCreated: {
    type: "organization.group.topic.created",
    version: 1,
    resource: "organization.group",
    description: "A new discussion topic was posted to a group (approved or awaiting moderation).",
    data: {
      type: "object",
      required: ["groupId", "topicId", "subject", "moderationState"],
      properties: {
        groupId: { type: "string" },
        topicId: { type: "string" },
        subject: { type: "string" },
        moderationState: { enum: [...groupModerationStates] },
        source: { enum: ["web", "email"] },
      },
    },
  },
  groupTopicUpdated: {
    type: "organization.group.topic.updated",
    version: 1,
    resource: "organization.group",
    description: "A collaborative inbox topic's status, assignee or resolution note changed.",
    data: {
      type: "object",
      required: ["groupId", "topicId", "status"],
      properties: {
        groupId: { type: "string" },
        topicId: { type: "string" },
        status: { enum: [...groupTopicStatuses] },
        assigneeId: { type: ["string", "null"] },
      },
    },
  },
  groupPostCreated: {
    type: "organization.group.post.created",
    version: 1,
    resource: "organization.group",
    description: "A reply was posted to a group discussion topic.",
    data: {
      type: "object",
      required: ["groupId", "topicId", "postId", "moderationState"],
      properties: {
        groupId: { type: "string" },
        topicId: { type: "string" },
        postId: { type: "string" },
        moderationState: { enum: [...groupModerationStates] },
        source: { enum: ["web", "email"] },
      },
    },
  },
  groupModerationDecided: {
    type: "organization.group.moderation.decided",
    version: 1,
    resource: "organization.group",
    description: "A pending group topic or reply was approved or rejected by a moderator.",
    data: {
      type: "object",
      required: ["groupId", "targetKind", "targetId", "decision"],
      properties: {
        groupId: { type: "string" },
        targetKind: { enum: ["topic", "post"] },
        targetId: { type: "string" },
        decision: { enum: ["approve", "reject"] },
      },
    },
  },
  groupJoinRequested: {
    type: "organization.group.join.requested",
    version: 1,
    resource: "organization.group",
    description: "A member asked to join a group whose join policy requires approval.",
    data: {
      type: "object",
      required: ["groupId", "requestId", "userId"],
      properties: {
        groupId: { type: "string" },
        requestId: { type: "string" },
        userId: { type: "string" },
      },
    },
  },
  groupJoinDecided: {
    type: "organization.group.join.decided",
    version: 1,
    resource: "organization.group",
    description: "A pending group join request was approved or rejected.",
    data: {
      type: "object",
      required: ["groupId", "requestId", "userId", "decision"],
      properties: {
        groupId: { type: "string" },
        requestId: { type: "string" },
        userId: { type: "string" },
        decision: { enum: ["approve", "reject"] },
      },
    },
  },
  groupDistributed: {
    type: "organization.group.distributed",
    version: 1,
    resource: "organization.group",
    description: "A message posted or mailed to a distribution group was expanded to its transitive active members.",
    data: {
      type: "object",
      required: ["groupId", "recipientCount"],
      properties: {
        groupId: { type: "string" },
        topicId: { type: "string" },
        postId: { type: "string" },
        recipientCount: { type: "integer" },
      },
    },
  },
  audienceChanged: {
    type: "organization.audience.changed",
    version: 1,
    resource: "organization.audience",
    description: "A preset target audience was created, updated or deleted.",
    data: {
      type: "object",
      required: ["audienceId", "action"],
      properties: {
        audienceId: { type: "string" },
        name: { type: "string" },
        action: { enum: ["created", "updated", "deleted"] },
      },
    },
  },
} as const satisfies Record<string, EventDefinition>;

/** Normalizes a group slug for generating `<slug>@<domain>` email addresses. */
export function normalizeGroupSlug(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^[._-]+|[._-]+$/g, "")
    .slice(0, 64);
}
