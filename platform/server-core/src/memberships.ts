import type { User } from "@open-workspace/core/api";
import type { ExecutionContext } from "@open-workspace/core/context";
import type { ExpandedGroupMember, GroupModerationPolicy } from "@open-workspace/core/groups";
import type { AdminScope, DelegatableAdminPrivilege, ScimEnterpriseUserInput } from "@open-workspace/core/departments";
import type { GroupKind, InvitationDestination, MembershipState, PendingInvitation, WorkspaceRole, WorkspaceSummary } from "@open-workspace/core/organization";
import { token } from "./module.ts";

/*
 * Which organizations a person belongs to, for whoever turns a request into a principal: the accounts module when
 * people sign in, the server entry when there are no accounts. The organization module answers it and keeps the
 * organizations, memberships and invitations; the accounts module keeps only people and sessions. Neither imports
 * the other: both name this port.
 */
/** Historical display snapshot of a member (active, suspended, departed, or erased), honoring departed-avatar privacy policy (AGV0, OFF1). */
export interface MemberDisplayInfo {
  userId: string;
  name: string;
  email?: string;
  picture?: string;
  state: "active" | "suspended" | "departed" | "erased";
  departedAt?: number;
  title?: string;
  departmentPath?: string;
}

/** Modules contribute their own duties to the same preview and membership transaction. */
export interface MemberDuties {
  preview(workspace: string, userId: string): Promise<import("@open-workspace/core/organization").MemberResponsibility[]>;
  release(context: ExecutionContext, userId: string, reason: "suspended" | "leaving"): Promise<void>;
}

export interface Memberships {
  registerDuties?(provider: MemberDuties): void;
  /** Reads membership inside the database transaction that is already active. */
  withTransactionReads?<T>(work: () => Promise<T>): Promise<T>;
  /** The organizations a person is an active member of, in the order they joined. */
  of(userId: string): Promise<WorkspaceSummary[]>;
  /** Current active organization owners and administrators for fallback review. */
  administrators?(workspace: string): Promise<string[]>;
  /** All member user ids of an organization (used by per-app data exporters). */
  memberIds?(workspace: string): Promise<string[]>;
  /** The active organization roles of these people, read together for a membership roster. */
  roles?(workspace: string, userIds: string[]): Promise<Map<string, WorkspaceRole>>;
  /**
   * A person's role and state in an organization whatever the state, active, suspended or departed: for an administrator's act
   * on a member that must know the member's place even while they are suspended or departed (BP18, OFF1). `undefined` for someone who
   * is not a member at all.
   */
  membership?(workspace: string, userId: string): Promise<{ role: WorkspaceRole; state: MembershipState; departedAt?: number; erasedAt?: number } | undefined>;
  /**
   * Historical display snapshots for a batch of member ids (including departed and erased members), honoring the
   * organization's `organization.departed.showAvatar` privacy setting (AGV0, OFF1, OFF2).
   */
  memberDisplay?(workspace: string, userIds: string[]): Promise<Map<string, MemberDisplayInfo>>;
  /** Names, pictures and active roles from one roster read. Omits department lookups. */
  memberLabels?(workspace: string, userIds: string[]): Promise<{ displays: Map<string, MemberDisplayInfo>; roles: Map<string, WorkspaceRole> }>;
  /**
   * The mail addresses among these that belong to an active member of the organization, each with that member's
   * role, in lower case. An address counts only where an account holds it verified (`ACCOUNT_ADDRESSES`), so that an
   * address nobody proved is never taken for a member's. For a grant limited to the organization (AGP-020, AGP-025).
   */
  membersByAddress?(workspace: string, addresses: string[]): Promise<Map<string, WorkspaceRole>>;
  /** Active member role for a profile email in `workspace` (case-insensitive, including link-joined members). */
  memberRoleByEmail?(workspace: string, email: string): Promise<WorkspaceRole | undefined>;
  /**
   * Called each time someone signs in, once their account is stored. Accepts what the organizations' rules accept
   * for them: invitations to their verified address, a verified domain of theirs, an organization open to everyone
   * the deployment admits. A deployment's administrator who signs in while the first organization has no owner
   * becomes its owner. When `workspace` is given (organization-configured SSO), admission is strictly scoped to that
   * single organization and never admits the person to any other organization.
   */
  admit(person: { user: User; emailVerified: boolean; administrator?: boolean; workspace?: string }, now: number): Promise<void>;
  /**
   * Answers which organization claims `domain` in `workspace_domains` and whether it is verified, so an organization's
   * SSO provider cannot claim a domain verified by another organization (BP18, ADP-060).
   */
  domainOwner?(domain: string): Promise<{ workspace: string; verified: boolean } | undefined>;
  /** Invitations waiting for a person's verified address. */
  invitations(person: { user: User; emailVerified: boolean }, now: number): Promise<PendingInvitation[]>;
  /** Accepts or declines an invitation addressed to the person; answers with the organization joined, if any. */
  answer(person: { user: User; emailVerified: boolean }, invitation: string, accept: boolean, now: number): Promise<(WorkspaceSummary & { invitationDestination?: InvitationDestination }) | undefined>;
  /** The caller's accepted destination in their active organization, only while they can open it. */
  arrival?(context: ExecutionContext): Promise<InvitationDestination | undefined>;
  /** Re-read the two current members and the resource both may still open for this specific accepted arrival. */
  partnerForWork?(workspace: string, invitee: string, arrivalEvent: string): Promise<{ inviter: string; destination: InvitationDestination } | undefined>;

