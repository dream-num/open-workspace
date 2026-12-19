import type { AdminRole, AdminRoleAssignment, AdminRoleScopeKind } from "@open-workspace/core/admin-roles";
import type { AdminScope, AdminScopeTarget, DelegatableAdminPrivilege, Department, DepartmentHead, DepartmentMember, DepartmentState } from "@open-workspace/core/departments";
import type { DirectoryAttributeDefinition, DirectoryAttributeType, DirectoryAttributeValue, DirectoryAttributeVisibility } from "@open-workspace/core/directory-admin";
import type { DynamicGroupRule, DynamicGroupRuleRecord, DynamicGroupScalar, MemberCustomAttribute } from "@open-workspace/core/dynamic-groups";
import type {
  GroupArchiveVisibility, GroupJoinPolicy, GroupJoinRequest, GroupJoinRequestState, GroupModerationPolicy, GroupModerationState,
  GroupPost, GroupPostPolicy, GroupRole, GroupSettings, GroupTopic, GroupTopicStatus, TargetAudience, TargetAudienceDepartmentTarget,
} from "@open-workspace/core/groups";
import type {
  OrganizationRole, OrganizationRoleAttributes, OrganizationRoleConflict, OrganizationRoleHolder, OrganizationRoleScope,
} from "@open-workspace/core/org-roles";
import type { Group, GroupKind, Invitation, InvitationDestination, JoinPolicy, Member, MemberResponsibilities, MembershipState, Organization, OrganizationDomain, WorkspaceRole } from "@open-workspace/core/organization";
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

const groupsForBusinessTables = (time: "INTEGER" | "BIGINT") => `
  ALTER TABLE workspace_group_members ADD COLUMN role TEXT NOT NULL DEFAULT 'member';
  CREATE TABLE workspace_group_settings (
    workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    group_id TEXT NOT NULL,
    join_policy TEXT NOT NULL DEFAULT 'invited_only',
    post_policy TEXT NOT NULL DEFAULT 'members',
    archive_visibility TEXT NOT NULL DEFAULT 'members',
    discoverable INTEGER NOT NULL DEFAULT 1,
    collaborative_inbox INTEGER NOT NULL DEFAULT 0,
    moderation_policy TEXT NOT NULL DEFAULT 'none',
    distribution_enabled INTEGER NOT NULL DEFAULT 1,
    updated_at ${time} NOT NULL,
    updated_by TEXT,
    PRIMARY KEY (workspace_id, group_id),
    FOREIGN KEY (workspace_id, group_id) REFERENCES workspace_groups (workspace_id, id) ON DELETE CASCADE
  );
  CREATE TABLE workspace_group_topics (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    group_id TEXT NOT NULL,
    subject TEXT NOT NULL,
    author_id TEXT NOT NULL,
    moderation_state TEXT NOT NULL DEFAULT 'approved',
    moderated_by TEXT,
    moderated_at ${time},
    rejection_reason TEXT,
    status TEXT NOT NULL DEFAULT 'open',
    assignee_id TEXT,
    resolution_note TEXT,
    created_at ${time} NOT NULL,
    updated_at ${time} NOT NULL,
    last_post_at ${time} NOT NULL,
    UNIQUE (workspace_id, id),
    FOREIGN KEY (workspace_id, group_id) REFERENCES workspace_groups (workspace_id, id) ON DELETE CASCADE
  );
  CREATE INDEX workspace_group_topics_group ON workspace_group_topics (workspace_id, group_id, last_post_at DESC);
  CREATE TABLE workspace_group_posts (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    group_id TEXT NOT NULL,
    topic_id TEXT NOT NULL,
    author_id TEXT NOT NULL,
    body TEXT NOT NULL,
    source TEXT NOT NULL DEFAULT 'web',
    moderation_state TEXT NOT NULL DEFAULT 'approved',
    moderated_by TEXT,
    moderated_at ${time},
    rejection_reason TEXT,
    created_at ${time} NOT NULL,
    FOREIGN KEY (workspace_id, group_id) REFERENCES workspace_groups (workspace_id, id) ON DELETE CASCADE,
    FOREIGN KEY (workspace_id, topic_id) REFERENCES workspace_group_topics (workspace_id, id) ON DELETE CASCADE
  );
  CREATE INDEX workspace_group_posts_topic ON workspace_group_posts (workspace_id, topic_id, created_at ASC);
  CREATE TABLE workspace_group_join_requests (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    group_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    message TEXT,
    state TEXT NOT NULL DEFAULT 'pending',
    reviewed_by TEXT,
    reviewed_at ${time},
    created_at ${time} NOT NULL,
    FOREIGN KEY (workspace_id, group_id) REFERENCES workspace_groups (workspace_id, id) ON DELETE CASCADE,
    FOREIGN KEY (workspace_id, user_id) REFERENCES memberships (workspace_id, user_id) ON DELETE CASCADE
  );
  CREATE INDEX workspace_group_join_requests_group ON workspace_group_join_requests (workspace_id, group_id, state, created_at DESC);
  CREATE TABLE workspace_target_audiences (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    description TEXT,
    group_ids_json TEXT NOT NULL DEFAULT '[]',
    department_targets_json TEXT NOT NULL DEFAULT '[]',
    entire_organization INTEGER NOT NULL DEFAULT 0,
    is_default INTEGER NOT NULL DEFAULT 0,
    created_by TEXT NOT NULL,
    created_at ${time} NOT NULL,
    updated_at ${time} NOT NULL,
    UNIQUE (workspace_id, id)
  );
  CREATE UNIQUE INDEX workspace_target_audiences_name ON workspace_target_audiences (workspace_id, lower(name));
`;

