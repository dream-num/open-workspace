import type { AdminScope, Department, DepartmentHead, DepartmentMember, DepartmentState, MemberProfileFields } from "@open-workspace/core/departments";
import type { DirectoryAttributeDefinition, DirectoryAttributeValue } from "@open-workspace/core/directory-admin";
import type { DynamicGroupRuleRecord, MemberCustomAttribute } from "@open-workspace/core/dynamic-groups";
import type { GroupPreference, GroupJoinRequest, GroupJoinRequestState, GroupPost, GroupRole, GroupSettings, GroupTopic, TargetAudience } from "@open-workspace/core/groups";
import type { OrganizationRole, OrganizationRoleConflict, OrganizationRoleHolder } from "@open-workspace/core/org-roles";
import type {
  Group, GroupMember, GroupMembersVisibility, Invitation, InvitationDestination, JoinPolicy, Member, MemberResponsibilities, MembershipState, Organization, OrganizationDomain, WorkspaceRole,
} from "@open-workspace/core/organization";
import type { AppliedStarterPack, StarterPackId } from "@open-workspace/core/starter-packs";
import type { TrustedDomain } from "@open-workspace/core/trusted-domains";
import type { AdminRoleRepository } from "@open-workspace/server-core/admin-roles";
import { token } from "@open-workspace/server-core/module";

/*
 * What the organization module asks of a database. The SQL that answers it lives with each database
 * (platform/database/src/sqlite/organization.ts, postgres/organization.ts). People themselves, their names and
 * addresses, are the accounts module's; this store reads them where a member is shown.
 */

/** A membership as a person's own list shows it. */
export interface MembershipOf { workspace: string; name: string; role: WorkspaceRole; state: MembershipState }

/** An invitation with what its invited person is shown of it. */
export interface InvitationFor extends Invitation { destination?: InvitationDestination; workspaceName: string; invitedByName: string }

/** The enrollment stores the invitation provenance privately. Earlier memberships may hold only their destination. */
export interface AcceptedDestination extends InvitationDestination { inviter?: string; receipt?: string }
export const publicDestination = (accepted?: AcceptedDestination): InvitationDestination | undefined =>
  accepted && { type: accepted.type, id: accepted.id };

export type ActiveMemberRole = Pick<Member, "userId" | "role">;

/** Captured profile snapshot stored when a member is offboarded (OFF1). */
export interface MemberDepartureSnapshot {
  name: string;
  email?: string;
  picture?: string;
  title?: string;
  departmentPath?: string;
}

/** A member record together with any archived department path snapshot (OFF1). */
export interface MemberSnapshotRecord extends Member {
  departmentPath?: string;
}

/** A necessary condition only. The directory still applies visibility, locale matching and rank before paging. */
export type DirectoryCandidates = { text: string } | { emails: string[] };

export function directoryCandidates(query: string): DirectoryCandidates | undefined {
  // A plain word must occur in one field. More complex spellings stay with the locale-aware matcher.
  const [local] = query.trim().split("@");
  const word = local.split(/[\s._-]+/).filter(part => /^[a-z0-9]+$|^[\u4e00-\u9fff]+$/i.test(part)).sort((a, b) => b.length - a.length)[0];
  return word ? { text: word.toLowerCase() } : undefined;
}

export interface MemberPage {
  query?: string;
  department?: string;
  activeOnly?: boolean;
  offset?: number;
  limit?: number;
}

export interface OrganizationRepository extends AdminRoleRepository {
  /** Lets designated reads join the active database transaction. */
  withTransactionReads?<T>(work: () => Promise<T>): Promise<T>;
  organization(id: string): Promise<Organization | undefined>;
  /** Every organization of the deployment, with how many active members each has. */
  organizations(): Promise<(Organization & { members: number })[]>;
  putOrganization(organization: Organization & { createdBy: string }): Promise<void>;
  setJoinPolicy(id: string, policy: JoinPolicy): Promise<void>;
  /** Sets who sees a group's members (PE2). */
  setGroupMembers(id: string, visibility: GroupMembersVisibility): Promise<void>;
  rename(id: string, name: string): Promise<void>;
  /** The organizations that let in everyone the deployment lets sign in. */
  openOrganizations(): Promise<string[]>;

