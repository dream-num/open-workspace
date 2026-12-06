import type {
  OrganizationRole,
  OrganizationRoleConflict,
  ResolvedRoleHolders,
} from "@open-workspace/core/org-roles";
import { token } from "./module.ts";

/*
 * Cross-module port for functional organization roles (BP57 Step B; decision 0076; ROL-BP-005 to ROL-BP-007).
 * Provided by `modules/organization/server` and consumed optionally (`lookup: "on-use"`) by:
 * - `modules/authorization`: expands `organization.role:<id>` subjects in check / reach / explain / grantedTo;
 * - `modules/automation`: authorizes BP52 data node grants addressed to `organization.role`;
 * - `modules/approvals` (BP55) and Flows: resolves department holders and DoA `approvalLimit`.
 */

export interface OrganizationRolesPort {
  /** Whether an organization role exists in `workspace`. */
  roleExists(workspace: string, roleId: string): Promise<boolean>;
  /** Display names of these organization roles by id. */
  roleNames(workspace: string, roleIds: string[]): Promise<Map<string, string>>;
  /**
   * Distinct organization role ids currently held by `userId` in `workspace` (active non-guest members only).
   * Used by the authorization service to expand `organization.role:<id>` grants immediately.
   */
  rolesHeldBy(workspace: string, userId: string): Promise<string[]>;
  /** Reads a single organization role definition by id. */
  getRole(workspace: string, roleId: string): Promise<OrganizationRole | undefined>;
  /** Lists all organization role definitions in `workspace`. */
  listRoles(workspace: string): Promise<OrganizationRole[]>;
  /**
   * Resolves effective active holders and `approvalLimit` for `(roleId, departmentId)` using Workday-style
   * inheritance: direct department holders first, else nearest ancestor with `department_and_below`,
   * else organization root default (`departmentId: null`).
   */
  resolveHolders(workspace: string, roleId: string, departmentId: string | null): Promise<ResolvedRoleHolders | undefined>;
  /**
   * Whether `userId` currently holds `roleId`. When `departmentId` is provided (including `null` for root),
   * checks whether `userId` is among the resolved effective holders for that department; when omitted, checks
   * whether `userId` holds `roleId` anywhere in the organization.
   */
  holdsRole(workspace: string, userId: string, roleId: string, departmentId?: string | null): Promise<boolean>;
  /** Returns the Separation of Duties conflict rule between `roleAId` and `roleBId`, if configured. */
  conflictsBetween(workspace: string, roleAId: string, roleBId: string): Promise<OrganizationRoleConflict | undefined>;
  /**
   * Lists all organization role holder assignments in `workspace` enriched with role name, department path,
   * and holder user details, for cross-app Access Review explanation chains (`ROL-BP-AT-06`).
   */
  listHoldersForReview?(workspace: string): Promise<{
    roleId: string;
    roleName: string;
    userId: string;
    departmentId: string | null;
    departmentName?: string;
    departmentPath?: string;
    scope: "department_only" | "department_and_below";
    approvalLimit?: number | null;
  }[]>;
}

/** Provided by `modules/organization`. Consumed on-use by authorization, automation, approvals and other modules. */
export const ORGANIZATION_ROLES = token<OrganizationRolesPort>(
  "workspace.organization-roles",
  "functional organization roles, department holders, inheritance resolution, and separation of duties",
  "on-use",
);