const directoryAdminTables = (time: "INTEGER" | "BIGINT") => `
  ALTER TABLE memberships ADD COLUMN phone TEXT;
  ALTER TABLE memberships ADD COLUMN location TEXT;
  ALTER TABLE memberships ADD COLUMN directory_hidden INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE memberships ADD COLUMN custom_attributes TEXT;
  CREATE TABLE workspace_directory_attributes (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    key TEXT NOT NULL,
    label TEXT NOT NULL,
    value_type TEXT NOT NULL DEFAULT 'text',
    visibility TEXT NOT NULL DEFAULT 'organization',
    self_editable INTEGER NOT NULL DEFAULT 0,
    created_at ${time} NOT NULL,
    updated_at ${time} NOT NULL,
    UNIQUE (workspace_id, key)
  );
  CREATE INDEX workspace_directory_attributes_workspace ON workspace_directory_attributes (workspace_id, key);
`;

const adminRolesTables = (time: "INTEGER" | "BIGINT") => `
  CREATE TABLE workspace_admin_roles (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    privileges_json TEXT NOT NULL,
    created_at ${time} NOT NULL,
    created_by TEXT NOT NULL,
    updated_at ${time} NOT NULL,
    version INTEGER NOT NULL DEFAULT 1,
    UNIQUE (workspace_id, id)
  );
  CREATE UNIQUE INDEX workspace_admin_roles_name ON workspace_admin_roles (workspace_id, lower(name));
  CREATE TABLE workspace_admin_role_assignments (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    role_id TEXT NOT NULL,
    principal_kind TEXT NOT NULL,
    principal_id TEXT NOT NULL,
    scope_kind TEXT NOT NULL DEFAULT 'organization',
    scopes_json TEXT NOT NULL DEFAULT '[]',
    privileges_override_json TEXT,
    created_at ${time} NOT NULL,
    created_by TEXT NOT NULL,
    updated_at ${time} NOT NULL,
    version INTEGER NOT NULL DEFAULT 1,
    UNIQUE (workspace_id, id)
  );
  CREATE INDEX workspace_admin_role_assignments_principal ON workspace_admin_role_assignments (workspace_id, principal_kind, principal_id);
  CREATE INDEX workspace_admin_role_assignments_role ON workspace_admin_role_assignments (workspace_id, role_id);
`;

const upgradeAdminScopesToAssignments = `
  ALTER TABLE workspace_admin_scopes ADD COLUMN role_id TEXT NOT NULL DEFAULT 'prebuilt:department_admin';
  INSERT INTO workspace_admin_role_assignments (
    id, workspace_id, role_id, principal_kind, principal_id, scope_kind, scopes_json, privileges_override_json,
    created_at, created_by, updated_at, version
  )
  SELECT
    s.id, s.workspace_id, 'prebuilt:department_admin', s.principal_kind, s.principal_id, 'department',
    s.scopes_json, s.privileges_json, s.created_at, s.created_by, s.updated_at, s.version
  FROM workspace_admin_scopes AS s
  WHERE NOT EXISTS (
    SELECT 1 FROM workspace_admin_role_assignments AS a WHERE a.id = s.id
  );
`;

const orgRolesTable = (time: "INTEGER" | "BIGINT", real: "REAL" | "DOUBLE PRECISION") => `
  CREATE TABLE workspace_org_roles (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    approval_limit_amount ${real},
    approval_limit_currency TEXT,
    attributes_json TEXT NOT NULL DEFAULT '{}',
    created_at ${time} NOT NULL,
    created_by TEXT NOT NULL,
    updated_at ${time} NOT NULL,
    version INTEGER NOT NULL DEFAULT 1,
    UNIQUE (workspace_id, id)
  );
  CREATE UNIQUE INDEX workspace_org_roles_name ON workspace_org_roles (workspace_id, lower(name));
`;

const orgRoleHoldersTable = (time: "INTEGER" | "BIGINT") => `
  CREATE TABLE workspace_org_role_holders (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    role_id TEXT NOT NULL,
    department_id TEXT,
    user_id TEXT NOT NULL,
    scope TEXT NOT NULL DEFAULT 'department_and_below',
    created_at ${time} NOT NULL,
    created_by TEXT NOT NULL,
    updated_at ${time} NOT NULL,
    FOREIGN KEY (workspace_id, role_id) REFERENCES workspace_org_roles (workspace_id, id) ON DELETE CASCADE,
    FOREIGN KEY (workspace_id, department_id) REFERENCES workspace_departments (workspace_id, id) ON DELETE CASCADE,
    FOREIGN KEY (workspace_id, user_id) REFERENCES memberships (workspace_id, user_id) ON DELETE CASCADE
  );
  CREATE UNIQUE INDEX workspace_org_role_holders_dept_unique ON workspace_org_role_holders (workspace_id, role_id, department_id, user_id) WHERE department_id IS NOT NULL;
  CREATE UNIQUE INDEX workspace_org_role_holders_root_unique ON workspace_org_role_holders (workspace_id, role_id, user_id) WHERE department_id IS NULL;
  CREATE INDEX workspace_org_role_holders_user ON workspace_org_role_holders (workspace_id, user_id);
  CREATE INDEX workspace_org_role_holders_dept ON workspace_org_role_holders (workspace_id, department_id);
`;

const orgRoleConflictsTable = (time: "INTEGER" | "BIGINT", collation: "" | ' COLLATE "C"' = "") => `
  CREATE TABLE workspace_org_role_conflicts (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    role_a_id TEXT NOT NULL,
    role_b_id TEXT NOT NULL,
    reason TEXT NOT NULL DEFAULT '',
    created_at ${time} NOT NULL,
    created_by TEXT NOT NULL,
    CHECK (role_a_id${collation} < role_b_id${collation}),
    UNIQUE (workspace_id, role_a_id, role_b_id),
    FOREIGN KEY (workspace_id, role_a_id) REFERENCES workspace_org_roles (workspace_id, id) ON DELETE CASCADE,
    FOREIGN KEY (workspace_id, role_b_id) REFERENCES workspace_org_roles (workspace_id, id) ON DELETE CASCADE
  );
  CREATE INDEX workspace_org_role_conflicts_workspace ON workspace_org_role_conflicts (workspace_id, role_a_id, role_b_id);
`;

