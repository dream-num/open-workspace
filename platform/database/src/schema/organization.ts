import type { Group, Invitation, InvitationDestination, JoinPolicy, Member, MembershipState, Organization, OrganizationDomain, WorkspaceRole } from "@open-workspace/core/organization";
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
{ id: 345, name: "trusted partner domains allowlist", sqlite: trustedDomainsTable("INTEGER"), postgres: trustedDomainsTable("BIGINT") }];

/** Rows as both databases hand them back, and what the module is given of them. */
export interface OrganizationRow { id: string; name: string; join_policy: string; created_at: number; created_by: string; group_members?: string }
export const organizationRow = (row: OrganizationRow): Organization => ({
  id: row.id, name: row.name, joinPolicy: row.join_policy as JoinPolicy, createdAt: Number(row.created_at),
  groupMembers: row.group_members === "members" ? "members" : "organization",
});

export interface MemberRow {
  user_id: string; name: string; email: string | null; picture: string | null; reading?: string | null; role: string; state: string; source: string; joined_at: number;
}
export const memberRow = (row: MemberRow): Member => ({
  userId: row.user_id, name: row.name, ...(row.email ? { email: row.email } : {}), ...(row.picture ? { picture: row.picture } : {}),
  ...(row.reading ? { reading: row.reading } : {}), role: row.role as WorkspaceRole, state: row.state as MembershipState, source: row.source, joinedAt: Number(row.joined_at),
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

export interface AdministratorRow { user_id: string; name: string; email: string | null }
export const administratorRow = (row: AdministratorRow) => ({ userId: row.user_id, name: row.name, ...(row.email ? { email: row.email } : {}) });

/** An inactive member has no effective authority. Keep their assignment on the roster so an administrator can revoke it. */
export const administeredGroupDirectory = `SELECT g.id, g.name FROM workspace_group_administrators AS a
  JOIN workspace_groups AS g ON g.workspace_id = a.workspace_id AND g.id = a.group_id
  JOIN memberships AS m ON m.workspace_id = a.workspace_id AND m.user_id = a.user_id AND m.state = 'active' AND m.role <> 'guest'`;

export interface GroupRow { id: string; workspace_id: string; name: string; email: string | null; description: string | null; created_at: number; member_count: number }
export const groupRow = (row: GroupRow): Group => ({
  id: row.id, workspace: row.workspace_id, name: row.name, ...(row.email ? { email: row.email } : {}),
  ...(row.description ? { description: row.description } : {}), createdAt: Number(row.created_at), memberCount: Number(row.member_count),
});
