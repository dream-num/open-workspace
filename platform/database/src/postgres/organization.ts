import { rewriteSubtreePath } from "@open-workspace/core/departments";
import type { GroupMember } from "@open-workspace/core/organization";
import { publicDestination } from "@open-workspace/organization-server/repository";
import type { ActiveMemberRole, InvitationFor, MembershipOf, OrganizationRepository } from "@open-workspace/organization-server/repository";
import {
  adminScopeRow, type AdminScopeRow, departmentHeadRow, type DepartmentHeadRow, departmentMemberRow, type DepartmentMemberRow, departmentRow, type DepartmentRow, destinationOf, domainRow, groupRow, invitationRow, memberRow, organizationRow, trustedDomainRow, type DomainRow, type GroupRow, type InvitationRow, type MemberRow, type OrganizationRow, type TrustedDomainRow,
} from "../schema/organization.ts";
import { repositoryOf, withTransactionReads, type PostgresDatabase, type Queryable } from "./database.ts";

async function acceptedDestination(on: Queryable, workspace: string, userId: string) {
  const { rows } = await on.query<{ invitation_destination: string | null }>(
    "SELECT invitation_destination FROM memberships WHERE workspace_id = $1 AND user_id = $2 AND state = 'active'", [workspace, userId]);
  return destinationOf(rows[0]?.invitation_destination ?? null);
}

const memberColumns = `memberships.user_id, users.name, users.email, users.picture, memberships.reading, memberships.role, memberships.state, memberships.source, memberships.joined_at, memberships.title, memberships.manager_id, memberships.employee_id, memberships.cost_center
  FROM memberships JOIN users ON users.id = memberships.user_id`;
const groupColumns = `workspace_groups.*, (SELECT COUNT(*)::integer FROM workspace_group_members WHERE group_id = workspace_groups.id) AS member_count
  FROM workspace_groups`;