const widenDataNodeGrantsSubjectSqlite = `
  CREATE TABLE automation_data_node_grants_new (
    workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    id TEXT NOT NULL,
    node_id TEXT NOT NULL,
    parent_grant_id TEXT,
    subject_kind TEXT NOT NULL CHECK (subject_kind IN ('department', 'group', 'user', 'organization.role')),
    subject_id TEXT NOT NULL,
    include_descendants INTEGER NOT NULL DEFAULT 1,
    can_regrant INTEGER NOT NULL DEFAULT 0,
    allow_adhoc_sql INTEGER NOT NULL DEFAULT 0,
    granted_by TEXT NOT NULL,
    granted_at INTEGER NOT NULL,
    PRIMARY KEY (workspace_id, id),
    FOREIGN KEY (workspace_id, node_id) REFERENCES automation_data_nodes (workspace_id, id) ON DELETE CASCADE,
    FOREIGN KEY (workspace_id, parent_grant_id) REFERENCES automation_data_node_grants_new (workspace_id, id) ON DELETE CASCADE
  );
  WITH RECURSIVE ordered(workspace_id, id, node_id, parent_grant_id, subject_kind, subject_id, include_descendants, can_regrant, allow_adhoc_sql, granted_by, granted_at, depth) AS (
    SELECT workspace_id, id, node_id, parent_grant_id, subject_kind, subject_id, include_descendants, can_regrant, allow_adhoc_sql, granted_by, granted_at, 0
    FROM automation_data_node_grants
    WHERE parent_grant_id IS NULL
    UNION ALL
    SELECT g.workspace_id, g.id, g.node_id, g.parent_grant_id, g.subject_kind, g.subject_id, g.include_descendants, g.can_regrant, g.allow_adhoc_sql, g.granted_by, g.granted_at, o.depth + 1
    FROM automation_data_node_grants g
    JOIN ordered o ON o.workspace_id = g.workspace_id AND o.id = g.parent_grant_id
  )
  INSERT INTO automation_data_node_grants_new (
    workspace_id, id, node_id, parent_grant_id, subject_kind, subject_id, include_descendants, can_regrant, allow_adhoc_sql, granted_by, granted_at
  )
  SELECT workspace_id, id, node_id, parent_grant_id, subject_kind, subject_id, include_descendants, can_regrant, allow_adhoc_sql, granted_by, granted_at
  FROM ordered
  ORDER BY depth ASC;
  UPDATE automation_data_node_grants SET parent_grant_id = NULL;
  DROP TABLE automation_data_node_grants;
  ALTER TABLE automation_data_node_grants_new RENAME TO automation_data_node_grants;
  CREATE INDEX automation_data_node_grants_node ON automation_data_node_grants (workspace_id, node_id);
  CREATE INDEX automation_data_node_grants_parent ON automation_data_node_grants (workspace_id, parent_grant_id);
`;

const widenDataNodeGrantsSubjectPostgres = `
  ALTER TABLE automation_data_node_grants DROP CONSTRAINT IF EXISTS automation_data_node_grants_subject_kind_check;
  ALTER TABLE automation_data_node_grants ADD CONSTRAINT automation_data_node_grants_subject_kind_check CHECK (subject_kind IN ('department', 'group', 'user', 'organization.role'));
`;

const dynamicGroupRulesTable = (big: string) => `
  ALTER TABLE memberships ADD COLUMN employee_type TEXT;
  CREATE TABLE workspace_dynamic_group_rules (
    workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    group_id TEXT NOT NULL,
    rule_json TEXT NOT NULL,
    expression TEXT NOT NULL,
    last_evaluated_at ${big},
    member_count INTEGER NOT NULL DEFAULT 0,
    updated_at ${big} NOT NULL,
    updated_by TEXT NOT NULL,
    PRIMARY KEY (workspace_id, group_id),
    FOREIGN KEY (workspace_id, group_id) REFERENCES workspace_groups (workspace_id, id) ON DELETE CASCADE
  );
  CREATE INDEX workspace_dynamic_group_rules_workspace ON workspace_dynamic_group_rules (workspace_id);
`;

const memberCustomAttributesTable = (big: string) => `
  CREATE TABLE workspace_member_custom_attributes (
    workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    user_id TEXT NOT NULL,
    attr_key TEXT NOT NULL,
    value_json TEXT NOT NULL,
    updated_at ${big} NOT NULL,
    updated_by TEXT NOT NULL,
    PRIMARY KEY (workspace_id, user_id, attr_key),
    FOREIGN KEY (workspace_id, user_id) REFERENCES memberships (workspace_id, user_id) ON DELETE CASCADE
  );
  CREATE INDEX workspace_member_custom_attributes_workspace ON workspace_member_custom_attributes (workspace_id, attr_key);
`;

const dynamicAccessReviewIndexes = `
  CREATE INDEX workspace_groups_workspace_kind ON workspace_groups (workspace_id, kind);
  CREATE INDEX memberships_workspace_employee_type ON memberships (workspace_id, employee_type);
`;

const departedMembersColumns = (time: "INTEGER" | "BIGINT") => `
  ALTER TABLE memberships ADD COLUMN departed_at ${time};
  ALTER TABLE memberships ADD COLUMN departed_by TEXT;
  ALTER TABLE memberships ADD COLUMN erased_at ${time};
  ALTER TABLE memberships ADD COLUMN snapshot_name TEXT;
  ALTER TABLE memberships ADD COLUMN snapshot_email TEXT;
  ALTER TABLE memberships ADD COLUMN snapshot_picture TEXT;
  ALTER TABLE memberships ADD COLUMN snapshot_title TEXT;
  ALTER TABLE memberships ADD COLUMN snapshot_department_path TEXT;
  CREATE INDEX memberships_workspace_state ON memberships (workspace_id, state);
`;

