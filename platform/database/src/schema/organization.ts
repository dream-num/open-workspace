import type { AdminScope, AdminScopeTarget, DelegatableAdminPrivilege, Department, DepartmentHead, DepartmentMember, DepartmentState } from "@open-workspace/core/departments";
import type { Group, GroupKind, Invitation, InvitationDestination, JoinPolicy, Member, MembershipState, Organization, OrganizationDomain, WorkspaceRole } from "@open-workspace/core/organization";
import type { TrustedDomain } from "@open-workspace/core/trusted-domains";
import type { Migration } from "./migration.ts";

/*
 * Organizations (W4): the organizations of a deployment, who belongs to each and in what role, the addresses
 * invited, the domains an organization holds, and its groups. A deployment starts with one organization, `default`,
 * that holds what it had before it had organizations: every account becomes its member and the deployment's
 * administrators its owners, and it lets in everyone the deployment lets sign in, as the deployment did until now. Organizations made later let in only whom they invite, or their domains.
 */
const tables = (time: "INTEGER" | "BIGINT") => `
  CREATE TABLE workspaces (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    join_policy TEXT NOT NULL DEFAULT 'invitation',
    created_at ${time} NOT NULL,
    created_by TEXT NOT NULL
  );
  CREATE TABLE memberships (
    workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    user_id TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    role TEXT NOT NULL,
    state TEXT NOT NULL DEFAULT 'active',
    source TEXT NOT NULL,
    joined_at ${time} NOT NULL,
    PRIMARY KEY (workspace_id, user_id)
  );
  CREATE INDEX memberships_user ON memberships (user_id);
  CREATE TABLE invitations (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    email TEXT NOT NULL,
    role TEXT NOT NULL,
    invited_by TEXT NOT NULL,
    created_at ${time} NOT NULL,
    expires_at ${time} NOT NULL,
    UNIQUE (workspace_id, email)
  );
  CREATE INDEX invitations_email ON invitations (email);
  CREATE TABLE workspace_domains (
    domain TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    verification TEXT NOT NULL,
    verified_at ${time},
    added_at ${time} NOT NULL
  );
  CREATE TABLE workspace_groups (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    email TEXT,
    description TEXT,
    created_at ${time} NOT NULL,
    UNIQUE (workspace_id, id)
  );
  CREATE TABLE workspace_group_members (
    workspace_id TEXT NOT NULL,
    group_id TEXT NOT NULL,
    member_kind TEXT NOT NULL,
    member_id TEXT NOT NULL,
    PRIMARY KEY (group_id, member_kind, member_id),
    FOREIGN KEY (workspace_id, group_id) REFERENCES workspace_groups (workspace_id, id) ON DELETE CASCADE
  );
  CREATE INDEX workspace_group_members_member ON workspace_group_members (workspace_id, member_kind, member_id);
`;

/** What a deployment held before organizations becomes the first one's. */
const firstOrganization = (now: string) => `
  INSERT INTO workspaces (id, name, join_policy, created_at, created_by) VALUES ('default', 'My organization', 'anyone', ${now}, 'system');
  INSERT INTO memberships (workspace_id, user_id, role, state, source, joined_at)
    SELECT 'default', users.id,
      CASE WHEN users.id IN (SELECT user_id FROM administrators WHERE user_id IS NOT NULL) THEN 'owner' ELSE 'member' END,
      'active', 'migrated', users.created_at
    FROM users;
`;

// An organization member can administer a group without becoming a member of it. Both references
// include the workspace so no grant can cross organizations. Removing either end revokes the grant.
const groupAdministrators = `
  CREATE TABLE workspace_group_administrators (
    workspace_id TEXT NOT NULL,
    group_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    PRIMARY KEY (workspace_id, group_id, user_id),
    FOREIGN KEY (workspace_id, group_id) REFERENCES workspace_groups (workspace_id, id) ON DELETE CASCADE,
    FOREIGN KEY (workspace_id, user_id) REFERENCES memberships (workspace_id, user_id) ON DELETE CASCADE
  );
  CREATE INDEX workspace_group_administrators_user ON workspace_group_administrators (workspace_id, user_id);
`;

const groupMembersColumn = "ALTER TABLE workspaces ADD COLUMN group_members TEXT NOT NULL DEFAULT 'organization';";

const partnerDestination = `ALTER TABLE invitations ADD COLUMN destination TEXT;
  ALTER TABLE memberships ADD COLUMN invitation_destination TEXT;`;

const trustedDomainsTable = (time: "INTEGER" | "BIGINT") => `
  CREATE TABLE workspace_trusted_domains (
    workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    domain TEXT NOT NULL,
    note TEXT,
    added_by TEXT NOT NULL,
    added_at ${time} NOT NULL,
    PRIMARY KEY (workspace_id, domain)
  );
`;

