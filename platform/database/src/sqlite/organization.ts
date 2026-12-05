import type { Group, GroupMember, Invitation, JoinPolicy, Organization, OrganizationDomain, WorkspaceRole } from "@open-workspace/core/organization";
import type { TrustedDomain } from "@open-workspace/core/trusted-domains";
import { publicDestination } from "@open-workspace/organization-server/repository";
import type { ActiveMemberRole, InvitationFor, MembershipOf, OrganizationRepository } from "@open-workspace/organization-server/repository";
import {
  administeredGroupDirectory, administratorRow, type AdministratorRow, destinationOf, domainRow, groupRow, invitationRow, memberRow, organizationRow, trustedDomainRow, type DomainRow, type GroupRow, type InvitationRow, type MemberRow, type OrganizationRow, type TrustedDomainRow,
} from "../schema/organization.ts";
import { repositoryOf, withTransactionReads, type SqliteDatabase } from "./database.ts";

export function sqliteOrganization(database: SqliteDatabase): OrganizationRepository {
  const sql = (text: string) => database.prepare(text);
  const organization = sql("SELECT * FROM workspaces WHERE id = ?");
  const organizations = sql(`
    SELECT workspaces.*, (SELECT COUNT(*) FROM memberships WHERE workspace_id = workspaces.id AND state = 'active') AS members
    FROM workspaces ORDER BY created_at, id
  `);
  const putOrganization = sql("INSERT INTO workspaces (id, name, join_policy, created_at, created_by, group_members) VALUES (?, ?, ?, ?, ?, ?)");
  const setJoinPolicy = sql("UPDATE workspaces SET join_policy = ? WHERE id = ?");
  const setGroupMembers = sql("UPDATE workspaces SET group_members = ? WHERE id = ?");
  const rename = sql("UPDATE workspaces SET name = ? WHERE id = ?");
  const open = sql("SELECT id FROM workspaces WHERE join_policy = 'anyone' ORDER BY created_at, id");
  const membershipsOf = sql(`
    SELECT memberships.workspace_id AS workspace, workspaces.name, memberships.role, memberships.state FROM memberships
    JOIN workspaces ON workspaces.id = memberships.workspace_id WHERE memberships.user_id = ? ORDER BY memberships.joined_at, workspaces.id
  `);
  const memberColumns = `memberships.user_id, users.name, users.email, users.picture, memberships.reading, memberships.role, memberships.state, memberships.source, memberships.joined_at
    FROM memberships JOIN users ON users.id = memberships.user_id`;
  const member = sql(`SELECT ${memberColumns} WHERE memberships.workspace_id = ? AND memberships.user_id = ?`);
  const workspaceMembers = `SELECT ${memberColumns} WHERE memberships.workspace_id = ?`;
  const byName = "ORDER BY users.name COLLATE NOCASE, users.id";
  const members = sql(`${workspaceMembers} ${byName}`);
  const selectedMembers = sql(`${workspaceMembers} AND memberships.user_id IN (SELECT value FROM json_each(?)) ${byName}`);
  const activeRoles = sql(`SELECT user_id AS userId, role FROM memberships
    WHERE workspace_id = ? AND state = 'active' AND user_id IN (SELECT value FROM json_each(?))`);
  const putMember = sql(`
    INSERT INTO memberships (workspace_id, user_id, role, state, source, joined_at, invitation_destination) VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (workspace_id, user_id) DO UPDATE SET role = excluded.role, state = excluded.state
  `);
  const arrival = sql("SELECT invitation_destination FROM memberships WHERE workspace_id = ? AND user_id = ? AND state = 'active'");
  const acceptedDestination = (workspace: string, userId: string) => destinationOf((arrival.get(workspace, userId) as { invitation_destination: string | null } | undefined)?.invitation_destination ?? null);
  const removeMember = sql("DELETE FROM memberships WHERE workspace_id = ? AND user_id = ?");
  const setReading = sql("UPDATE memberships SET reading = ? WHERE workspace_id = ? AND user_id = ?");
  const owners = sql("SELECT COUNT(*) AS owners FROM memberships WHERE workspace_id = ? AND role = 'owner' AND state = 'active'");
  const invitations = sql("SELECT * FROM invitations WHERE workspace_id = ? ORDER BY created_at, email");
  const invitation = sql("SELECT * FROM invitations WHERE id = ?");
  const invitationsFor = sql(`
    SELECT invitations.*, workspaces.name AS workspace_name, COALESCE(users.name, invitations.invited_by) AS invited_by_name
    FROM invitations JOIN workspaces ON workspaces.id = invitations.workspace_id
    LEFT JOIN users ON users.id = invitations.invited_by
    WHERE invitations.email = ? AND invitations.expires_at > ? ORDER BY invitations.created_at
  `);
  const putInvitation = sql(`
    INSERT INTO invitations (id, workspace_id, email, role, invited_by, created_at, expires_at, destination) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (workspace_id, email) DO UPDATE SET id = excluded.id, role = excluded.role, invited_by = excluded.invited_by,
      created_at = excluded.created_at, expires_at = excluded.expires_at, destination = excluded.destination, link_hash = NULL
  `);
  const removeInvitation = sql("DELETE FROM invitations WHERE id = ?");
  const setInvitationLink = sql("UPDATE invitations SET link_hash = ? WHERE id = ?");
  const invitationByLink = sql(`
    SELECT invitations.*, workspaces.name AS workspace_name, COALESCE(users.name, invitations.invited_by) AS invited_by_name
    FROM invitations JOIN workspaces ON workspaces.id = invitations.workspace_id
    LEFT JOIN users ON users.id = invitations.invited_by
    WHERE invitations.link_hash = ? AND invitations.expires_at > ?
  `);
  const domains = sql("SELECT * FROM workspace_domains WHERE workspace_id = ? ORDER BY added_at, domain");
  const domain = sql("SELECT * FROM workspace_domains WHERE domain = ?");
  const putDomain = sql(`
    INSERT INTO workspace_domains (domain, workspace_id, verification, verified_at, added_at) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT (domain) DO UPDATE SET verification = excluded.verification, verified_at = excluded.verified_at
    WHERE workspace_domains.workspace_id = excluded.workspace_id
  `);
  const removeDomain = sql("DELETE FROM workspace_domains WHERE domain = ?");
  const trustedDomains = sql("SELECT * FROM workspace_trusted_domains WHERE workspace_id = ? ORDER BY domain");
  const trustedDomain = sql("SELECT * FROM workspace_trusted_domains WHERE workspace_id = ? AND domain = ?");
  const putTrustedDomain = sql(`
    INSERT INTO workspace_trusted_domains (workspace_id, domain, note, added_by, added_at) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT (workspace_id, domain) DO UPDATE SET note = excluded.note, added_by = excluded.added_by, added_at = excluded.added_at
  `);
  const removeTrustedDomain = sql("DELETE FROM workspace_trusted_domains WHERE workspace_id = ? AND domain = ?");
  const groupColumns = `workspace_groups.*, (SELECT COUNT(*) FROM workspace_group_members WHERE group_id = workspace_groups.id) AS member_count
    FROM workspace_groups`;
  const groups = sql(`SELECT ${groupColumns} WHERE workspace_id = ? ORDER BY name COLLATE NOCASE, id`);
  const group = sql(`SELECT ${groupColumns} WHERE workspace_id = ? AND id = ?`);
  const putGroup = sql(`
    INSERT INTO workspace_groups (id, workspace_id, name, email, description, created_at) VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT (id) DO UPDATE SET name = excluded.name, email = excluded.email, description = excluded.description
    WHERE workspace_groups.workspace_id = excluded.workspace_id
  `);
  const removeGroup = sql("DELETE FROM workspace_groups WHERE workspace_id = ? AND id = ?");
  const administrators = sql(`SELECT a.user_id, u.name, u.email FROM workspace_group_administrators AS a
    JOIN users AS u ON u.id = a.user_id WHERE a.workspace_id = ? AND a.group_id = ? ORDER BY lower(u.name), u.id`);
  const administered = sql(`${administeredGroupDirectory} WHERE a.workspace_id = ? AND a.user_id = ? ORDER BY lower(g.name), g.id`);
  const addAdministrator = sql("INSERT INTO workspace_group_administrators (workspace_id, group_id, user_id) VALUES (?, ?, ?) ON CONFLICT DO NOTHING");
  const removeAdministrator = sql("DELETE FROM workspace_group_administrators WHERE workspace_id = ? AND group_id = ? AND user_id = ?");
  // A group can hold groups, so the members' names come from either table.
  const groupMembers = sql(`
    SELECT member_kind AS kind, member_id AS id, COALESCE(users.name, inner_group.name, member_id) AS name, COALESCE(users.email, inner_group.email) AS email
    FROM workspace_group_members
    LEFT JOIN users ON member_kind = 'user' AND users.id = member_id
    LEFT JOIN workspace_groups AS inner_group ON member_kind = 'group' AND inner_group.id = member_id
    WHERE workspace_group_members.workspace_id = ? AND group_id = ? ORDER BY member_kind DESC, name COLLATE NOCASE
  `);
  const addGroupMember = sql(`
    INSERT INTO workspace_group_members (workspace_id, group_id, member_kind, member_id) VALUES (?, ?, ?, ?)
    ON CONFLICT (group_id, member_kind, member_id) DO NOTHING
  `);
  const removeGroupMember = sql("DELETE FROM workspace_group_members WHERE workspace_id = ? AND group_id = ? AND member_kind = ? AND member_id = ?");
  // UNION, not UNION ALL: a circle of groups ends instead of going round.
  const groupsOf = sql(`
    WITH RECURSIVE holding(id) AS (
      SELECT group_id FROM workspace_group_members WHERE workspace_id = ?1 AND member_kind = 'user' AND member_id = ?2
      UNION
      SELECT outer_group.group_id FROM workspace_group_members AS outer_group JOIN holding
        ON outer_group.member_kind = 'group' AND outer_group.member_id = holding.id WHERE outer_group.workspace_id = ?1
    ) SELECT id FROM holding ORDER BY id
  `);
  const groupsHolding = sql(`
    WITH RECURSIVE holding(id) AS (
      SELECT group_id FROM workspace_group_members WHERE workspace_id = ?1 AND member_kind = 'group' AND member_id = ?2
      UNION
      SELECT outer_group.group_id FROM workspace_group_members AS outer_group JOIN holding
        ON outer_group.member_kind = 'group' AND outer_group.member_id = holding.id WHERE outer_group.workspace_id = ?1
    ) SELECT id FROM holding ORDER BY id
  `);

  const store = repositoryOf<OrganizationRepository>(database, {
    organization: (id) => {
      const row = organization.get(id) as OrganizationRow | undefined;
      return row && organizationRow(row);
    },
    organizations: () => (organizations.all() as (OrganizationRow & { members: number })[]).map((row) => ({ ...organizationRow(row), members: row.members })),
    putOrganization: (entry: Organization & { createdBy: string }) => void putOrganization.run(entry.id, entry.name, entry.joinPolicy, entry.createdAt, entry.createdBy, entry.groupMembers ?? "organization"),
    setJoinPolicy: (id, policy: JoinPolicy) => void setJoinPolicy.run(policy, id),
    setGroupMembers: (id, visibility) => void setGroupMembers.run(visibility, id),
    rename: (id, name) => void rename.run(name, id),
    openOrganizations: () => (open.all() as { id: string }[]).map((row) => row.id),
    membershipsOf: (userId) => membershipsOf.all(userId) as MembershipOf[],
    member: (workspace, userId) => {
      const row = member.get(workspace, userId) as MemberRow | undefined;
      return row && memberRow(row);
    },
    members: (workspace, userIds) => {
      const rows = userIds ? selectedMembers.all(workspace, JSON.stringify(userIds)) : members.all(workspace);
      return (rows as MemberRow[]).map(memberRow);
    },
    activeRoles: (workspace, userIds) => activeRoles.all(workspace, JSON.stringify(userIds)) as ActiveMemberRole[],
    putMember: (workspace, userId, role: WorkspaceRole, state, source, now, destination) => void putMember.run(workspace, userId, role, state, source, now, destination ? JSON.stringify(destination) : null),
    acceptedDestination,
    arrival: (workspace, userId) => publicDestination(acceptedDestination(workspace, userId)),
    removeMember: (workspace, userId) => void removeMember.run(workspace, userId),
    setReading: (workspace, userId, reading) => setReading.run(reading ?? null, workspace, userId).changes > 0,
    owners: (workspace) => (owners.get(workspace) as { owners: number }).owners,
    invitations: (workspace) => (invitations.all(workspace) as InvitationRow[]).map(invitationRow),
    invitation: (id) => {
      const row = invitation.get(id) as InvitationRow | undefined;
      return row && invitationRow(row);
    },
    invitationsFor: (email, now) => (invitationsFor.all(email.toLowerCase(), now) as (InvitationRow & { workspace_name: string; invited_by_name: string })[])
      .map((row): InvitationFor => ({ ...invitationRow(row), ...(row.destination ? { destination: destinationOf(row.destination) } : {}), workspaceName: row.workspace_name, invitedByName: row.invited_by_name })),
    putInvitation: (entry: Invitation, destination) => void putInvitation.run(entry.id, entry.workspace, entry.email.toLowerCase(), entry.role, entry.invitedBy, entry.createdAt, entry.expiresAt, destination ? JSON.stringify(destination) : null),
    removeInvitation: (id) => void removeInvitation.run(id),
    setInvitationLink: (id, linkHash) => void setInvitationLink.run(linkHash, id),
    invitationByLink(linkHash, now) {
      const row = invitationByLink.get(linkHash, now) as (InvitationRow & { workspace_name: string; invited_by_name: string }) | undefined;
      return row && { ...invitationRow(row), workspaceName: row.workspace_name, invitedByName: row.invited_by_name };
    },
    // Read and removed within one turn, so a link is taken once.
    takeInvitationByLink(linkHash, now) {
      const row = invitationByLink.get(linkHash, now) as (InvitationRow & { workspace_name: string; invited_by_name: string }) | undefined;
      if (!row || removeInvitation.run(row.id).changes === 0) return undefined;
      return { ...invitationRow(row), ...(row.destination ? { destination: destinationOf(row.destination) } : {}), workspaceName: row.workspace_name, invitedByName: row.invited_by_name };
    },
    domains: (workspace) => (domains.all(workspace) as DomainRow[]).map(domainRow),
    domain: (name) => {
      const row = domain.get(name.toLowerCase()) as DomainRow | undefined;
      return row && domainRow(row);
    },
    putDomain: (entry: OrganizationDomain) => void putDomain.run(entry.domain.toLowerCase(), entry.workspace, entry.verification, entry.verifiedAt ?? null, entry.addedAt),
    removeDomain: (name) => void removeDomain.run(name.toLowerCase()),
    trustedDomains: (workspace) => (trustedDomains.all(workspace) as TrustedDomainRow[]).map(trustedDomainRow),
    trustedDomain: (workspace, name) => {
      const row = trustedDomain.get(workspace, name.toLowerCase()) as TrustedDomainRow | undefined;
      return row && trustedDomainRow(row);
    },
    putTrustedDomain: (workspace, entry: TrustedDomain) => void putTrustedDomain.run(workspace, entry.domain.toLowerCase(), entry.note ?? null, entry.addedBy, entry.addedAt),
    removeTrustedDomain: (workspace, name) => removeTrustedDomain.run(workspace, name.toLowerCase()).changes > 0,
    groups: (workspace) => (groups.all(workspace) as GroupRow[]).map(groupRow),
    group: (workspace, id) => {
      const row = group.get(workspace, id) as GroupRow | undefined;
      return row && groupRow(row);
    },
    putGroup: (entry: Omit<Group, "memberCount">) => void putGroup.run(entry.id, entry.workspace, entry.name, entry.email ?? null, entry.description ?? null, entry.createdAt),
    removeGroup: (workspace, id) => void removeGroup.run(workspace, id),
    groupAdministrators: (workspace, group) => (administrators.all(workspace, group) as AdministratorRow[]).map(administratorRow),
    administeredGroups: (workspace, user) => administered.all(workspace, user) as { id: string; name: string }[],
    addGroupAdministrator: (workspace, group, user) => addAdministrator.run(workspace, group, user).changes > 0,
    removeGroupAdministrator: (workspace, group, user) => removeAdministrator.run(workspace, group, user).changes > 0,
    groupMembers: (workspace, id) => (groupMembers.all(workspace, id) as { kind: GroupMember["kind"]; id: string; name: string; email: string | null }[])
      .map((row) => ({ kind: row.kind, id: row.id, name: row.name, ...(row.email ? { email: row.email } : {}) })),
    addGroupMember: (workspace, id, kind, memberId) => void addGroupMember.run(workspace, id, kind, memberId),
    removeGroupMember: (workspace, id, kind, memberId) => void removeGroupMember.run(workspace, id, kind, memberId),
    groupsOf: (workspace, userId) => (groupsOf.all(workspace, userId) as { id: string }[]).map((row) => row.id),
    groupsHolding: (workspace, id) => (groupsHolding.all(workspace, id) as { id: string }[]).map((row) => row.id),
  }, { readJoins: ["member", "members", "activeRoles", "membershipsOf", "domains", "trustedDomains", "groupsOf", "group", "administeredGroups"] });
  return { ...store, withTransactionReads: (work) => withTransactionReads(database, work) };
}