const groupPreferences = (time: "INTEGER" | "BIGINT") => `
  ALTER TABLE workspace_group_posts ADD COLUMN distribute INTEGER NOT NULL DEFAULT 1;
  ALTER TABLE workspace_groups ADD COLUMN policy_only INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE workspace_group_members ADD COLUMN joined_at ${time};
  CREATE TABLE workspace_group_preferences (
    workspace_id TEXT NOT NULL,
    group_id TEXT NOT NULL,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    preferences TEXT NOT NULL,
    PRIMARY KEY (workspace_id, group_id, user_id),
    FOREIGN KEY (workspace_id, group_id) REFERENCES workspace_groups (workspace_id, id) ON DELETE CASCADE
  );
`;

const groupAvatar = "ALTER TABLE workspace_groups ADD COLUMN avatar_png TEXT;";

const businessHeads = "ALTER TABLE memberships ADD COLUMN business_head_order INTEGER;";

export const organizationMigrations: Migration[] = [{
  id: 872, name: "organization business heads independent of administrative access",
  sqlite: businessHeads, postgres: businessHeads,
}, {
  id: 866, name: "optional group avatar thumbnail",
  sqlite: groupAvatar, postgres: groupAvatar,
}, {
  id: 858, name: "group purpose, personal subscriptions and membership dates",
  sqlite: groupPreferences("INTEGER"), postgres: groupPreferences("BIGINT"),
}, {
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
{ id: 480, name: "automatic department groups and department chat spaces", sqlite: departmentGroupsAndSpaces, postgres: departmentGroupsAndSpaces },
// Groups for Business: group roles, settings, discussion topics & posts, collaborative inbox, join requests and target audiences (BP25).
{ id: 495, name: "groups for business settings, discussions, collaborative inbox, join requests and target audiences", sqlite: groupsForBusinessTables("INTEGER"), postgres: groupsForBusinessTables("BIGINT") },
// Employee directory administration: extended profile fields, hide-from-directory flag, and custom directory attribute definitions (BP38).
{ id: 575, name: "employee directory administration attributes and extended member profile fields", sqlite: directoryAdminTables("INTEGER"), postgres: directoryAdminTables("BIGINT") },
// Custom admin roles and scoped admin role assignments (BP57 Step A; decision 0076; ROL-BP-002, ROL-BP-003).
{ id: 590, name: "custom administrator roles and scoped role assignments", sqlite: adminRolesTables("INTEGER"), postgres: adminRolesTables("BIGINT") },
// Preserve and upgrade legacy BP51 workspace_admin_scopes into Department administrator role assignments (BP57 Step A).
{ id: 591, name: "upgrade legacy department admin scopes into role assignments", sqlite: upgradeAdminScopesToAssignments, postgres: upgradeAdminScopesToAssignments },
// Functional organization role definitions with optional DoA approval limits (BP57 Step B; decision 0076; ROL-BP-005).
{ id: 592, name: "functional organization roles and approval limits", sqlite: orgRolesTable("INTEGER", "REAL"), postgres: orgRolesTable("BIGINT", "DOUBLE PRECISION") },
// Department and organization-root holders of functional organization roles (BP57 Step B; ROL-BP-005).
{ id: 593, name: "organization role holders per department and root", sqlite: orgRoleHoldersTable("INTEGER"), postgres: orgRoleHoldersTable("BIGINT") },
// Separation of Duties conflicting organization role pairs + widen data node grant subject_kind for organization.role (BP57 Step B; ROL-BP-006, ROL-BP-007).
{
  id: 594,
  name: "organization role separation of duties conflicts and data node role subject",
  sqlite: orgRoleConflictsTable("INTEGER", "") + widenDataNodeGrantsSubjectSqlite,
  postgres: orgRoleConflictsTable("BIGINT", ' COLLATE "C"') + widenDataNodeGrantsSubjectPostgres,
  removes: { since: "0.1.0" },
  dataMigration: {
    strategy: "copy-table",
    description: "Widen automation_data_node_grants.subject_kind CHECK constraint to allow organization.role while preserving all existing grants and parent-child hierarchy.",
  },
}, {
  id: 640,
  name: "dynamic groups rule table and member employee_type",
  sqlite: dynamicGroupRulesTable("INTEGER"),
  postgres: dynamicGroupRulesTable("BIGINT"),
}, {
  id: 641,
  name: "admin-managed member custom attributes for dynamic groups",
  sqlite: memberCustomAttributesTable("INTEGER"),
  postgres: memberCustomAttributesTable("BIGINT"),
}, {
  id: 642,
  name: "dynamic groups and access review indexes",
  sqlite: dynamicAccessReviewIndexes,
  postgres: dynamicAccessReviewIndexes,
}, {
  id: 797,
  name: "departed member archive snapshots and erasure columns",
  sqlite: departedMembersColumns("INTEGER"),
  postgres: departedMembersColumns("BIGINT"),
}];

/** Rows as both databases hand them back, and what the module is given of them. */
export interface OrganizationRow { id: string; name: string; join_policy: string; created_at: number; created_by: string; group_members?: string }
export const organizationRow = (row: OrganizationRow): Organization => ({
  id: row.id, name: row.name, joinPolicy: row.join_policy as JoinPolicy, createdAt: Number(row.created_at),
  groupMembers: row.group_members === "members" ? "members" : "organization",
});

export interface MemberRow {
  user_id: string; name: string; email: string | null; picture: string | null; bio?: string | null; reading?: string | null; role: string; state: string; source: string; joined_at: number;
  title?: string | null; manager_id?: string | null; employee_id?: string | null; cost_center?: string | null; employee_type?: string | null;
  phone?: string | null; location?: string | null; directory_hidden?: number | null; custom_attributes?: string | null;
  departed_at?: number | null; departed_by?: string | null; erased_at?: number | null;
  snapshot_name?: string | null; snapshot_email?: string | null; snapshot_picture?: string | null;
  snapshot_title?: string | null; snapshot_department_path?: string | null;
}
export const memberRow = (row: MemberRow): Member => {
  const erased = row.erased_at !== null && row.erased_at !== undefined;
  const departed = row.state === "departed";
  const hasSnapshot = row.snapshot_name !== null && row.snapshot_name !== undefined;
  const name = erased ? "" : departed && hasSnapshot ? row.snapshot_name! : row.name;
  const email = erased ? undefined : departed && hasSnapshot ? (row.snapshot_email ?? undefined) : (row.email ?? undefined);
  const picture = erased ? undefined : departed && hasSnapshot ? (row.snapshot_picture ?? undefined) : (row.picture ?? undefined);
  const title = erased ? undefined : departed && hasSnapshot ? (row.snapshot_title ?? undefined) : (row.title ?? undefined);
  const customAttributes = !erased && row.custom_attributes ? JSON.parse(row.custom_attributes) as Record<string, DirectoryAttributeValue> : undefined;
  return {
    userId: row.user_id,
    name,
    ...(email ? { email } : {}),
    ...(picture ? { picture } : {}),
    ...(!erased && !departed && row.bio ? { bio: row.bio } : {}),
    ...(!erased && row.reading ? { reading: row.reading } : {}),
    role: row.role as WorkspaceRole,
    state: row.state as MembershipState,
    source: row.source,
    joinedAt: Number(row.joined_at),
    ...(title ? { title } : {}),
    ...(!erased && row.manager_id ? { managerId: row.manager_id } : {}),
    ...(!erased && row.employee_id ? { employeeId: row.employee_id } : {}),
    ...(!erased && row.cost_center ? { costCenter: row.cost_center } : {}),
    ...(!erased && row.employee_type ? { employeeType: row.employee_type } : {}),
    ...(!erased && row.phone ? { phone: row.phone } : {}),
    ...(!erased && row.location ? { location: row.location } : {}),
    ...(Number(row.directory_hidden ?? 0) === 1 ? { hiddenFromDirectory: true } : {}),
    ...(customAttributes && Object.keys(customAttributes).length > 0 ? { customAttributes } : {}),
    ...(row.departed_at !== null && row.departed_at !== undefined ? { departedAt: Number(row.departed_at) } : {}),
    ...(row.departed_by ? { departedBy: row.departed_by } : {}),
    ...(erased ? { erasedAt: Number(row.erased_at), erased: true } : {}),
  };
};

export const memberSnapshotRow = (row: MemberRow): Member & { departmentPath?: string } => {
  const base = memberRow(row);
  const erased = row.erased_at !== null && row.erased_at !== undefined;
  return {
    ...base,
    ...(!erased && row.snapshot_department_path ? { departmentPath: row.snapshot_department_path } : {}),
  };
};

export interface DirectoryAttributeRow {
  id: string; workspace_id: string; key: string; label: string; value_type: string; visibility: string; self_editable: number; created_at: number; updated_at: number;
}
export const directoryAttributeRow = (row: DirectoryAttributeRow): DirectoryAttributeDefinition => ({
  id: row.id,
  workspaceId: row.workspace_id,
  key: row.key,
  label: row.label,
  valueType: row.value_type as DirectoryAttributeType,
  visibility: row.visibility as DirectoryAttributeVisibility,
  selfEditable: Number(row.self_editable) === 1,
  createdAt: Number(row.created_at),
  updatedAt: Number(row.updated_at),
});

/** Encodes optional private partner destination and optional onboarding primary department id in `invitations.destination` JSON without adding a schema column. */
export function encodeInvitationMeta(destination?: InvitationDestination, primaryDepartmentId?: string): string | null {
  if (!destination && !primaryDepartmentId) return null;
  return JSON.stringify({
    ...(destination ? { type: destination.type, id: destination.id } : {}),
    ...(primaryDepartmentId ? { primaryDepartmentId } : {}),
  });
}

/** Only the two private references are kept. Public invitation and member views use explicit field lists. */
export const destinationOf = (value: string | null): InvitationDestination | undefined => {
  if (!value) return undefined;
  const parsed = JSON.parse(value) as Record<string, unknown>;
  if (typeof parsed.type !== "string" || typeof parsed.id !== "string") return undefined;
  if ("primaryDepartmentId" in parsed) {
    const { primaryDepartmentId: _ignored, ...rest } = parsed;
    return rest as unknown as InvitationDestination;
  }
  return parsed as unknown as InvitationDestination;
};

/** Reads the optional onboarding `primaryDepartmentId` kept inside `invitations.destination` JSON. */
export const invitationPrimaryDepartmentOf = (value: string | null): string | undefined => {
  if (!value) return undefined;
  const parsed = JSON.parse(value) as Record<string, unknown>;
  return typeof parsed.primaryDepartmentId === "string" && parsed.primaryDepartmentId.trim() ? parsed.primaryDepartmentId : undefined;
};

export interface InvitationRow { destination: string | null; id: string; workspace_id: string; email: string; role: string; invited_by: string; created_at: number; expires_at: number }
export const invitationRow = (row: InvitationRow): Invitation => {
  const primaryDepartmentId = invitationPrimaryDepartmentOf(row.destination);
  return {
    id: row.id, workspace: row.workspace_id, email: row.email, role: row.role as WorkspaceRole, invitedBy: row.invited_by,
    createdAt: Number(row.created_at), expiresAt: Number(row.expires_at),
    ...(primaryDepartmentId ? { primaryDepartmentId } : {}),
  };
};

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
  policy_only?: number;
  id: string; workspace_id: string; name: string; email: string | null; description: string | null; created_at: number; member_count: number;
  kind?: string | null; department_id?: string | null; include_descendants?: number | null;
  rule_expression?: string | null; last_evaluated_at?: number | null;
}
export const groupRow = (row: GroupRow): Group => {
  const kind: GroupKind = row.kind === "department" ? "department" : row.kind === "dynamic" ? "dynamic" : "standard";
  return {
    id: row.id, workspace: row.workspace_id, name: row.name, ...(row.email ? { email: row.email } : {}),
    ...(row.description ? { description: row.description } : {}), createdAt: Number(row.created_at), memberCount: Number(row.member_count),
    ...(row.policy_only ? { policyOnly: true } : {}),
    ...(kind === "department"
      ? {
          kind,
          ...(row.department_id ? { departmentId: row.department_id } : {}),
          includeDescendants: Number(row.include_descendants ?? 1) === 1,
        }
      : kind === "dynamic"
        ? {
            kind,
            ...(row.rule_expression ? { ruleExpression: row.rule_expression } : {}),
            ...(row.last_evaluated_at !== null && row.last_evaluated_at !== undefined ? { lastEvaluatedAt: Number(row.last_evaluated_at) } : {}),
          }
        : {}),
  };
};