  /** A person's memberships, in the order they joined. */
  membershipsOf(userId: string): Promise<MembershipOf[]>;
  member(workspace: string, userId: string): Promise<Member | undefined>;
  /** All members by name, or a candidate set with only searchable fields and visibility flags for the directory. */
  members(workspace: string, userIds?: string[], candidates?: DirectoryCandidates): Promise<Member[]>;
  /** A filtered page of non-departed members, in the same name and user ID order as members(). */
  memberPage(workspace: string, page: MemberPage, userIds?: string[]): Promise<Member[]>;
  /** Follow active manager edges inside this organization, excluding the starting member. */
  reportIds(workspace: string, manager: string): Promise<string[]>;
  /** Only the active roles of the requested users. Callers look them up by user ID. */
  activeRoles(workspace: string, userIds: string[]): Promise<ActiveMemberRole[]>;
  /** Makes a person a member, or changes their role and state; the date they joined stays. */
  putMember(workspace: string, userId: string, role: WorkspaceRole, state: MembershipState, source: string, now: number, destination?: AcceptedDestination): Promise<void>;
  /** The accepted invitation's private reference, only on the active membership created by that invitation. */
  arrival(workspace: string, userId: string): Promise<InvitationDestination | undefined>;
  acceptedDestination(workspace: string, userId: string): Promise<AcceptedDestination | undefined>;
  removeMember(workspace: string, userId: string): Promise<void>;
  /** Marks a member as departed, recording who offboarded them, when, and their frozen profile snapshot (OFF1). */
  offboardMember(workspace: string, userId: string, departedBy: string, departedAt: number, snapshot: MemberDepartureSnapshot): Promise<boolean>;
  /** Restores an un-erased departed member back to active with the given role, clearing departure metadata (OFF1). */
  rehireMember(workspace: string, userId: string, role: WorkspaceRole): Promise<boolean>;
  /** Permanently erases a departed member's personal snapshot fields and marks `erased_at` (OFF1). */
  eraseDepartedMember(workspace: string, userId: string, erasedAt: number): Promise<boolean>;
  /** Lists departed members of an organization with their archived snapshots, most recently departed first (OFF1). */
  formerMembers(workspace: string, options?: { query?: string; limit?: number; offset?: number }): Promise<{ members: MemberSnapshotRecord[]; total: number }>;
  /** Batch-reads members (active, suspended, departed, erased) together with any archived snapshot department paths (OFF1). */
  memberSnapshots(workspace: string, userIds: string[]): Promise<MemberSnapshotRecord[]>;
  /** Sets or, with `undefined`, removes how a member's name is read. Answers whether they are a member. */
  setReading(workspace: string, userId: string, reading: string | undefined): Promise<boolean>;
  /** How many active owners the organization has. */
  owners(workspace: string): Promise<number>;
  /** Active members other than guests, for pooled storage checks without reading directory profiles. */
  licensedSeats?(workspace: string): Promise<number>;

  invitations(workspace: string): Promise<Invitation[]>;
  invitation(id: string): Promise<Invitation | undefined>;
  /** The invitations to an address that have not expired, with what the invited person is shown. */
  invitationsFor(email: string, now: number): Promise<InvitationFor[]>;
  /** Adds an invitation, or renews the one to the same address in the same organization. */
  putInvitation(invitation: Invitation, destination?: InvitationDestination): Promise<void>;
  removeInvitation(id: string): Promise<void>;
  /** Gives an invitation a link, by the SHA-256 of its token. Renewing the invitation takes the link away. */
  setInvitationLink(id: string, linkHash: string): Promise<void>;
  /** The invitation a link carries, while it has not expired. */
  invitationByLink(linkHash: string, now: number): Promise<InvitationFor | undefined>;
  /** Takes the invitation a link carries, once: it is gone afterwards, whoever asks at the same time. */
  takeInvitationByLink(linkHash: string, now: number): Promise<InvitationFor | undefined>;

  domains(workspace: string): Promise<OrganizationDomain[]>;
  domain(domain: string): Promise<OrganizationDomain | undefined>;
  putDomain(domain: OrganizationDomain): Promise<void>;
  removeDomain(domain: string): Promise<void>;

  /** Trusted partner domains allowlisted by an organization (BP18, ADP-040), sorted by domain. */
  trustedDomains(workspace: string): Promise<TrustedDomain[]>;
  trustedDomain(workspace: string, domain: string): Promise<TrustedDomain | undefined>;
  putTrustedDomain(workspace: string, entry: TrustedDomain): Promise<void>;
  removeTrustedDomain(workspace: string, domain: string): Promise<boolean>;

