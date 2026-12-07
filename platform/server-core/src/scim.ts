import type { ExecutionContext } from "@open-workspace/core/context";
import type { Group, Member, MembershipState, WorkspaceRole } from "@open-workspace/core/organization";
import { token } from "./module.ts";

/*
 * Cross-module ports for inbound SCIM 2.0 provisioning and bulk CSV onboarding (BP31).
 * Neither `modules/identity` nor `modules/organization` imports the other directly: both speak through these ports.
 */

export interface ScimUserRecord {
  userId: string;
  name: string;
  email?: string;
  role: WorkspaceRole;
  state: MembershipState;
  title?: string;
  managerId?: string;
  employeeId?: string;
  costCenter?: string;
  employeeType?: string;
  primaryDepartmentId?: string;
  primaryDepartmentPath?: string;
  joinedAt: number;
}

export interface ScimGroupRecord {
  id: string;
  name: string;
  email?: string;
  description?: string;
  kind?: Group["kind"];
  createdAt: number;
  members: { id: string; name: string; email?: string; kind: "user" | "group" }[];
}

export interface ScimDirectory {
  /** Lists all members in `workspace` with resolved department display paths. */
  listMembers(workspace: string): Promise<ScimUserRecord[]>;
  /** Gets one member in `workspace` with resolved department display path. */
  getMember(workspace: string, userId: string): Promise<ScimUserRecord | undefined>;
  /** Finds a member in `workspace` by normalized email address. */
  findMemberByEmail(workspace: string, email: string): Promise<ScimUserRecord | undefined>;
  /** Adds or updates a member in `workspace`, setting role/state/profile/department cleanly. Enforces last-owner protection. */
  upsertMember(
    context: ExecutionContext,
    input: {
      userId: string;
      role?: WorkspaceRole;
      state?: MembershipState;
      source: string;
      title?: string | null;
      managerId?: string | null;
      employeeId?: string | null;
      costCenter?: string | null;
      employeeType?: string | null;
      departmentPath?: string | null;
      createDepartments?: boolean;
    },
    now: number,
  ): Promise<ScimUserRecord>;
  /** Suspends (deactivates) a member in `workspace`, enforcing last-owner protection. */
  deactivateMember(context: ExecutionContext, userId: string, now: number): Promise<ScimUserRecord>;
  /** Lists all groups in `workspace` with their direct members. */
  listGroups(workspace: string): Promise<ScimGroupRecord[]>;
  /** Gets one group in `workspace` with its direct members. */
  getGroup(workspace: string, groupId: string): Promise<ScimGroupRecord | undefined>;
  /** Finds a group in `workspace` by case-insensitive display name. */
  findGroupByName(workspace: string, name: string): Promise<ScimGroupRecord | undefined>;
  /** Creates a group in `workspace` and populates initial user members. */
  createGroup(workspace: string, input: { name: string; description?: string; memberIds?: string[] }, now: number): Promise<ScimGroupRecord>;
  /** Replaces a group's name/description and optionally replaces its user member list. */
  updateGroup(workspace: string, groupId: string, input: { name?: string; description?: string; memberIds?: string[] }): Promise<ScimGroupRecord>;
  /** Adds or removes user members on a group. */
  patchGroupMembers(workspace: string, groupId: string, input: { add?: string[]; remove?: string[]; replace?: string[] }): Promise<ScimGroupRecord>;
  /** Deletes a group in `workspace`. */
  deleteGroup(workspace: string, groupId: string): Promise<boolean>;
}

/** Provided by `modules/organization` and consumed by `modules/identity` for SCIM 2.0 provisioning. */
export const SCIM_DIRECTORY = token<ScimDirectory>("workspace.scim-directory", "organization directory operations for SCIM 2.0 provisioning", "on-use");

export interface ProvisionedAccount {
  userId: string;
  email: string;
  name: string;
  created: boolean;
}

export interface AccountProvisioning {
  /** Looks up an existing user account by email without creating one. */
  findAccountByEmail(email: string): Promise<{ userId: string; email: string; name: string } | undefined>;
  /**
   * Ensures `userId` is not a deployment administrator, an account belonging to another organization, or
   * (unless `allowOwner` is true) an organization owner in `workspace`. Throws `WorkspaceError("forbidden")` otherwise.
   */
  assertNotProtectedAccount(workspace: string, userId: string, options?: { allowOwner?: boolean; allowMultiOrg?: boolean }): Promise<void>;
  /** Looks up an existing user account by email (refusing deployment admins and foreign-org accounts), or creates a verified account. */
  ensureAccount(workspace: string, input: { email: string; name: string }, now: number): Promise<ProvisionedAccount>;
  /** Updates a user's display name or email atomically while preserving picture and refusing protected or conflicting accounts. */
  updateAccount(workspace: string, userId: string, input: { name?: string; email?: string; allowOwner?: boolean }, now: number): Promise<void>;
  /** Immediately revokes active web sessions and OAuth app tokens for `userId` strictly in `workspace`. */
  revokeMemberSessions(workspace: string, userId: string, now: number): Promise<void>;
  /** Whether `workspace` currently has at least one active (non-revoked, non-expired) SCIM 2.0 provisioning token. */
  hasActiveScimConnection?(workspace: string, now?: number): Promise<boolean>;
}

const scimProvisioningSymbol = Symbol("scimProvisioning");

/** Marks an internal execution context as originating from inbound SCIM 2.0 provisioning sync (bypasses manual-edit department lock). */
export function withScimProvisioning<C extends ExecutionContext>(context: C): C {
  return Object.assign({ ...context }, { [scimProvisioningSymbol]: true });
}

/** True when `context` was stamped by inbound SCIM 2.0 provisioning sync. */
export function isScimProvisioning(context: ExecutionContext): boolean {
  return Boolean((context as ExecutionContext & { [scimProvisioningSymbol]?: boolean })[scimProvisioningSymbol]);
}

/** Provided by `modules/identity` and consumed by `modules/organization` for bulk CSV onboarding and session revocation. */
export const ACCOUNT_PROVISIONING = token<AccountProvisioning>("workspace.account-provisioning", "account provisioning and session revocation for directory onboarding", "on-use");

export type { Group, Member };