const departmentsTables = (time: "INTEGER" | "BIGINT", pathCollation: "" | ' COLLATE "C"') => `
  CREATE TABLE workspace_departments (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    parent_id TEXT,
    name TEXT NOT NULL,
    code TEXT,
    sort_order INTEGER NOT NULL DEFAULT 0,
    path TEXT${pathCollation} NOT NULL,
    state TEXT NOT NULL DEFAULT 'active',
    created_at ${time} NOT NULL,
    updated_at ${time} NOT NULL,
    version INTEGER NOT NULL DEFAULT 1,
    UNIQUE (workspace_id, id),
    FOREIGN KEY (workspace_id, parent_id) REFERENCES workspace_departments (workspace_id, id) ON DELETE CASCADE
  );
  CREATE INDEX workspace_departments_workspace_parent ON workspace_departments (workspace_id, parent_id, sort_order);
  CREATE INDEX workspace_departments_workspace_path ON workspace_departments (workspace_id, path);
  CREATE UNIQUE INDEX workspace_departments_unique_code ON workspace_departments (workspace_id, code) WHERE code IS NOT NULL;
  CREATE UNIQUE INDEX workspace_departments_unique_root_name ON workspace_departments (workspace_id, lower(name)) WHERE parent_id IS NULL AND state = 'active';
  CREATE UNIQUE INDEX workspace_departments_unique_child_name ON workspace_departments (workspace_id, parent_id, lower(name)) WHERE parent_id IS NOT NULL AND state = 'active';
  CREATE TABLE workspace_department_members (
    workspace_id TEXT NOT NULL,
    department_id TEXT NOT NULL,
    member_id TEXT NOT NULL,
    is_primary INTEGER NOT NULL DEFAULT 0,
    added_at ${time} NOT NULL,
    PRIMARY KEY (department_id, member_id),
    FOREIGN KEY (workspace_id, department_id) REFERENCES workspace_departments (workspace_id, id) ON DELETE CASCADE,
    FOREIGN KEY (workspace_id, member_id) REFERENCES memberships (workspace_id, user_id) ON DELETE CASCADE
  );
  CREATE INDEX workspace_department_members_member ON workspace_department_members (workspace_id, member_id);
  CREATE UNIQUE INDEX workspace_department_members_one_primary ON workspace_department_members (workspace_id, member_id) WHERE is_primary = 1;
  CREATE TABLE workspace_department_heads (
    workspace_id TEXT NOT NULL,
    department_id TEXT NOT NULL,
    member_id TEXT NOT NULL,
    sort_order INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (department_id, member_id),
    FOREIGN KEY (workspace_id, department_id) REFERENCES workspace_departments (workspace_id, id) ON DELETE CASCADE,
    FOREIGN KEY (workspace_id, member_id) REFERENCES memberships (workspace_id, user_id) ON DELETE CASCADE
  );
  CREATE INDEX workspace_department_heads_department ON workspace_department_heads (workspace_id, department_id, sort_order);
  ALTER TABLE memberships ADD COLUMN title TEXT;
  ALTER TABLE memberships ADD COLUMN manager_id TEXT;
  ALTER TABLE memberships ADD COLUMN employee_id TEXT;
  ALTER TABLE memberships ADD COLUMN cost_center TEXT;
  CREATE INDEX memberships_workspace_manager ON memberships (workspace_id, manager_id) WHERE manager_id IS NOT NULL;
`;

const adminScopesTable = (time: "INTEGER" | "BIGINT") => `
  DROP TABLE IF EXISTS workspace_group_administrators;
  CREATE TABLE workspace_admin_scopes (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    principal_kind TEXT NOT NULL,
    principal_id TEXT NOT NULL,
    role TEXT NOT NULL,
    scopes_json TEXT NOT NULL,
    privileges_json TEXT NOT NULL,
    created_at ${time} NOT NULL,
    created_by TEXT NOT NULL,
    updated_at ${time} NOT NULL,
    version INTEGER NOT NULL DEFAULT 1
  );
  CREATE INDEX workspace_admin_scopes_workspace_principal ON workspace_admin_scopes (workspace_id, principal_kind, principal_id);
`;

const departmentGroupsAndSpaces = `
  ALTER TABLE workspace_groups ADD COLUMN kind TEXT NOT NULL DEFAULT 'standard';
  ALTER TABLE workspace_groups ADD COLUMN department_id TEXT;
  ALTER TABLE workspace_groups ADD COLUMN include_descendants INTEGER NOT NULL DEFAULT 1;
  CREATE UNIQUE INDEX workspace_groups_department_kind ON workspace_groups (workspace_id, department_id, include_descendants) WHERE kind = 'department' AND department_id IS NOT NULL;
  ALTER TABLE workspace_departments ADD COLUMN chat_space_id TEXT;
  ALTER TABLE workspace_departments ADD COLUMN chat_space_include_descendants INTEGER NOT NULL DEFAULT 1;
`;

