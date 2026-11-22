import type { GroupMember } from "@open-workspace/core/organization";
import type { InvitationFor, MembershipOf, OrganizationRepository } from "@open-workspace/organization-server/repository";
import {
  domainRow, groupAdministratorRow, groupRow, invitationRow, memberRow, organizationRow,
  type DomainRow, type GroupAdministratorRow, type GroupRow, type InvitationRow, type MemberRow, type OrganizationRow,
} from "../schema/organization.ts";
import { repositoryOf, type PostgresDatabase } from "./database.ts";

const memberColumns = `memberships.user_id, users.name, users.email, users.picture, memberships.role, memberships.state, memberships.source, memberships.joined_at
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
  return repositoryOf<OrganizationRepository>(database, {
    organization: async (on, id) => {
      const [row] = (await on.query<OrganizationRow>("SELECT * FROM workspaces WHERE id = $1", [id])).rows;
      return row && organizationRow(row);
    },
    organizations: async (on) => (await on.query<OrganizationRow & { members: number }>(`
      SELECT workspaces.*, (SELECT COUNT(*)::integer FROM memberships WHERE workspace_id = workspaces.id AND state = 'active') AS members
      FROM workspaces ORDER BY created_at, id
    `)).rows.map((row) => ({ ...organizationRow(row), members: row.members })),
    async putOrganization(on, entry) {
      await on.query("INSERT INTO workspaces (id, name, join_policy, created_at, created_by) VALUES ($1, $2, $3, $4, $5)",
        [entry.id, entry.name, entry.joinPolicy, entry.createdAt, entry.createdBy]);
    },
    async setJoinPolicy(on, id, policy) { await on.query("UPDATE workspaces SET join_policy = $1 WHERE id = $2", [policy, id]); },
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
    members: async (on, workspace) => (await on.query<MemberRow>(
      `SELECT ${memberColumns} WHERE memberships.workspace_id = $1 ORDER BY lower(users.name), users.id`, [workspace])).rows.map(memberRow),
    async putMember(on, workspace, userId, role, state, source, now) {
      await on.query(`
        INSERT INTO memberships (workspace_id, user_id, role, state, source, joined_at) VALUES ($1, $2, $3, $4, $5, $6)
        ON CONFLICT (workspace_id, user_id) DO UPDATE SET role = excluded.role, state = excluded.state
      `, [workspace, userId, role, state, source, now]);
    },
    async removeMember(on, workspace, userId) {
      await on.query("DELETE FROM memberships WHERE workspace_id = $1 AND user_id = $2", [workspace, userId]);
      await on.query("DELETE FROM workspace_group_admins WHERE workspace_id = $1 AND user_id = $2", [workspace, userId]);
    },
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
    `, [email.toLowerCase(), now])).rows.map((row): InvitationFor => ({ ...invitationRow(row), workspaceName: row.workspace_name, invitedByName: row.invited_by_name })),
    async putInvitation(on, entry) {
      await on.query(`
        INSERT INTO invitations (id, workspace_id, email, role, invited_by, created_at, expires_at) VALUES ($1, $2, $3, $4, $5, $6, $7)
        ON CONFLICT (workspace_id, email) DO UPDATE SET id = excluded.id, role = excluded.role, invited_by = excluded.invited_by,
          created_at = excluded.created_at, expires_at = excluded.expires_at
      `, [entry.id, entry.workspace, entry.email.toLowerCase(), entry.role, entry.invitedBy, entry.createdAt, entry.expiresAt]);
    },
    async removeInvitation(on, id) { await on.query("DELETE FROM invitations WHERE id = $1", [id]); },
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
    groupAdministrators: async (on, workspace, id) => (await on.query<GroupAdministratorRow>(`
      SELECT workspace_group_admins.*, users.name, users.email FROM workspace_group_admins JOIN users ON users.id = workspace_group_admins.user_id
      WHERE workspace_group_admins.workspace_id = $1 AND group_id = $2 ORDER BY lower(users.name), users.id
    `, [workspace, id])).rows.map(groupAdministratorRow),
    // Only a group of the same organization takes an administrator: the group is looked up with the organization.
    async putGroupAdministrator(on, workspace, id, userId, grantedBy, grantedAt) {
      await on.query(`
        INSERT INTO workspace_group_admins (workspace_id, group_id, user_id, granted_by, granted_at)
        SELECT workspace_id, id, $3, $4, $5 FROM workspace_groups WHERE workspace_id = $1 AND id = $2
        ON CONFLICT (group_id, user_id) DO NOTHING
      `, [workspace, id, userId, grantedBy, grantedAt]);
    },
    async removeGroupAdministrator(on, workspace, id, userId) {
      await on.query("DELETE FROM workspace_group_admins WHERE workspace_id = $1 AND group_id = $2 AND user_id = $3", [workspace, id, userId]);
    },
    async touch(on, workspace, userId, others, at) {
      for (const other of others) {
        if (other.kind === "person" && other.id === userId) continue;
        await on.query(`
          INSERT INTO workspace_people_recent (workspace_id, user_id, other_kind, other_id, at) VALUES ($1, $2, $3, $4, $5)
          ON CONFLICT (workspace_id, user_id, other_kind, other_id) DO UPDATE SET at = GREATEST(workspace_people_recent.at, excluded.at)
        `, [workspace, userId, other.kind, other.id, at]);
      }
    },
    recent: async (on, workspace, userId, limit) => (await on.query<{ kind: "person" | "group"; id: string; at: string | number }>(
      "SELECT other_kind AS kind, other_id AS id, at FROM workspace_people_recent WHERE workspace_id = $1 AND user_id = $2 ORDER BY at DESC, other_id LIMIT $3",
      [workspace, userId, limit])).rows.map((row) => ({ kind: row.kind, id: row.id, at: Number(row.at) })),
    administeredBy: async (on, userId) => (await on.query<{ workspace: string; group: string }>(
      `SELECT workspace_id AS workspace, group_id AS "group" FROM workspace_group_admins WHERE user_id = $1 ORDER BY workspace_id, group_id`, [userId])).rows,
  });
}