  groups(workspace: string, groupIds?: string[]): Promise<Group[]>;
  group(workspace: string, id: string): Promise<Group | undefined>;
  /** Small PNG thumbnails are read separately from group lists and policy lookups. */
  groupAvatars(workspace: string, ids: string[]): Promise<Map<string, string>>;
  setGroupAvatar(workspace: string, id: string, png: string | null): Promise<void>;
  groupByEmail(workspace: string, email: string): Promise<Group | undefined>;
  putGroup(group: Omit<Group, "memberCount" | "membershipLocked" | "membershipLockSettings">): Promise<void>;
  removeGroup(workspace: string, id: string): Promise<void>;
  groupMembers(workspace: string, group: string): Promise<GroupMember[]>;
  addGroupMember(workspace: string, group: string, kind: GroupMember["kind"], id: string, role?: GroupRole): Promise<void>;
  setGroupMemberRole(workspace: string, group: string, userId: string, role: GroupRole): Promise<boolean>;
  groupMemberRole(workspace: string, group: string, userId: string): Promise<GroupRole | undefined>;
  /** Only direct appointments carry management duties, even in nested groups. */
  groupResponsibilities(workspace: string, userId: string, groupId?: string): Promise<MemberResponsibilities["groups"]>;
  removeGroupMember(workspace: string, group: string, kind: GroupMember["kind"], id: string): Promise<void>;
  /** Atomically replaces all direct user members of a system-managed department or dynamic group (DEP-022; BP57 Step C). */
  setGroupUserMembers(workspace: string, group: string, userIds: string[]): Promise<void>;
  /** All direct group membership edges in `workspace` (used for topological dynamic group sync and Access Review). */
  allGroupMemberEdges(workspace: string): Promise<{ groupId: string; memberKind: "user" | "group"; memberId: string }[]>;
  /** Lists all dynamic group rule definitions in `workspace` (BP57 Step C). */
  dynamicGroupRules(workspace: string): Promise<DynamicGroupRuleRecord[]>;
  /** Returns one dynamic group rule definition by group id (BP57 Step C). */
  dynamicGroupRule(workspace: string, groupId: string): Promise<DynamicGroupRuleRecord | undefined>;
  /** Creates or updates a dynamic group rule definition (BP57 Step C). */
  putDynamicGroupRule(record: DynamicGroupRuleRecord): Promise<DynamicGroupRuleRecord>;
  /** Updates `memberCount` and `lastEvaluatedAt` after recomputing a dynamic group (BP57 Step C). */
  updateDynamicGroupEvaluation(workspace: string, groupId: string, memberCount: number, lastEvaluatedAt: number): Promise<void>;
  /** Lists strictly administrator-managed member custom attributes (all members or one `userId`; BP57 Step C). */
  memberCustomAttributes(workspace: string, userId?: string): Promise<MemberCustomAttribute[]>;
  /** Creates or updates one administrator-managed member custom attribute (BP57 Step C). */
  putMemberCustomAttribute(entry: MemberCustomAttribute): Promise<void>;
  /** Removes one administrator-managed member custom attribute; returns whether a row was deleted. */
  removeMemberCustomAttribute(workspace: string, userId: string, key: string): Promise<boolean>;
  /** Every group a person is in, directly or through the groups that hold their groups. */
  groupsOf(workspace: string, userId: string): Promise<string[]>;
  /** Every group that holds a group, directly or further up: a group may not join one of these. */
  groupsHolding(workspace: string, group: string): Promise<string[]>;
  /** Group business settings (BP25). */
  groupPreferences(workspace: string, group: string): Promise<Map<string, GroupPreference>>;
  putGroupPreference(workspace: string, group: string, user: string, preference: GroupPreference): Promise<void>;
  groupJoinedAt(workspace: string, group: string, user: string): Promise<number | undefined>;
  groupSettings(workspace: string, groupId: string): Promise<GroupSettings | undefined>;
  allGroupSettings(workspace: string): Promise<Map<string, GroupSettings>>;
  putGroupSettings(settings: GroupSettings): Promise<void>;
  /** Group discussion topics & collaborative inbox (BP25). */
  groupTopics(workspace: string, groupId: string): Promise<GroupTopic[]>;
  groupTopic(workspace: string, groupId: string, topicId: string): Promise<GroupTopic | undefined>;
  putGroupTopic(topic: Omit<GroupTopic, "authorName" | "authorEmail" | "assigneeName" | "postCount">): Promise<void>;
  groupPosts(workspace: string, groupId: string, topicId: string): Promise<GroupPost[]>;
  groupPost(workspace: string, groupId: string, postId: string): Promise<GroupPost | undefined>;
  putGroupPost(post: Omit<GroupPost, "authorName" | "authorEmail">): Promise<void>;
  hasApprovedGroupPost(workspace: string, groupId: string, userId: string): Promise<boolean>;
  /** Group join requests (BP25). */
  groupJoinRequests(workspace: string, groupId: string, state?: GroupJoinRequestState): Promise<GroupJoinRequest[]>;
  groupJoinRequest(workspace: string, groupId: string, requestId: string): Promise<GroupJoinRequest | undefined>;
  pendingGroupJoinRequestFor(workspace: string, groupId: string, userId: string): Promise<GroupJoinRequest | undefined>;
  putGroupJoinRequest(request: Omit<GroupJoinRequest, "userName" | "userEmail">): Promise<void>;
  /** Admin-managed preset target audiences (BP25). */
  targetAudiences(workspace: string): Promise<TargetAudience[]>;
  targetAudience(workspace: string, id: string): Promise<TargetAudience | undefined>;
  putTargetAudience(audience: TargetAudience): Promise<void>;
  removeTargetAudience(workspace: string, id: string): Promise<boolean>;