export interface DynamicGroupRuleRow {
  workspace_id: string; group_id: string; rule_json: string; expression: string;
  last_evaluated_at: number | null; member_count: number; updated_at: number; updated_by: string;
}
export const dynamicGroupRuleRow = (row: DynamicGroupRuleRow): DynamicGroupRuleRecord => ({
  workspaceId: row.workspace_id,
  groupId: row.group_id,
  rule: JSON.parse(row.rule_json) as DynamicGroupRule,
  expression: row.expression,
  ...(row.last_evaluated_at !== null && row.last_evaluated_at !== undefined ? { lastEvaluatedAt: Number(row.last_evaluated_at) } : {}),
  memberCount: Number(row.member_count),
  updatedAt: Number(row.updated_at),
  updatedBy: row.updated_by,
});

export interface MemberCustomAttributeRow {
  workspace_id: string; user_id: string; attr_key: string; value_json: string; updated_at: number; updated_by: string;
}
export const memberCustomAttributeRow = (row: MemberCustomAttributeRow): MemberCustomAttribute => ({
  workspaceId: row.workspace_id,
  userId: row.user_id,
  key: row.attr_key,
  value: JSON.parse(row.value_json) as DynamicGroupScalar,
  updatedAt: Number(row.updated_at),
  updatedBy: row.updated_by,
});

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