  /** The organization a deployment without accounts works in, with its one person as its owner. */
  local(): Promise<WorkspaceSummary>;
  /** Whether a group belongs to this organization. */
  groupExists?(workspace: string, groupId: string): Promise<boolean>;
  /** Returns basic group classification (kind, linked department, and subtree flag if any) for policy authorization. */
  groupInfo?(workspace: string, groupId: string): Promise<{ id: string; kind: GroupKind; policyOnly?: boolean; departmentId?: string; includeDescendants?: boolean } | undefined>;
  /** Whether a group or any nested child group inside it allows self-joining or join requests (`joinPolicy !== "invited_only"`). */
  groupAllowsSelfJoin?(workspace: string, groupId: string): Promise<boolean>;
  /** Whether an active department belongs to this organization. */
  departmentExists?(workspace: string, departmentId: string): Promise<boolean>;
  /** Ordered ancestor department ids (root to leaf) for a department or a member's primary department. */
  previewDepartments?(workspace: string, userId: string, assignment: import("@open-workspace/core/access-review").DepartmentAssignment):
    Promise<{ departments: string[]; groups: string[]; direct: string[]; audiences: string[] }>;
  /** Direct memberships for audience checks, without loading everyone in each department. */
  memberDepartments?(workspace: string, userId: string): Promise<{ primaryDepartmentId: string | null; secondaryDepartmentIds: string[] }>;
  departmentChain?(workspace: string, target: { department?: string; user?: string }): Promise<string[]>;
  /** Lists active departments with parent references and display paths for cross-module policies such as data regions (BP38). */
  listDepartments?(workspace: string): Promise<{ id: string; parentId: string | null; name: string; displayPath: string }[]>;
  /** Returns the active manager's user id for `userId` in `workspace`, or undefined when none is assigned or active (BP51/BP55). */
  managerOf?(workspace: string, userId: string): Promise<string | undefined>;
  /** Active signatories at the organization root, independent of the organization's administrators. */
  organizationHeadsOf?(workspace: string): Promise<string[]>;
  /** Returns the ordered active department head user ids for `departmentId` in `workspace` (BP51/BP55). */
  departmentHeadsOf?(workspace: string, departmentId: string): Promise<string[]>;
  /**
   * Returns active non-guest heads of `departmentId` and holders of delegated `departments.manage`
   * admin scopes covering `departmentId` (directly, via an ancestor `includeDescendants` scope, or via a group).
   */
  departmentAdminUsers?(workspace: string, departmentId: string): Promise<string[]>;
  /**
   * Idempotently ensures `userId` has at least an active `"guest"` membership in `workspace`
   * (never downgrades an existing active member/admin/owner, and refuses suspended members).
   */
  admitGuest?(workspace: string, userId: string): Promise<void>;
  /** Active direct and indirect reports in this workspace, excluding the manager. */
  reportIds?(workspace: string, manager: string): Promise<string[]>;
  /** Directory profile attributes (title, manager, primary department, cost center) for active members (BP55). */
  memberProfiles?(
    workspace: string,
    userIds?: string[],
  ): Promise<Map<string, {
    userId: string;
    name: string;
    email?: string;
    title?: string;
    managerId?: string | null;
    primaryDepartmentId?: string | null;
    costCenter?: string;
    employeeId?: string;
  }>>;
  /** Active delegated department admin scopes held by a user (directly or via groups). */
  adminScopesFor?(workspace: string, userId: string): Promise<AdminScope[]>;
  /** Checks whether `userId` has delegated `privilege` over `departmentId`; returns the matching scope for audit, or undefined. */
  checkDepartmentAdmin?(
    workspace: string,
    userId: string,
    departmentId: string,
    privilege: DelegatableAdminPrivilege,
    options?: { requireDescendants?: boolean },
  ): Promise<{ scopeId: string; role: string; departmentId: string; includeDescendants: boolean } | undefined>;
  /** Checks whether `userId` has delegated `privilege` over `targetUserId` (primary department in scope, never org admins). */
  checkMemberAdmin?(workspace: string, userId: string, targetUserId: string, privilege: DelegatableAdminPrivilege): Promise<{ scopeId: string; role: string; departmentId: string; includeDescendants: boolean } | undefined>;
  /** Member user ids whose primary department falls inside `userId`'s scopes with `privilege`, or undefined if none. */
  scopedMemberIds?(workspace: string, userId: string, privilege: DelegatableAdminPrivilege): Promise<string[] | undefined>;
  /**
   * Maps inbound SCIM 2.0 enterprise user attributes (`department`, `manager`, `employeeNumber`, `costCenter`, `title`)
   * into the organization's department tree and member profile (BP51 Step C; DEP-027, DAT-12).
   */
  applyScimEnterpriseUser?(
    context: ExecutionContext,
    userId: string,
    input: ScimEnterpriseUserInput | Record<string, unknown>,
  ): Promise<{ primaryDepartmentId: string | null; managerId: string | null; title?: string; employeeId?: string; costCenter?: string }>;
  /** The groups of an organization a person is in, directly or through other groups. */
  groupsOf(workspace: string, userId: string): Promise<string[]>;
  /** The display names of these organization groups, by group id, for directory-backed summaries such as join request advice (AGH-221). */
  groupNames?(workspace: string, groupIds: string[]): Promise<Map<string, string>>;
  /** Active non-suspended member user ids in `groupId`, expanding nested groups transitively (BP25). */
  mailGroup?(workspace: string, groupId: string, user?: string): Promise<{
    name: string; email: string; member: boolean; manager: boolean;
    distributionEnabled?: boolean; moderationPolicy?: GroupModerationPolicy;
    members?: Pick<ExpandedGroupMember, "userId" | "name" | "role">[];
    managers: { user: string; email: string }[]; recipients: { user: string; email: string }[];
  } | undefined>;
  groupMemberUsers?(workspace: string, groupId: string): Promise<string[]>;
  /** Filter by both discoverability and permission to identify group members. */
  visibleMembershipNames?(context: ExecutionContext, groupIds: string[]): Promise<Map<string, string>>;
  canManageGroup?(context: ExecutionContext, groupId: string): Promise<boolean>;
  /** Spaces exclusively managed by the department tree cannot take other membership sources. */
  departmentSpaceIds?(workspace: string): Promise<Set<string>>;
  /** Whether `context`'s caller is allowed to see the members of `groupId` (honors guest refusal and `organization.groupMembers`, BP25). */
  canSeeGroupMembers?(context: ExecutionContext, groupId: string): Promise<boolean>;
  /**
   * Preflights and expands any workspace distribution group email addresses in `addresses` for `context` (BP25).
   * Enforces guest refusal, `postPolicy`, moderation hold (pending groups return `recipients: []` so they are
   * excluded from outbound SMTP until approved), loop stripping of group addresses, and recipient caps.
   */
  expandGroupAddresses?(context: ExecutionContext, addresses: string[], ownsAddress?: (address: string) => Promise<boolean>): Promise<{
    expanded: string[];
    matchedGroups: { id: string; name: string; email: string; recipients: string[]; moderationState: "approved" | "pending" }[];
  }>;
  /** Archives an email sent to a workspace group address into that group's discussion / collaborative inbox (BP25). */
  deliverToGroup?(context: ExecutionContext, input: { groupEmail: string; subject: string; body: string; topicId?: string; externalSender?: string; sentAsGroup?: boolean }): Promise<{
    groupId: string;
    topicId: string;
    postId: string;
    moderationState: "approved" | "pending" | "rejected";
  } | undefined>;
  /** Preset target audience ids that `userId` belongs to in `workspace` (active non-guest members only; BP25). */
  audiencesOf?(workspace: string, userId: string): Promise<string[]>;
  /** Whether a preset target audience exists in `workspace` (BP25). */
  audienceExists?(workspace: string, audienceId: string): Promise<boolean>;
  /** Display names of preset target audiences by id (BP25). */
  audienceNames?(workspace: string, audienceIds: string[]): Promise<Map<string, string>>;
  /**
   * Lists members with role, state and primary department path for cross-app Access Review and S.1 cohort reporting.
   */
  listMembersForReview?(workspace: string): Promise<{
    userId: string;
    name: string;
    email?: string;
    role: WorkspaceRole;
    state: MembershipState;
    primaryDepartmentId?: string | null;
    secondaryDepartmentIds?: string[];
    primaryDepartmentPath?: string;
  }[]>;
  /**
   * Lists groups with kind (`standard`, `department`, `dynamic`), department reference, rule expression,
   * and direct child group IDs for transitive Access Review explanation chains (BP57 Step D).
   */
  listGroupsForReview?(workspace: string): Promise<{
    id: string;
    name: string;
    kind: GroupKind;
    departmentId?: string;
    includeDescendants?: boolean;
    ruleExpression?: string;
    email?: string; policyOnly?: boolean;
    directUserIds: string[];
    directChildGroupIds: string[];
  }[]>;
  /**
   * Lists active member user IDs belonging to a department (either with descendants or direct only),
   * for S.1 cohort reporting and Access Review (BP57 Step D / Part S.1).
   */
  departmentMemberUserIds?(workspace: string, departmentId: string, includeDescendants?: boolean): Promise<string[]>;
  /**
   * Lists active member user IDs belonging to a preset target audience, for Access Review (BP57 Step D).
   */
  audienceMemberUsers?(workspace: string, audienceId: string): Promise<string[]>;
  /**
   * Returns directory attribute names and custom keys currently referenced by active dynamic group rules
   * so `admin.setting.change` can refuse making any referenced attribute self-editable (BP57 Step C).
   */
  dynamicGroupReferencedFields?(workspace: string): Promise<{ attributes: string[]; customKeys: string[] }>;
  /**
   * Who these people are, as their organization shows them: name, address and picture. For the names beside a
   * comment, a version and a cursor. Someone who is not a member is left out.
   */
  people(workspace: string, userIds: string[]): Promise<Person[]>;
  /**
   * An invitation a link carries, by the SHA-256 of the link's token, while it is unused and has not expired (K7).
   * Accounts of the workspace's own are made from such a link.
   */
  invitationLink?(tokenHash: string, now: number): Promise<InvitationLink | undefined>;
  /**
   * Takes the invitation a link carries, once: the person joins its organization with its role. Answers the
   * organization joined, or `undefined` when the link was used, withdrawn or has expired.
   */
  redeemLink?(tokenHash: string, user: User, now: number): Promise<WorkspaceSummary | undefined>;
}

