import { randomUUID } from "node:crypto";
import { administrationLeftOut, type CapabilityDefinition, type JsonSchema } from "@open-workspace/core/capability";
import { translateSettings, type ConfigDefinition } from "@open-workspace/core/configuration";
import type { ExecutionContext } from "@open-workspace/core/context";
import { ancestorIdsOf } from "@open-workspace/core/departments";
import { WorkspaceError } from "@open-workspace/core/errors";
import {
  collaborationGroup, groupSubscriptions, type GroupPreference, type GroupSubscription, defaultGroupSettings, groupArchiveVisibilities, groupBusinessEvents, groupBusinessSettingKeys, groupJoinPolicies,
  groupJoinRequestStates, groupMemberCreationPolicies, groupModerationPolicies, groupModerationStates, groupPostPolicies,
  groupRoles, groupTopicStatuses, normalizeGroupSlug,
  type ExpandedGroupMember, type GroupDetail, type GroupJoinPolicy, type GroupJoinRequest, type GroupJoinRequestState,
  type GroupMemberCreationPolicy, type GroupModerationPolicy, type GroupModerationState, type GroupPost, type GroupPostPolicy,
  type GroupRole, type GroupSettings, type GroupSettingsValues, type GroupTopic, type GroupTopicStatus, type TargetAudience,
  type TargetAudienceDepartmentTarget,
} from "@open-workspace/core/groups";
import type { Group } from "@open-workspace/core/organization";
import type { AuditGroupChangeOperation } from "@open-workspace/core/audit-families";
import type { AdminPrivilegeService } from "@open-workspace/server-core/admin-roles";
import type { Capability } from "@open-workspace/server-core/capabilities";
import { noteAudit } from "@open-workspace/server-core/audit";
import { placesOf, type ConfigurationService } from "@open-workspace/server-core/config/service";
import { decodePngRgba } from "@open-workspace/server-core/ai-disclosure";
import type { Events } from "@open-workspace/server-core/events";
import type { OutboundMail } from "@open-workspace/server-core/outbound-mail";
import {
  assertCanModifyRoleAssignedGroup, groupTreeAdminRoleIneligibility, isOrgAdmin, transitiveAdminAssignmentsForGroup,
} from "./admin-scopes.ts";
import {
  assertNoGroupNestingDynamicCycle, findSelfJoinGroupInSubtree, isGroupReferencedByDynamicRule,
  syncDynamicGroups, transitiveGroupIdsAffectingLocks,
} from "./dynamic-groups.ts";
import { visibleDepartmentIdsFor } from "./departments.ts";
import { groupSight } from "./people.ts";
import type { OrganizationRepository } from "./repository.ts";

/*
 * Groups for Business (BP25; GRP-001 to GRP-012):
 * - Admin-owned and member-owned distribution lists governed by `organization.groups.memberCreation`
 * - Business roles (`owner`, `manager`, `member`) strictly separate from IT policy roles (decision 0074)
 * - Transitive IT policy lock enforcement (`transitiveGroupExceptions`) on every membership mutation path
 * - Discussion groups, archive visibility, posting permissions, moderation queue & collaborative inbox
 * - Nested group membership expansion with cycle detection
 * - Admin-managed preset target audiences (`organization.audience`) for Drive & Calendar sharing
 */

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

// Only the 96 px PNG thumbnail produced by the editor is stored. Never accept a URL or an SVG.
const avatarBase64Limit = 65536;
function checkGroupAvatar(value: string) {
  const bytes = Buffer.from(value, "base64");
  if (value.length <= avatarBase64Limit && bytes.toString("base64") === value && bytes.length >= 33 &&
    bytes.readUInt32BE(16) === 96 && bytes.readUInt32BE(20) === 96) {
    const decoded = decodePngRgba(bytes);
    if (decoded?.width === 96 && decoded.height === 96) return;
  }
  throw new WorkspaceError("invalid_input", "A group avatar must be a 96 × 96 PNG thumbnail.");
}

const rawGroupBusinessSettings: ConfigDefinition[] = [
  {
    key: groupBusinessSettingKeys.memberCreation,
    version: 1,
    type: "enum",
    options: [...groupMemberCreationPolicies],
    default: "members",
    scopes: ["organization"],
    effect: "live",
    label: "Who can create groups",
    description: "Controls whether ordinary organization members can create their own business groups and distribution lists (`members`), or only organization administrators (`admins_only`).",
  },
];

export const groupBusinessSettings = translateSettings(rawGroupBusinessSettings, {
  "zh-CN": {
    [groupBusinessSettingKeys.memberCreation]: {
      label: "谁可以创建群组",
      description: "控制普通组织成员是否可以创建自己的业务群组和邮件分发列表（members），还是仅限组织管理员创建（admins_only）。",
      options: { "admins_only": "仅限管理员", "members": "所有成员" },
    },
  },
});

const base = { version: 1, module: "organization", execution: "inline", openWorld: false } as const;
const query = { ...base, kind: "query", effect: "none", idempotent: true } as const;
const command = { ...base, kind: "command", effect: "write" } as const;
const adminChannels = { channels: ["http", "cli"], leftOut: administrationLeftOut, requires: { scopes: ["read"] }, administrative: true } as const;
const memberRead = { channels: ["http", "mcp", "cli", "automation"], requires: { scopes: ["read"] } } as const;
const memberWrite = { channels: ["http", "mcp", "cli", "automation"], requires: { scopes: ["write"] } } as const;

const groupSettingsValuesSchema: JsonSchema = {
  type: "object",
  additionalProperties: false,
  properties: {
    joinPolicy: { enum: [...groupJoinPolicies], description: "Who may join: open, ask (requires approval), or invited_only." },
    postPolicy: { enum: [...groupPostPolicies], description: "Who may post to the group: owners, managers, members, organization, or anyone." },
    archiveVisibility: { enum: [...groupArchiveVisibilities], description: "Who may read the group's message archive." },
    discoverable: { type: "boolean", description: "Whether the group appears in the All Groups directory for non-members." },
    collaborativeInbox: { type: "boolean", description: "Enables team shared-inbox assignment, status tracking and resolution notes." },
    moderationPolicy: { enum: [...groupModerationPolicies], description: "Message moderation rule: none, new_members, or all_messages." },
    distributionEnabled: { type: "boolean", description: "Whether messages expand and distribute to the group's email address recipients." },
  },
};

const groupDetailSchema: JsonSchema = {
  type: "object",
  required: ["id", "workspace", "name", "createdAt", "memberCount", "membershipLocked", "settings", "isMember"],
  properties: {
    id: { type: "string" }, workspace: { type: "string" }, name: { type: "string" }, email: { type: "string" },
    description: { type: "string" }, createdAt: { type: "number" }, memberCount: { type: "number" },
    picture: { type: "string", description: "Custom group thumbnail as a PNG data URL on single-group responses." },
    departmentId: { type: "string" }, automatic: { type: "boolean" }, joinedAt: { type: "number" }, preference: { type: "object" },
    membershipLocked: { type: "boolean" },
    membershipLockSettings: { type: "array", items: { type: "string" } },
    settings: groupSettingsValuesSchema,
    myRole: { enum: [...groupRoles] },
    isMember: { type: "boolean" },
    hasPendingJoinRequest: { type: "boolean" },
    pendingJoinRequestsCount: { type: "number" },
    pendingModerationCount: { type: "number" },
  },
};

const topicSchema: JsonSchema = {
  type: "object",
  required: ["id", "workspace", "groupId", "subject", "authorId", "authorName", "moderationState", "status", "postCount", "createdAt", "updatedAt", "lastPostAt"],
  properties: {
    id: { type: "string" }, workspace: { type: "string" }, groupId: { type: "string" }, subject: { type: "string" },
    authorId: { type: "string" }, authorName: { type: "string" }, authorEmail: { type: "string" },
    moderationState: { enum: [...groupModerationStates] }, moderatedBy: { type: "string" }, moderatedAt: { type: "number" }, rejectionReason: { type: "string" },
    status: { enum: [...groupTopicStatuses] }, assigneeId: { type: "string" }, assigneeName: { type: "string" }, resolutionNote: { type: "string" },
    postCount: { type: "number" }, createdAt: { type: "number" }, updatedAt: { type: "number" }, lastPostAt: { type: "number" },
  },
};

const postSchema: JsonSchema = {
  type: "object",
  required: ["id", "workspace", "groupId", "topicId", "authorId", "authorName", "body", "source", "moderationState", "createdAt"],
  properties: {
    id: { type: "string" }, workspace: { type: "string" }, groupId: { type: "string" }, topicId: { type: "string" },
    authorId: { type: "string" }, authorName: { type: "string" }, authorEmail: { type: "string" },
    body: { type: "string" }, source: { enum: ["web", "email"] }, moderationState: { enum: [...groupModerationStates] },
    moderatedBy: { type: "string" }, moderatedAt: { type: "number" }, rejectionReason: { type: "string" }, createdAt: { type: "number" },
  },
};

const joinRequestSchema: JsonSchema = {
  type: "object",
  required: ["id", "workspace", "groupId", "userId", "userName", "state", "createdAt"],
  properties: {
    id: { type: "string" }, workspace: { type: "string" }, groupId: { type: "string" }, userId: { type: "string" },
    userName: { type: "string" }, userEmail: { type: "string" }, message: { type: "string" },
    state: { enum: [...groupJoinRequestStates] }, reviewedBy: { type: "string" }, reviewedAt: { type: "number" }, createdAt: { type: "number" },
  },
};

const targetAudienceSchema: JsonSchema = {
  type: "object",
  required: ["id", "workspace", "name", "groupIds", "departmentTargets", "entireOrganization", "isDefault", "createdBy", "createdAt", "updatedAt"],
  properties: {
    id: { type: "string" }, workspace: { type: "string" }, name: { type: "string" }, description: { type: "string" },
    groupIds: { type: "array", items: { type: "string" } },
    departmentTargets: {
      type: "array",
      items: {
        type: "object", required: ["departmentId", "includeDescendants"], additionalProperties: false,
        properties: { departmentId: { type: "string" }, includeDescendants: { type: "boolean" } },
      },
    },
    entireOrganization: { type: "boolean" }, isDefault: { type: "boolean" },
    createdBy: { type: "string" }, createdAt: { type: "number" }, updatedAt: { type: "number" },
  },
};

const effectiveSettingsOf = (stored?: GroupSettings): GroupSettingsValues => stored
  ? {
      joinPolicy: stored.joinPolicy,
      postPolicy: stored.postPolicy,
      archiveVisibility: stored.archiveVisibility,
      discoverable: stored.discoverable,
      collaborativeInbox: stored.collaborativeInbox,
      moderationPolicy: stored.moderationPolicy,
      distributionEnabled: stored.distributionEnabled,
    }
  : { ...defaultGroupSettings };

/** Computes all IT policy exception keys locking `groupId`, including transitive locks from ancestor groups and referencing dynamic groups. */
export async function transitiveGroupLockSettings(
  store: OrganizationRepository,
  configuration: ConfigurationService | undefined,
  workspace: string,
  groupId: string,
): Promise<string[]> {
  if (!configuration) return [];
  const groupIds = await transitiveGroupIdsAffectingLocks(store, workspace, groupId);
  const keys = new Set<string>();
  for (const gid of groupIds) {
    for (const settingKey of await configuration.groupExceptions(workspace, gid)) keys.add(settingKey);
  }
  return [...keys].sort();
}

const MAX_NESTING_DEPTH = 32;
const MAX_GROUP_RECIPIENTS = 500;

/**
 * Expands a group's membership transitively across all nested child groups using iterative BFS with cycle and depth protection.
 * Returns only active organization members, recording direct membership and via-group paths.
 */
export async function expandGroupMembers(
  store: OrganizationRepository,
  workspace: string,
  groupId: string,
): Promise<ExpandedGroupMember[]> {
  const [allMembers, allGroups] = await Promise.all([store.members(workspace), store.groups(workspace)]);
  const activeMembers = new Map(allMembers.filter((m) => m.state === "active").map((m) => [m.userId, m]));
  const groupById = new Map(allGroups.map((g) => [g.id, g]));
  if (!groupById.has(groupId)) return [];

  const result = new Map<string, { direct: boolean; role?: GroupRole; via: Map<string, string> }>();
  const visited = new Set<string>([groupId]);
  const queue: { id: string; path: { id: string; name: string }[]; depth: number }[] = [{ id: groupId, path: [], depth: 0 }];
  for (let head = 0; head < queue.length; head++) {
    const { id: currentId, path, depth } = queue[head]!;
    const entries = await store.groupMembers(workspace, currentId);
    for (const entry of entries) {
      if (entry.kind === "user") {
        if (!activeMembers.has(entry.id)) continue;
        let bucket = result.get(entry.id);
        if (!bucket) { bucket = { direct: false, via: new Map() }; result.set(entry.id, bucket); }
        if (path.length === 0) {
          bucket.direct = true;
          bucket.role = entry.role ?? "member";
        } else {
          for (const via of path) bucket.via.set(via.id, via.name);
        }
      } else if (entry.kind === "group" && depth < MAX_NESTING_DEPTH && !visited.has(entry.id)) {
        const child = groupById.get(entry.id);
        if (!child) continue;
        visited.add(entry.id);
        queue.push({ id: entry.id, path: [...path, { id: child.id, name: child.name }], depth: depth + 1 });
      }
    }
  }

  return [...result.entries()]
    .map(([userId, info]): ExpandedGroupMember => {
      const person = activeMembers.get(userId)!;
      return {
        userId,
        name: person.name,
        ...(person.email ? { email: person.email } : {}),
        ...(info.role ? { role: info.role } : {}),
        direct: info.direct,
        viaGroups: [...info.via.entries()].map(([id, name]) => ({ id, name })).sort((a, b) => a.name.localeCompare(b.name)),
      };
    })
    .sort((a, b) => a.name.localeCompare(b.name, "en", { sensitivity: "base" }) || a.userId.localeCompare(b.userId));
}