export interface GroupSettingsRow {
  workspace_id: string; group_id: string; join_policy: string; post_policy: string; archive_visibility: string;
  discoverable: number; collaborative_inbox: number; moderation_policy: string; distribution_enabled: number;
  updated_at: number; updated_by: string | null;
}
export const groupSettingsRow = (row: GroupSettingsRow): GroupSettings => ({
  workspace: row.workspace_id,
  groupId: row.group_id,
  joinPolicy: row.join_policy as GroupJoinPolicy,
  postPolicy: row.post_policy as GroupPostPolicy,
  archiveVisibility: row.archive_visibility as GroupArchiveVisibility,
  discoverable: Number(row.discoverable) === 1,
  collaborativeInbox: Number(row.collaborative_inbox) === 1,
  moderationPolicy: row.moderation_policy as GroupModerationPolicy,
  distributionEnabled: Number(row.distribution_enabled) === 1,
  updatedAt: Number(row.updated_at),
  ...(row.updated_by ? { updatedBy: row.updated_by } : {}),
});

export interface GroupTopicRow {
  id: string; workspace_id: string; group_id: string; subject: string; author_id: string;
  author_name: string | null; author_email: string | null;
  moderation_state: string; moderated_by: string | null; moderated_at: number | null; rejection_reason: string | null;
  status: string; assignee_id: string | null; assignee_name: string | null; resolution_note: string | null;
  post_count: number; created_at: number; updated_at: number; last_post_at: number;
}
export const groupTopicRow = (row: GroupTopicRow): GroupTopic => ({
  id: row.id, workspace: row.workspace_id, groupId: row.group_id, subject: row.subject,
  authorId: row.author_id, authorName: row.author_name ?? row.author_id, ...(row.author_email ? { authorEmail: row.author_email } : {}),
  moderationState: row.moderation_state as GroupModerationState,
  ...(row.moderated_by ? { moderatedBy: row.moderated_by } : {}),
  ...(row.moderated_at === null ? {} : { moderatedAt: Number(row.moderated_at) }),
  ...(row.rejection_reason ? { rejectionReason: row.rejection_reason } : {}),
  status: row.status as GroupTopicStatus,
  ...(row.assignee_id ? { assigneeId: row.assignee_id } : {}),
  ...(row.assignee_name ? { assigneeName: row.assignee_name } : {}),
  ...(row.resolution_note ? { resolutionNote: row.resolution_note } : {}),
  postCount: Number(row.post_count),
  createdAt: Number(row.created_at), updatedAt: Number(row.updated_at), lastPostAt: Number(row.last_post_at),
});