const departmentColumns = `workspace_departments.*, (SELECT COUNT(*)::integer FROM workspace_department_members WHERE workspace_id = workspace_departments.workspace_id AND department_id = workspace_departments.id) AS direct_member_count
  FROM workspace_departments`;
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
    async removeMember(on, workspace, userId) {
      await on.query("UPDATE memberships SET manager_id = NULL WHERE workspace_id = $1 AND manager_id = $2", [workspace, userId]);
      await on.query("DELETE FROM workspace_admin_scopes WHERE workspace_id = $1 AND principal_kind = 'user' AND principal_id = $2", [workspace, userId]);
      await on.query("DELETE FROM memberships WHERE workspace_id = $1 AND user_id = $2", [workspace, userId]);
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
        INSERT INTO workspace_groups (id, workspace_id, name, email, description, created_at, kind, department_id, include_descendants) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
        ON CONFLICT (id) DO UPDATE SET name = excluded.name, email = excluded.email, description = excluded.description,
          kind = excluded.kind, department_id = excluded.department_id, include_descendants = excluded.include_descendants
        WHERE workspace_groups.workspace_id = excluded.workspace_id
      `, [entry.id, entry.workspace, entry.name, entry.email ?? null, entry.description ?? null, entry.createdAt, entry.kind ?? "standard", entry.departmentId ?? null, entry.includeDescendants === false ? 0 : 1]);
    },
    async removeGroup(on, workspace, id) {
      await on.query("DELETE FROM workspace_admin_scopes WHERE workspace_id = $1 AND principal_kind = 'group' AND principal_id = $2", [workspace, id]);
      await on.query("DELETE FROM workspace_groups WHERE workspace_id = $1 AND id = $2", [workspace, id]);
    },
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
    async setGroupUserMembers(on, workspace, id, userIds) {
      await on.query("DELETE FROM workspace_group_members WHERE workspace_id = $1 AND group_id = $2", [workspace, id]);
      for (const userId of userIds) {
        await on.query(
          "INSERT INTO workspace_group_members (workspace_id, group_id, member_kind, member_id) VALUES ($1, $2, 'user', $3) ON CONFLICT (group_id, member_kind, member_id) DO NOTHING",
          [workspace, id, userId],
        );
      }
    },
    groupsOf: async (on, workspace, userId) => (await on.query<{ id: string }>(holding("member_kind = 'user'"), [workspace, userId])).rows.map((row) => row.id),
    groupsHolding: async (on, workspace, id) => (await on.query<{ id: string }>(holding("member_kind = 'group'"), [workspace, id])).rows.map((row) => row.id),
    departments: async (on, workspace, options) => {
      const stateFilter = options?.includeArchived ? "" : " AND state = 'active'";
      return (await on.query<DepartmentRow>(`SELECT ${departmentColumns} WHERE workspace_id = $1${stateFilter} ORDER BY length(path), sort_order, lower(name), id`, [workspace])).rows.map(departmentRow);
    },
    department: async (on, workspace, id) => {
      const [row] = (await on.query<DepartmentRow>(`SELECT ${departmentColumns} WHERE workspace_id = $1 AND id = $2`, [workspace, id])).rows;
      return row && departmentRow(row);
    },
    departmentSubtree: async (on, workspace, path) => (await on.query<DepartmentRow>(
      `SELECT * FROM workspace_departments WHERE workspace_id = $1 AND (path = $2 OR (path COLLATE "C" >= $3 AND path COLLATE "C" < $4)) ORDER BY length(path), sort_order, lower(name), id`,
      [workspace, path, `${path}/`, `${path}0`],
    )).rows.map(departmentRow),
    async createDepartment(on, entry) {
      await on.query(
        `INSERT INTO workspace_departments (id, workspace_id, parent_id, name, code, sort_order, path, state, created_at, updated_at, version)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
        [entry.id, entry.workspaceId, entry.parentId, entry.name, entry.code ?? null, entry.sortOrder, entry.path, entry.state, entry.createdAt, entry.updatedAt, entry.version],
      );
    },
    async updateDepartment(on, workspace, id, fields) {
      await on.query(
        `UPDATE workspace_departments SET name = $1, code = $2, sort_order = $3, state = $4, updated_at = $5, version = $6 WHERE workspace_id = $7 AND id = $8`,
        [fields.name, fields.code ?? null, fields.sortOrder, fields.state, fields.updatedAt, fields.version, workspace, id],
      );
    },
    async setDepartmentChatSpace(on, workspace, id, chatSpaceId, includeDescendants, updatedAt, version) {
      await on.query(
        `UPDATE workspace_departments SET chat_space_id = $1, chat_space_include_descendants = $2, updated_at = $3, version = $4 WHERE workspace_id = $5 AND id = $6`,
        [chatSpaceId, includeDescendants ? 1 : 0, updatedAt, version, workspace, id],
      );
    },
    async moveDepartmentSubtree(on, workspace, id, newParentId, newSortOrder, oldPath, newPath, now) {
      const { rows } = await on.query<DepartmentRow>(
        `SELECT * FROM workspace_departments WHERE workspace_id = $1 AND (path = $2 OR (path COLLATE "C" >= $3 AND path COLLATE "C" < $4)) ORDER BY length(path), id`,
        [workspace, oldPath, `${oldPath}/`, `${oldPath}0`],
      );
      for (const row of rows) {
        const rewritten = rewriteSubtreePath(row.path, oldPath, newPath);
        if (row.id === id) {
          await on.query(
            `UPDATE workspace_departments SET parent_id = $1, sort_order = $2, path = $3, updated_at = $4, version = version + 1 WHERE workspace_id = $5 AND id = $6`,
            [newParentId, newSortOrder, rewritten, now, workspace, row.id],
          );
        } else {
          await on.query(
            `UPDATE workspace_departments SET path = $1, updated_at = $2, version = version + 1 WHERE workspace_id = $3 AND id = $4`,
            [rewritten, now, workspace, row.id],
          );
        }
      }
      return rows.map((row) => row.id);
    },
    departmentHeads: async (on, workspace, departmentId) => {
      const result = departmentId === undefined
        ? await on.query<DepartmentHeadRow>(
            `SELECT h.department_id, h.member_id, h.sort_order, u.name, u.email, u.picture
             FROM workspace_department_heads AS h JOIN users AS u ON u.id = h.member_id
             WHERE h.workspace_id = $1 ORDER BY h.department_id, h.sort_order, h.member_id`,
            [workspace],
          )
        : await on.query<DepartmentHeadRow>(
            `SELECT h.department_id, h.member_id, h.sort_order, u.name, u.email, u.picture
             FROM workspace_department_heads AS h JOIN users AS u ON u.id = h.member_id
             WHERE h.workspace_id = $1 AND h.department_id = $2 ORDER BY h.sort_order, h.member_id`,
            [workspace, departmentId],
          );
      return result.rows.map(departmentHeadRow);
    },
    async setDepartmentHeads(on, workspace, departmentId, memberIds) {
      await on.query("DELETE FROM workspace_department_heads WHERE workspace_id = $1 AND department_id = $2", [workspace, departmentId]);
      for (let index = 0; index < memberIds.length; index++) {
        await on.query(
          "INSERT INTO workspace_department_heads (workspace_id, department_id, member_id, sort_order) VALUES ($1, $2, $3, $4)",
          [workspace, departmentId, memberIds[index], index],
        );
      }
    },
    departmentMemberCount: async (on, workspace, departmentId) => (await on.query<{ count: number }>(
      "SELECT COUNT(*)::integer AS count FROM workspace_department_members WHERE workspace_id = $1 AND department_id = $2",
      [workspace, departmentId],
    )).rows[0].count,
    async departmentMembers(on, workspace, departmentId, includeDescendants) {
      const [target] = (await on.query<DepartmentRow>("SELECT * FROM workspace_departments WHERE workspace_id = $1 AND id = $2", [workspace, departmentId])).rows;
      if (!target) return [];
      if (!includeDescendants) {
        return (await on.query<DepartmentMemberRow>(
          `SELECT dm.department_id, d.name AS department_name, length(d.path) AS department_path_len, dm.member_id, dm.is_primary, dm.added_at,
             u.name, u.email, u.picture, m.title, m.manager_id, m.employee_id, m.cost_center
           FROM workspace_department_members AS dm
           JOIN workspace_departments AS d ON d.workspace_id = dm.workspace_id AND d.id = dm.department_id
           JOIN memberships AS m ON m.workspace_id = dm.workspace_id AND m.user_id = dm.member_id
           JOIN users AS u ON u.id = dm.member_id
           WHERE dm.workspace_id = $1 AND dm.department_id = $2
           ORDER BY dm.is_primary DESC, lower(u.name), u.id`,
          [workspace, departmentId],
        )).rows.map(departmentMemberRow);
      }
      const rows = (await on.query<DepartmentMemberRow>(
        `SELECT dm.department_id, d.name AS department_name, length(d.path) AS department_path_len, dm.member_id, dm.is_primary, dm.added_at,
           u.name, u.email, u.picture, m.title, m.manager_id, m.employee_id, m.cost_center
         FROM workspace_department_members AS dm
         JOIN workspace_departments AS d ON d.workspace_id = dm.workspace_id AND d.id = dm.department_id
         JOIN memberships AS m ON m.workspace_id = dm.workspace_id AND m.user_id = dm.member_id
         JOIN users AS u ON u.id = dm.member_id
         WHERE dm.workspace_id = $1 AND (d.path = $2 OR (d.path COLLATE "C" >= $3 AND d.path COLLATE "C" < $4))
         ORDER BY dm.is_primary DESC, length(d.path), lower(u.name), u.id`,
        [workspace, target.path, `${target.path}/`, `${target.path}0`],
      )).rows.map(departmentMemberRow);
      const seen = new Set<string>();
      const deduped = [];
      for (const row of rows) {
        if (seen.has(row.memberId)) continue;
        seen.add(row.memberId);
        deduped.push(row);
      }
      return deduped;
    },
    async memberDepartments(on, workspace, userId) {
      const { rows } = await on.query<{ department_id: string; is_primary: number }>(
        "SELECT department_id, is_primary FROM workspace_department_members WHERE workspace_id = $1 AND member_id = $2 ORDER BY added_at, department_id",
        [workspace, userId],
      );
      let primaryDepartmentId: string | null = null;
      const secondaryDepartmentIds: string[] = [];
      for (const row of rows) {
        if (Number(row.is_primary) === 1) primaryDepartmentId = row.department_id;
        else secondaryDepartmentIds.push(row.department_id);
      }
      return { primaryDepartmentId, secondaryDepartmentIds };
    },
    async allMemberDepartments(on, workspace, userIds) {
      const result = userIds
        ? await on.query<{ member_id: string; department_id: string; is_primary: number }>(
            "SELECT member_id, department_id, is_primary FROM workspace_department_members WHERE workspace_id = $1 AND member_id = ANY($2::text[]) ORDER BY added_at, department_id",
            [workspace, userIds],
          )
        : await on.query<{ member_id: string; department_id: string; is_primary: number }>(
            "SELECT member_id, department_id, is_primary FROM workspace_department_members WHERE workspace_id = $1 ORDER BY added_at, department_id",
            [workspace],
          );
      const map = new Map<string, { primaryDepartmentId: string | null; secondaryDepartmentIds: string[] }>();
      for (const row of result.rows) {
        let bucket = map.get(row.member_id);
        if (!bucket) { bucket = { primaryDepartmentId: null, secondaryDepartmentIds: [] }; map.set(row.member_id, bucket); }
        if (Number(row.is_primary) === 1) bucket.primaryDepartmentId = row.department_id;
        else bucket.secondaryDepartmentIds.push(row.department_id);
      }
      return map;
    },
    async setMemberDepartments(on, workspace, userId, primaryDepartmentId, secondaryDepartmentIds, at) {
      await on.query("DELETE FROM workspace_department_members WHERE workspace_id = $1 AND member_id = $2", [workspace, userId]);
      if (primaryDepartmentId !== null) {
        await on.query(
          "INSERT INTO workspace_department_members (workspace_id, department_id, member_id, is_primary, added_at) VALUES ($1, $2, $3, 1, $4)",
          [workspace, primaryDepartmentId, userId, at],
        );
        for (const deptId of secondaryDepartmentIds) {
          await on.query(
            "INSERT INTO workspace_department_members (workspace_id, department_id, member_id, is_primary, added_at) VALUES ($1, $2, $3, 0, $4)",
            [workspace, deptId, userId, at],
          );
        }
      }
    },
    updateMemberProfile: async (on, workspace, userId, profile) => ((await on.query(
      `UPDATE memberships SET
         title = CASE WHEN $1 = 1 THEN $2 ELSE title END,
         manager_id = CASE WHEN $3 = 1 THEN $4 ELSE manager_id END,
         employee_id = CASE WHEN $5 = 1 THEN $6 ELSE employee_id END,
         cost_center = CASE WHEN $7 = 1 THEN $8 ELSE cost_center END
       WHERE workspace_id = $9 AND user_id = $10`,
      [
        "title" in profile ? 1 : 0, profile.title ?? null,
        "managerId" in profile ? 1 : 0, profile.managerId ?? null,
        "employeeId" in profile ? 1 : 0, profile.employeeId ?? null,
        "costCenter" in profile ? 1 : 0, profile.costCenter ?? null,
        workspace, userId,
      ],
    )).rowCount ?? 0) > 0,
    adminScopes: async (on, workspace) => (await on.query<AdminScopeRow>(
      `SELECT s.*,
         CASE WHEN s.principal_kind = 'user' THEN u.name ELSE g.name END AS principal_name,
         CASE WHEN s.principal_kind = 'user' THEN u.email ELSE g.email END AS principal_email
       FROM workspace_admin_scopes AS s
       LEFT JOIN users AS u ON s.principal_kind = 'user' AND u.id = s.principal_id
       LEFT JOIN workspace_groups AS g ON s.principal_kind = 'group' AND g.workspace_id = s.workspace_id AND g.id = s.principal_id
       WHERE s.workspace_id = $1 ORDER BY s.created_at, s.id`,
      [workspace],
    )).rows.map(adminScopeRow),
    async adminScope(on, workspace, id) {
      const [row] = (await on.query<AdminScopeRow>(
        `SELECT s.*,
           CASE WHEN s.principal_kind = 'user' THEN u.name ELSE g.name END AS principal_name,
           CASE WHEN s.principal_kind = 'user' THEN u.email ELSE g.email END AS principal_email
         FROM workspace_admin_scopes AS s
         LEFT JOIN users AS u ON s.principal_kind = 'user' AND u.id = s.principal_id
         LEFT JOIN workspace_groups AS g ON s.principal_kind = 'group' AND g.workspace_id = s.workspace_id AND g.id = s.principal_id
         WHERE s.workspace_id = $1 AND s.id = $2`,
        [workspace, id],
      )).rows;
      return row && adminScopeRow(row);
    },
    async putAdminScope(on, entry) {
      await on.query(
        `INSERT INTO workspace_admin_scopes (id, workspace_id, principal_kind, principal_id, role, scopes_json, privileges_json, created_at, created_by, updated_at, version)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
         ON CONFLICT (id) DO UPDATE SET principal_kind = excluded.principal_kind, principal_id = excluded.principal_id,
           role = excluded.role, scopes_json = excluded.scopes_json, privileges_json = excluded.privileges_json,
           updated_at = excluded.updated_at, version = excluded.version
         WHERE workspace_admin_scopes.workspace_id = excluded.workspace_id`,
        [
          entry.id, entry.workspaceId, entry.principalKind, entry.principalId, entry.role,
          JSON.stringify(entry.scopes), JSON.stringify(entry.privileges), entry.createdAt, entry.createdBy, entry.updatedAt, entry.version,
        ],
      );
    },
    removeAdminScope: async (on, workspace, id) => ((await on.query(
      "DELETE FROM workspace_admin_scopes WHERE workspace_id = $1 AND id = $2", [workspace, id],
    )).rowCount ?? 0) > 0,
  }, { lock: "organization", readJoins: ["member", "members", "activeRoles", "membershipsOf", "domains", "trustedDomains", "groupsOf", "group", "adminScopes", "departments", "department", "memberDepartments", "allMemberDepartments"] });
  return { ...store, withTransactionReads: (work) => withTransactionReads(database, work) };
}
