import type { Group, GroupAdministrator, Invitation, JoinPolicy, Member, MembershipState, Organization, OrganizationDomain, WorkspaceRole } from "@open-workspace/core/organization";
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

/*
 * Group administrators (W16, decision 0042): people the organization's administrators let set, for a group's members,
 * what the organization leaves open. They go with the group; taking someone out of the organization takes them out
 * here too, which the repository does in the same step.
 */
const groupAdministrators = (time: "INTEGER" | "BIGINT") => `
  CREATE TABLE workspace_group_admins (
    workspace_id TEXT NOT NULL,
    group_id TEXT NOT NULL,
    user_id TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    granted_by TEXT NOT NULL,
    granted_at ${time} NOT NULL,
    PRIMARY KEY (group_id, user_id),
    FOREIGN KEY (workspace_id, group_id) REFERENCES workspace_groups (workspace_id, id) ON DELETE CASCADE
  );
  CREATE INDEX workspace_group_admins_user ON workspace_group_admins (user_id);
`;

/*
 * Whom a person worked with lately (PE1, PEO-003): the people and groups they mentioned or shared with, or who did so
 * to them, with when it last happened, so that a picker offers them before the rest of the directory.
 */
const recentPeople = (time: "INTEGER" | "BIGINT") => `
  CREATE TABLE workspace_people_recent (
    workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    user_id TEXT NOT NULL,
    other_kind TEXT NOT NULL,
    other_id TEXT NOT NULL,
    at ${time} NOT NULL,
    PRIMARY KEY (workspace_id, user_id, other_kind, other_id)
  );
  CREATE INDEX workspace_people_recent_user ON workspace_people_recent (workspace_id, user_id, at);
`;

export const organizationMigrations: Migration[] = [{
  id: 5,
  name: "organizations",
  sqlite: tables("INTEGER") + firstOrganization("CAST(strftime('%s', 'now') AS INTEGER) * 1000"),
  postgres: tables("BIGINT") + firstOrganization("(EXTRACT(EPOCH FROM now()) * 1000)::BIGINT"),
}, {
  id: 50,
  name: "group administrators",
  sqlite: groupAdministrators("INTEGER"),
  postgres: groupAdministrators("BIGINT"),
}, {
  id: 51,
  name: "whom a person worked with lately",
  sqlite: recentPeople("INTEGER"),
  postgres: recentPeople("BIGINT"),
}];

/** Rows as both databases hand them back, and what the module is given of them. */
export interface OrganizationRow { id: string; name: string; join_policy: string; created_at: number; created_by: string }
export const organizationRow = (row: OrganizationRow): Organization =>
  ({ id: row.id, name: row.name, joinPolicy: row.join_policy as JoinPolicy, createdAt: Number(row.created_at) });

export interface MemberRow {
  user_id: string; name: string; email: string | null; picture: string | null; role: string; state: string; source: string; joined_at: number;
}
export const memberRow = (row: MemberRow): Member => ({
  userId: row.user_id, name: row.name, ...(row.email ? { email: row.email } : {}), ...(row.picture ? { picture: row.picture } : {}),
  role: row.role as WorkspaceRole, state: row.state as MembershipState, source: row.source, joinedAt: Number(row.joined_at),
});

export interface InvitationRow { id: string; workspace_id: string; email: string; role: string; invited_by: string; created_at: number; expires_at: number }
export const invitationRow = (row: InvitationRow): Invitation => ({
  id: row.id, workspace: row.workspace_id, email: row.email, role: row.role as WorkspaceRole, invitedBy: row.invited_by,
  createdAt: Number(row.created_at), expiresAt: Number(row.expires_at),
});

export interface DomainRow { domain: string; workspace_id: string; verification: string; verified_at: number | null; added_at: number }
export const domainRow = (row: DomainRow): OrganizationDomain => ({
  domain: row.domain, workspace: row.workspace_id, verification: row.verification,
  ...(row.verified_at === null ? {} : { verifiedAt: Number(row.verified_at) }), addedAt: Number(row.added_at),
});

export interface GroupAdministratorRow { group_id: string; user_id: string; name: string; email: string | null; granted_by: string; granted_at: number }
export const groupAdministratorRow = (row: GroupAdministratorRow): GroupAdministrator => ({
  group: row.group_id, userId: row.user_id, name: row.name, ...(row.email ? { email: row.email } : {}), grantedBy: row.granted_by, grantedAt: Number(row.granted_at),
});

export interface GroupRow { id: string; workspace_id: string; name: string; email: string | null; description: string | null; created_at: number; member_count: number }
export const groupRow = (row: GroupRow): Group => ({
  id: row.id, workspace: row.workspace_id, name: row.name, ...(row.email ? { email: row.email } : {}),
  ...(row.description ? { description: row.description } : {}), createdAt: Number(row.created_at), memberCount: Number(row.member_count),
});