export interface GroupPostRow {
  distribute: number;
  id: string; workspace_id: string; group_id: string; topic_id: string; author_id: string;
  author_name: string | null; author_email: string | null;
  body: string; source: string; moderation_state: string;
  moderated_by: string | null; moderated_at: number | null; rejection_reason: string | null; created_at: number;
}
export const groupPostRow = (row: GroupPostRow): GroupPost => ({
  distribute: Boolean(row.distribute),
  id: row.id, workspace: row.workspace_id, groupId: row.group_id, topicId: row.topic_id,
  authorId: row.author_id, authorName: row.author_name ?? row.author_id, ...(row.author_email ? { authorEmail: row.author_email } : {}),
  body: row.body, source: row.source === "email" ? "email" : "web",
  moderationState: row.moderation_state as GroupModerationState,
  ...(row.moderated_by ? { moderatedBy: row.moderated_by } : {}),
  ...(row.moderated_at === null ? {} : { moderatedAt: Number(row.moderated_at) }),
  ...(row.rejection_reason ? { rejectionReason: row.rejection_reason } : {}),
  createdAt: Number(row.created_at),
});

export interface GroupJoinRequestRow {
  id: string; workspace_id: string; group_id: string; user_id: string;
  user_name: string | null; user_email: string | null;
  message: string | null; state: string; reviewed_by: string | null; reviewed_at: number | null; created_at: number;
}
export const groupJoinRequestRow = (row: GroupJoinRequestRow): GroupJoinRequest => ({
  id: row.id, workspace: row.workspace_id, groupId: row.group_id, userId: row.user_id,
  userName: row.user_name ?? row.user_id, ...(row.user_email ? { userEmail: row.user_email } : {}),
  ...(row.message ? { message: row.message } : {}),
  state: row.state as GroupJoinRequestState,
  ...(row.reviewed_by ? { reviewedBy: row.reviewed_by } : {}),
  ...(row.reviewed_at === null ? {} : { reviewedAt: Number(row.reviewed_at) }),
  createdAt: Number(row.created_at),
});

export interface TargetAudienceRow {
  id: string; workspace_id: string; name: string; description: string | null;
  group_ids_json: string; department_targets_json: string;
  entire_organization: number; is_default: number;
  created_by: string; created_at: number; updated_at: number;
}
export const targetAudienceRow = (row: TargetAudienceRow): TargetAudience => ({
  id: row.id, workspace: row.workspace_id, name: row.name,
  ...(row.description ? { description: row.description } : {}),
  groupIds: JSON.parse(row.group_ids_json) as string[],
  departmentTargets: JSON.parse(row.department_targets_json) as TargetAudienceDepartmentTarget[],
  entireOrganization: Number(row.entire_organization) === 1,
  isDefault: Number(row.is_default) === 1,
  createdBy: row.created_by, createdAt: Number(row.created_at), updatedAt: Number(row.updated_at),
});

export type GroupResponsibilityRow = Omit<MemberResponsibilities["groups"][number], "lastOwner"> & { lastOwner: boolean | number };

/** A handover preview and its checks must see the same active co-owners. */
export const groupResponsibilitiesSql = (engine: "sqlite" | "postgres") => `
  SELECT g.id, g.name, a.role, (a.role = 'owner' AND NOT EXISTS (
    SELECT 1 FROM workspace_group_members b
    JOIN memberships m ON m.workspace_id = b.workspace_id AND m.user_id = b.member_id
    WHERE b.workspace_id = a.workspace_id AND b.group_id = a.group_id
      AND b.member_kind = 'user' AND b.role = 'owner' AND b.member_id <> a.member_id
      AND m.state = 'active' AND m.role <> 'guest'
  )) AS "lastOwner"
  FROM workspace_group_members a JOIN workspace_groups g ON g.workspace_id = a.workspace_id AND g.id = a.group_id
  WHERE a.workspace_id = ${engine === "postgres" ? "$1" : "?"} AND a.member_id = ${engine === "postgres" ? "$2" : "?"}
    AND a.member_kind = 'user' AND a.role IN ('owner', 'manager')
    AND a.group_id = COALESCE(${engine === "postgres" ? "$3" : "?"}, a.group_id)
  ORDER BY g.name, g.id`;

export const groupMemberRoleOf = (role: string | null | undefined): GroupRole | undefined =>
  role === "owner" || role === "manager" ? role : undefined;

export interface AdminRoleRow {
  id: string; workspace_id: string; name: string; description: string; privileges_json: string;
  created_at: number; created_by: string; updated_at: number; version: number;
}
export const adminRoleRow = (row: AdminRoleRow): AdminRole => ({
  id: row.id,
  workspaceId: row.workspace_id,
  name: row.name,
  description: row.description,
  prebuilt: false,
  privileges: JSON.parse(row.privileges_json) as string[],
  departmentScopable: false,
  createdAt: Number(row.created_at),
  createdBy: row.created_by,
  updatedAt: Number(row.updated_at),
  version: Number(row.version),
});

export interface AdminRoleAssignmentRow {
  id: string; workspace_id: string; role_id: string; principal_kind: string; principal_id: string;
  scope_kind: string; scopes_json: string; privileges_override_json: string | null;
  created_at: number; created_by: string; updated_at: number; version: number;
  principal_name?: string | null; principal_email?: string | null;
}
export const adminRoleAssignmentRow = (row: AdminRoleAssignmentRow): AdminRoleAssignment => ({
  id: row.id,
  workspaceId: row.workspace_id,
  roleId: row.role_id,
  principalKind: row.principal_kind as "user" | "group",
  principalId: row.principal_id,
  ...(row.principal_name ? { principalName: row.principal_name } : {}),
  ...(row.principal_email ? { principalEmail: row.principal_email } : {}),
  scopeKind: (row.scope_kind === "department" ? "department" : "organization") as AdminRoleScopeKind,
  scopes: JSON.parse(row.scopes_json) as AdminScopeTarget[],
  ...(row.privileges_override_json ? { privilegesOverride: JSON.parse(row.privileges_override_json) as string[] } : {}),
  createdAt: Number(row.created_at),
  createdBy: row.created_by,
  updatedAt: Number(row.updated_at),
  version: Number(row.version),
});