/** Resolves all preset target audience IDs that `userId` belongs to in `workspace`. Guests belong to none. */
export async function targetAudiencesForUser(store: OrganizationRepository, workspace: string, userId: string): Promise<string[]> {
  const member = await store.member(workspace, userId);
  if (!member || member.state !== "active" || member.role === "guest") return [];
  const audiences = await store.targetAudiences(workspace);
  if (!audiences.length) return [];

  const [userGroups, memberDepts, allDepts] = await Promise.all([
    store.groupsOf(workspace, userId),
    store.memberDepartments(workspace, userId),
    store.departments(workspace),
  ]);
  const groupSet = new Set(userGroups);
  const directDeptSet = new Set<string>([
    ...(memberDepts.primaryDepartmentId ? [memberDepts.primaryDepartmentId] : []),
    ...memberDepts.secondaryDepartmentIds,
  ]);
  const deptById = new Map(allDepts.map((d) => [d.id, d]));
  const ancestorDeptSet = new Set<string>();
  for (const deptId of directDeptSet) {
    const dept = deptById.get(deptId);
    if (dept) for (const anc of ancestorIdsOf(dept.path)) ancestorDeptSet.add(anc);
  }

  const matched: string[] = [];
  for (const audience of audiences) {
    if (audience.entireOrganization) { matched.push(audience.id); continue; }
    if (audience.groupIds.some((gid) => groupSet.has(gid))) { matched.push(audience.id); continue; }
    if (audience.departmentTargets.some((target) => target.includeDescendants ? ancestorDeptSet.has(target.departmentId) : directDeptSet.has(target.departmentId))) {
      matched.push(audience.id);
    }
  }
  return matched;
}

export interface GroupsBusinessOptions {
  repository: OrganizationRepository;
  configuration?: ConfigurationService;
  events?: Events;
  mail?: OutboundMail;
  localMailboxes?: (workspace: string) => Promise<Map<string, string>> | undefined;
  adminPrivileges?: AdminPrivilegeService;
}