  /** Lists departments in an organization, ordered by depth, sortOrder, name, id. */
  departments(workspace: string, options?: { includeArchived?: boolean }): Promise<Department[]>;
  /** Returns a single department by id within an organization. */
  department(workspace: string, id: string): Promise<Department | undefined>;
  /** Returns a department and all of its descendants by indexed ancestor-id path prefix. */
  departmentSubtree(workspace: string, path: string): Promise<Department[]>;
  /** Creates a department row. */
  createDepartment(department: Omit<Department, "displayPath" | "heads" | "directMemberCount">): Promise<void>;
  /** Updates a department's name, code, sortOrder, state, updatedAt and version. */
  updateDepartment(workspace: string, id: string, fields: { name: string; code?: string; sortOrder: number; state: DepartmentState; updatedAt: number; version: number }): Promise<void>;
  /** Sets or clears a department's linked Chat space id and descendant tracking mode (DEP-023). */
  setDepartmentChatSpace(workspace: string, id: string, chatSpaceId: string | null, includeDescendants: boolean, updatedAt: number, version: number): Promise<void>;
  /** Re-parents a department and atomically rewrites the ancestor-id path of its whole subtree. */
  moveDepartmentSubtree(workspace: string, id: string, newParentId: string | null, newSortOrder: number, oldPath: string, newPath: string, now: number): Promise<string[]>;
  /** Lists ordered heads of one department, or all departments in a workspace when departmentId is omitted. */
  departmentHeads(workspace: string, departmentId?: string): Promise<DepartmentHead[]>;
  /** Organization business heads in approval order. No administrative role is implied. */
  organizationHeads(workspace: string): Promise<string[]>;
  setOrganizationHeads(workspace: string, memberIds: readonly string[]): Promise<void>;
  /** Replaces the ordered heads of a department. */
  setDepartmentHeads(workspace: string, departmentId: string, memberIds: string[]): Promise<void>;
  /** Counts direct primary and secondary members of a department. */
  departmentMemberCount(workspace: string, departmentId: string): Promise<number>;
  /** Lists members of a department, optionally including all descendant departments. */
  departmentMembers(workspace: string, departmentId: string, includeDescendants: boolean): Promise<DepartmentMember[]>;
  /** Returns a member's primary and secondary department ids. */
  memberDepartments(workspace: string, userId: string): Promise<{ primaryDepartmentId: string | null; secondaryDepartmentIds: string[] }>;
  /** Returns primary and secondary department ids for members in a workspace. */
  allMemberDepartments(workspace: string, userIds?: string[]): Promise<Map<string, { primaryDepartmentId: string | null; secondaryDepartmentIds: string[] }>>;
  /** Replaces a member's primary and secondary departments atomically. */
  setMemberDepartments(workspace: string, userId: string, primaryDepartmentId: string | null, secondaryDepartmentIds: string[], now: number): Promise<void>;
  /** Updates a member's profile fields (title, managerId, employeeId, costCenter). Returns whether the member exists. */
  updateMemberProfile(workspace: string, userId: string, profile: MemberProfileFields): Promise<boolean>;
  /** Updates directory administration fields on a member (phone, location, hiddenFromDirectory, customAttributes; BP38). */
  updateDirectoryProfile(
    workspace: string,
    userId: string,
    profile: {
      phone?: string | null;
      location?: string | null;
      hiddenFromDirectory?: boolean;
      customAttributes?: Record<string, DirectoryAttributeValue> | null;
    },
  ): Promise<boolean>;
  /** Lists custom directory attribute definitions for an organization (BP38). */
  directoryAttributes(workspace: string): Promise<DirectoryAttributeDefinition[]>;
  /** Returns one custom directory attribute definition by key within an organization (BP38). */
  directoryAttribute(workspace: string, key: string): Promise<DirectoryAttributeDefinition | undefined>;
  /** Creates or updates a custom directory attribute definition (BP38). */
  putDirectoryAttribute(attribute: DirectoryAttributeDefinition): Promise<void>;
  /** Deletes a custom directory attribute definition by key (BP38). Returns whether a row was deleted. */
  removeDirectoryAttribute(workspace: string, key: string): Promise<boolean>;