export interface OrgRoleRow {
  id: string; workspace_id: string; name: string; description: string;
  approval_limit_amount: number | null; approval_limit_currency: string | null;
  attributes_json: string; created_at: number; created_by: string; updated_at: number; version: number;
  holder_count?: number;
}
export const orgRoleRow = (row: OrgRoleRow): OrganizationRole => {
  const attrs = row.attributes_json ? JSON.parse(row.attributes_json) as OrganizationRoleAttributes : {};
  const approvalLimit = row.approval_limit_amount !== null && row.approval_limit_currency
    ? { amount: Number(row.approval_limit_amount), currency: row.approval_limit_currency }
    : undefined;
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    name: row.name,
    description: row.description,
    ...(approvalLimit ? { approvalLimit } : {}),
    ...(Object.keys(attrs).length > 0 ? { attributes: attrs } : {}),
    ...(row.holder_count === undefined ? {} : { holderCount: Number(row.holder_count) }),
    createdAt: Number(row.created_at),
    createdBy: row.created_by,
    updatedAt: Number(row.updated_at),
    version: Number(row.version),
  };
};

export interface OrgRoleHolderRow {
  id: string; workspace_id: string; role_id: string; department_id: string | null; user_id: string;
  scope: string; created_at: number; created_by: string; updated_at: number;
  role_name?: string | null; department_name?: string | null; user_name?: string | null; user_email?: string | null;
}
export const orgRoleHolderRow = (row: OrgRoleHolderRow): OrganizationRoleHolder => ({
  id: row.id,
  workspaceId: row.workspace_id,
  roleId: row.role_id,
  ...(row.role_name ? { roleName: row.role_name } : {}),
  departmentId: row.department_id,
  ...(row.department_name ? { departmentName: row.department_name } : {}),
  userId: row.user_id,
  ...(row.user_name ? { userName: row.user_name } : {}),
  ...(row.user_email ? { userEmail: row.user_email } : {}),
  scope: (row.scope === "department_only" ? "department_only" : "department_and_below") as OrganizationRoleScope,
  createdAt: Number(row.created_at),
  createdBy: row.created_by,
  updatedAt: Number(row.updated_at),
});

export interface OrgRoleConflictRow {
  id: string; workspace_id: string; role_a_id: string; role_b_id: string; reason: string;
  created_at: number; created_by: string; role_a_name?: string | null; role_b_name?: string | null;
}
export const orgRoleConflictRow = (row: OrgRoleConflictRow): OrganizationRoleConflict => ({
  id: row.id,
  workspaceId: row.workspace_id,
  roleAId: row.role_a_id,
  ...(row.role_a_name ? { roleAName: row.role_a_name } : {}),
  roleBId: row.role_b_id,
  ...(row.role_b_name ? { roleBName: row.role_b_name } : {}),
  reason: row.reason,
  createdAt: Number(row.created_at),
  createdBy: row.created_by,
});

/** Active directory candidates need neither private profile fields nor archived snapshots. */
export const directoryColumns = `memberships.user_id, users.name, users.email, users.picture, memberships.reading,
  memberships.role, memberships.state, memberships.source, memberships.joined_at, memberships.title, memberships.directory_hidden, memberships.erased_at
  FROM memberships JOIN users ON users.id = memberships.user_id`;

/** Bound parameters only. Keep rows whose Unicode spelling needs the locale-aware matcher.
 * Joined readings and initials may not contain the whole word, but must contain its first letter. */
export function directoryCandidateSql(engine: "sqlite" | "postgres", byEmail: boolean) {
  const sqlite = engine === "sqlite";
  const lower = (field: string) => sqlite ? `lower(${field})` : `lower(${field} COLLATE "C")`;
  const complex = (field: string) => sqlite
    ? `${field} GLOB '*[^ -~\u4e00-\u9fff]*'`
    : `${field} COLLATE "C" ~ '[^ -~\u4e00-\u9fff]'`;
  if (byEmail) {
    const emails = sqlite ? "IN (SELECT value FROM json_each(?))" : "= ANY($2::text[])";
    return `(${lower("trim(users.email)")} ${emails} OR ${complex("users.email")})`;
  }
  return "(" + ["users.name", "users.email", "memberships.title", "memberships.reading"].map(field => {
    const value = sqlite ? "?" : "$2";
    const needle = field === "memberships.reading" ? `substr(${value}, 1, 1)` : value;
    const includes = sqlite ? "instr" : "strpos";
    return `${includes}(${lower(field)}, ${needle}) > 0 OR ${complex(field)}`;
  }).join(" OR ") + ")";
}

/** UNION visits each member once, even with cycles from an imported directory.
 * Both adapters use the existing workspace/manager index for the recursive step. */
export const reportIdsSql = (engine: "sqlite" | "postgres") => `
  WITH RECURSIVE reports(id) AS (
    SELECT CAST(${engine === "postgres" ? "$1" : "?"} AS TEXT)
    UNION
    SELECT m.user_id FROM reports r JOIN memberships m ON m.manager_id = r.id
      WHERE m.workspace_id = ${engine === "postgres" ? "$2" : "?"} AND m.state = 'active'
  ) SELECT id FROM reports WHERE id <> ${engine === "postgres" ? "$1" : "?"}`;

/** Resolve a single member's authorization subjects without enumerating departments or unrelated holders. */
export const activeOrgRoleIdsSql = (engine: "sqlite" | "postgres") => `
  SELECT DISTINCT h.role_id FROM workspace_org_role_holders h
  JOIN memberships m ON m.workspace_id = h.workspace_id AND m.user_id = h.user_id
  LEFT JOIN workspace_departments d ON d.workspace_id = h.workspace_id AND d.id = h.department_id
  WHERE h.workspace_id = ${engine === "postgres" ? "$1" : "?"} AND h.user_id = ${engine === "postgres" ? "$2" : "?"}
    AND m.state = 'active' AND m.role <> 'guest' AND (h.department_id IS NULL OR d.state = 'active')`;
