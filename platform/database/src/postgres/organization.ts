import type { GroupMember } from "@open-workspace/core/organization";
import { publicDestination } from "@open-workspace/organization-server/repository";
import type { ActiveMemberRole, InvitationFor, MembershipOf, OrganizationRepository } from "@open-workspace/organization-server/repository";
import {
  administeredGroupDirectory, administratorRow, type AdministratorRow, destinationOf, domainRow, groupRow, invitationRow, memberRow, organizationRow, trustedDomainRow, type DomainRow, type GroupRow, type InvitationRow, type MemberRow, type OrganizationRow, type TrustedDomainRow,
} from "../schema/organization.ts";
import { repositoryOf, withTransactionReads, type PostgresDatabase, type Queryable } from "./database.ts";

async function acceptedDestination(on: Queryable, workspace: string, userId: string) {
  const { rows } = await on.query<{ invitation_destination: string | null }>(
    "SELECT invitation_destination FROM memberships WHERE workspace_id = $1 AND user_id = $2 AND state = 'active'", [workspace, userId]);
  return destinationOf(rows[0]?.invitation_destination ?? null);
}

const memberColumns = `memberships.user_id, users.name, users.email, users.picture, memberships.reading, memberships.role, memberships.state, memberships.source, memberships.joined_at
  FROM memberships JOIN users ON users.id = memberships.user_id`;
const groupColumns = `workspace_groups.*, (SELECT COUNT(*)::integer FROM workspace_group_members WHERE group_id = workspace_groups.id) AS member_count
  FROM workspace_groups`;
// UNION, not UNION ALL: a circle of groups ends instead of going round.
const holding = (start: string) => `
  WITH RECURSIVE holding(id) AS (
    SELECT group_id FROM workspace_group_members WHERE workspace_id = $1 AND ${start} AND member_id = $2
    UNION
    SELECT outer_group.group_id FROM workspace_group_members AS outer_group JOIN holding
      ON outer_group.member_kind = 'group' AND outer_group.member_id = holding.id WHERE outer_group.workspace_id = $1
  ) SELECT id FROM holding ORDER BY id
`;