export const organizationMigrations: Migration[] = [{
  id: 5,
  name: "organizations",
  sqlite: tables("INTEGER") + firstOrganization("CAST(strftime('%s', 'now') AS INTEGER) * 1000"),
  postgres: tables("BIGINT") + firstOrganization("(EXTRACT(EPOCH FROM now()) * 1000)::BIGINT"),
}, { id: 72, name: "administrators of individual groups", sqlite: groupAdministrators, postgres: groupAdministrators },
// How a member's name is read (PE1): pinyin, kana or a romanization, given by the member or an administrator, so that
// the directory finds them by it. Kept with the membership: a person's name is the accounts module's, how their
// organization finds it is the organization's.
{ id: 177, name: "the reading of a member's name", sqlite: "ALTER TABLE memberships ADD COLUMN reading TEXT;", postgres: "ALTER TABLE memberships ADD COLUMN reading TEXT;" },
// Who sees a group's members (PE2, PEO-009): everyone in the organization, as before, or only the group's members.
{ id: 191, name: "who sees a group's members", sqlite: groupMembersColumn, postgres: groupMembersColumn },
{ id: 284, name: "private partner invitation destinations", sqlite: partnerDestination, postgres: partnerDestination },
// Trusted partner domains allowlist per organization (BP18, ADP-040).
{ id: 345, name: "trusted partner domains allowlist", sqlite: trustedDomainsTable("INTEGER"), postgres: trustedDomainsTable("BIGINT") },
// Department tree, primary/secondary memberships, heads and member profile fields (BP51 Step A, decision 0074).
{ id: 470, name: "departments tree, heads, memberships and member profile fields", sqlite: departmentsTables("INTEGER", ""), postgres: departmentsTables("BIGINT", ' COLLATE "C"') },
// Delegated department admin scopes and removal of W16 group administrators (BP51 Step B, decision 0074).
{ id: 476, name: "delegated department admin scopes and drop W16 group administrators", sqlite: adminScopesTable("INTEGER"), postgres: adminScopesTable("BIGINT"), removes: { since: "0.1.0" } },
// Automatic department groups and optional department Chat spaces (BP51 Step C, decision 0074; DEP-022, DEP-023).
{ id: 480, name: "automatic department groups and department chat spaces", sqlite: departmentGroupsAndSpaces, postgres: departmentGroupsAndSpaces }];

/** Rows as both databases hand them back, and what the module is given of them. */
export interface OrganizationRow { id: string; name: string; join_policy: string; created_at: number; created_by: string; group_members?: string }
export const organizationRow = (row: OrganizationRow): Organization => ({
  id: row.id, name: row.name, joinPolicy: row.join_policy as JoinPolicy, createdAt: Number(row.created_at),
  groupMembers: row.group_members === "members" ? "members" : "organization",
});

export interface MemberRow {
  user_id: string; name: string; email: string | null; picture: string | null; reading?: string | null; role: string; state: string; source: string; joined_at: number;
  title?: string | null; manager_id?: string | null; employee_id?: string | null; cost_center?: string | null;
}
export const memberRow = (row: MemberRow): Member => ({
  userId: row.user_id, name: row.name, ...(row.email ? { email: row.email } : {}), ...(row.picture ? { picture: row.picture } : {}),
  ...(row.reading ? { reading: row.reading } : {}), role: row.role as WorkspaceRole, state: row.state as MembershipState, source: row.source, joinedAt: Number(row.joined_at),
  ...(row.title ? { title: row.title } : {}), ...(row.manager_id ? { managerId: row.manager_id } : {}),
  ...(row.employee_id ? { employeeId: row.employee_id } : {}), ...(row.cost_center ? { costCenter: row.cost_center } : {}),
});

/** Only the two private references are kept. Public invitation and member views use explicit field lists. */
export const destinationOf = (value: string | null): InvitationDestination | undefined => value ? JSON.parse(value) : undefined;

export interface InvitationRow { destination: string | null; id: string; workspace_id: string; email: string; role: string; invited_by: string; created_at: number; expires_at: number }
export const invitationRow = (row: InvitationRow): Invitation => ({
  id: row.id, workspace: row.workspace_id, email: row.email, role: row.role as WorkspaceRole, invitedBy: row.invited_by,
  createdAt: Number(row.created_at), expiresAt: Number(row.expires_at),
});

export interface DomainRow { domain: string; workspace_id: string; verification: string; verified_at: number | null; added_at: number }
export const domainRow = (row: DomainRow): OrganizationDomain => ({
  domain: row.domain, workspace: row.workspace_id, verification: row.verification,
  ...(row.verified_at === null ? {} : { verifiedAt: Number(row.verified_at) }), addedAt: Number(row.added_at),
});