/** What an invitation link is for, before it is taken. */
export interface InvitationLink { workspace: string; workspaceName: string; invitedByName: string; email: string; role: WorkspaceRole }

/** A member as other members see them. */
export interface Person { id: string; name: string; email?: string; picture?: string }

/** The organization module provides it. */
export const MEMBERSHIPS = token<Memberships>("workspace.memberships", "which organizations a person belongs to");

/**
 * Whose verified address an address is: the accounts module keeps people and their addresses, the organization module
 * who belongs where, and the answer to "is this address a member's" needs both. The accounts module answers this and
 * the organization module asks it, so that neither reads the other's tables.
 */
export interface AccountAddresses {
  /** The accounts that hold each of these addresses verified, by the address in lower case. An address no account holds verified is left out. */
  accountsOf(addresses: string[]): Promise<Map<string, string[]>>;
}
export const ACCOUNT_ADDRESSES = token<AccountAddresses>("workspace.account-addresses", "which accounts hold a mail address verified", "on-use");

/** Picks the organization a request works in: the one its session chose while still a member, else the first. */
export function chosen(workspaces: WorkspaceSummary[], preferred: string | undefined): WorkspaceSummary | undefined {
  return workspaces.find((workspace) => workspace.id === preferred) ?? workspaces[0];
}