  /** Lists all delegated department admin scopes in an organization. */
  adminScopes(workspace: string): Promise<AdminScope[]>;
  /** Returns one delegated department admin scope by id within an organization. */
  adminScope(workspace: string, id: string): Promise<AdminScope | undefined>;
  /** Creates or updates a delegated department admin scope row. */
  putAdminScope(scope: Omit<AdminScope, "principalName" | "principalEmail">): Promise<void>;
  /** Removes a delegated department admin scope by id. Returns whether a row was deleted. */
  removeAdminScope(workspace: string, id: string): Promise<boolean>;

  /** Lists all functional organization roles in an organization with active holder counts (BP57 Step B). */
  orgRoles(workspace: string): Promise<OrganizationRole[]>;
  /** Returns one functional organization role by id within an organization. */
  orgRole(workspace: string, id: string): Promise<OrganizationRole | undefined>;
  /** Returns one functional organization role by case-insensitive name within an organization. */
  orgRoleByName(workspace: string, name: string): Promise<OrganizationRole | undefined>;
  /** Creates a functional organization role definition. */
  createOrgRole(role: OrganizationRole): Promise<OrganizationRole>;
  /** Updates a functional organization role definition, checking expectedVersion when supplied. */
  updateOrgRole(role: OrganizationRole, expectedVersion?: number): Promise<OrganizationRole>;
  /** Deletes a functional organization role (cascades holders and SoD conflicts). */
  deleteOrgRole(workspace: string, id: string): Promise<boolean>;
  /** Distinct functional roles held by an active non-guest at the root or in active departments. */
  activeOrgRoleIds(workspace: string, userId: string): Promise<string[]>;
  /** Lists functional organization role holders, optionally filtered by roleId, departmentId, or userId. */
  orgRoleHolders(workspace: string, filter?: { roleId?: string; departmentId?: string | null; userId?: string }): Promise<OrganizationRoleHolder[]>;
  /** Returns one organization role holder assignment by id. */
  orgRoleHolder(workspace: string, id: string): Promise<OrganizationRoleHolder | undefined>;
  /** Creates or updates a holder assignment for (workspace, roleId, departmentId, userId). */
  putOrgRoleHolder(holder: Omit<OrganizationRoleHolder, "roleName" | "departmentName" | "departmentPath" | "userName" | "userEmail">): Promise<OrganizationRoleHolder>;
  /** Removes an organization role holder assignment by id. */
  removeOrgRoleHolder(workspace: string, id: string): Promise<boolean>;
  /** Lists all Separation of Duties conflict pairs configured in an organization. */
  orgRoleConflicts(workspace: string): Promise<OrganizationRoleConflict[]>;
  /** Returns one Separation of Duties conflict pair by id. */
  orgRoleConflict(workspace: string, id: string): Promise<OrganizationRoleConflict | undefined>;
  /** Creates or updates a Separation of Duties conflict pair (roleAId < roleBId). */
  putOrgRoleConflict(conflict: Omit<OrganizationRoleConflict, "roleAName" | "roleBName">): Promise<OrganizationRoleConflict>;
  /** Removes a Separation of Duties conflict pair by id. */
  removeOrgRoleConflict(workspace: string, id: string): Promise<boolean>;

  /** Lists starter pack application records for an organization, oldest applied first (migration 698). */
  starterPacks(workspace: string): Promise<AppliedStarterPack[]>;
  /** Reads one starter pack application record for an organization. */
  starterPack(workspace: string, packId: StarterPackId): Promise<AppliedStarterPack | undefined>;
  /** Inserts or updates a starter pack application or removal record for an organization. */
  putStarterPack(entry: AppliedStarterPack): Promise<void>;

  /**
   * Runs `change` so that either all of what it stores is kept or none of it. `change` reads and writes
   * through the repository it is handed, which works inside the transaction. The one outside does not.
   */
  atomically<T>(change: (store: OrganizationRepository) => Promise<T>): Promise<T>;
}

/** The store of organizations. The server entry binds the database layer's answer to it. */
export const ORGANIZATION_REPOSITORY = token<OrganizationRepository>("organization.repository", "the store of organizations and their members");