export interface TrustedDomainRow { workspace_id: string; domain: string; note: string | null; added_by: string; added_at: number }
export const trustedDomainRow = (row: TrustedDomainRow): TrustedDomain => ({
  domain: row.domain, ...(row.note ? { note: row.note } : {}), addedBy: row.added_by, addedAt: Number(row.added_at),
});

export interface AdminScopeRow {
  id: string; workspace_id: string; principal_kind: string; principal_id: string; role: string;
  scopes_json: string; privileges_json: string; created_at: number; created_by: string; updated_at: number; version: number;
  principal_name?: string | null; principal_email?: string | null;
}
export const adminScopeRow = (row: AdminScopeRow): AdminScope => ({
  id: row.id, workspaceId: row.workspace_id,
  principalKind: row.principal_kind as "user" | "group",
  principalId: row.principal_id,
  ...(row.principal_name ? { principalName: row.principal_name } : {}),
  ...(row.principal_email ? { principalEmail: row.principal_email } : {}),
  role: row.role,
  scopes: JSON.parse(row.scopes_json) as AdminScopeTarget[],
  privileges: JSON.parse(row.privileges_json) as DelegatableAdminPrivilege[],
  createdAt: Number(row.created_at), createdBy: row.created_by, updatedAt: Number(row.updated_at), version: Number(row.version),
});

export interface GroupRow {
  id: string; workspace_id: string; name: string; email: string | null; description: string | null; created_at: number; member_count: number;
  kind?: string | null; department_id?: string | null; include_descendants?: number | null;
}
export const groupRow = (row: GroupRow): Group => {
  const kind: GroupKind = row.kind === "department" ? "department" : "standard";
  return {
    id: row.id, workspace: row.workspace_id, name: row.name, ...(row.email ? { email: row.email } : {}),
    ...(row.description ? { description: row.description } : {}), createdAt: Number(row.created_at), memberCount: Number(row.member_count),
    ...(kind === "department"
      ? {
          kind,
          ...(row.department_id ? { departmentId: row.department_id } : {}),
          includeDescendants: Number(row.include_descendants ?? 1) === 1,
        }
      : {}),
  };
};

export interface DepartmentRow {
  id: string; workspace_id: string; parent_id: string | null; name: string; code: string | null;
  sort_order: number; path: string; state: string; created_at: number; updated_at: number; version: number;
  direct_member_count?: number;
  chat_space_id?: string | null;
  chat_space_include_descendants?: number | null;
}
export const departmentRow = (row: DepartmentRow): Department => ({
  id: row.id, workspaceId: row.workspace_id, parentId: row.parent_id, name: row.name,
  ...(row.code ? { code: row.code } : {}), sortOrder: Number(row.sort_order), path: row.path,
  state: row.state as DepartmentState, createdAt: Number(row.created_at), updatedAt: Number(row.updated_at), version: Number(row.version),
  ...(row.direct_member_count === undefined ? {} : { directMemberCount: Number(row.direct_member_count) }),
  ...(row.chat_space_id !== undefined ? { chatSpaceId: row.chat_space_id } : {}),
  ...(row.chat_space_id ? { chatSpaceIncludeDescendants: Number(row.chat_space_include_descendants ?? 1) === 1 } : {}),
});

export interface DepartmentHeadRow {
  department_id: string; member_id: string; sort_order: number; name: string; email: string | null; picture: string | null;
}
export const departmentHeadRow = (row: DepartmentHeadRow): DepartmentHead => ({
  departmentId: row.department_id, memberId: row.member_id, sortOrder: Number(row.sort_order),
  name: row.name, ...(row.email ? { email: row.email } : {}), ...(row.picture ? { picture: row.picture } : {}),
});

export interface DepartmentMemberRow {
  department_id: string; department_name: string; department_path_len?: number; member_id: string; is_primary: number; added_at: number;
  name: string; email: string | null; picture: string | null;
  title: string | null; manager_id: string | null; employee_id: string | null; cost_center: string | null;
}
export const departmentMemberRow = (row: DepartmentMemberRow): DepartmentMember => ({
  departmentId: row.department_id, departmentName: row.department_name, memberId: row.member_id,
  isPrimary: Number(row.is_primary) === 1, addedAt: Number(row.added_at), name: row.name,
  ...(row.email ? { email: row.email } : {}), ...(row.picture ? { picture: row.picture } : {}),
  ...(row.title ? { title: row.title } : {}), ...(row.manager_id ? { managerId: row.manager_id } : {}),
  ...(row.employee_id ? { employeeId: row.employee_id } : {}), ...(row.cost_center ? { costCenter: row.cost_center } : {}),
});
