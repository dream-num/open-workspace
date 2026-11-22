import type {
  Group, GroupAdministrator, GroupMember, Invitation, JoinPolicy, Member, MembershipState, Organization, OrganizationDomain, WorkspaceRole,
} from "@open-workspace/core/organization";
import { token } from "@open-workspace/server-core/module";

/*
 * What the organization module asks of a database. The SQL that answers it lives with each database
 * (platform/database/src/sqlite/organization.ts, postgres/organization.ts). People themselves, their names and
 * addresses, are the accounts module's; this store reads them where a member is shown.
 */

/** A membership as a person's own list shows it. */
export interface MembershipOf { workspace: string; name: string; role: WorkspaceRole; state: MembershipState }

/** An invitation with what its invited person is shown of it. */
export interface InvitationFor extends Invitation { workspaceName: string; invitedByName: string }

export interface OrganizationRepository {
  organization(id: string): Promise<Organization | undefined>;
  /** Every organization of the deployment, with how many active members each has. */
  organizations(): Promise<(Organization & { members: number })[]>;
  putOrganization(organization: Organization & { createdBy: string }): Promise<void>;
  setJoinPolicy(id: string, policy: JoinPolicy): Promise<void>;
  rename(id: string, name: string): Promise<void>;
  /** The organizations that let in everyone the deployment lets sign in. */
  openOrganizations(): Promise<string[]>;

  /** A person's memberships, in the order they joined. */
  membershipsOf(userId: string): Promise<MembershipOf[]>;
  member(workspace: string, userId: string): Promise<Member | undefined>;
  /** The organization's members with their names and addresses, by name. */
  members(workspace: string): Promise<Member[]>;
  /** Makes a person a member, or changes their role and state; the date they joined stays. */
  putMember(workspace: string, userId: string, role: WorkspaceRole, state: MembershipState, source: string, now: number): Promise<void>;
  /** Takes a person out of the organization, and out of administering its groups. */
  removeMember(workspace: string, userId: string): Promise<void>;
  /** How many active owners the organization has. */
  owners(workspace: string): Promise<number>;

  invitations(workspace: string): Promise<Invitation[]>;
  invitation(id: string): Promise<Invitation | undefined>;
  /** The invitations to an address that have not expired, with what the invited person is shown. */
  invitationsFor(email: string, now: number): Promise<InvitationFor[]>;
  /** Adds an invitation, or renews the one to the same address in the same organization. */
  putInvitation(invitation: Invitation): Promise<void>;
  removeInvitation(id: string): Promise<void>;

  domains(workspace: string): Promise<OrganizationDomain[]>;
  domain(domain: string): Promise<OrganizationDomain | undefined>;
  putDomain(domain: OrganizationDomain): Promise<void>;
  removeDomain(domain: string): Promise<void>;

  groups(workspace: string): Promise<Group[]>;
  group(workspace: string, id: string): Promise<Group | undefined>;
  putGroup(group: Omit<Group, "memberCount">): Promise<void>;
  removeGroup(workspace: string, id: string): Promise<void>;
  groupMembers(workspace: string, group: string): Promise<GroupMember[]>;
  addGroupMember(workspace: string, group: string, kind: GroupMember["kind"], id: string): Promise<void>;
  removeGroupMember(workspace: string, group: string, kind: GroupMember["kind"], id: string): Promise<void>;
  /** Every group a person is in, directly or through the groups that hold their groups. */
  groupsOf(workspace: string, userId: string): Promise<string[]>;
  /** Every group that holds a group, directly or further up: a group may not join one of these. */
  groupsHolding(workspace: string, group: string): Promise<string[]>;

  /** A group's administrators, by name (W16). They go with the group, and with their membership of the organization. */
  groupAdministrators(workspace: string, group: string): Promise<GroupAdministrator[]>;
  /** Makes a person an administrator of a group; making them one again keeps when and by whom it was first done. */
  putGroupAdministrator(workspace: string, group: string, userId: string, grantedBy: string, grantedAt: number): Promise<void>;
  removeGroupAdministrator(workspace: string, group: string, userId: string): Promise<void>;
  /** The groups a person administers in every organization, for their session and for what Admin lets them set. */
  administeredBy(userId: string): Promise<{ workspace: string; group: string }[]>;

  /**
   * Who a person worked with lately (PE1, PEO-003): someone they mentioned or shared with, or who did so to them. Kept
   * per pair with when it last happened, the newest replacing the older.
   */
  touch(workspace: string, userId: string, others: { kind: "person" | "group"; id: string }[], at: number): Promise<void>;
  /** A person's most recent, the newest first. */
  recent(workspace: string, userId: string, limit: number): Promise<{ kind: "person" | "group"; id: string; at: number }[]>;

  /**
   * Runs `change` so that either all of what it stores is kept or none of it. `change` reads and writes
   * through the repository it is handed, which works inside the transaction. The one outside does not.
   */
  atomically<T>(change: (store: OrganizationRepository) => Promise<T>): Promise<T>;
}

/** The store of organizations. The server entry binds the database layer's answer to it. */
export const ORGANIZATION_REPOSITORY = token<OrganizationRepository>("organization.repository", "the store of organizations and their members");