export function postgresOrganization(database: PostgresDatabase): OrganizationRepository {
  const store = repositoryOf<OrganizationRepository>(database, {
    organization: async (on, id) => {
      const [row] = (await on.query<OrganizationRow>("SELECT * FROM workspaces WHERE id = $1", [id])).rows;
      return row && organizationRow(row);
    },
    organizations: async (on) => (await on.query<OrganizationRow & { members: number }>(`
      SELECT workspaces.*, (SELECT COUNT(*)::integer FROM memberships WHERE workspace_id = workspaces.id AND state = 'active') AS members
      FROM workspaces ORDER BY created_at, id
    `)).rows.map((row) => ({ ...organizationRow(row), members: row.members })),
    async putOrganization(on, entry) {
      await on.query("INSERT INTO workspaces (id, name, join_policy, created_at, created_by, group_members) VALUES ($1, $2, $3, $4, $5, $6)",
        [entry.id, entry.name, entry.joinPolicy, entry.createdAt, entry.createdBy, entry.groupMembers ?? "organization"]);
    },
    async setJoinPolicy(on, id, policy) { await on.query("UPDATE workspaces SET join_policy = $1 WHERE id = $2", [policy, id]); },
    async setGroupMembers(on, id, visibility) { await on.query("UPDATE workspaces SET group_members = $1 WHERE id = $2", [visibility, id]); },
    async rename(on, id, name) { await on.query("UPDATE workspaces SET name = $1 WHERE id = $2", [name, id]); },
    openOrganizations: async (on) => (await on.query<{ id: string }>("SELECT id FROM workspaces WHERE join_policy = 'anyone' ORDER BY created_at, id")).rows.map((row) => row.id),
    membershipsOf: async (on, userId) => (await on.query<MembershipOf>(`
      SELECT memberships.workspace_id AS workspace, workspaces.name, memberships.role, memberships.state FROM memberships
      JOIN workspaces ON workspaces.id = memberships.workspace_id WHERE memberships.user_id = $1 ORDER BY memberships.joined_at, workspaces.id
    `, [userId])).rows,
    member: async (on, workspace, userId) => {
      const [row] = (await on.query<MemberRow>(`SELECT ${memberColumns} WHERE memberships.workspace_id = $1 AND memberships.user_id = $2`, [workspace, userId])).rows;
      return row && memberRow(row);
    },
    members: async (on, workspace, userIds) => {
      const selected = userIds ? " AND memberships.user_id = ANY($2::text[])" : "";
      const result = await on.query<MemberRow>(`SELECT ${memberColumns} WHERE memberships.workspace_id = $1${selected} ORDER BY lower(users.name), users.id`,
        userIds ? [workspace, userIds] : [workspace]);
      return result.rows.map(memberRow);
    },
    activeRoles: async (on, workspace, userIds) => (await on.query<ActiveMemberRole>(`
      SELECT user_id AS "userId", role FROM memberships WHERE workspace_id = $1 AND state = 'active' AND user_id = ANY($2::text[])
    `, [workspace, userIds])).rows,
    async putMember(on, workspace, userId, role, state, source, now, destination) {
      await on.query(`
        INSERT INTO memberships (workspace_id, user_id, role, state, source, joined_at, invitation_destination) VALUES ($1, $2, $3, $4, $5, $6, $7)
        ON CONFLICT (workspace_id, user_id) DO UPDATE SET role = excluded.role, state = excluded.state
      `, [workspace, userId, role, state, source, now, destination ? JSON.stringify(destination) : null]);
    },
    acceptedDestination,
    arrival: async (on, workspace, userId) => publicDestination(await acceptedDestination(on, workspace, userId)),
    setReading: async (on, workspace, userId, reading) =>
      ((await on.query("UPDATE memberships SET reading = $1 WHERE workspace_id = $2 AND user_id = $3", [reading ?? null, workspace, userId])).rowCount ?? 0) > 0,
    async removeMember(on, workspace, userId) { await on.query("DELETE FROM memberships WHERE workspace_id = $1 AND user_id = $2", [workspace, userId]); },
    owners: async (on, workspace) => (await on.query<{ owners: number }>(
      "SELECT COUNT(*)::integer AS owners FROM memberships WHERE workspace_id = $1 AND role = 'owner' AND state = 'active'", [workspace])).rows[0].owners,
    invitations: async (on, workspace) => (await on.query<InvitationRow>("SELECT * FROM invitations WHERE workspace_id = $1 ORDER BY created_at, email", [workspace])).rows.map(invitationRow),
    invitation: async (on, id) => {
      const [row] = (await on.query<InvitationRow>("SELECT * FROM invitations WHERE id = $1", [id])).rows;
      return row && invitationRow(row);
    },
    invitationsFor: async (on, email, now) => (await on.query<InvitationRow & { workspace_name: string; invited_by_name: string }>(`
      SELECT invitations.*, workspaces.name AS workspace_name, COALESCE(users.name, invitations.invited_by) AS invited_by_name
      FROM invitations JOIN workspaces ON workspaces.id = invitations.workspace_id
      LEFT JOIN users ON users.id = invitations.invited_by
      WHERE invitations.email = $1 AND invitations.expires_at > $2 ORDER BY invitations.created_at
    `, [email.toLowerCase(), now])).rows.map((row): InvitationFor => ({ ...invitationRow(row), ...(row.destination ? { destination: destinationOf(row.destination) } : {}), workspaceName: row.workspace_name, invitedByName: row.invited_by_name })),
    async putInvitation(on, entry, destination) {
      await on.query(`
        INSERT INTO invitations (id, workspace_id, email, role, invited_by, created_at, expires_at, destination) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
        ON CONFLICT (workspace_id, email) DO UPDATE SET id = excluded.id, role = excluded.role, invited_by = excluded.invited_by,
          created_at = excluded.created_at, expires_at = excluded.expires_at, destination = excluded.destination, link_hash = NULL
      `, [entry.id, entry.workspace, entry.email.toLowerCase(), entry.role, entry.invitedBy, entry.createdAt, entry.expiresAt, destination ? JSON.stringify(destination) : null]);
    },
    async removeInvitation(on, id) { await on.query("DELETE FROM invitations WHERE id = $1", [id]); },
    async setInvitationLink(on, id, linkHash) { await on.query("UPDATE invitations SET link_hash = $1 WHERE id = $2", [linkHash, id]); },
    async invitationByLink(on, linkHash, now) {
      const [row] = (await on.query<InvitationRow & { workspace_name: string; invited_by_name: string }>(`
        SELECT invitations.*, workspaces.name AS workspace_name, COALESCE(users.name, invitations.invited_by) AS invited_by_name
        FROM invitations JOIN workspaces ON workspaces.id = invitations.workspace_id
        LEFT JOIN users ON users.id = invitations.invited_by
        WHERE invitations.link_hash = $1 AND invitations.expires_at > $2
      `, [linkHash, now])).rows;
      return row && { ...invitationRow(row), workspaceName: row.workspace_name, invitedByName: row.invited_by_name };
    },
    // Removed in the statement that finds it, so a link is taken once.
    async takeInvitationByLink(on, linkHash, now) {
      const [row] = (await on.query<InvitationRow & { workspace_name: string; invited_by_name: string }>(`
        WITH taken AS (DELETE FROM invitations WHERE link_hash = $1 AND expires_at > $2 RETURNING *)
        SELECT taken.*, workspaces.name AS workspace_name, COALESCE(users.name, taken.invited_by) AS invited_by_name
        FROM taken JOIN workspaces ON workspaces.id = taken.workspace_id LEFT JOIN users ON users.id = taken.invited_by
      `, [linkHash, now])).rows;
      return row && { ...invitationRow(row), ...(row.destination ? { destination: destinationOf(row.destination) } : {}), workspaceName: row.workspace_name, invitedByName: row.invited_by_name };
    },
    domains: async (on, workspace) => (await on.query<DomainRow>("SELECT * FROM workspace_domains WHERE workspace_id = $1 ORDER BY added_at, domain", [workspace])).rows.map(domainRow),
    domain: async (on, name) => {
      const [row] = (await on.query<DomainRow>("SELECT * FROM workspace_domains WHERE domain = $1", [name.toLowerCase()])).rows;
      return row && domainRow(row);
    },
    async putDomain(on, entry) {
      await on.query(`
        INSERT INTO workspace_domains (domain, workspace_id, verification, verified_at, added_at) VALUES ($1, $2, $3, $4, $5)
        ON CONFLICT (domain) DO UPDATE SET verification = excluded.verification, verified_at = excluded.verified_at
        WHERE workspace_domains.workspace_id = excluded.workspace_id
      `, [entry.domain.toLowerCase(), entry.workspace, entry.verification, entry.verifiedAt ?? null, entry.addedAt]);
    },
    async removeDomain(on, name) { await on.query("DELETE FROM workspace_domains WHERE domain = $1", [name.toLowerCase()]); },
    trustedDomains: async (on, workspace) => (await on.query<TrustedDomainRow>("SELECT * FROM workspace_trusted_domains WHERE workspace_id = $1 ORDER BY domain", [workspace])).rows.map(trustedDomainRow),
    trustedDomain: async (on, workspace, name) => {
      const [row] = (await on.query<TrustedDomainRow>("SELECT * FROM workspace_trusted_domains WHERE workspace_id = $1 AND domain = $2", [workspace, name.toLowerCase()])).rows;
      return row && trustedDomainRow(row);
    },
    async putTrustedDomain(on, workspace, entry) {
      await on.query(`
        INSERT INTO workspace_trusted_domains (workspace_id, domain, note, added_by, added_at) VALUES ($1, $2, $3, $4, $5)
        ON CONFLICT (workspace_id, domain) DO UPDATE SET note = excluded.note, added_by = excluded.added_by, added_at = excluded.added_at
      `, [workspace, entry.domain.toLowerCase(), entry.note ?? null, entry.addedBy, entry.addedAt]);
    },
    removeTrustedDomain: async (on, workspace, name) => ((await on.query("DELETE FROM workspace_trusted_domains WHERE workspace_id = $1 AND domain = $2", [workspace, name.toLowerCase()])).rowCount ?? 0) > 0,
    groups: async (on, workspace) => (await on.query<GroupRow>(`SELECT ${groupColumns} WHERE workspace_id = $1 ORDER BY lower(name), id`, [workspace])).rows.map(groupRow),
    group: async (on, workspace, id) => {
      const [row] = (await on.query<GroupRow>(`SELECT ${groupColumns} WHERE workspace_id = $1 AND id = $2`, [workspace, id])).rows;
      return row && groupRow(row);
    },
    async putGroup(on, entry) {
      await on.query(`
        INSERT INTO workspace_groups (id, workspace_id, name, email, description, created_at) VALUES ($1, $2, $3, $4, $5, $6)
        ON CONFLICT (id) DO UPDATE SET name = excluded.name, email = excluded.email, description = excluded.description
        WHERE workspace_groups.workspace_id = excluded.workspace_id
      `, [entry.id, entry.workspace, entry.name, entry.email ?? null, entry.description ?? null, entry.createdAt]);
    },
    async removeGroup(on, workspace, id) { await on.query("DELETE FROM workspace_groups WHERE workspace_id = $1 AND id = $2", [workspace, id]); },
    groupAdministrators: async (on, workspace, group) => (await on.query<AdministratorRow>(
      `SELECT a.user_id, u.name, u.email FROM workspace_group_administrators AS a JOIN users AS u ON u.id = a.user_id
       WHERE a.workspace_id = $1 AND a.group_id = $2 ORDER BY lower(u.name), u.id`, [workspace, group])).rows.map(administratorRow),
    administeredGroups: async (on, workspace, user) => (await on.query<{ id: string; name: string }>(
      `${administeredGroupDirectory} WHERE a.workspace_id = $1 AND a.user_id = $2 ORDER BY lower(g.name), g.id`, [workspace, user])).rows,
    addGroupAdministrator: async (on, workspace, group, user) => (await on.query(
      "INSERT INTO workspace_group_administrators (workspace_id, group_id, user_id) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING", [workspace, group, user])).rowCount === 1,
    removeGroupAdministrator: async (on, workspace, group, user) => (await on.query(
      "DELETE FROM workspace_group_administrators WHERE workspace_id = $1 AND group_id = $2 AND user_id = $3", [workspace, group, user])).rowCount === 1,
    groupMembers: async (on, workspace, id) => (await on.query<{ kind: GroupMember["kind"]; id: string; name: string; email: string | null }>(`
      SELECT member_kind AS kind, member_id AS id, COALESCE(users.name, inner_group.name, member_id) AS name, COALESCE(users.email, inner_group.email) AS email
      FROM workspace_group_members
      LEFT JOIN users ON member_kind = 'user' AND users.id = member_id
      LEFT JOIN workspace_groups AS inner_group ON member_kind = 'group' AND inner_group.id = member_id
      WHERE workspace_group_members.workspace_id = $1 AND group_id = $2 ORDER BY member_kind DESC, lower(COALESCE(users.name, inner_group.name, member_id))
    `, [workspace, id])).rows.map((row) => ({ kind: row.kind, id: row.id, name: row.name, ...(row.email ? { email: row.email } : {}) })),
    async addGroupMember(on, workspace, id, kind, memberId) {
      await on.query(`
        INSERT INTO workspace_group_members (workspace_id, group_id, member_kind, member_id) VALUES ($1, $2, $3, $4)
        ON CONFLICT (group_id, member_kind, member_id) DO NOTHING
      `, [workspace, id, kind, memberId]);
    },
    async removeGroupMember(on, workspace, id, kind, memberId) {
      await on.query("DELETE FROM workspace_group_members WHERE workspace_id = $1 AND group_id = $2 AND member_kind = $3 AND member_id = $4", [workspace, id, kind, memberId]);
    },
    groupsOf: async (on, workspace, userId) => (await on.query<{ id: string }>(holding("member_kind = 'user'"), [workspace, userId])).rows.map((row) => row.id),
    groupsHolding: async (on, workspace, id) => (await on.query<{ id: string }>(holding("member_kind = 'group'"), [workspace, id])).rows.map((row) => row.id),
  }, { lock: "organization", readJoins: ["member", "members", "activeRoles", "membershipsOf", "domains", "trustedDomains", "groupsOf", "group", "administeredGroups"] });
  return { ...store, withTransactionReads: (work) => withTransactionReads(database, work) };
}