export function createGroupsBusiness(options: GroupsBusinessOptions) {
  const { repository, configuration, events, mail, adminPrivileges } = options;
  const sightOfGroups = groupSight(repository);

  const requireMember = (context: ExecutionContext) => {
    if (context.role === "guest") throw new WorkspaceError("forbidden", "Guests cannot access organization groups.");
  };
  const requireOrgAdmin = (context: ExecutionContext) => {
    if (!isOrgAdmin(context)) throw new WorkspaceError("forbidden", "Only the organization's administrators can do this.");
  };
  async function visibleDepartments(store: OrganizationRepository, context: ExecutionContext) {
    if (isOrgAdmin(context)) return undefined;
    const all = await store.departments(context.workspace, { includeArchived: true });
    const read = () => visibleDepartmentIdsFor(store, configuration, context, all);
    return store !== repository && repository.withTransactionReads ? repository.withTransactionReads(read) : read();
  }
  const requireGroup = async (store: OrganizationRepository, context: ExecutionContext, id: string, purpose: "collaboration" | "directory" | "admin" = "collaboration"): Promise<Group> => {
    const found = await store.group(context.workspace, id);
    if (found?.departmentId && (await visibleDepartments(store, context))?.has(found.departmentId) === false) {
      throw new WorkspaceError("not_found", "There is no such group in this organization.");
    }
    if (!found || (purpose !== "admin" && found.policyOnly) || (purpose === "collaboration" && !collaborationGroup(found))) throw new WorkspaceError("not_found", "There is no such group in this organization.");
    return found;
  };
  const named = (value: unknown, what = "A name") => {
    const text = typeof value === "string" ? value.trim() : "";
    if (!text) throw new WorkspaceError("invalid_input", `${what} is needed.`);
    return text;
  };
  const requireNotItLocked = async (store: OrganizationRepository, workspace: string, groupId: string, context: ExecutionContext) => {
    if (isOrgAdmin(context)) return;
    const locks = await transitiveGroupLockSettings(store, configuration, workspace, groupId);
    if (locks.length > 0) {
      throw new WorkspaceError("forbidden", `This group's membership is locked to IT administrators because it carries policy exceptions.`);
    }
  };
  const requireNotDepartmentGroup = (group: Group, message = "Department groups are managed automatically from the department tree and cannot be edited manually.") => {
    if (group.kind === "department") throw new WorkspaceError("forbidden", message);
  };
  const requireNotDynamicGroup = (group: Group, message = "Dynamic group membership is computed automatically from its rule and cannot be edited manually.") => {
    if (group.kind === "dynamic") throw new WorkspaceError("conflict", message);
  };
  /**
   * Shared guard for all manual group membership mutations (add, remove, join, leave, join-request approval).
   * Enforces automatic department-group & dynamic-group immutability (BP51 Step C; DEP-022; BP57 Step C),
   * transitive IT policy locks (BP51 Step B; DEP-017), and administrator role-assignment locks (BP57 Step A).
   */
  const requireMembershipMutable = async (store: OrganizationRepository, workspace: string, groupId: string, context: ExecutionContext) => {
    const found = await store.group(workspace, groupId);
    if (found) {
      requireNotDepartmentGroup(found);
      requireNotDynamicGroup(found);
    }
    await requireNotItLocked(store, workspace, groupId, context);
    await assertCanModifyRoleAssignedGroup(store, context, groupId, adminPrivileges);
  };
  const roleRank = (role: GroupRole | undefined) => role === "owner" ? 3 : role === "manager" ? 2 : role === "member" ? 1 : 0;

  async function callerGroupStanding(store: OrganizationRepository, context: ExecutionContext, groupId: string) {
    const orgAdmin = isOrgAdmin(context);
    const directRole = await store.groupMemberRole(context.workspace, groupId, context.actor.id);
    const transitive = directRole !== undefined || (await store.groupsOf(context.workspace, context.actor.id)).includes(groupId);
    const manages = orgAdmin || directRole === "owner" || directRole === "manager";
    const owns = orgAdmin || directRole === "owner";
    return { orgAdmin, directRole, isMember: transitive, manages, owns };
  }

  function canReadArchive(visibility: GroupSettingsValues["archiveVisibility"], standing: { orgAdmin: boolean; directRole?: GroupRole; isMember: boolean }): boolean {
    if (standing.orgAdmin) return true;
    switch (visibility) {
      case "organization": return true;
      case "members": return standing.isMember;
      case "managers": return standing.directRole === "owner" || standing.directRole === "manager";
      case "owners_only": return standing.directRole === "owner";
    }
  }

  function canPostToGroup(policy: GroupPostPolicy, standing: { orgAdmin: boolean; directRole?: GroupRole; isMember: boolean }): boolean {
    if (standing.orgAdmin) return true;
    switch (policy) {
      case "anyone":
      case "organization": return true;
      case "members": return standing.isMember;
      case "managers": return standing.directRole === "owner" || standing.directRole === "manager";
      case "owners": return standing.directRole === "owner";
    }
  }

  async function buildDetail(store: OrganizationRepository, context: ExecutionContext, found: Group, settingsMap?: Map<string, GroupSettings>): Promise<GroupDetail> {
    // A manager can edit the group's own image even when directory sharing is off.
    // Browse supplies a settings map and leaves image loading to the visible rows.
    const [locks, standing, storedSettings, avatars] = await Promise.all([
      transitiveGroupLockSettings(store, configuration, context.workspace, found.id),
      callerGroupStanding(store, context, found.id),
      settingsMap ? Promise.resolve(settingsMap.get(found.id)) : store.groupSettings(context.workspace, found.id),
      settingsMap ? undefined : store.groupAvatars(context.workspace, [found.id]),
    ]);
    const avatar = avatars?.get(found.id);
    const settings = effectiveSettingsOf(storedSettings);
    const pendingReq = !standing.isMember ? Boolean(await store.pendingGroupJoinRequestFor(context.workspace, found.id, context.actor.id)) : false;
    let pendingJoinRequestsCount: number | undefined;
    let pendingModerationCount: number | undefined;
    if (standing.manages) {
      const [reqs, topics] = await Promise.all([
        store.groupJoinRequests(context.workspace, found.id, "pending"),
        store.groupTopics(context.workspace, found.id),
      ]);
      pendingJoinRequestsCount = reqs.length;
      pendingModerationCount = topics.filter((t) => t.moderationState === "pending").length;
    }
    return {
      id: found.id,
      workspace: found.workspace,
      name: found.kind === "department" ? found.name.replace(/ and below$/, "") : found.name,
      ...(avatar ? { picture: "data:image/png;base64," + avatar } : {}),
      ...(found.departmentId ? { departmentId: found.departmentId } : {}),
      ...(found.email ? { email: found.email } : {}),
      ...(found.description ? { description: found.description } : {}),
      createdAt: found.createdAt,
      memberCount: found.memberCount,
      automatic: found.kind === "dynamic" || found.kind === "department",
      preference: (await store.groupPreferences(context.workspace, found.id)).get(context.actor.id) ?? {},
      ...(standing.directRole ? { joinedAt: await store.groupJoinedAt(context.workspace, found.id, context.actor.id) } : {}),
      membershipLocked: locks.length > 0,
      ...(locks.length && standing.orgAdmin ? { membershipLockSettings: locks } : {}),
      settings,
      ...(standing.directRole ? { myRole: standing.directRole } : {}),
      isMember: standing.isMember,
      ...(pendingReq ? { hasPendingJoinRequest: true } : {}),
      ...(pendingJoinRequestsCount !== undefined ? { pendingJoinRequestsCount } : {}),
      ...(pendingModerationCount !== undefined ? { pendingModerationCount } : {}),
    };
  }

  async function distributeApprovedMessage(
    store: OrganizationRepository,
    context: ExecutionContext,
    group: Group,
    settings: GroupSettingsValues,
    message: { topicId: string; postId: string; subject: string; body: string; localOnly?: boolean },
  ): Promise<string[]> {
    if (!settings.distributionEnabled || !group.email) return [];
    const [allGroups, expanded] = await Promise.all([
      store.groups(context.workspace),
      expandGroupMembers(store, context.workspace, group.id),
    ]);
    const allGroupEmails = new Set(allGroups.map((g) => g.email?.trim().toLowerCase()).filter((e): e is string => Boolean(e)));
    const preferences = await store.groupPreferences(context.workspace, group.id);
    const local = message.localOnly ? await options.localMailboxes?.(context.workspace) : undefined;
    const recipients = [...new Set(
      expanded.filter(m => (preferences.get(m.userId)?.subscription ?? "each") === "each")
        .map((m) => message.localOnly ? local?.get(m.userId) : m.email?.trim().toLowerCase())
        .filter((addr): addr is string => Boolean(addr && !allGroupEmails.has(addr))),
    )].sort().slice(0, MAX_GROUP_RECIPIENTS);
    if (!recipients.length) return [];
    // Attempt real outbound delivery when native/outbound mail is configured and ready; never fail posting if mail server is unconfigured.
    if (mail && (await mail.ready?.(context.workspace).catch(() => false))) {
      for (const to of recipients) {
        await mail.send({
          workspace: context.workspace,
          to,
          subject: `[${group.name}] ${message.subject}`,
          text: `${context.actor.name} posted to ${group.name} (${group.email}):\n\n${message.body}\n`,
        }).catch(() => undefined);
      }
    }
    await events?.publish(context, groupBusinessEvents.groupDistributed.type, {
      groupId: group.id, topicId: message.topicId, postId: message.postId, recipientCount: recipients.length,
    }, { subject: group.id });
    return recipients;
  }

  /**
   * Port helper for Mail: preflights and expands workspace distribution group addresses for `context`.
   * Enforces guest refusal, `postPolicy`, moderation hold (excluding pending groups from outbound SMTP),
   * loop stripping of workspace group emails, and `MAX_GROUP_RECIPIENTS`.
   */
  async function expandGroupAddresses(context: ExecutionContext, addresses: string[], ownsAddress?: (address: string) => Promise<boolean>) {
    if (!addresses.length) return { expanded: [] as string[], matchedGroups: [] as { id: string; name: string; email: string; recipients: string[]; moderationState: "approved" | "pending" }[] };
    const allGroups = await repository.groups(context.workspace);
    const groupByEmail = new Map<string, Group>();
    const allGroupEmails = new Set<string>();
    for (const g of allGroups) {
      const normalized = g.email?.trim().toLowerCase();
      if (normalized && !g.policyOnly) {
        groupByEmail.set(normalized, g);
        allGroupEmails.add(normalized);
      }
    }
    if (groupByEmail.size === 0) {
      return {
        expanded: [...new Set(addresses.map((raw) => raw.trim().toLowerCase()).filter(Boolean))],
        matchedGroups: [] as { id: string; name: string; email: string; recipients: string[]; moderationState: "approved" | "pending" }[],
      };
    }

    const matchedGroups: { id: string; name: string; email: string; recipients: string[]; moderationState: "approved" | "pending" }[] = [];
    const seenGroups = new Set<string>();
    const expandedSet = new Set<string>();
    const groupRecipientSet = new Set<string>();

    for (const raw of addresses) {
      const addr = raw.trim().toLowerCase();
      if (!addr) continue;
      const found = groupByEmail.get(addr);
      // An address entered in the directory is not proof that Mail owns it.
      if (!found || (ownsAddress && !await ownsAddress(addr))) {
        expandedSet.add(addr);
        continue;
      }
      if (seenGroups.has(found.id)) continue;
      seenGroups.add(found.id);

      const settings = effectiveSettingsOf(await repository.groupSettings(context.workspace, found.id));
      if (context.role === "guest" && settings.postPolicy !== "anyone") {
        throw new WorkspaceError("forbidden", `Guests are not permitted to post to ${found.name} (${found.email}).`);
      }
      const standing = await callerGroupStanding(repository, context, found.id);
      if (!canPostToGroup(settings.postPolicy, standing)) {
        throw new WorkspaceError("forbidden", `You are not permitted to post to ${found.name} (${found.email}).`);
      }
      const moderationState: "approved" | "pending" = standing.manages ? "approved"
        : settings.moderationPolicy === "all_messages" ? "pending"
        : settings.moderationPolicy === "new_members" && !(await repository.hasApprovedGroupPost(context.workspace, found.id, context.actor.id)) ? "pending"
        : "approved";

      let recipients: string[] = [];
      if (moderationState === "approved" && settings.distributionEnabled) {
        const members = await expandGroupMembers(repository, context.workspace, found.id);
        const preferences = await repository.groupPreferences(context.workspace, found.id);
        recipients = [...new Set(
          members.filter(m => (preferences.get(m.userId)?.subscription ?? "each") === "each")
            .map((m) => m.email?.trim().toLowerCase())
            .filter((e): e is string => Boolean(e && !allGroupEmails.has(e))),
        )].sort();
        for (const recipient of recipients) {
          groupRecipientSet.add(recipient);
          if (groupRecipientSet.size > MAX_GROUP_RECIPIENTS) {
            throw new WorkspaceError("invalid_input", `Group distribution exceeds the maximum of ${MAX_GROUP_RECIPIENTS} recipients.`);
          }
          expandedSet.add(recipient);
        }
      }
      matchedGroups.push({ id: found.id, name: found.name, email: found.email!, recipients, moderationState });
    }
    return { expanded: [...expandedSet], matchedGroups };
  }

  /** Port helper for Mail: archives an email sent to a group address into the group's discussion / collaborative inbox. */
  async function deliverToGroup(context: ExecutionContext, input: { groupEmail: string; subject: string; body: string; topicId?: string; externalSender?: string; sentAsGroup?: boolean }) {
    const found = await repository.groupByEmail(context.workspace, input.groupEmail);
    if (!found || found.policyOnly) return undefined;
    // Only the authenticated mail gateway may supply an external author. Its address
    // policy is independent of the policy for members posting in the web client.
    if (input.externalSender && context.actor.kind !== "system") throw new WorkspaceError("forbidden", "Invalid mail gateway.");
    const authorId = input.externalSender ? "external:" + input.externalSender : context.actor.id;
    const settings = effectiveSettingsOf(await repository.groupSettings(context.workspace, found.id));
    if (context.role === "guest" && settings.postPolicy !== "anyone") {
      throw new WorkspaceError("forbidden", `Guests are not permitted to post to ${found.name} (${found.email}).`);
    }
    const standing = await callerGroupStanding(repository, context, found.id);
    if (!input.externalSender && !input.sentAsGroup && !canPostToGroup(settings.postPolicy, standing)) {
      throw new WorkspaceError("forbidden", `You are not permitted to post to ${found.name} (${found.email}).`);
    }
    const now = Date.now();
    const moderationState: GroupModerationState = input.sentAsGroup || (!input.externalSender && standing.manages) ? "approved"
      : settings.moderationPolicy === "all_messages" ? "pending"
      : settings.moderationPolicy === "new_members" && !(await repository.hasApprovedGroupPost(context.workspace, found.id, authorId)) ? "pending"
      : "approved";
    const topicId = input.topicId ?? randomUUID();
    const postId = randomUUID();
    await repository.atomically(async (store) => {
      const existing = input.topicId ? await store.groupTopic(context.workspace, found.id, topicId) : undefined;
      if (input.topicId && (!existing || existing.groupId !== found.id || existing.moderationState !== "approved")) {
        throw new WorkspaceError("conflict", "The original discussion is unavailable.");
      }
      if (existing) {
        if (moderationState === "approved") await store.putGroupTopic({ ...existing, lastPostAt: now, updatedAt: now, status: "open" });
      } else await store.putGroupTopic({
        id: topicId, workspace: context.workspace, groupId: found.id,
        subject: input.subject.trim() || "(no subject)", authorId,
        moderationState, status: "open", createdAt: now, updatedAt: now, lastPostAt: now,
      });
      await store.putGroupPost({
        id: postId, workspace: context.workspace, groupId: found.id, topicId,
        authorId, body: input.body.trim() || "(empty message)", source: "email",
        moderationState, createdAt: now, distribute: settings.distributionEnabled && !input.sentAsGroup,
      });
      if (existing) await events?.publish(context, groupBusinessEvents.groupPostCreated.type, {
        groupId: found.id, topicId, postId, moderationState, source: "email",
      }, { subject: found.id });
      else await events?.publish(context, groupBusinessEvents.groupTopicCreated.type, {
        groupId: found.id, topicId, subject: input.subject.trim() || "(no subject)", moderationState, source: "email",
      }, { subject: found.id });
    });
    return { groupId: found.id, topicId, postId, moderationState };
  }

  const noteGroupAudit = (id: string, input: Record<string, unknown>, result: unknown, context: ExecutionContext) => {
    const out = result && typeof result === "object" ? (result as Record<string, unknown>) : {};
    const groupId = String(input.groupId ?? input.id ?? out.id ?? out.groupId ?? "");
    if (!groupId) return;
    let groupChange: AuditGroupChangeOperation | undefined;
    switch (id) {
      case "organization.group.create":
        groupChange = { groupId, ...(typeof out.name === "string" ? { groupName: out.name } : {}), ...(typeof out.kind === "string" ? { groupKind: out.kind } : {}), action: "create" };
        break;
      case "organization.group.settings.update":
        groupChange = { groupId, action: "settings_change", fields: Object.keys(input).filter((k) => k !== "id") };
        break;
      case "organization.group.member.add":
        groupChange = { groupId, action: input.kind === "group" ? "nesting_add" : "member_add", memberId: String(input.member ?? ""), memberKind: input.kind === "group" ? "group" : "user", ...(typeof input.role === "string" ? { role: input.role } : {}) };
        break;
      case "organization.group.member.remove":
        groupChange = { groupId, action: input.kind === "group" ? "nesting_remove" : "member_remove", memberId: String(input.member ?? ""), memberKind: input.kind === "group" ? "group" : "user" };
        break;
      case "organization.group.member.role.set":
        groupChange = { groupId, action: "role_change", memberId: String(input.userId ?? ""), memberKind: "user", ...(typeof input.role === "string" ? { role: input.role } : {}) };
        break;
      case "organization.group.join":
        groupChange = { groupId, action: out.status === "pending" ? "join_request" : "join", memberId: context.actor.id, memberKind: "user" };
        break;
      case "organization.group.leave":
        groupChange = { groupId, action: "leave", memberId: context.actor.id, memberKind: "user" };
        break;
      case "organization.group.joinrequest.decide":
        groupChange = { groupId, action: "join_decision", ...(typeof out.userId === "string" ? { memberId: out.userId, memberKind: "user" } : {}), ...(typeof input.decision === "string" ? { fields: [input.decision] } : {}) };
        break;
      case "organization.group.topic.create":
        groupChange = { groupId, action: "topic_create" };
        break;
      case "organization.group.post.create":
        groupChange = { groupId, action: "post_create" };
        break;
      case "organization.group.moderation.decide":
        groupChange = { groupId, action: "moderation", ...(typeof input.decision === "string" ? { fields: [input.decision] } : {}) };
        break;
      case "organization.group.topic.manage":
        groupChange = { groupId, action: "topic_manage" };
        break;
      case "organization.audience.create":
      case "organization.audience.update":
      case "organization.audience.delete":
        groupChange = { groupId, groupKind: "audience", action: "audience_change" };
        break;
      default:
        return;
    }
    noteAudit(context, {
      service: "organization",
      resource: { workspace: context.workspace, type: id.startsWith("organization.audience.") ? "organization.audience" : "organization.group", id: groupId },
      groupChange,
    });
  };
  const capability = <Input,>(definition: CapabilityDefinition, run: (input: Input, context: ExecutionContext) => unknown): Capability => ({
    definition,
    run: (async (input: Input, context: ExecutionContext) => {
      const result = await run(input, context);
      if (definition.kind === "command") {
        noteGroupAudit(definition.id, (input ?? {}) as Record<string, unknown>, result, context);
      }
      return result;
    }) as Capability["run"],
  });

  const capabilities: Capability[] = [
    capability<Record<string, never>>({
      ...query, ...memberRead, id: "organization.group.creation",
      acts: [{ act: "read", resource: "organization.group" }],
      description: "Checks the active organization’s creation policy and returns whether this member can create collaboration groups.",
      input: { type: "object", additionalProperties: false, properties: {} },
      output: { type: "object", properties: { allowed: { type: "boolean" } }, required: ["allowed"] },
    }, async (_, context) => {
      requireMember(context);
      return { allowed: isOrgAdmin(context) || await configuration?.value<GroupMemberCreationPolicy>(
        groupBusinessSettingKeys.memberCreation, placesOf(context.workspace)) !== "admins_only" };
    }),
    capability<{ id: string; subscription?: GroupSubscription; favorite?: boolean; visit?: boolean; topicId?: string; starred?: boolean }>({
      ...command, ...memberWrite, id: "organization.group.preference.update", idempotent: true,
      acts: [{ act: "read", resource: "organization.group" }],
      description: "Save the caller's subscription, favorite, latest visit or conversation star for a visible collaboration group.",
      input: { type: "object", required: ["id"], additionalProperties: false, properties: {
        id: { type: "string" }, subscription: { enum: [...groupSubscriptions] }, favorite: { type: "boolean" },
        visit: { type: "boolean" }, topicId: { type: "string" }, starred: { type: "boolean" },
      } },
      output: { type: "object", properties: {
        subscription: { enum: [...groupSubscriptions] }, favorite: { type: "boolean" }, lastVisit: { type: "number" },
        starred: { type: "array", items: { type: "string" } }, digestSince: { type: "number" },
      } },
    }, async (input, context) => {
      requireMember(context);
      const { workspace, actor } = context;
      const id = input.id;
      return repository.atomically(async store => {
        const group = await requireGroup(store, context, id);
        const standing = await callerGroupStanding(store, context, id);
        const settings = effectiveSettingsOf(await store.groupSettings(workspace, id));
        if (!collaborationGroup(group) || (!settings.discoverable && !standing.isMember && !standing.orgAdmin)) {
          throw new WorkspaceError("not_found", "There is no such group in this organization.");
        }
        const preference: GroupPreference = (await store.groupPreferences(workspace, id)).get(actor.id) ?? {};
        if (input.subscription !== undefined) {
          if (!standing.isMember || !group.email) throw new WorkspaceError("forbidden", "Only members of a mailing list can subscribe.");
          if (input.subscription !== preference.subscription) preference.digestSince = Date.now();
          preference.subscription = input.subscription;
        }
        if (input.favorite !== undefined) preference.favorite = input.favorite;
        if (input.visit) preference.lastVisit = Date.now();
        if (input.topicId && input.starred !== undefined) {
          const topic = await store.groupTopic(workspace, id, input.topicId);
          if (!topic || !canReadArchive(settings.archiveVisibility, standing) ||
              (topic.moderationState !== "approved" && !standing.manages && topic.authorId !== actor.id)) {
            throw new WorkspaceError("not_found", "There is no such conversation.");
          }
          const stars = new Set(preference.starred);
          if (input.starred) stars.add(topic.id);
          else stars.delete(topic.id);
          preference.starred = [...stars];
        }
        await store.putGroupPreference(workspace, id, actor.id, preference);
        await events?.publish(context, groupBusinessEvents.preferenceChanged.type, { groupId: id }, { subject: id });
        return preference;
      });
    }),
    // 1. Create a group (member-owned or admin-owned, honoring `organization.groups.memberCreation`)
    capability<{
      name: string; email?: string; slug?: string; description?: string; avatarPng?: string;
      initialMembers?: { id: string; role: "member" | "manager" }[];
      subscription?: GroupSubscription;
      settings?: Partial<GroupSettingsValues>;
    }>({
      ...command, ...memberWrite, id: "organization.group.create", idempotent: false,
      acts: [{ act: "create", resource: "organization.group" }],
      description: "Creates a business group or distribution list. Organization administrators can always create groups; members can create groups when organization.groups.memberCreation is set to members. Whoever creates the group becomes its owner.",
      input: {
        type: "object", required: ["name"], additionalProperties: false,
        properties: {
          name: { type: "string", minLength: 1, maxLength: 160 },
          email: { type: "string", description: "Group email address (optional; overrides slug)." },
          avatarPng: { type: "string", maxLength: avatarBase64Limit, description: "Base64 of a 96 × 96 PNG group avatar." },
          initialMembers: { type: "array", maxItems: MAX_GROUP_RECIPIENTS, items: {
            type: "object", required: ["id", "role"], additionalProperties: false,
            properties: { id: { type: "string" }, role: { enum: ["member", "manager"] } },
          } },
          subscription: { enum: [...groupSubscriptions] },
          slug: { type: "string", description: "Local-part slug used to build <slug>@<verified-domain> when email is omitted." },
          description: { type: "string", maxLength: 1000 },
          settings: groupSettingsValuesSchema,
        },
      },
      output: groupDetailSchema,
    }, async (input, context) => {
      requireMember(context);
      const orgAdmin = isOrgAdmin(context);
      if (!orgAdmin) {
        const policy = await configuration?.value<GroupMemberCreationPolicy>(groupBusinessSettingKeys.memberCreation, placesOf(context.workspace)) ?? "members";
        if (policy !== "members") {
          throw new WorkspaceError("forbidden", "Your organization restricts group creation to administrators (organization.groups.memberCreation).");
        }
      }
      if (input.avatarPng !== undefined) checkGroupAvatar(input.avatarPng);
      const name = named(input.name);
      let email = input.email?.trim().toLowerCase() || undefined;
      if (!email && input.slug?.trim()) {
        const slug = normalizeGroupSlug(input.slug);
        if (!slug) throw new WorkspaceError("invalid_input", "A group slug must contain letters or digits.");
        const verifiedDomains = (await repository.domains(context.workspace))
          .filter((d) => d.verifiedAt !== undefined)
          .sort((a, b) => (a.verifiedAt! - b.verifiedAt!) || a.domain.localeCompare(b.domain));
        const domain = verifiedDomains[0]?.domain ?? `${context.workspace}.local`;
        email = `${slug}@${domain}`;
      }
      if (email && !EMAIL.test(email)) throw new WorkspaceError("invalid_input", "A group's address has to be an email address.");
      const now = Date.now();
      const id = randomUUID();
      const mergedSettings: GroupSettings = {
        workspace: context.workspace,
        groupId: id,
        ...defaultGroupSettings,
        ...(input.settings ?? {}),
        updatedAt: now,
        updatedBy: context.actor.id,
      };
      await repository.atomically(async (store) => {
        if (email && await store.groupByEmail(context.workspace, email)) {
          throw new WorkspaceError("conflict", `Another group already uses the address ${email}.`);
        }
        await store.putGroup({
          id, workspace: context.workspace, name, createdAt: now,
          ...(email ? { email } : {}),
          ...(input.description?.trim() ? { description: input.description.trim() } : {}),
        });
        if (input.avatarPng) await store.setGroupAvatar(context.workspace, id, input.avatarPng);
        await store.putGroupSettings(mergedSettings);
        for (const member of input.initialMembers ?? []) {
          if (member.id === context.actor.id) continue;
          const person = await store.member(context.workspace, member.id);
          if (!person || person.state !== "active" || person.role === "guest") {
            throw new WorkspaceError("invalid_input", "Select active organization members.");
          }
          await store.addGroupMember(context.workspace, id, "user", member.id, member.role);
          if (input.subscription && input.subscription !== "each") {
            await store.putGroupPreference(context.workspace, id, member.id, { subscription: input.subscription, digestSince: now });
          }
        }
        // Creator becomes the group's business owner if they are an active member of this organization.
        if (context.actor.kind === "person" && await store.member(context.workspace, context.actor.id)) {
          await store.addGroupMember(context.workspace, id, "user", context.actor.id, "owner");
        }
        await syncDynamicGroups(store, context.workspace, now);
        await events?.publish(context, groupBusinessEvents.groupCreated.type, {
          groupId: id, name, ...(email ? { email } : {}), createdBy: context.actor.id,
        }, { subject: id });
      });
      const created = await requireGroup(repository, context, id);
      return buildDetail(repository, context, created);
    }),

    // 2. Browse All Groups / My Groups / Managed Groups directory
    capability<{ query?: string; filter?: "all" | "my_groups" | "managed" }>({
      ...query, ...memberRead, id: "organization.group.browse",
      acts: [{ act: "read", resource: "organization.group" }],
      description: "Lists groups the caller can discover or belongs to (All Groups directory), with business roles, join/posting/archive/inbox settings and IT lock status. Guests are refused.",
      input: {
        type: "object", additionalProperties: false,
        properties: {
          query: { type: "string", description: "Optional search text matching group name, email or description." },
          filter: { enum: ["all", "my_groups", "managed"], description: "Filter to all discoverable groups, groups the caller belongs to, or groups the caller owns/manages." },
        },
      },
      output: { type: "array", items: groupDetailSchema },
    }, async ({ query: q, filter = "all" }, context) => {
      requireMember(context);
      const [allGroups, settingsMap] = await Promise.all([
        repository.groups(context.workspace),
        repository.allGroupSettings(context.workspace),
      ]);
      const orgAdmin = isOrgAdmin(context);
      const needle = (q ?? "").trim().toLowerCase();
      const visible = await visibleDepartments(repository, context);
      const detailed = await Promise.all(allGroups.filter(group => collaborationGroup(group)
        && (!group.departmentId || !visible || visible.has(group.departmentId))).map((entry) => buildDetail(repository, context, entry, settingsMap)));
      return detailed.filter((entry) => {
        if (!orgAdmin && !entry.isMember && !entry.settings.discoverable) return false;
        if (filter === "my_groups" && !entry.isMember) return false;
        if (filter === "managed" && !orgAdmin && entry.myRole !== "owner" && entry.myRole !== "manager") return false;
        if (needle) {
          const hay = `${entry.name} ${entry.email ?? ""} ${entry.description ?? ""}`.toLowerCase();
          if (!hay.includes(needle)) return false;
        }
        return true;
      });
    }),

    // 3. Get single group details
    capability<{ id: string }>({
      ...query, ...memberRead, id: "organization.group.get",
      acts: [{ act: "read", resource: "organization.group" }],
      description: "Reads one group's profile, settings, IT lock state, caller role and pending moderation or join-request counts.",
      input: { type: "object", required: ["id"], additionalProperties: false, properties: { id: { type: "string" } } },
      output: groupDetailSchema,
    }, async ({ id }, context) => {
      requireMember(context);
      const found = await requireGroup(repository, context, id);
      if (!collaborationGroup(found)) throw new WorkspaceError("not_found", "There is no such group in this organization.");
      const detail = await buildDetail(repository, context, found);
      if (!isOrgAdmin(context) && !detail.isMember && !detail.settings.discoverable) {
        throw new WorkspaceError("not_found", "There is no such group in this organization.");
      }
      return detail;
    }),

    // 4. Update group profile & business settings (owner, manager, or org admin; IT-locked still allows non-membership edits except joinPolicy="open")
    capability<{
      id: string; name?: string; email?: string | null; description?: string | null;
      avatarPng?: string | null;
      settings?: Partial<GroupSettingsValues>;
    }>({
      ...command, ...memberWrite, id: "organization.group.settings.update", idempotent: true,
      acts: [{ act: "edit", resource: "organization.group" }],
      description: "Updates a group's name, email, description, avatar or business settings (joining, posting, archive visibility, discoverability, collaborative inbox, moderation and email distribution). Allowed for group owners, managers and organization administrators. On IT-locked groups, non-administrators cannot open self-joining.",
      input: {
        type: "object", required: ["id"], additionalProperties: false,
        properties: {
          id: { type: "string" },
          name: { type: "string", minLength: 1, maxLength: 160 },
          email: { type: ["string", "null"] },
          description: { type: ["string", "null"] },
          avatarPng: { type: ["string", "null"], maxLength: avatarBase64Limit, description: "Base64 of a 96 × 96 PNG. Clear with null to show visible member portraits." },
          settings: groupSettingsValuesSchema,
        },
      },
      output: groupDetailSchema,
    }, async (input, context) => {
      requireMember(context);
      const found = await requireGroup(repository, context, input.id, "directory");
      const standing = await callerGroupStanding(repository, context, found.id);
      if (!standing.manages) throw new WorkspaceError("forbidden", "Only the group's owners, managers or organization administrators can change its settings.");
      if (found.kind === "department") {
        if (input.email !== undefined && (!isOrgAdmin(context) || !found.includeDescendants)) {
          throw new WorkspaceError("forbidden", "Only administrators can enable email on the department-wide group.");
        }
        if (input.name !== undefined && named(input.name) !== found.name) {
          throw new WorkspaceError("forbidden", "Department groups are managed automatically from the department tree and cannot be renamed manually.");
        }
        if (input.settings?.joinPolicy !== undefined && input.settings.joinPolicy !== "invited_only") {
          throw new WorkspaceError("forbidden", "Department groups are managed automatically from the department tree and cannot be opened for manual joining.");
        }
      }
      if (found.kind === "dynamic" && input.settings?.joinPolicy !== undefined && input.settings.joinPolicy !== "invited_only") {
        throw new WorkspaceError("conflict", "Dynamic group membership is computed automatically from its rule and cannot be opened for manual joining.");
      }
      const locks = await transitiveGroupLockSettings(repository, configuration, context.workspace, found.id);
      if (!standing.orgAdmin && locks.length > 0 && input.settings?.joinPolicy === "open") {
        throw new WorkspaceError("forbidden", `Cannot set open self-joining while this group's membership is locked by IT policy exceptions.`);
      }
      if (input.settings?.joinPolicy !== undefined && input.settings.joinPolicy !== "invited_only") {
        const roleLocks = await transitiveAdminAssignmentsForGroup(repository, context.workspace, found.id);
        if (roleLocks.length > 0) {
          throw new WorkspaceError("forbidden", "Cannot enable self-joining or join requests on a group holding administrator role assignments.");
        }
        if (await isGroupReferencedByDynamicRule(repository, context.workspace, found.id)) {
          throw new WorkspaceError("conflict", "Cannot enable self-joining or join requests on a group referenced by a dynamic group's memberOf rule.");
        }
      }
      if (typeof input.avatarPng === "string") checkGroupAvatar(input.avatarPng);
      const nextEmail = input.email === undefined ? found.email : (input.email === null || !input.email.trim() ? undefined : input.email.trim().toLowerCase());
      if (nextEmail && !EMAIL.test(nextEmail)) throw new WorkspaceError("invalid_input", "A group's address has to be an email address.");
      const nextName = input.name === undefined ? found.name : named(input.name);
      const nextDescription = input.description === undefined ? found.description : (input.description?.trim() || undefined);
      const now = Date.now();
      const fields: string[] = [];
      await repository.atomically(async (store) => {
        if (nextEmail && nextEmail !== found.email?.toLowerCase()) {
          const conflict = await store.groupByEmail(context.workspace, nextEmail);
          if (conflict && conflict.id !== found.id) throw new WorkspaceError("conflict", `Another group already uses the address ${nextEmail}.`);
        }
        if (nextName !== found.name) fields.push("name");
        if (nextEmail !== found.email) fields.push("email");
        if (nextDescription !== found.description) fields.push("description");
        await store.putGroup({
          id: found.id, workspace: context.workspace, name: nextName, createdAt: found.createdAt,
          ...(nextEmail ? { email: nextEmail } : {}), ...(nextDescription ? { description: nextDescription } : {}),
          ...(found.kind ? { kind: found.kind } : {}),
          ...(found.departmentId !== undefined ? { departmentId: found.departmentId } : {}),
          ...(found.includeDescendants !== undefined ? { includeDescendants: found.includeDescendants } : {}),
        });
        if (input.avatarPng !== undefined) {
          await store.setGroupAvatar(context.workspace, found.id, input.avatarPng);
          fields.push("avatar");
        }
        if (input.settings) {
          if (input.settings.joinPolicy !== undefined && input.settings.joinPolicy !== "invited_only") {
            const liveRoleLocks = await transitiveAdminAssignmentsForGroup(store, context.workspace, found.id);
            if (liveRoleLocks.length > 0) {
              throw new WorkspaceError("forbidden", "Cannot enable self-joining or join requests on a group holding administrator role assignments.");
            }
            if (await isGroupReferencedByDynamicRule(store, context.workspace, found.id)) {
              throw new WorkspaceError("conflict", "Cannot enable self-joining or join requests on a group referenced by a dynamic group's memberOf rule.");
            }
          }
          const current = effectiveSettingsOf(await store.groupSettings(context.workspace, found.id));
          const updated: GroupSettings = {
            workspace: context.workspace, groupId: found.id,
            ...current, ...input.settings, updatedAt: now, updatedBy: context.actor.id,
          };
          for (const key of Object.keys(input.settings) as (keyof GroupSettingsValues)[]) {
            if (current[key] !== updated[key]) fields.push(key);
          }
          await store.putGroupSettings(updated);
        }
        if (fields.length) {
          await events?.publish(context, groupBusinessEvents.groupSettingsChanged.type, { groupId: found.id, fields }, { subject: found.id });
        }
      });
      return buildDetail(repository, context, await requireGroup(repository, context, found.id, "directory"));
    }),

    // 5. Business-role member add (honors IT lock & cycle detection)
    capability<{ id: string; kind: "user" | "group"; member: string; role?: GroupRole }>({
      ...command, ...memberWrite, id: "organization.group.member.add", idempotent: true,
      acts: [{ act: "add_member", resource: "organization.group", reaches: ["people"] }],
      description: "Adds a member or nested child group to a group. Allowed for group owners, managers and organization administrators unless membership is locked by an IT policy exception. Rejects nested group cycles.",
      input: {
        type: "object", required: ["id", "kind", "member"], additionalProperties: false,
        properties: {
          id: { type: "string" },
          kind: { enum: ["user", "group"] },
          member: { type: "string" },
          role: { enum: [...groupRoles], description: "Business role for user members (owner, manager, member). Defaults to member." },
        },
      },
      output: {
        type: "array",
        items: {
          type: "object", required: ["kind", "id", "name"],
          properties: { kind: { enum: ["user", "group"] }, id: { type: "string" }, name: { type: "string" }, email: { type: "string" }, role: { enum: [...groupRoles] } },
        },
      },
    }, async ({ id, kind, member, role }, context) => {
      requireMember(context);
      return repository.atomically(async (store) => {
        const found = await requireGroup(store, context, id, "directory");
        requireNotDepartmentGroup(found);
        requireNotDynamicGroup(found);
        const standing = await callerGroupStanding(store, context, id);
        if (!standing.manages) throw new WorkspaceError("forbidden", "Only the group's owners, managers or organization administrators can add members.");
        if (kind === "user" && role === "owner" && !standing.owns) {
          throw new WorkspaceError("forbidden", "Only a group owner or organization administrator can add another owner.");
        }
        await requireMembershipMutable(store, context.workspace, id, context);
        if (kind === "user") {
          const targetMember = await store.member(context.workspace, member);
          if (!targetMember) throw new WorkspaceError("not_found", "That person is not a member of this organization.");
          const existingRole = await store.groupMemberRole(context.workspace, id, member);
          if (existingRole !== undefined) {
            if (role === undefined || role === existingRole) return store.groupMembers(context.workspace, id);
            throw new WorkspaceError("forbidden", "This person is already a member of this group. Use organization.group.member.role.set to change their role.");
          }
        } else {
          await requireGroup(store, context, member, "directory");
          if (!standing.orgAdmin) {
            const childStanding = await callerGroupStanding(store, context, member);
            if (!childStanding.manages) {
              throw new WorkspaceError("forbidden", "You must also own or manage the child group to nest it into another group.");
            }
          }
          if (member === id || (await store.groupsHolding(context.workspace, id)).includes(member)) {
            throw new WorkspaceError("conflict", "A group cannot hold a group that holds it.");
          }
          await assertNoGroupNestingDynamicCycle(store, context.workspace, id, member);
          if (await isGroupReferencedByDynamicRule(store, context.workspace, id)) {
            const openGroup = await findSelfJoinGroupInSubtree(store, context.workspace, member);
            if (openGroup) {
              throw new WorkspaceError("conflict", `Cannot nest group "${openGroup.name}" (joinPolicy: ${openGroup.joinPolicy}) inside a group referenced by a dynamic group's memberOf rule.`);
            }
          }
          const roleLocked = await transitiveAdminAssignmentsForGroup(store, context.workspace, id);
          if (roleLocked.length > 0) {
            const ineligible = await groupTreeAdminRoleIneligibility(store, context.workspace, member);
            if (ineligible === "automatic_group") {
              throw new WorkspaceError("conflict", "Cannot nest an automatic or non-standard group (such as a department or dynamic group) inside a group holding administrator role assignments.");
            }
            if (ineligible === "self_join") {
              throw new WorkspaceError("conflict", "Cannot nest a group that allows self-joining or join requests inside a group holding administrator role assignments.");
            }
          }
        }
        await store.addGroupMember(context.workspace, id, kind, member, kind === "user" ? (role ?? "member") : undefined);
        await syncDynamicGroups(store, context.workspace);
        await events?.publish(context, groupBusinessEvents.groupMemberChanged.type, {
          groupId: id, action: "added", kind, memberId: member, ...(kind === "user" ? { role: role ?? "member" } : {}),
        }, { subject: id });
        return store.groupMembers(context.workspace, id);
      }).then((members) => {
        adminPrivileges?.invalidate(context.workspace);
        return members;
      });
    }),

    // 6. Business-role member remove (honors IT lock & owner protection)
    capability<{ id: string; kind: "user" | "group"; member: string }>({
      ...command, ...memberWrite, id: "organization.group.member.remove", idempotent: true,
      acts: [{ act: "remove_member", resource: "organization.group" }],
      description: "Removes a person or nested group from a group. Allowed for group owners, managers (except removing owners) and organization administrators unless membership is locked by an IT policy exception.",
      input: {
        type: "object", required: ["id", "kind", "member"], additionalProperties: false,
        properties: { id: { type: "string" }, kind: { enum: ["user", "group"] }, member: { type: "string" } },
      },
      output: {
        type: "array",
        items: {
          type: "object", required: ["kind", "id", "name"],
          properties: { kind: { enum: ["user", "group"] }, id: { type: "string" }, name: { type: "string" }, email: { type: "string" }, role: { enum: [...groupRoles] } },
        },
      },
    }, async ({ id, kind, member }, context) => {
      requireMember(context);
      return repository.atomically(async (store) => {
        const found = await requireGroup(store, context, id, "directory");
        requireNotDepartmentGroup(found);
        requireNotDynamicGroup(found);
        const standing = await callerGroupStanding(store, context, id);
        const selfLeave = kind === "user" && member === context.actor.id;
        if (!standing.manages && !selfLeave) {
          throw new WorkspaceError("forbidden", "Only the group's owners, managers or organization administrators can remove members.");
        }
        if (selfLeave && !standing.manages && !standing.orgAdmin && await isGroupReferencedByDynamicRule(store, context.workspace, id)) {
          throw new WorkspaceError("forbidden", "Cannot self-leave a group referenced by a dynamic group rule.");
        }
        await requireMembershipMutable(store, context.workspace, id, context);
        if (kind === "user") {
          const targetRole = await store.groupMemberRole(context.workspace, id, member);
          if (targetRole === "owner" && !standing.owns) {
            throw new WorkspaceError("forbidden", "Only a group owner or organization administrator can remove a group owner.");
          }
          if (!standing.orgAdmin && targetRole === "owner") {
            const owners = (await store.groupMembers(context.workspace, id)).filter((m) => m.kind === "user" && m.role === "owner");
            if (owners.length <= 1) throw new WorkspaceError("conflict", "A member-managed group must keep at least one owner.");
          }
        }
        await store.removeGroupMember(context.workspace, id, kind, member);
        await syncDynamicGroups(store, context.workspace);
        await events?.publish(context, groupBusinessEvents.groupMemberChanged.type, {
          groupId: id, action: "removed", kind, memberId: member,
        }, { subject: id });
        return store.groupMembers(context.workspace, id);
      }).then((members) => {
        adminPrivileges?.invalidate(context.workspace);
        return members;
      });
    }),

    // 7. Set group member business role (owner / manager / member)
    capability<{ id: string; userId: string; role: GroupRole }>({
      ...command, ...memberWrite, id: "organization.group.member.role.set", idempotent: true,
      acts: [{ act: "change_role", resource: "organization.group" }],
      description: "Sets a direct user member's business role in a group (owner, manager or member). Requires group owner or organization administrator. Business roles never grant IT policy authority.",
      input: {
        type: "object", required: ["id", "userId", "role"], additionalProperties: false,
        properties: { id: { type: "string" }, userId: { type: "string" }, role: { enum: [...groupRoles] } },
      },
      output: { type: "object", required: ["id", "userId", "role"], properties: { id: { type: "string" }, userId: { type: "string" }, role: { enum: [...groupRoles] } } },
    }, async ({ id, userId, role }, context) => {
      requireMember(context);
      return repository.atomically(async (store) => {
        const found = await requireGroup(store, context, id, "directory");
        requireNotDepartmentGroup(found);
        requireNotDynamicGroup(found);
        const standing = await callerGroupStanding(store, context, id);
        if (!standing.owns) throw new WorkspaceError("forbidden", "Only a group owner or organization administrator can change group roles.");
        const currentRole = await store.groupMemberRole(context.workspace, id, userId);
        if (!currentRole) throw new WorkspaceError("not_found", "That person is not a direct member of this group.");
        if (!standing.orgAdmin && currentRole === "owner" && role !== "owner") {
          const owners = (await store.groupMembers(context.workspace, id)).filter((m) => m.kind === "user" && m.role === "owner");
          if (owners.length <= 1) throw new WorkspaceError("conflict", "A member-managed group must keep at least one owner.");
        }
        await store.setGroupMemberRole(context.workspace, id, userId, role);
        await events?.publish(context, groupBusinessEvents.groupMemberChanged.type, {
          groupId: id, action: "role_changed", kind: "user", memberId: userId, role,
        }, { subject: id });
        return { id, userId, role };
      });
    }),

    // 8. Expand nested group membership transitively
    capability<{ id: string }>({
      ...query, ...memberRead, id: "organization.group.members.expanded",
      acts: [{ act: "read", resource: "organization.group" }],
      description: "Expands a group's membership transitively across all nested child groups, returning deduplicated active members with direct vs. nested source paths.",
      input: { type: "object", required: ["id"], additionalProperties: false, properties: { id: { type: "string" } } },
      output: {
        type: "object", required: ["groupId", "directCount", "effectiveCount", "members"],
        properties: {
          groupId: { type: "string" }, directCount: { type: "number" }, effectiveCount: { type: "number" },
          members: {
            type: "array",
            items: {
              type: "object", required: ["userId", "name", "direct", "viaGroups"],
              properties: {
                userId: { type: "string" }, name: { type: "string" }, email: { type: "string" },
                role: { enum: [...groupRoles] }, direct: { type: "boolean" },
                viaGroups: { type: "array", items: { type: "object", required: ["id", "name"], properties: { id: { type: "string" }, name: { type: "string" } } } },
              },
            },
          },
        },
      },
    }, async ({ id }, context) => {
      requireMember(context);
      const found = await requireGroup(repository, context, id, isOrgAdmin(context) ? "admin" : "directory");
      const standing = await callerGroupStanding(repository, context, id);
      if (!standing.manages && !await (await sightOfGroups(context)).members(id)) {
        throw new WorkspaceError("forbidden", "This organization shows a group's members only to the people in it and to administrators.");
      }
      const members = await expandGroupMembers(repository, context.workspace, id);
      return { groupId: found.id, directCount: found.memberCount, effectiveCount: members.length, members };
    }),

    // 9. Self-join or request to join a group
    capability<{ id: string; message?: string }>({
      ...command, ...memberWrite, id: "organization.group.join", idempotent: true,
      acts: [{ act: "join", resource: "organization.group" }],
      description: "Joins an open group directly or submits a join request for an approval-required group. Refused on invited-only groups and on IT-locked groups.",
      input: {
        type: "object", required: ["id"], additionalProperties: false,
        properties: { id: { type: "string" }, message: { type: "string", maxLength: 500 } },
      },
      output: {
        type: "object", required: ["joined", "status"],
        properties: { joined: { type: "boolean" }, status: { enum: ["joined", "already_member", "pending"] }, request: joinRequestSchema },
      },
    }, async ({ id, message }, context) => {
      requireMember(context);
      const found = await requireGroup(repository, context, id, "directory");
      requireNotDepartmentGroup(found);
      requireNotDynamicGroup(found);
      const standing = await callerGroupStanding(repository, context, id);
      if (standing.directRole) return { joined: true, status: "already_member" as const };
      if ((await transitiveAdminAssignmentsForGroup(repository, context.workspace, id)).length > 0) {
        throw new WorkspaceError("forbidden", "Self-joining and join requests are disabled for groups holding administrator role assignments.");
      }
      // IT-locked / immutable groups never allow self-join or join requests (even if an org admin somehow left joinPolicy open).
      await requireMembershipMutable(repository, context.workspace, id, context);
      const settings = effectiveSettingsOf(await repository.groupSettings(context.workspace, id));
      if (settings.joinPolicy === "invited_only") {
        throw new WorkspaceError("forbidden", "This group is invite-only; ask a group owner or manager to add you.");
      }
      if (settings.joinPolicy === "open") {
        await repository.atomically(async (store) => {
          if ((await transitiveAdminAssignmentsForGroup(store, context.workspace, id)).length > 0) {
            throw new WorkspaceError("forbidden", "Self-joining and join requests are disabled for groups holding administrator role assignments.");
          }
          await requireMembershipMutable(store, context.workspace, id, context);
          if (!(await store.groupMemberRole(context.workspace, id, context.actor.id))) {
            await store.addGroupMember(context.workspace, id, "user", context.actor.id, "member");
            await syncDynamicGroups(store, context.workspace);
            await events?.publish(context, groupBusinessEvents.groupMemberChanged.type, {
              groupId: id, action: "added", kind: "user", memberId: context.actor.id, role: "member",
            }, { subject: id });
          }
        });
        return { joined: true, status: "joined" as const };
      }
      const existing = await repository.pendingGroupJoinRequestFor(context.workspace, id, context.actor.id);
      if (existing) return { joined: false, status: "pending" as const, request: existing };
      const reqId = randomUUID();
      const now = Date.now();
      await repository.atomically(async (store) => {
        await store.putGroupJoinRequest({
          id: reqId, workspace: context.workspace, groupId: id, userId: context.actor.id,
          ...(message?.trim() ? { message: message.trim() } : {}), state: "pending", createdAt: now,
        });
        await events?.publish(context, groupBusinessEvents.groupJoinRequested.type, {
          groupId: id, requestId: reqId, userId: context.actor.id,
        }, { subject: id });
      });
      const saved = await repository.groupJoinRequest(context.workspace, id, reqId);
      return { joined: false, status: "pending" as const, ...(saved ? { request: saved } : {}) };
    }),

    // 10. Leave a group
    capability<{ id: string }>({
      ...command, ...memberWrite, id: "organization.group.leave", idempotent: true,
      acts: [{ act: "leave", resource: "organization.group" }],
      description: "Leaves a group the caller directly belongs to. Refused on IT-locked groups for non-administrators.",
      input: { type: "object", required: ["id"], additionalProperties: false, properties: { id: { type: "string" } } },
      output: { type: "object", required: ["left"], properties: { left: { type: "boolean" } } },
    }, async ({ id }, context) => {
      requireMember(context);
      await repository.atomically(async (store) => {
        await requireGroup(store, context, id, "directory");
        await requireMembershipMutable(store, context.workspace, id, context);
        if (!isOrgAdmin(context) && await isGroupReferencedByDynamicRule(store, context.workspace, id)) {
          throw new WorkspaceError("forbidden", "Cannot self-leave a group referenced by a dynamic group rule.");
        }
        const myRole = await store.groupMemberRole(context.workspace, id, context.actor.id);
        if (!isOrgAdmin(context) && myRole === "owner") {
          const owners = (await store.groupMembers(context.workspace, id)).filter((m) => m.kind === "user" && m.role === "owner");
          if (owners.length <= 1) throw new WorkspaceError("conflict", "A member-managed group must keep at least one owner.");
        }
        await store.removeGroupMember(context.workspace, id, "user", context.actor.id);
        await syncDynamicGroups(store, context.workspace);
        await events?.publish(context, groupBusinessEvents.groupMemberChanged.type, {
          groupId: id, action: "removed", kind: "user", memberId: context.actor.id,
        }, { subject: id });
      });
      return { left: true };
    }),

    // 11. List join requests
    capability<{ id: string; state?: GroupJoinRequestState }>({
      ...query, ...memberRead, id: "organization.group.joinrequest.list",
      acts: [{ act: "read", resource: "organization.group" }],
      description: "Lists membership join requests for a group. Allowed for group owners, managers and organization administrators.",
      input: {
        type: "object", required: ["id"], additionalProperties: false,
        properties: { id: { type: "string" }, state: { enum: [...groupJoinRequestStates] } },
      },
      output: { type: "array", items: joinRequestSchema },
    }, async ({ id, state }, context) => {
      requireMember(context);
      await requireGroup(repository, context, id);
      const standing = await callerGroupStanding(repository, context, id);
      if (!standing.manages) throw new WorkspaceError("forbidden", "Only the group's owners, managers or organization administrators can review join requests.");
      return repository.groupJoinRequests(context.workspace, id, state);
    }),

    // 12. Decide join request (IT-lock enforced on approval!)
    capability<{ groupId: string; requestId: string; decision: "approve" | "reject" }>({
      ...command, ...memberWrite, id: "organization.group.joinrequest.decide", idempotent: true,
      acts: [{ act: "add_member", resource: "organization.group" }],
      description: "Approves or rejects a pending join request. Approving adds the requester as a group member and is refused for non-administrators when the group is IT-locked.",
      input: {
        type: "object", required: ["groupId", "requestId", "decision"], additionalProperties: false,
        properties: { groupId: { type: "string" }, requestId: { type: "string" }, decision: { enum: ["approve", "reject"] } },
      },
      output: joinRequestSchema,
    }, async ({ groupId, requestId, decision }, context) => {
      requireMember(context);
      const now = Date.now();
      await repository.atomically(async (store) => {
        const found = await requireGroup(store, context, groupId);
        requireNotDepartmentGroup(found);
        requireNotDynamicGroup(found);
        const standing = await callerGroupStanding(store, context, groupId);
        if (!standing.manages) throw new WorkspaceError("forbidden", "Only the group's owners, managers or organization administrators can decide join requests.");
        if (decision === "approve") {
          if ((await transitiveAdminAssignmentsForGroup(store, context.workspace, groupId)).length > 0) {
            throw new WorkspaceError("forbidden", "Join requests cannot be approved for groups holding administrator role assignments.");
          }
          await requireMembershipMutable(store, context.workspace, groupId, context);
        }
        const req = await store.groupJoinRequest(context.workspace, groupId, requestId);
        if (!req) throw new WorkspaceError("not_found", "There is no such join request.");
        if (req.state !== "pending") throw new WorkspaceError("conflict", "That join request has already been decided.");
        const nextState: GroupJoinRequestState = decision === "approve" ? "approved" : "rejected";
        await store.putGroupJoinRequest({
          id: req.id, workspace: context.workspace, groupId, userId: req.userId,
          ...(req.message ? { message: req.message } : {}), state: nextState,
          reviewedBy: context.actor.id, reviewedAt: now, createdAt: req.createdAt,
        });
        if (decision === "approve") {
          const targetMember = await store.member(context.workspace, req.userId);
          if (!targetMember || targetMember.state !== "active") throw new WorkspaceError("not_found", "That person is no longer an active member of this organization.");
          const existingRole = await store.groupMemberRole(context.workspace, groupId, req.userId);
          if (!existingRole) {
            await store.addGroupMember(context.workspace, groupId, "user", req.userId, "member");
            await syncDynamicGroups(store, context.workspace, now);
            await events?.publish(context, groupBusinessEvents.groupMemberChanged.type, {
              groupId, action: "added", kind: "user", memberId: req.userId, role: "member",
            }, { subject: groupId });
          }
        }
        await events?.publish(context, groupBusinessEvents.groupJoinDecided.type, {
          groupId, requestId, userId: req.userId, decision,
        }, { subject: groupId });
      });
      return repository.groupJoinRequest(context.workspace, groupId, requestId);
    }),

    // 13. List group discussion topics / collaborative inbox
    capability<{ groupId: string; status?: GroupTopicStatus; moderationState?: GroupModerationState; assigneeId?: string; query?: string }>({
      ...query, ...memberRead, id: "organization.group.topic.list",
      acts: [{ act: "read", resource: "organization.group" }],
      description: "Lists discussion topics or collaborative inbox conversations in a group, enforcing archive visibility and moderation privacy.",
      input: {
        type: "object", required: ["groupId"], additionalProperties: false,
        properties: {
          groupId: { type: "string" },
          status: { enum: [...groupTopicStatuses] },
          moderationState: { enum: [...groupModerationStates] },
          assigneeId: { type: "string" },
          query: { type: "string" },
        },
      },
      output: { type: "array", items: topicSchema },
    }, async ({ groupId, status, moderationState, assigneeId, query: q }, context) => {
      requireMember(context);
      await requireGroup(repository, context, groupId);
      const standing = await callerGroupStanding(repository, context, groupId);
      const settings = effectiveSettingsOf(await repository.groupSettings(context.workspace, groupId));
      if (!canReadArchive(settings.archiveVisibility, standing)) {
        throw new WorkspaceError("forbidden", "You do not have permission to view this group's message archive.");
      }
      const all = await repository.groupTopics(context.workspace, groupId);
      const needle = (q ?? "").trim().toLowerCase();
      return all.filter((topic) => {
        if (topic.moderationState !== "approved" && !standing.manages && topic.authorId !== context.actor.id) return false;
        if (moderationState && topic.moderationState !== moderationState) return false;
        if (status && topic.status !== status) return false;
        if (assigneeId && topic.assigneeId !== assigneeId) return false;
        if (needle && !`${topic.subject} ${topic.authorName} ${topic.resolutionNote ?? ""}`.toLowerCase().includes(needle)) return false;
        return true;
      });
    }),

    // 14. Read one topic with its posts
    capability<{ groupId: string; topicId: string }>({
      ...query, ...memberRead, id: "organization.group.topic.get",
      acts: [{ act: "read", resource: "organization.group" }],
      description: "Reads a discussion topic and its visible posts, enforcing archive visibility and moderation privacy.",
      input: {
        type: "object", required: ["groupId", "topicId"], additionalProperties: false,
        properties: { groupId: { type: "string" }, topicId: { type: "string" } },
      },
      output: { type: "object", required: ["topic", "posts"], properties: { topic: topicSchema, posts: { type: "array", items: postSchema } } },
    }, async ({ groupId, topicId }, context) => {
      requireMember(context);
      await requireGroup(repository, context, groupId);
      const standing = await callerGroupStanding(repository, context, groupId);
      const settings = effectiveSettingsOf(await repository.groupSettings(context.workspace, groupId));
      if (!canReadArchive(settings.archiveVisibility, standing)) {
        throw new WorkspaceError("forbidden", "You do not have permission to view this group's message archive.");
      }
      const topic = await repository.groupTopic(context.workspace, groupId, topicId);
      if (!topic) throw new WorkspaceError("not_found", "There is no such topic in this group.");
      if (topic.moderationState !== "approved" && !standing.manages && topic.authorId !== context.actor.id) {
        throw new WorkspaceError("not_found", "There is no such topic in this group.");
      }
      const posts = (await repository.groupPosts(context.workspace, groupId, topicId))
        .filter((post) => post.moderationState === "approved" || standing.manages || post.authorId === context.actor.id);
      return { topic, posts };
    }),

    // 15. Create a discussion topic (enforces postPolicy, moderationPolicy & email distribution)
    capability<{ groupId: string; subject: string; body: string; source?: "web" | "email"; distribute?: boolean }>({
      ...command, ...memberWrite, id: "organization.group.topic.create", idempotent: false,
      acts: [{ act: "post", resource: "organization.group", reaches: ["people"] }],
      description: "Posts a new discussion topic to a group. Honors posting permissions, moderation rules (queuing messages when required), and distributes approved messages to transitive group members when distribution is enabled.",
      input: {
        type: "object", required: ["groupId", "subject", "body"], additionalProperties: false,
        properties: {
          groupId: { type: "string" }, subject: { type: "string", minLength: 1, maxLength: 300 },
          body: { type: "string", minLength: 1, maxLength: 20000 },
          source: { enum: ["web", "email"] }, distribute: { type: "boolean" },
        },
      },
      output: {
        type: "object", required: ["topic", "post", "deliveredTo"],
        properties: { topic: topicSchema, post: postSchema, deliveredTo: { type: "array", items: { type: "string" } } },
      },
    }, async ({ groupId, subject, body, source = "web", distribute = true }, context) => {
      requireMember(context);
      const found = await requireGroup(repository, context, groupId);
      const standing = await callerGroupStanding(repository, context, groupId);
      const settings = effectiveSettingsOf(await repository.groupSettings(context.workspace, groupId));
      if (!canPostToGroup(settings.postPolicy, standing)) {
        throw new WorkspaceError("forbidden", "You do not have permission to post to this group.");
      }
      const cleanSubject = named(subject, "A subject");
      const cleanBody = named(body, "A message body");
      const moderationState: GroupModerationState = standing.manages ? "approved"
        : settings.moderationPolicy === "all_messages" ? "pending"
        : settings.moderationPolicy === "new_members" && !(await repository.hasApprovedGroupPost(context.workspace, groupId, context.actor.id)) ? "pending"
        : "approved";
      const now = Date.now();
      const topicId = randomUUID();
      const postId = randomUUID();
      await repository.atomically(async (store) => {
        await store.putGroupTopic({
          id: topicId, workspace: context.workspace, groupId, subject: cleanSubject,
          authorId: context.actor.id, moderationState, status: "open", createdAt: now, updatedAt: now, lastPostAt: now,
        });
        await store.putGroupPost({
          id: postId, workspace: context.workspace, groupId, topicId, authorId: context.actor.id,
          body: cleanBody, source, moderationState, createdAt: now, distribute: distribute && settings.distributionEnabled,
        });
        await events?.publish(context, groupBusinessEvents.groupTopicCreated.type, {
          groupId, topicId, subject: cleanSubject, moderationState, source,
        }, { subject: groupId });
      });
      const deliveredTo = moderationState === "approved" && distribute
        ? await distributeApprovedMessage(repository, context, found, settings, { topicId, postId, subject: cleanSubject, body: cleanBody })
        : [];
      const [topic, post] = await Promise.all([
        repository.groupTopic(context.workspace, groupId, topicId),
        repository.groupPost(context.workspace, groupId, postId),
      ]);
      return { topic: topic!, post: post!, deliveredTo };
    }),

    // 16. Reply to a discussion topic
    capability<{ groupId: string; topicId: string; body: string; source?: "web" | "email"; distribute?: boolean }>({
      ...command, ...memberWrite, id: "organization.group.post.create", idempotent: false,
      acts: [{ act: "reply", resource: "organization.group", reaches: ["people"] }],
      description: "Posts a reply to an approved group discussion topic, honoring posting permissions, moderation rules and email distribution.",
      input: {
        type: "object", required: ["groupId", "topicId", "body"], additionalProperties: false,
        properties: {
          groupId: { type: "string" }, topicId: { type: "string" },
          body: { type: "string", minLength: 1, maxLength: 20000 },
          source: { enum: ["web", "email"] }, distribute: { type: "boolean" },
        },
      },
      output: {
        type: "object", required: ["post", "deliveredTo"],
        properties: { post: postSchema, deliveredTo: { type: "array", items: { type: "string" } } },
      },
    }, async ({ groupId, topicId, body, source = "web", distribute = true }, context) => {
      requireMember(context);
      const found = await requireGroup(repository, context, groupId);
      const standing = await callerGroupStanding(repository, context, groupId);
      const settings = effectiveSettingsOf(await repository.groupSettings(context.workspace, groupId));
      if (!canPostToGroup(settings.postPolicy, standing)) {
        throw new WorkspaceError("forbidden", "You do not have permission to post to this group.");
      }
      const topic = await repository.groupTopic(context.workspace, groupId, topicId);
      if (!topic || topic.moderationState !== "approved") {
        throw new WorkspaceError("not_found", "There is no approved topic with that id.");
      }
      const cleanBody = named(body, "A reply body");
      const moderationState: GroupModerationState = standing.manages ? "approved"
        : settings.moderationPolicy === "all_messages" ? "pending"
        : settings.moderationPolicy === "new_members" && !(await repository.hasApprovedGroupPost(context.workspace, groupId, context.actor.id)) ? "pending"
        : "approved";
      const now = Date.now();
      const postId = randomUUID();
      await repository.atomically(async (store) => {
        await store.putGroupPost({
          id: postId, workspace: context.workspace, groupId, topicId, authorId: context.actor.id,
          body: cleanBody, source, moderationState, createdAt: now, distribute: distribute && settings.distributionEnabled,
        });
        if (moderationState === "approved") {
          await store.putGroupTopic({
            id: topic.id, workspace: topic.workspace, groupId: topic.groupId, subject: topic.subject,
            authorId: topic.authorId, moderationState: topic.moderationState,
            ...(topic.moderatedBy ? { moderatedBy: topic.moderatedBy } : {}),
            ...(topic.moderatedAt !== undefined ? { moderatedAt: topic.moderatedAt } : {}),
            ...(topic.rejectionReason ? { rejectionReason: topic.rejectionReason } : {}),
            status: topic.status, ...(topic.assigneeId ? { assigneeId: topic.assigneeId } : {}),
            ...(topic.resolutionNote ? { resolutionNote: topic.resolutionNote } : {}),
            createdAt: topic.createdAt, updatedAt: now, lastPostAt: now,
          });
        }
        await events?.publish(context, groupBusinessEvents.groupPostCreated.type, {
          groupId, topicId, postId, moderationState, source,
        }, { subject: groupId });
      });
      const deliveredTo = moderationState === "approved" && distribute
        ? await distributeApprovedMessage(repository, context, found, settings, { topicId, postId, subject: `Re: ${topic.subject}`, body: cleanBody })
        : [];
      const post = await repository.groupPost(context.workspace, groupId, postId);
      return { post: post!, deliveredTo };
    }),

    // 17. Moderate pending topic or post
    capability<{ groupId: string; targetKind: "topic" | "post"; targetId: string; decision: "approve" | "reject"; reason?: string }>({
      ...command, ...memberWrite, id: "organization.group.moderation.decide", idempotent: true,
      acts: [{ act: "edit", resource: "organization.group" }],
      description: "Approves or rejects a pending group topic or reply. Allowed only for group owners, managers and organization administrators.",
      input: {
        type: "object", required: ["groupId", "targetKind", "targetId", "decision"], additionalProperties: false,
        properties: {
          groupId: { type: "string" }, targetKind: { enum: ["topic", "post"] }, targetId: { type: "string" },
          decision: { enum: ["approve", "reject"] }, reason: { type: "string", maxLength: 500 },
        },
      },
      output: {
        type: "object", required: ["groupId", "targetKind", "targetId", "moderationState", "deliveredTo"],
        properties: {
          groupId: { type: "string" }, targetKind: { enum: ["topic", "post"] }, targetId: { type: "string" },
          moderationState: { enum: [...groupModerationStates] }, deliveredTo: { type: "array", items: { type: "string" } },
        },
      },
    }, async ({ groupId, targetKind, targetId, decision, reason }, context) => {
      requireMember(context);
      const found = await requireGroup(repository, context, groupId);
      const standing = await callerGroupStanding(repository, context, groupId);
      if (!standing.manages) throw new WorkspaceError("forbidden", "Only the group's owners, managers or organization administrators can moderate messages.");
      const settings = effectiveSettingsOf(await repository.groupSettings(context.workspace, groupId));
      const nextState: GroupModerationState = decision === "approve" ? "approved" : "rejected";
      const now = Date.now();
      let distributePayload: { topicId: string; postId: string; subject: string; body: string; localOnly?: boolean } | undefined;

      await repository.atomically(async (store) => {
        if (targetKind === "topic") {
          const topic = await store.groupTopic(context.workspace, groupId, targetId);
          if (!topic) throw new WorkspaceError("not_found", "There is no such topic in this group.");
          await store.putGroupTopic({
            id: topic.id, workspace: topic.workspace, groupId: topic.groupId, subject: topic.subject,
            authorId: topic.authorId, moderationState: nextState, moderatedBy: context.actor.id, moderatedAt: now,
            ...(decision === "reject" && reason?.trim() ? { rejectionReason: reason.trim() } : {}),
            status: topic.status, ...(topic.assigneeId ? { assigneeId: topic.assigneeId } : {}),
            ...(topic.resolutionNote ? { resolutionNote: topic.resolutionNote } : {}),
            createdAt: topic.createdAt, updatedAt: now, lastPostAt: now,
          });
          const posts = await store.groupPosts(context.workspace, groupId, topic.id);
          for (const post of posts) {
            if (post.moderationState === "pending") {
              await store.putGroupPost({
                id: post.id, workspace: post.workspace, groupId: post.groupId, topicId: post.topicId,
                authorId: post.authorId, body: post.body, source: post.source, distribute: post.distribute,
                moderationState: nextState, moderatedBy: context.actor.id, moderatedAt: now,
                ...(decision === "reject" && reason?.trim() ? { rejectionReason: reason.trim() } : {}),
                createdAt: post.createdAt,
              });
              if (decision === "approve" && !distributePayload) {
                if (post.distribute !== false) distributePayload = { localOnly: post.source === "email", topicId: topic.id, postId: post.id, subject: topic.subject, body: post.body };
              }
            }
          }
        } else {
          const post = await store.groupPost(context.workspace, groupId, targetId);
          if (!post) throw new WorkspaceError("not_found", "There is no such post in this group.");
          const topic = await store.groupTopic(context.workspace, groupId, post.topicId);
          await store.putGroupPost({
            id: post.id, workspace: post.workspace, groupId: post.groupId, topicId: post.topicId,
            authorId: post.authorId, body: post.body, source: post.source, distribute: post.distribute,
            moderationState: nextState, moderatedBy: context.actor.id, moderatedAt: now,
            ...(decision === "reject" && reason?.trim() ? { rejectionReason: reason.trim() } : {}),
            createdAt: post.createdAt,
          });
          if (decision === "approve" && topic) {
            await store.putGroupTopic({
              id: topic.id, workspace: topic.workspace, groupId: topic.groupId, subject: topic.subject,
              authorId: topic.authorId, moderationState: topic.moderationState,
              ...(topic.moderatedBy ? { moderatedBy: topic.moderatedBy } : {}),
              ...(topic.moderatedAt !== undefined ? { moderatedAt: topic.moderatedAt } : {}),
              status: topic.status, ...(topic.assigneeId ? { assigneeId: topic.assigneeId } : {}),
              ...(topic.resolutionNote ? { resolutionNote: topic.resolutionNote } : {}),
              createdAt: topic.createdAt, updatedAt: now, lastPostAt: now,
            });
            if (post.distribute !== false) distributePayload = { localOnly: post.source === "email", topicId: topic.id, postId: post.id, subject: `Re: ${topic.subject}`, body: post.body };
          }
        }
        await events?.publish(context, groupBusinessEvents.groupModerationDecided.type, {
          groupId, targetKind, targetId, decision,
        }, { subject: groupId });
      });

      const deliveredTo = distributePayload
        ? await distributeApprovedMessage(repository, context, found, settings, distributePayload)
        : [];
      return { groupId, targetKind, targetId, moderationState: nextState, deliveredTo };
    }),

    // 18. Collaborative inbox workflow (assign, status, resolutionNote)
    capability<{ groupId: string; topicId: string; status?: GroupTopicStatus; assigneeId?: string | null; resolutionNote?: string | null }>({
      ...command, ...memberWrite, id: "organization.group.topic.manage", idempotent: true,
      acts: [{ act: "assign", resource: "organization.group" }],
      description: "Updates a collaborative inbox topic's status (open, in_progress, resolved, duplicate), assignee (must be an active member of the group) and resolution note.",
      input: {
        type: "object", required: ["groupId", "topicId"], additionalProperties: false,
        properties: {
          groupId: { type: "string" }, topicId: { type: "string" },
          status: { enum: [...groupTopicStatuses] },
          assigneeId: { type: ["string", "null"] },
          resolutionNote: { type: ["string", "null"], maxLength: 2000 },
        },
      },
      output: topicSchema,
    }, async ({ groupId, topicId, status, assigneeId, resolutionNote }, context) => {
      requireMember(context);
      const now = Date.now();
      await repository.atomically(async (store) => {
        await requireGroup(store, context, groupId);
        const settings = effectiveSettingsOf(await store.groupSettings(context.workspace, groupId));
        if (!settings.collaborativeInbox) {
          throw new WorkspaceError("precondition_failed", "Enable Collaborative Inbox in group settings before assigning or resolving conversations.");
        }
        const standing = await callerGroupStanding(store, context, groupId);
        const topic = await store.groupTopic(context.workspace, groupId, topicId);
        if (!standing.manages) {
          if (!canReadArchive(settings.archiveVisibility, standing)) {
            throw new WorkspaceError("forbidden", "You do not have permission to view or update this group's message archive.");
          }
          if (!topic || topic.moderationState !== "approved") {
            throw new WorkspaceError("not_found", "There is no such topic in this group.");
          }
          if (assigneeId !== undefined || topic.assigneeId !== context.actor.id) {
            throw new WorkspaceError("forbidden", "Only the group's owners, managers, organization administrators, or the current assignee can update this conversation.");
          }
        } else {
          if (!topic) throw new WorkspaceError("not_found", "There is no such topic in this group.");
          if (assigneeId !== undefined && assigneeId !== null) {
            const expanded = await expandGroupMembers(store, context.workspace, groupId);
            if (!expanded.some((m) => m.userId === assigneeId)) {
              throw new WorkspaceError("invalid_input", "The assignee must be an active member of this group.");
            }
          }
        }
        const nextStatus = status ?? topic.status;
        const nextAssignee = assigneeId === undefined ? topic.assigneeId : (assigneeId ?? undefined);
        const nextNote = resolutionNote === undefined ? topic.resolutionNote : (resolutionNote?.trim() || undefined);
        await store.putGroupTopic({
          id: topic.id, workspace: topic.workspace, groupId: topic.groupId, subject: topic.subject,
          authorId: topic.authorId, moderationState: topic.moderationState,
          ...(topic.moderatedBy ? { moderatedBy: topic.moderatedBy } : {}),
          ...(topic.moderatedAt !== undefined ? { moderatedAt: topic.moderatedAt } : {}),
          ...(topic.rejectionReason ? { rejectionReason: topic.rejectionReason } : {}),
          status: nextStatus,
          ...(nextAssignee ? { assigneeId: nextAssignee } : {}),
          ...(nextNote ? { resolutionNote: nextNote } : {}),
          createdAt: topic.createdAt, updatedAt: now, lastPostAt: topic.lastPostAt,
        });
        await events?.publish(context, groupBusinessEvents.groupTopicUpdated.type, {
          groupId, topicId, status: nextStatus, assigneeId: nextAssignee ?? null,
        }, { subject: groupId });
      });
      return repository.groupTopic(context.workspace, groupId, topicId);
    }),

    // 19. Distribution list recipient expansion
    capability<{ id?: string; email?: string }>({
      ...query, ...memberRead, id: "organization.group.recipients",
      acts: [{ act: "read", resource: "organization.group" }],
      description: "Resolves a distribution group by id or email into its deduplicated active transitive member email recipients, honoring member visibility rules.",
      input: {
        type: "object", additionalProperties: false,
        properties: { id: { type: "string" }, email: { type: "string" } },
      },
      output: {
        type: "object", required: ["groupId", "groupName", "distributionEnabled", "recipients"],
        properties: {
          groupId: { type: "string" }, groupName: { type: "string" }, email: { type: "string" },
          distributionEnabled: { type: "boolean" },
          recipients: {
            type: "array",
            items: { type: "object", required: ["userId", "name", "email"], properties: { userId: { type: "string" }, name: { type: "string" }, email: { type: "string" } } },
          },
        },
      },
    }, async ({ id, email }, context) => {
      requireMember(context);
      const found = id ? await repository.group(context.workspace, id) : email ? await repository.groupByEmail(context.workspace, email) : undefined;
      if (!found || !collaborationGroup(found) || (found.departmentId && (await visibleDepartments(repository, context))?.has(found.departmentId) === false)) throw new WorkspaceError("not_found", "There is no such group in this organization.");
      const standing = await callerGroupStanding(repository, context, found.id);
      if (!standing.manages && !await (await sightOfGroups(context)).members(found.id)) {
        throw new WorkspaceError("forbidden", "This organization shows a group's members only to the people in it and to administrators.");
      }
      const settings = effectiveSettingsOf(await repository.groupSettings(context.workspace, found.id));
      const expanded = await expandGroupMembers(repository, context.workspace, found.id);
      const preferences = await repository.groupPreferences(context.workspace, found.id);
      const recipients = expanded.filter(m => (preferences.get(m.userId)?.subscription ?? "each") === "each")
        .filter((m): m is ExpandedGroupMember & { email: string } => Boolean(m.email))
        .map((m) => ({ userId: m.userId, name: m.name, email: m.email }));
      return {
        groupId: found.id, groupName: found.name, ...(found.email ? { email: found.email } : {}),
        distributionEnabled: settings.distributionEnabled, recipients,
      };
    }),

    // 20. List preset target audiences (available to active members for Drive & Calendar Share dialogs)
    capability<Record<string, never>>({
      ...query, ...memberRead, id: "organization.audience.list",
      acts: [{ act: "read", resource: "organization.audience" }],
      description: "Lists administrator-managed preset sharing audiences for the organization (e.g., All Engineering, Leadership, Entire Organization) selectable in Drive and Calendar sharing.",
      input: { type: "object", additionalProperties: false, properties: {} },
      output: { type: "array", items: targetAudienceSchema },
    }, async (_input, context) => {
      requireMember(context);
      return repository.targetAudiences(context.workspace);
    }),

    // 21. Create preset target audience (org admin)
    capability<{
      name: string; description?: string; groupIds?: string[];
      departmentTargets?: TargetAudienceDepartmentTarget[]; entireOrganization?: boolean; isDefault?: boolean;
    }>({
      ...command, ...adminChannels, id: "organization.audience.create", idempotent: false,
      acts: [{ act: "create", resource: "organization.audience" }],
      description: "Creates a named preset target audience backed by groups, departments or the entire organization for Drive and Calendar link sharing.",
      input: {
        type: "object", required: ["name"], additionalProperties: false,
        properties: {
          name: { type: "string", minLength: 1, maxLength: 160 },
          description: { type: "string", maxLength: 500 },
          groupIds: { type: "array", items: { type: "string" } },
          departmentTargets: {
            type: "array",
            items: {
              type: "object", required: ["departmentId", "includeDescendants"], additionalProperties: false,
              properties: { departmentId: { type: "string" }, includeDescendants: { type: "boolean" } },
            },
          },
          entireOrganization: { type: "boolean" },
          isDefault: { type: "boolean" },
        },
      },
      output: targetAudienceSchema,
    }, async (input, context) => {
      requireOrgAdmin(context);
      const name = named(input.name);
      const groupIds = [...new Set(input.groupIds ?? [])];
      const departmentTargets = input.departmentTargets ?? [];
      const entireOrganization = Boolean(input.entireOrganization);
      if (!entireOrganization && groupIds.length === 0 && departmentTargets.length === 0) {
        throw new WorkspaceError("invalid_input", "Choose at least one group, department, or Entire Organization for a target audience.");
      }
      const now = Date.now();
      const audience: TargetAudience = {
        id: randomUUID(), workspace: context.workspace, name,
        ...(input.description?.trim() ? { description: input.description.trim() } : {}),
        groupIds, departmentTargets, entireOrganization, isDefault: Boolean(input.isDefault),
        createdBy: context.actor.id, createdAt: now, updatedAt: now,
      };
      await repository.atomically(async (store) => {
        const existing = (await store.targetAudiences(context.workspace)).find((a) => a.name.toLowerCase() === name.toLowerCase());
        if (existing) throw new WorkspaceError("conflict", `A target audience named "${name}" already exists.`);
        for (const gid of groupIds) await requireGroup(store, context, gid, "directory");
        for (const target of departmentTargets) {
          const dept = await store.department(context.workspace, target.departmentId);
          if (!dept || dept.state !== "active") throw new WorkspaceError("not_found", "One of the selected departments does not exist or is archived.");
        }
        await store.putTargetAudience(audience);
        await events?.publish(context, groupBusinessEvents.audienceChanged.type, { audienceId: audience.id, name: audience.name, action: "created" }, { subject: audience.id });
      });
      return audience;
    }),

    // 22. Update preset target audience (org admin)
    capability<{
      id: string; name?: string; description?: string | null; groupIds?: string[];
      departmentTargets?: TargetAudienceDepartmentTarget[]; entireOrganization?: boolean; isDefault?: boolean;
    }>({
      ...command, ...adminChannels, id: "organization.audience.update", idempotent: true,
      acts: [{ act: "edit", resource: "organization.audience" }],
      description: "Updates an administrator-managed preset target audience's name, description, backing groups, department scopes, entire-organization flag, or default recommendation state.",
      input: {
        type: "object", required: ["id"], additionalProperties: false,
        properties: {
          id: { type: "string" },
          name: { type: "string", minLength: 1, maxLength: 160 },
          description: { type: ["string", "null"], maxLength: 500 },
          groupIds: { type: "array", items: { type: "string" } },
          departmentTargets: {
            type: "array",
            items: {
              type: "object", required: ["departmentId", "includeDescendants"], additionalProperties: false,
              properties: { departmentId: { type: "string" }, includeDescendants: { type: "boolean" } },
            },
          },
          entireOrganization: { type: "boolean" },
          isDefault: { type: "boolean" },
        },
      },
      output: targetAudienceSchema,
    }, async (input, context) => {
      requireOrgAdmin(context);
      const now = Date.now();
      return repository.atomically(async (store) => {
        const before = await store.targetAudience(context.workspace, input.id);
        if (!before) throw new WorkspaceError("not_found", "There is no such target audience in this organization.");
        const name = input.name === undefined ? before.name : named(input.name);
        const conflict = (await store.targetAudiences(context.workspace)).find((a) => a.id !== before.id && a.name.toLowerCase() === name.toLowerCase());
        if (conflict) throw new WorkspaceError("conflict", `A target audience named "${name}" already exists.`);
        const groupIds = input.groupIds === undefined ? before.groupIds : [...new Set(input.groupIds)];
        const departmentTargets = input.departmentTargets === undefined ? before.departmentTargets : input.departmentTargets;
        const entireOrganization = input.entireOrganization === undefined ? before.entireOrganization : input.entireOrganization;
        if (!entireOrganization && groupIds.length === 0 && departmentTargets.length === 0) {
          throw new WorkspaceError("invalid_input", "Choose at least one group, department, or Entire Organization for a target audience.");
        }
        for (const gid of groupIds) await requireGroup(store, context, gid, "directory");
        for (const target of departmentTargets) {
          const dept = await store.department(context.workspace, target.departmentId);
          if (!dept || dept.state !== "active") throw new WorkspaceError("not_found", "One of the selected departments does not exist or is archived.");
        }
        const description = input.description === undefined ? before.description : (input.description?.trim() || undefined);
        const updated: TargetAudience = {
          ...before,
          name,
          ...(description ? { description } : {}),
          groupIds,
          departmentTargets,
          entireOrganization,
          isDefault: input.isDefault === undefined ? before.isDefault : input.isDefault,
          updatedAt: now,
        };
        if (!description) delete updated.description;
        await store.putTargetAudience(updated);
        await events?.publish(context, groupBusinessEvents.audienceChanged.type, { audienceId: updated.id, name: updated.name, action: "updated" }, { subject: updated.id });
        return updated;
      });
    }),

    // 23. Delete preset target audience (org admin)
    capability<{ id: string }>({
      ...command, ...adminChannels, id: "organization.audience.delete", idempotent: true, effect: "destructive",
      acts: [{ act: "delete", resource: "organization.audience" }],
      description: "Deletes a preset target audience. Resources granted to it no longer grant access through it.",
      input: { type: "object", required: ["id"], additionalProperties: false, properties: { id: { type: "string" } } },
      output: { type: "object", required: ["removed"], properties: { removed: { type: "string" } } },
    }, async ({ id }, context) => {
      requireOrgAdmin(context);
      await repository.atomically(async (store) => {
        const before = await store.targetAudience(context.workspace, id);
        if (!before) throw new WorkspaceError("not_found", "There is no such target audience in this organization.");
        await store.removeTargetAudience(context.workspace, id);
        await events?.publish(context, groupBusinessEvents.audienceChanged.type, { audienceId: id, name: before.name, action: "deleted" }, { subject: id });
      });
      return { removed: id };
    }),
  ];

  return {
    capabilities,
    async sendDigests(now: number) {
      if (!mail) return;
      for (const org of await repository.organizations()) {
        const workspace = org.id;
        if (mail.ready && !await mail.ready(workspace)) continue;
        for (const group of await repository.groups(workspace)) {
          if (!group.email || !collaborationGroup(group)) continue;
          const settings = effectiveSettingsOf(await repository.groupSettings(workspace, group.id));
          if (!settings.distributionEnabled) continue;
          const due = [...await repository.groupPreferences(workspace, group.id)].filter(([, pref]) =>
            (pref.subscription === "digest" || pref.subscription === "abridged") && pref.digestSince !== undefined &&
            pref.digestSince + 86_400_000 <= now);
          if (!due.length) continue;
          const local = await options.localMailboxes?.(workspace);
          const members = await expandGroupMembers(repository, workspace, group.id);
          const topics = await repository.groupTopics(workspace, group.id);
          for (const [user, pref] of due) {
            const member = members.find(m => m.userId === user);
            if (!member?.email || !canReadArchive(settings.archiveVisibility, { isMember: true, directRole: member.role, orgAdmin: false })) continue;
            const since = Math.max(pref.digestSince!, await repository.groupJoinedAt(workspace, group.id, user) ?? 0);
            const messages: string[] = [];
            const mailbox = local?.get(user);
            for (const topic of topics) {
              if (topic.moderationState !== "approved" || topic.updatedAt < since) continue;
              for (const post of await repository.groupPosts(workspace, group.id, topic.id)) {
                const at = post.moderatedAt ?? post.createdAt;
                if (post.distribute === false || post.moderationState !== "approved" || at < since || at >= now) continue;
                if (post.source === "email" && !mailbox) continue;
                const body = pref.subscription === "digest" ? post.body : post.body.split(/\r?\n/)[0].slice(0, 200);
                messages.push(`${topic.subject} · ${post.authorName}\n${body}`);
              }
            }
            // Claim this window once across workers. Never hold a database transaction over SMTP.
            const advance = (from: number, to: number) => repository.atomically(async store => {
              const current = (await store.groupPreferences(workspace, group.id)).get(user);
              if (!current || current.digestSince !== from || current.subscription !== pref.subscription) return false;
              if (!(await store.groupsOf(workspace, user)).includes(group.id)) return false;
              await store.putGroupPreference(workspace, group.id, user, { ...current, digestSince: to });
              return true;
            });
            if (await advance(pref.digestSince!, now) && messages.length) {
              try {
                await mail.send({ workspace, to: mailbox ?? member.email, subject: `[${group.name}] · ${messages.length}`, text: messages.join("\n\n") });
              } catch {
                // Retry this recipient in the next window without delaying unrelated deliveries.
                await advance(now, pref.digestSince!);
              }
            }
          }
        }
      }
    },
    expandGroupAddresses,
    deliverToGroup,
    async mailGroup(workspace: string, groupId: string, user?: string) {
      const group = await repository.group(workspace, groupId);
      if (!group?.email || group.policyOnly) return;
      const [members, preferences, groups] = await Promise.all([
        expandGroupMembers(repository, workspace, groupId),
        repository.groupPreferences(workspace, groupId),
        repository.groups(workspace),
      ]);
      const lists = new Set(groups.map(g => g.email?.toLowerCase()));
      const managers = members.filter(m => m.direct && (m.role === "owner" || m.role === "manager"));
      const { distributionEnabled, moderationPolicy } = effectiveSettingsOf(await repository.groupSettings(workspace, groupId));
      const recipients = distributionEnabled
        ? members.flatMap(m => m.email && !lists.has(m.email.toLowerCase()) && (preferences.get(m.userId)?.subscription ?? "each") === "each"
          ? [{ user: m.userId, email: m.email.toLowerCase() }] : []) : [];
      return {
        email: group.email.toLowerCase(), name: group.name, member: members.some(m => m.userId === user),
        distributionEnabled, moderationPolicy, members,
        manager: managers.some(m => m.userId === user),
        managers: managers.flatMap(m => m.email ? [{ user: m.userId, email: m.email.toLowerCase() }] : []), recipients,
      };
    },
    groupMemberUsers: async (workspace: string, groupId: string) => (await expandGroupMembers(repository, workspace, groupId)).map((m) => m.userId),
    canManageGroup: async (context: ExecutionContext, groupId: string) =>
      context.role !== "guest" && (await callerGroupStanding(repository, context, groupId)).manages,
    canSeeGroupMembers: async (context: ExecutionContext, groupId: string) => {
      if (context.role === "guest") return false;
      const group = await repository.group(context.workspace, groupId);
      if (!group || group.policyOnly || (group.departmentId && (await visibleDepartments(repository, context))?.has(group.departmentId) === false)) return false;
      const standing = await callerGroupStanding(repository, context, groupId);
      return standing.manages || (await (await sightOfGroups(context)).members(groupId));
    },
    audiencesOf: (workspace: string, userId: string) => targetAudiencesForUser(repository, workspace, userId),
    audienceExists: async (workspace: string, audienceId: string) => Boolean(await repository.targetAudience(workspace, audienceId)),
    audienceNames: async (workspace: string, audienceIds: string[]) => {
      const names = new Map<string, string>();
      for (const id of new Set(audienceIds)) {
        const found = await repository.targetAudience(workspace, id);
        if (found) names.set(id, found.name);
      }
      return names;
    },
    audienceMemberUsers: async (workspace: string, audienceId: string) => {
      const audience = await repository.targetAudience(workspace, audienceId);
      if (!audience) return [];
      const [allMembers, allDepts, deptMap] = await Promise.all([
        repository.members(workspace),
        repository.departments(workspace, { includeArchived: false }),
        repository.allMemberDepartments(workspace),
      ]);
      const activeNonGuests = allMembers.filter((m) => m.state === "active" && m.role !== "guest");
      if (audience.entireOrganization) return activeNonGuests.map((m) => m.userId).sort();
      const matched = new Set<string>();
      for (const groupId of audience.groupIds) {
        for (const member of await expandGroupMembers(repository, workspace, groupId)) {
          matched.add(member.userId);
        }
      }
      if (audience.departmentTargets.length > 0) {
        const deptById = new Map(allDepts.map((d) => [d.id, d]));
        for (const member of activeNonGuests) {
          const assigned = deptMap.get(member.userId);
          const directDepts = new Set<string>([
            ...(assigned?.primaryDepartmentId ? [assigned.primaryDepartmentId] : []),
            ...(assigned?.secondaryDepartmentIds ?? []),
          ]);
          const ancDepts = new Set<string>();
          for (const deptId of directDepts) {
            const dept = deptById.get(deptId);
            if (dept) for (const anc of ancestorIdsOf(dept.path)) ancDepts.add(anc);
          }
          if (audience.departmentTargets.some((t) => (t.includeDescendants ? ancDepts.has(t.departmentId) : directDepts.has(t.departmentId)))) {
            matched.add(member.userId);
          }
        }
      }
      const activeSet = new Set(activeNonGuests.map((m) => m.userId));
      return [...matched].filter((id) => activeSet.has(id)).sort();
    },
  };
}
