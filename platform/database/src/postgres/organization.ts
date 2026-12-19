import { rewriteSubtreePath } from "@open-workspace/core/departments";
import { roleInputs } from "./role-inputs.ts";
import { credentialReads, primaryBatch } from "./credential-reads.ts";
import { WorkspaceError } from "@open-workspace/core/errors";
import type { GroupRole } from "@open-workspace/core/groups";
import type { GroupMember } from "@open-workspace/core/organization";
import { publicDestination } from "@open-workspace/organization-server/repository";
import type { ActiveMemberRole, InvitationFor, MemberSnapshotRecord, MembershipOf, OrganizationRepository } from "@open-workspace/organization-server/repository";
import {
  activeOrgRoleIdsSql, directoryCandidateSql, directoryColumns, reportIdsSql, adminRoleAssignmentRow, type AdminRoleAssignmentRow, adminRoleRow, type AdminRoleRow,
  adminScopeRow, type AdminScopeRow, departmentHeadRow, type DepartmentHeadRow, departmentMemberRow, type DepartmentMemberRow, departmentRow, type DepartmentRow, destinationOf, directoryAttributeRow, type DirectoryAttributeRow, domainRow,
  dynamicGroupRuleRow, type DynamicGroupRuleRow, encodeInvitationMeta,
  groupJoinRequestRow, type GroupJoinRequestRow, groupMemberRoleOf, groupResponsibilitiesSql, type GroupResponsibilityRow, groupPostRow, type GroupPostRow, groupRow, groupSettingsRow, type GroupSettingsRow, groupTopicRow, type GroupTopicRow,
  invitationRow, memberCustomAttributeRow, type MemberCustomAttributeRow, memberRow, memberSnapshotRow, orgRoleConflictRow, type OrgRoleConflictRow, orgRoleHolderRow, type OrgRoleHolderRow, orgRoleRow, type OrgRoleRow,
  organizationRow, targetAudienceRow, type TargetAudienceRow, trustedDomainRow, type DomainRow, type GroupRow, type InvitationRow, type MemberRow, type OrganizationRow, type TrustedDomainRow,
} from "../schema/organization.ts";
import { starterPackRow, type StarterPackDbRow } from "../schema/onboarding.ts";
import { repositoryOf, withTransactionReads, type PostgresDatabase, type Queryable } from "./database.ts";

async function acceptedDestination(on: Queryable, workspace: string, userId: string) {
  const { rows } = await on.query<{ invitation_destination: string | null }>(
    "SELECT invitation_destination FROM memberships WHERE workspace_id = $1 AND user_id = $2 AND state = 'active'", [workspace, userId]);
  return destinationOf(rows[0]?.invitation_destination ?? null);
}

const memberColumns = `memberships.user_id, users.name, users.email, users.picture, users.bio, memberships.reading, memberships.role, memberships.state, memberships.source, memberships.joined_at, memberships.title, memberships.manager_id, memberships.employee_id, memberships.cost_center, memberships.employee_type, memberships.phone, memberships.location, memberships.directory_hidden, memberships.custom_attributes, memberships.departed_at, memberships.departed_by, memberships.erased_at, memberships.snapshot_name, memberships.snapshot_email, memberships.snapshot_picture, memberships.snapshot_title, memberships.snapshot_department_path
  FROM memberships JOIN users ON users.id = memberships.user_id`;
const groupColumns = `workspace_groups.id, workspace_groups.workspace_id, workspace_groups.name, workspace_groups.email,
    workspace_groups.description, workspace_groups.created_at, workspace_groups.kind, workspace_groups.department_id,
    workspace_groups.include_descendants, workspace_groups.policy_only, (SELECT COUNT(*)::integer FROM workspace_group_members WHERE group_id = workspace_groups.id) AS member_count,
  dgr.expression AS rule_expression, dgr.last_evaluated_at AS last_evaluated_at
  FROM workspace_groups
  LEFT JOIN workspace_dynamic_group_rules AS dgr ON dgr.workspace_id = workspace_groups.workspace_id AND dgr.group_id = workspace_groups.id`;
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
  async function allMemberDepartments(on: Queryable, workspace: string, userIds?: string[]) {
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
  }
  const departments = credentialReads(database.primary, allMemberDepartments);
  const groups = credentialReads(database.primary, async (on, workspace, users) => {
    // Keep the original person on each recursive edge. UNION breaks cycles
    // independently for each person, even when two paths share a parent.
    const { rows } = await on.query<{ person: string; id: string }>(`
      WITH RECURSIVE holding(person, id) AS (
        SELECT member_id, group_id FROM workspace_group_members
        WHERE workspace_id = $1 AND member_kind = 'user' AND member_id = ANY($2::text[])
        UNION
        SELECT h.person, g.group_id FROM workspace_group_members g JOIN holding h
          ON g.member_kind = 'group' AND g.member_id = h.id WHERE g.workspace_id = $1
      ) SELECT person, id FROM holding ORDER BY id
    `, [workspace, users]);
    const result = new Map<string, string[]>();
    for (const { person, id } of rows) {
      const ids = result.get(person);
      if (ids) ids.push(id);
      else result.set(person, [id]);
    }
    return result;
  });
  const snapshots = credentialReads(database.primary, async (on, workspace, users) => {
    const { rows } = await on.query<MemberRow>(
      `SELECT ${memberColumns} WHERE memberships.workspace_id = $1 AND memberships.user_id = ANY($2::text[])`, [workspace, users]);
    return new Map(rows.map(row => [row.user_id, row]));
  });
  const memberships = credentialReads(database.primary, async (on, _partition, users) => {
    const { rows } = await on.query<MembershipOf & { user_id: string }>(`
      SELECT memberships.user_id, memberships.workspace_id AS workspace, workspaces.name, memberships.role, memberships.state
      FROM memberships JOIN workspaces ON workspaces.id = memberships.workspace_id
      WHERE memberships.user_id = ANY($1::text[]) ORDER BY memberships.joined_at, workspaces.id
    `, [users]);
    const byUser = new Map<string, MembershipOf[]>();
    for (const { user_id, ...membership } of rows) {
      const current = byUser.get(user_id);
      if (current) current.push(membership);
      else byUser.set(user_id, [membership]);
    }
    return byUser;
  });
  const largeRoles = roleInputs<ActiveMemberRole["role"]>(database.primary, "organization");
  async function activeRoles(on: Queryable, workspace: string, users: string[]) {
    if (users.length > 32) {
      const roles = await largeRoles(on, workspace, users);
      return Array.from(roles, ([userId, role]) => ({ userId, role }));
    }
    return (await on.query<ActiveMemberRole>(`
      SELECT user_id AS "userId", role FROM memberships WHERE workspace_id = $1 AND state = 'active' AND user_id = ANY($2::text[])
    `, [workspace, users])).rows;
  }
  const collectRoles = primaryBatch(database.primary, async (on, workspace, groups: string[][]) => {
    const users = [...new Set(groups.flat())];
    const rows = await activeRoles(on, workspace, users);
    return new Map(rows.map(row => [row.userId, row]));
  });
  const store = repositoryOf<OrganizationRepository & Required<Pick<OrganizationRepository, "licensedSeats">>>(database, {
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
    membershipsOf: async (on, userId) => await memberships(on, "", userId) ?? [],
    member: async (on, workspace, userId) => {
      const [row] = (await on.query<MemberRow>(`SELECT ${memberColumns} WHERE memberships.workspace_id = $1 AND memberships.user_id = $2`, [workspace, userId])).rows;
      return row && memberRow(row);
    },
    members: async (on, workspace, userIds, candidates) => {
      if (!userIds && candidates) {
        const byEmail = "emails" in candidates;
        const filter = directoryCandidateSql("postgres", byEmail);
        const order = byEmail ? " ORDER BY lower(users.name), users.id" : "";
        const result = await on.query<MemberRow>(`SELECT ${directoryColumns} WHERE memberships.workspace_id = $1 AND memberships.state = 'active' AND ${filter}${order}`,
          [workspace, byEmail ? candidates.emails : candidates.text]);
        return result.rows.map(memberRow);
      }
      const selected = userIds ? " AND memberships.user_id = ANY($2::text[])" : "";
      const result = await on.query<MemberRow>(`SELECT ${memberColumns} WHERE memberships.workspace_id = $1${selected} ORDER BY lower(users.name), users.id`,
        userIds ? [workspace, userIds] : [workspace]);
      return result.rows.map(memberRow);
    },
    async memberPage(on, workspace, page, userIds) {
      const result = await on.query<MemberRow>(`SELECT ${memberColumns}
        WHERE memberships.workspace_id = $1 AND memberships.state <> 'departed'
          AND (NOT $2::boolean OR memberships.state = 'active')
          AND ($3::text[] IS NULL OR memberships.user_id = ANY($3))
          AND ($4::text IS NULL OR memberships.user_id IN (
            SELECT member_id FROM workspace_department_members WHERE workspace_id = $1 AND department_id = $4
          ))
          AND (strpos(lower(users.name), $5) > 0 OR strpos(lower(users.email), $5) > 0)
        ORDER BY lower(users.name), users.id LIMIT $6 OFFSET $7`,
      [workspace, Boolean(page.activeOnly), userIds ?? null, page.department || null, page.query?.trim().toLowerCase() ?? "", page.limit ?? null, page.offset ?? 0]);
      return result.rows.map(memberRow);
    },
    async reportIds(on, workspace, manager) {
      const { rows } = await on.query<{ id: string }>(reportIdsSql("postgres"), [manager, workspace]);
      return rows.map(row => row.id);
    },
    async activeRoles(on, workspace, userIds) {
      if (!userIds.length) return [];
      if (userIds.length > 32 || on !== database.primary) return activeRoles(on, workspace, userIds);
      const rows = await collectRoles(on, workspace, userIds);
      const selected: ActiveMemberRole[] = [];
      for (const id of new Set(userIds)) {
        const row = rows.get(id);
        if (row) selected.push({ ...row });
      }
      return selected;
    },
    async putMember(on, workspace, userId, role, state, source, now, destination) {
      await on.query(`
        INSERT INTO memberships (workspace_id, user_id, role, state, source, joined_at, invitation_destination) VALUES ($1, $2, $3, $4, $5, $6, $7)
        ON CONFLICT (workspace_id, user_id) DO UPDATE SET role = excluded.role, state = excluded.state
      `, [workspace, userId, role, state, source, now, destination ? JSON.stringify(destination) : null]);
      if (state !== "active" || role === "guest") await on.query("UPDATE memberships SET business_head_order = NULL WHERE workspace_id = $1 AND user_id = $2", [workspace, userId]);
    },
    acceptedDestination,
    arrival: async (on, workspace, userId) => publicDestination(await acceptedDestination(on, workspace, userId)),
    setReading: async (on, workspace, userId, reading) =>
      ((await on.query("UPDATE memberships SET reading = $1 WHERE workspace_id = $2 AND user_id = $3", [reading ?? null, workspace, userId])).rowCount ?? 0) > 0,
    async removeMember(on, workspace, userId) {
      await on.query("UPDATE memberships SET manager_id = NULL WHERE workspace_id = $1 AND manager_id = $2", [workspace, userId]);
      await on.query("DELETE FROM workspace_admin_scopes WHERE workspace_id = $1 AND principal_kind = 'user' AND principal_id = $2", [workspace, userId]);
      await on.query("DELETE FROM workspace_admin_role_assignments WHERE workspace_id = $1 AND principal_kind = 'user' AND principal_id = $2", [workspace, userId]);
      await on.query("DELETE FROM workspace_group_members WHERE workspace_id = $1 AND member_kind = 'user' AND member_id = $2", [workspace, userId]);
      await on.query("DELETE FROM memberships WHERE workspace_id = $1 AND user_id = $2", [workspace, userId]);
    },
    async offboardMember(on, workspace, userId, departedBy, departedAt, snapshot) {
      const updated = await on.query(`
        UPDATE memberships SET
          state = 'departed', departed_at = $1, departed_by = $2, erased_at = NULL,
          snapshot_name = $3, snapshot_email = $4, snapshot_picture = $5, snapshot_title = $6, snapshot_department_path = $7
        WHERE workspace_id = $8 AND user_id = $9 AND state != 'departed'
      `, [departedAt, departedBy, snapshot.name, snapshot.email ?? null, snapshot.picture ?? null, snapshot.title ?? null, snapshot.departmentPath ?? null, workspace, userId]);
      if ((updated.rowCount ?? 0) === 0) return false;
      await on.query("UPDATE memberships SET manager_id = NULL WHERE workspace_id = $1 AND manager_id = $2", [workspace, userId]);
      await on.query("DELETE FROM workspace_admin_scopes WHERE workspace_id = $1 AND principal_kind = 'user' AND principal_id = $2", [workspace, userId]);
      await on.query("DELETE FROM workspace_admin_role_assignments WHERE workspace_id = $1 AND principal_kind = 'user' AND principal_id = $2", [workspace, userId]);
      await on.query("DELETE FROM workspace_group_members WHERE workspace_id = $1 AND member_kind = 'user' AND member_id = $2", [workspace, userId]);
      await on.query("DELETE FROM workspace_department_members WHERE workspace_id = $1 AND member_id = $2", [workspace, userId]);
      await on.query("DELETE FROM workspace_department_heads WHERE workspace_id = $1 AND member_id = $2", [workspace, userId]);
      await on.query("UPDATE memberships SET business_head_order = NULL WHERE workspace_id = $1 AND user_id = $2", [workspace, userId]);
      await on.query("DELETE FROM workspace_org_role_holders WHERE workspace_id = $1 AND user_id = $2", [workspace, userId]);
      return true;
    },
    rehireMember: async (on, workspace, userId, role) => ((await on.query(`
      UPDATE memberships SET
        role = $1, state = 'active', departed_at = NULL, departed_by = NULL,
        snapshot_name = NULL, snapshot_email = NULL, snapshot_picture = NULL, snapshot_title = NULL, snapshot_department_path = NULL
      WHERE workspace_id = $2 AND user_id = $3 AND state = 'departed' AND erased_at IS NULL
    `, [role, workspace, userId])).rowCount ?? 0) > 0,
    async eraseDepartedMember(on, workspace, userId, erasedAt) {
      const updated = await on.query(`
        UPDATE memberships SET
          erased_at = $1,
          snapshot_name = NULL, snapshot_email = NULL, snapshot_picture = NULL, snapshot_title = NULL, snapshot_department_path = NULL,
          reading = NULL, title = NULL, phone = NULL, location = NULL, employee_id = NULL, cost_center = NULL, custom_attributes = NULL
        WHERE workspace_id = $2 AND user_id = $3 AND state = 'departed' AND erased_at IS NULL
      `, [erasedAt, workspace, userId]);
      if ((updated.rowCount ?? 0) === 0) return false;
      await on.query("DELETE FROM workspace_member_custom_attributes WHERE workspace_id = $1 AND user_id = $2", [workspace, userId]);
      return true;
    },
    async formerMembers(on, workspace, options) {
      const limit = Math.max(1, Math.min(options?.limit ?? 50, 200));
      const offset = Math.max(0, options?.offset ?? 0);
      const q = options?.query?.trim().toLowerCase();
      if (q) {
        const escaped = q.replace(/[\\%_]/g, (ch) => `\\${ch}`);
        const pattern = `%${escaped}%`;
        const filter = `memberships.workspace_id = $1 AND memberships.state = 'departed' AND memberships.erased_at IS NULL AND (
          lower(COALESCE(memberships.snapshot_name, users.name)) LIKE $2 ESCAPE '\\'
          OR lower(COALESCE(memberships.snapshot_email, users.email, '')) LIKE $2 ESCAPE '\\'
          OR lower(COALESCE(memberships.snapshot_title, '')) LIKE $2 ESCAPE '\\'
          OR lower(COALESCE(memberships.snapshot_department_path, '')) LIKE $2 ESCAPE '\\'
        )`;
        const total = Number((await on.query<{ count: number }>(
          `SELECT COUNT(*)::integer AS count FROM memberships JOIN users ON users.id = memberships.user_id WHERE ${filter}`,
          [workspace, pattern],
        )).rows[0].count);
        const rows = (await on.query<MemberRow>(
          `SELECT ${memberColumns} WHERE ${filter} ORDER BY COALESCE(memberships.departed_at, 0) DESC, memberships.user_id ASC LIMIT $3 OFFSET $4`,
          [workspace, pattern, limit, offset],
        )).rows;
        return { members: rows.map(memberSnapshotRow) as MemberSnapshotRecord[], total };
      }
      const total = Number((await on.query<{ count: number }>(
        "SELECT COUNT(*)::integer AS count FROM memberships WHERE workspace_id = $1 AND state = 'departed'",
        [workspace],
      )).rows[0].count);
      const rows = (await on.query<MemberRow>(
        `SELECT ${memberColumns} WHERE memberships.workspace_id = $1 AND memberships.state = 'departed' ORDER BY COALESCE(memberships.departed_at, 0) DESC, memberships.user_id ASC LIMIT $2 OFFSET $3`,
        [workspace, limit, offset],
      )).rows;
      return { members: rows.map(memberSnapshotRow) as MemberSnapshotRecord[], total };
    },
    async memberSnapshots(on, workspace, userIds) {
      if (userIds.length === 1) {
        const row = await snapshots(on, workspace, userIds[0]);
        return row ? [memberSnapshotRow(row) as MemberSnapshotRecord] : [];
      }
      if (!userIds.length) return [];
      const result = await on.query<MemberRow>(
        `SELECT ${memberColumns} WHERE memberships.workspace_id = $1 AND memberships.user_id = ANY($2::text[]) ORDER BY lower(users.name), users.id`,
        [workspace, userIds],
      );
      return result.rows.map(memberSnapshotRow) as MemberSnapshotRecord[];
    },
    licensedSeats: async (on, workspace) => (await on.query<{ seats: number }>(
      `SELECT COUNT(*)::integer AS seats FROM memberships JOIN users ON users.id = memberships.user_id
        WHERE memberships.workspace_id = $1 AND memberships.state = 'active' AND memberships.role <> 'guest'`, [workspace])).rows[0].seats,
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
    `, [email.toLowerCase(), now])).rows.map((row): InvitationFor => {
      const dest = destinationOf(row.destination);
      return { ...invitationRow(row), ...(dest ? { destination: dest } : {}), workspaceName: row.workspace_name, invitedByName: row.invited_by_name };
    }),
    async putInvitation(on, entry, destination) {
      await on.query(`
        INSERT INTO invitations (id, workspace_id, email, role, invited_by, created_at, expires_at, destination) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
        ON CONFLICT (workspace_id, email) DO UPDATE SET id = excluded.id, role = excluded.role, invited_by = excluded.invited_by,
          created_at = excluded.created_at, expires_at = excluded.expires_at, destination = excluded.destination, link_hash = NULL
      `, [entry.id, entry.workspace, entry.email.toLowerCase(), entry.role, entry.invitedBy, entry.createdAt, entry.expiresAt, encodeInvitationMeta(destination, entry.primaryDepartmentId)]);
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
      const dest = row ? destinationOf(row.destination) : undefined;
      return row && { ...invitationRow(row), ...(dest ? { destination: dest } : {}), workspaceName: row.workspace_name, invitedByName: row.invited_by_name };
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
    groups: async (on, workspace, groupIds) => {
      const selected = groupIds ? " AND workspace_groups.id = ANY($2::text[])" : "";
      const result = await on.query<GroupRow>(`SELECT ${groupColumns} WHERE workspace_groups.workspace_id = $1${selected} ORDER BY lower(workspace_groups.name), workspace_groups.id`,
        groupIds ? [workspace, groupIds] : [workspace]);
      return result.rows.map(groupRow);
    },
    group: async (on, workspace, id) => {
      const [row] = (await on.query<GroupRow>(`SELECT ${groupColumns} WHERE workspace_groups.workspace_id = $1 AND workspace_groups.id = $2`, [workspace, id])).rows;
      return row && groupRow(row);
    },
    groupAvatars: async (on, workspace, ids) => {
      const { rows } = await on.query<{ id: string; avatar_png: string }>(
        "SELECT id, avatar_png FROM workspace_groups WHERE workspace_id = $1 AND id = ANY($2::text[]) AND avatar_png IS NOT NULL", [workspace, ids]);
      return new Map(rows.map(row => [row.id, row.avatar_png]));
    },
    async setGroupAvatar(on, workspace, id, png) {
      await on.query("UPDATE workspace_groups SET avatar_png = $3 WHERE workspace_id = $1 AND id = $2", [workspace, id, png]);
    },
    groupByEmail: async (on, workspace, email) => {
      const [row] = (await on.query<GroupRow>(`SELECT ${groupColumns} WHERE workspace_groups.workspace_id = $1 AND lower(workspace_groups.email) = lower($2)`, [workspace, email.trim().toLowerCase()])).rows;
      return row && groupRow(row);
    },
    async putGroup(on, entry) {
      await on.query(`
        INSERT INTO workspace_groups (id, workspace_id, name, email, description, created_at, kind, department_id, include_descendants, policy_only) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
        ON CONFLICT (id) DO UPDATE SET name = excluded.name, email = excluded.email, description = excluded.description,
          policy_only = excluded.policy_only, kind = excluded.kind, department_id = excluded.department_id, include_descendants = excluded.include_descendants
        WHERE workspace_groups.workspace_id = excluded.workspace_id
      `, [entry.id, entry.workspace, entry.name, entry.email ?? null, entry.description ?? null, entry.createdAt, entry.kind ?? "standard", entry.departmentId ?? null, entry.includeDescendants === false ? 0 : 1, entry.policyOnly ? 1 : 0]);
    },
    async removeGroup(on, workspace, id) {
      await on.query("DELETE FROM workspace_admin_scopes WHERE workspace_id = $1 AND principal_kind = 'group' AND principal_id = $2", [workspace, id]);
      await on.query("DELETE FROM workspace_admin_role_assignments WHERE workspace_id = $1 AND principal_kind = 'group' AND principal_id = $2", [workspace, id]);
      await on.query("DELETE FROM workspace_groups WHERE workspace_id = $1 AND id = $2", [workspace, id]);
    },
    groupMembers: async (on, workspace, id) => (await on.query<{ kind: GroupMember["kind"]; id: string; role: string | null; name: string; email: string | null }>(`
      SELECT member_kind AS kind, member_id AS id, workspace_group_members.role AS role, COALESCE(users.name, inner_group.name, member_id) AS name, COALESCE(users.email, inner_group.email) AS email
      FROM workspace_group_members
      LEFT JOIN users ON member_kind = 'user' AND users.id = member_id
      LEFT JOIN workspace_groups AS inner_group ON member_kind = 'group' AND inner_group.id = member_id
      WHERE workspace_group_members.workspace_id = $1 AND group_id = $2 ORDER BY member_kind DESC, lower(COALESCE(users.name, inner_group.name, member_id))
    `, [workspace, id])).rows.map((row) => {
      const role = row.kind === "user" ? groupMemberRoleOf(row.role) : undefined;
      return { kind: row.kind, id: row.id, name: row.name, ...(row.email ? { email: row.email } : {}), ...(role ? { role } : {}) };
    }),
    async addGroupMember(on, workspace, id, kind, memberId, role) {
      if (role !== undefined && kind === "user") {
        await on.query(`
          INSERT INTO workspace_group_members (workspace_id, group_id, member_kind, member_id, role, joined_at) VALUES ($1, $2, $3, $4, $5, $6)
          ON CONFLICT (group_id, member_kind, member_id) DO UPDATE SET role = excluded.role
          WHERE workspace_group_members.workspace_id = excluded.workspace_id
        `, [workspace, id, kind, memberId, role, Date.now()]);
      } else {
        await on.query(`
          INSERT INTO workspace_group_members (workspace_id, group_id, member_kind, member_id, role, joined_at) VALUES ($1, $2, $3, $4, 'member', $5)
          ON CONFLICT (group_id, member_kind, member_id) DO NOTHING
        `, [workspace, id, kind, memberId, Date.now()]);
      }
    },
    setGroupMemberRole: async (on, workspace, id, userId, role) => ((await on.query(
      "UPDATE workspace_group_members SET role = $1 WHERE workspace_id = $2 AND group_id = $3 AND member_kind = 'user' AND member_id = $4",
      [role, workspace, id, userId],
    )).rowCount ?? 0) > 0,
    groupResponsibilities: async (on, workspace, userId, groupId) =>
      (await on.query<GroupResponsibilityRow>(groupResponsibilitiesSql("postgres"), [workspace, userId, groupId ?? null])).rows
        .map(row => ({ ...row, lastOwner: Boolean(row.lastOwner) })),
    groupMemberRole: async (on, workspace, id, userId) => {
      const [row] = (await on.query<{ role: string }>(
        "SELECT role FROM workspace_group_members WHERE workspace_id = $1 AND group_id = $2 AND member_kind = 'user' AND member_id = $3",
        [workspace, id, userId],
      )).rows;
      return row ? (row.role as GroupRole) : undefined;
    },
    async removeGroupMember(on, workspace, id, kind, memberId) {
      await on.query("DELETE FROM workspace_group_members WHERE workspace_id = $1 AND group_id = $2 AND member_kind = $3 AND member_id = $4", [workspace, id, kind, memberId]);
    },
    async setGroupUserMembers(on, workspace, id, userIds) {
      await on.query(`DELETE FROM workspace_group_members WHERE workspace_id = $1 AND group_id = $2
        AND (member_kind <> 'user' OR member_id <> ALL($3::text[]))`, [workspace, id, userIds]);
      for (const userId of userIds) {
        await on.query(
          "INSERT INTO workspace_group_members (workspace_id, group_id, member_kind, member_id, joined_at) VALUES ($1, $2, 'user', $3, $4) ON CONFLICT (group_id, member_kind, member_id) DO NOTHING",
          [workspace, id, userId, Date.now()],
        );
      }
    },
    groupsOf: async (on, workspace, userId) => (await groups(on, workspace, userId))?.slice() ?? [],
    groupsHolding: async (on, workspace, id) => (await on.query<{ id: string }>(holding("member_kind = 'group'"), [workspace, id])).rows.map((row) => row.id),
    groupPreferences: async (on, workspace, group) => new Map((await on.query<{ user_id: string; preferences: string }>(
      "SELECT user_id, preferences FROM workspace_group_preferences WHERE workspace_id = $1 AND group_id = $2", [workspace, group],
    )).rows.map(row => [row.user_id, JSON.parse(row.preferences)])),
    async putGroupPreference(on, workspace, group, user, preference) {
      await on.query(`INSERT INTO workspace_group_preferences (workspace_id, group_id, user_id, preferences) VALUES ($1, $2, $3, $4)
        ON CONFLICT (workspace_id, group_id, user_id) DO UPDATE SET preferences = excluded.preferences`, [workspace, group, user, JSON.stringify(preference)]);
    },
    groupJoinedAt: async (on, workspace, group, user) => {
      const value = (await on.query<{ joined_at: string | null }>(
        "SELECT joined_at FROM workspace_group_members WHERE workspace_id = $1 AND group_id = $2 AND member_id = $3 AND member_kind = 'user'", [workspace, group, user],
      )).rows[0]?.joined_at;
      return value ? Number(value) : undefined;
    },
    groupSettings: async (on, workspace, groupId) => {
      const [row] = (await on.query<GroupSettingsRow>("SELECT * FROM workspace_group_settings WHERE workspace_id = $1 AND group_id = $2", [workspace, groupId])).rows;
      return row && groupSettingsRow(row);
    },
    allGroupSettings: async (on, workspace) => new Map(
      (await on.query<GroupSettingsRow>("SELECT * FROM workspace_group_settings WHERE workspace_id = $1", [workspace])).rows
        .map((row) => [row.group_id, groupSettingsRow(row)]),
    ),
    async putGroupSettings(on, entry) {
      await on.query(`
        INSERT INTO workspace_group_settings (workspace_id, group_id, join_policy, post_policy, archive_visibility, discoverable, collaborative_inbox, moderation_policy, distribution_enabled, updated_at, updated_by)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
        ON CONFLICT (workspace_id, group_id) DO UPDATE SET
          join_policy = excluded.join_policy, post_policy = excluded.post_policy, archive_visibility = excluded.archive_visibility,
          discoverable = excluded.discoverable, collaborative_inbox = excluded.collaborative_inbox,
          moderation_policy = excluded.moderation_policy, distribution_enabled = excluded.distribution_enabled,
          updated_at = excluded.updated_at, updated_by = excluded.updated_by
      `, [
        entry.workspace, entry.groupId, entry.joinPolicy, entry.postPolicy, entry.archiveVisibility,
        entry.discoverable ? 1 : 0, entry.collaborativeInbox ? 1 : 0, entry.moderationPolicy, entry.distributionEnabled ? 1 : 0,
        entry.updatedAt, entry.updatedBy ?? null,
      ]);
    },
    groupTopics: async (on, workspace, groupId) => (await on.query<GroupTopicRow>(`
      SELECT t.*, u.name AS author_name, u.email AS author_email, a.name AS assignee_name,
        (SELECT COUNT(*)::integer FROM workspace_group_posts AS p WHERE p.workspace_id = t.workspace_id AND p.topic_id = t.id AND p.moderation_state = 'approved') AS post_count
      FROM workspace_group_topics AS t
      LEFT JOIN users AS u ON u.id = t.author_id
      LEFT JOIN users AS a ON a.id = t.assignee_id
      WHERE t.workspace_id = $1 AND t.group_id = $2 ORDER BY t.last_post_at DESC, t.id
    `, [workspace, groupId])).rows.map(groupTopicRow),
    groupTopic: async (on, workspace, groupId, topicId) => {
      const [row] = (await on.query<GroupTopicRow>(`
        SELECT t.*, u.name AS author_name, u.email AS author_email, a.name AS assignee_name,
          (SELECT COUNT(*)::integer FROM workspace_group_posts AS p WHERE p.workspace_id = t.workspace_id AND p.topic_id = t.id AND p.moderation_state = 'approved') AS post_count
        FROM workspace_group_topics AS t
        LEFT JOIN users AS u ON u.id = t.author_id
        LEFT JOIN users AS a ON a.id = t.assignee_id
        WHERE t.workspace_id = $1 AND t.group_id = $2 AND t.id = $3
      `, [workspace, groupId, topicId])).rows;
      return row && groupTopicRow(row);
    },
    async putGroupTopic(on, entry) {
      await on.query(`
        INSERT INTO workspace_group_topics (id, workspace_id, group_id, subject, author_id, moderation_state, moderated_by, moderated_at, rejection_reason, status, assignee_id, resolution_note, created_at, updated_at, last_post_at)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)
        ON CONFLICT (id) DO UPDATE SET
          subject = excluded.subject, moderation_state = excluded.moderation_state, moderated_by = excluded.moderated_by,
          moderated_at = excluded.moderated_at, rejection_reason = excluded.rejection_reason,
          status = excluded.status, assignee_id = excluded.assignee_id, resolution_note = excluded.resolution_note,
          updated_at = excluded.updated_at, last_post_at = excluded.last_post_at
        WHERE workspace_group_topics.workspace_id = excluded.workspace_id
      `, [
        entry.id, entry.workspace, entry.groupId, entry.subject, entry.authorId, entry.moderationState,
        entry.moderatedBy ?? null, entry.moderatedAt ?? null, entry.rejectionReason ?? null,
        entry.status, entry.assigneeId ?? null, entry.resolutionNote ?? null,
        entry.createdAt, entry.updatedAt, entry.lastPostAt,
      ]);
    },
    groupPosts: async (on, workspace, groupId, topicId) => (await on.query<GroupPostRow>(`
      SELECT p.*, u.name AS author_name, u.email AS author_email
      FROM workspace_group_posts AS p LEFT JOIN users AS u ON u.id = p.author_id
      WHERE p.workspace_id = $1 AND p.group_id = $2 AND p.topic_id = $3 ORDER BY p.created_at ASC, p.id
    `, [workspace, groupId, topicId])).rows.map(groupPostRow),
    groupPost: async (on, workspace, groupId, postId) => {
      const [row] = (await on.query<GroupPostRow>(`
        SELECT p.*, u.name AS author_name, u.email AS author_email
        FROM workspace_group_posts AS p LEFT JOIN users AS u ON u.id = p.author_id
        WHERE p.workspace_id = $1 AND p.group_id = $2 AND p.id = $3
      `, [workspace, groupId, postId])).rows;
      return row && groupPostRow(row);
    },
    async putGroupPost(on, entry) {
      await on.query(`
        INSERT INTO workspace_group_posts (id, workspace_id, group_id, topic_id, author_id, body, source, moderation_state, moderated_by, moderated_at, rejection_reason, created_at, distribute)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
        ON CONFLICT (id) DO UPDATE SET
          moderation_state = excluded.moderation_state, moderated_by = excluded.moderated_by,
          moderated_at = excluded.moderated_at, rejection_reason = excluded.rejection_reason
        WHERE workspace_group_posts.workspace_id = excluded.workspace_id
      `, [
        entry.id, entry.workspace, entry.groupId, entry.topicId, entry.authorId, entry.body, entry.source,
        entry.moderationState, entry.moderatedBy ?? null, entry.moderatedAt ?? null, entry.rejectionReason ?? null, entry.createdAt, entry.distribute === false ? 0 : 1,
      ]);
    },
    hasApprovedGroupPost: async (on, workspace, groupId, userId) => (await on.query(
      "SELECT 1 FROM workspace_group_posts WHERE workspace_id = $1 AND group_id = $2 AND author_id = $3 AND moderation_state = 'approved' LIMIT 1",
      [workspace, groupId, userId],
    )).rows.length > 0,
    groupJoinRequests: async (on, workspace, groupId, state) => (await (state
      ? on.query<GroupJoinRequestRow>(`
          SELECT r.*, u.name AS user_name, u.email AS user_email
          FROM workspace_group_join_requests AS r LEFT JOIN users AS u ON u.id = r.user_id
          WHERE r.workspace_id = $1 AND r.group_id = $2 AND r.state = $3 ORDER BY r.created_at DESC, r.id
        `, [workspace, groupId, state])
      : on.query<GroupJoinRequestRow>(`
          SELECT r.*, u.name AS user_name, u.email AS user_email
          FROM workspace_group_join_requests AS r LEFT JOIN users AS u ON u.id = r.user_id
          WHERE r.workspace_id = $1 AND r.group_id = $2 ORDER BY r.created_at DESC, r.id
        `, [workspace, groupId]))).rows.map(groupJoinRequestRow),
    groupJoinRequest: async (on, workspace, groupId, requestId) => {
      const [row] = (await on.query<GroupJoinRequestRow>(`
        SELECT r.*, u.name AS user_name, u.email AS user_email
        FROM workspace_group_join_requests AS r LEFT JOIN users AS u ON u.id = r.user_id
        WHERE r.workspace_id = $1 AND r.group_id = $2 AND r.id = $3
      `, [workspace, groupId, requestId])).rows;
      return row && groupJoinRequestRow(row);
    },
    pendingGroupJoinRequestFor: async (on, workspace, groupId, userId) => {
      const [row] = (await on.query<GroupJoinRequestRow>(`
        SELECT r.*, u.name AS user_name, u.email AS user_email
        FROM workspace_group_join_requests AS r LEFT JOIN users AS u ON u.id = r.user_id
        WHERE r.workspace_id = $1 AND r.group_id = $2 AND r.user_id = $3 AND r.state = 'pending' LIMIT 1
      `, [workspace, groupId, userId])).rows;
      return row && groupJoinRequestRow(row);
    },
    async putGroupJoinRequest(on, entry) {
      await on.query(`
        INSERT INTO workspace_group_join_requests (id, workspace_id, group_id, user_id, message, state, reviewed_by, reviewed_at, created_at)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
        ON CONFLICT (id) DO UPDATE SET
          message = excluded.message, state = excluded.state, reviewed_by = excluded.reviewed_by, reviewed_at = excluded.reviewed_at
        WHERE workspace_group_join_requests.workspace_id = excluded.workspace_id
      `, [
        entry.id, entry.workspace, entry.groupId, entry.userId, entry.message ?? null, entry.state,
        entry.reviewedBy ?? null, entry.reviewedAt ?? null, entry.createdAt,
      ]);
    },
    targetAudiences: async (on, workspace) => (await on.query<TargetAudienceRow>(
      "SELECT * FROM workspace_target_audiences WHERE workspace_id = $1 ORDER BY is_default DESC, lower(name), id",
      [workspace],
    )).rows.map(targetAudienceRow),
    targetAudience: async (on, workspace, id) => {
      const [row] = (await on.query<TargetAudienceRow>(
        "SELECT * FROM workspace_target_audiences WHERE workspace_id = $1 AND id = $2",
        [workspace, id],
      )).rows;
      return row && targetAudienceRow(row);
    },
    async putTargetAudience(on, entry) {
      await on.query(`
        INSERT INTO workspace_target_audiences (id, workspace_id, name, description, group_ids_json, department_targets_json, entire_organization, is_default, created_by, created_at, updated_at)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
        ON CONFLICT (id) DO UPDATE SET
          name = excluded.name, description = excluded.description, group_ids_json = excluded.group_ids_json,
          department_targets_json = excluded.department_targets_json, entire_organization = excluded.entire_organization,
          is_default = excluded.is_default, updated_at = excluded.updated_at
        WHERE workspace_target_audiences.workspace_id = excluded.workspace_id
      `, [
        entry.id, entry.workspace, entry.name, entry.description ?? null,
        JSON.stringify(entry.groupIds), JSON.stringify(entry.departmentTargets),
        entry.entireOrganization ? 1 : 0, entry.isDefault ? 1 : 0, entry.createdBy, entry.createdAt, entry.updatedAt,
      ]);
    },
    removeTargetAudience: async (on, workspace, id) => ((await on.query(
      "DELETE FROM workspace_target_audiences WHERE workspace_id = $1 AND id = $2", [workspace, id],
    )).rowCount ?? 0) > 0,
    departments: async (on, workspace, options) => {
      const stateFilter = options?.includeArchived ? "" : " AND d.state = 'active'";
      const result = await on.query<DepartmentRow>(`SELECT d.*, COALESCE(m.total,0) AS direct_member_count
        FROM workspace_departments d LEFT JOIN (
          SELECT department_id, COUNT(*)::integer AS total FROM workspace_department_members
          WHERE workspace_id=$1 GROUP BY department_id
        ) m ON m.department_id=d.id
        WHERE d.workspace_id=$1${stateFilter} ORDER BY length(d.path), d.sort_order, lower(d.name), d.id`, [workspace]);
      return result.rows.map(departmentRow);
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
    async organizationHeads(on, workspace) {
      const result = await on.query<{ user_id: string }>("SELECT user_id FROM memberships WHERE workspace_id = $1 AND state = 'active' AND role <> 'guest' AND business_head_order IS NOT NULL ORDER BY business_head_order", [workspace]);
      return result.rows.map(row => row.user_id);
    },
    async setOrganizationHeads(on, workspace, memberIds) {
      await on.query("UPDATE memberships SET business_head_order = array_position($2::text[], user_id) WHERE workspace_id = $1 AND (business_head_order IS NOT NULL OR user_id = ANY($2::text[]))", [workspace, memberIds]);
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
         JOIN workspace_departments AS root ON root.workspace_id = dm.workspace_id AND root.id = $2
         WHERE dm.workspace_id = $1 AND (d.path = root.path
           OR (d.path COLLATE "C" >= root.path || '/' AND d.path COLLATE "C" < root.path || '0'))
         ORDER BY dm.is_primary DESC, length(d.path), lower(u.name), u.id`,
        [workspace, departmentId],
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
      const row = await departments(on, workspace, userId);
      return { primaryDepartmentId: row?.primaryDepartmentId ?? null, secondaryDepartmentIds: row?.secondaryDepartmentIds.slice() ?? [] };
    },
    allMemberDepartments,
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
         cost_center = CASE WHEN $7 = 1 THEN $8 ELSE cost_center END,
         employee_type = CASE WHEN $9 = 1 THEN $10 ELSE employee_type END
       WHERE workspace_id = $11 AND user_id = $12`,
      [
        "title" in profile ? 1 : 0, profile.title ?? null,
        "managerId" in profile ? 1 : 0, profile.managerId ?? null,
        "employeeId" in profile ? 1 : 0, profile.employeeId ?? null,
        "costCenter" in profile ? 1 : 0, profile.costCenter ?? null,
        "employeeType" in profile ? 1 : 0, profile.employeeType ?? null,
        workspace, userId,
      ],
    )).rowCount ?? 0) > 0,
    updateDirectoryProfile: async (on, workspace, userId, profile) => ((await on.query(
      `UPDATE memberships SET
         phone = CASE WHEN $1 = 1 THEN $2 ELSE phone END,
         location = CASE WHEN $3 = 1 THEN $4 ELSE location END,
         directory_hidden = CASE WHEN $5 = 1 THEN $6 ELSE directory_hidden END,
         custom_attributes = CASE WHEN $7 = 1 THEN $8 ELSE custom_attributes END
       WHERE workspace_id = $9 AND user_id = $10`,
      [
        "phone" in profile ? 1 : 0, profile.phone ?? null,
        "location" in profile ? 1 : 0, profile.location ?? null,
        "hiddenFromDirectory" in profile ? 1 : 0, profile.hiddenFromDirectory ? 1 : 0,
        "customAttributes" in profile ? 1 : 0,
        profile.customAttributes && Object.keys(profile.customAttributes).length > 0 ? JSON.stringify(profile.customAttributes) : null,
        workspace, userId,
      ],
    )).rowCount ?? 0) > 0,
    directoryAttributes: async (on, workspace) => (await on.query<DirectoryAttributeRow>(
      "SELECT * FROM workspace_directory_attributes WHERE workspace_id = $1 ORDER BY key", [workspace],
    )).rows.map(directoryAttributeRow),
    async directoryAttribute(on, workspace, attrKey) {
      const [row] = (await on.query<DirectoryAttributeRow>(
        "SELECT * FROM workspace_directory_attributes WHERE workspace_id = $1 AND key = $2", [workspace, attrKey],
      )).rows;
      return row && directoryAttributeRow(row);
    },
    async putDirectoryAttribute(on, attribute) {
      await on.query(
        `INSERT INTO workspace_directory_attributes (id, workspace_id, key, label, value_type, visibility, self_editable, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
         ON CONFLICT (workspace_id, key) DO UPDATE SET
           label = excluded.label, value_type = excluded.value_type, visibility = excluded.visibility,
           self_editable = excluded.self_editable, updated_at = excluded.updated_at`,
        [
          attribute.id, attribute.workspaceId, attribute.key, attribute.label, attribute.valueType, attribute.visibility,
          attribute.selfEditable ? 1 : 0, attribute.createdAt, attribute.updatedAt,
        ],
      );
    },
    removeDirectoryAttribute: async (on, workspace, attrKey) => ((await on.query(
      "DELETE FROM workspace_directory_attributes WHERE workspace_id = $1 AND key = $2", [workspace, attrKey],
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
    adminRoles: async (on, workspace) => (await on.query<AdminRoleRow>(
      'SELECT * FROM workspace_admin_roles WHERE workspace_id = $1 ORDER BY lower(name) COLLATE "C", id COLLATE "C"', [workspace],
    )).rows.map(adminRoleRow),
    async adminRole(on, workspace, id) {
      const [row] = (await on.query<AdminRoleRow>(
        "SELECT * FROM workspace_admin_roles WHERE workspace_id = $1 AND id = $2", [workspace, id],
      )).rows;
      return row && adminRoleRow(row);
    },
    async createAdminRole(on, role) {
      const [row] = (await on.query<AdminRoleRow>(
        `INSERT INTO workspace_admin_roles (id, workspace_id, name, description, privileges_json, created_at, created_by, updated_at, version)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING *`,
        [
          role.id, role.workspaceId!, role.name, role.description, JSON.stringify(role.privileges),
          role.createdAt ?? Date.now(), role.createdBy ?? "", role.updatedAt ?? Date.now(), role.version,
        ],
      )).rows;
      return adminRoleRow(row);
    },
    async updateAdminRole(on, role, expectedVersion) {
      const result = expectedVersion === undefined
        ? await on.query<AdminRoleRow>(
            `UPDATE workspace_admin_roles SET name = $1, description = $2, privileges_json = $3, updated_at = $4, version = $5
             WHERE workspace_id = $6 AND id = $7 RETURNING *`,
            [role.name, role.description, JSON.stringify(role.privileges), role.updatedAt ?? Date.now(), role.version, role.workspaceId!, role.id],
          )
        : await on.query<AdminRoleRow>(
            `UPDATE workspace_admin_roles SET name = $1, description = $2, privileges_json = $3, updated_at = $4, version = $5
             WHERE workspace_id = $6 AND id = $7 AND version = $8 RETURNING *`,
            [role.name, role.description, JSON.stringify(role.privileges), role.updatedAt ?? Date.now(), role.version, role.workspaceId!, role.id, expectedVersion],
          );
      if (!result.rows[0]) throw new WorkspaceError("conflict", "That admin role was changed by someone else. Read it again and retry.");
      return adminRoleRow(result.rows[0]);
    },
    async deleteAdminRole(on, workspace, id) {
      const revoked = (await on.query("DELETE FROM workspace_admin_role_assignments WHERE workspace_id = $1 AND role_id = $2", [workspace, id])).rowCount ?? 0;
      const deleted = ((await on.query("DELETE FROM workspace_admin_roles WHERE workspace_id = $1 AND id = $2", [workspace, id])).rowCount ?? 0) > 0;
      return { deleted, revokedAssignments: revoked };
    },
    adminRoleAssignments: async (on, workspace) => (await on.query<AdminRoleAssignmentRow>(
      `SELECT a.*,
         CASE WHEN a.principal_kind = 'user' THEN u.name ELSE g.name END AS principal_name,
         CASE WHEN a.principal_kind = 'user' THEN u.email ELSE g.email END AS principal_email
       FROM workspace_admin_role_assignments AS a
       LEFT JOIN users AS u ON a.principal_kind = 'user' AND u.id = a.principal_id
       LEFT JOIN workspace_groups AS g ON a.principal_kind = 'group' AND g.workspace_id = a.workspace_id AND g.id = a.principal_id
       WHERE a.workspace_id = $1 ORDER BY a.created_at, a.id COLLATE "C"`,
      [workspace],
    )).rows.map(adminRoleAssignmentRow),
    async adminRoleAssignment(on, workspace, id) {
      const [row] = (await on.query<AdminRoleAssignmentRow>(
        `SELECT a.*,
           CASE WHEN a.principal_kind = 'user' THEN u.name ELSE g.name END AS principal_name,
           CASE WHEN a.principal_kind = 'user' THEN u.email ELSE g.email END AS principal_email
         FROM workspace_admin_role_assignments AS a
         LEFT JOIN users AS u ON a.principal_kind = 'user' AND u.id = a.principal_id
         LEFT JOIN workspace_groups AS g ON a.principal_kind = 'group' AND g.workspace_id = a.workspace_id AND g.id = a.principal_id
         WHERE a.workspace_id = $1 AND a.id = $2`,
        [workspace, id],
      )).rows;
      return row && adminRoleAssignmentRow(row);
    },
    async saveAdminRoleAssignment(on, entry, expectedVersion) {
      if (expectedVersion !== undefined) {
        const updated = await on.query(
          `UPDATE workspace_admin_role_assignments
           SET role_id = $1, principal_kind = $2, principal_id = $3, scope_kind = $4, scopes_json = $5,
               privileges_override_json = $6, updated_at = $7, version = $8
           WHERE workspace_id = $9 AND id = $10 AND version = $11`,
          [
            entry.roleId, entry.principalKind, entry.principalId, entry.scopeKind, JSON.stringify(entry.scopes),
            entry.privilegesOverride ? JSON.stringify(entry.privilegesOverride) : null, entry.updatedAt, entry.version,
            entry.workspaceId, entry.id, expectedVersion,
          ],
        );
        if ((updated.rowCount ?? 0) === 0) throw new WorkspaceError("conflict", "That admin role assignment was changed by someone else. Read it again and retry.");
      } else {
        await on.query(
          `INSERT INTO workspace_admin_role_assignments (
             id, workspace_id, role_id, principal_kind, principal_id, scope_kind, scopes_json, privileges_override_json,
             created_at, created_by, updated_at, version
           ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
           ON CONFLICT (id) DO UPDATE SET
             role_id = excluded.role_id, principal_kind = excluded.principal_kind, principal_id = excluded.principal_id,
             scope_kind = excluded.scope_kind, scopes_json = excluded.scopes_json,
             privileges_override_json = excluded.privileges_override_json, updated_at = excluded.updated_at, version = excluded.version
           WHERE workspace_admin_role_assignments.workspace_id = excluded.workspace_id`,
          [
            entry.id, entry.workspaceId, entry.roleId, entry.principalKind, entry.principalId, entry.scopeKind,
            JSON.stringify(entry.scopes), entry.privilegesOverride ? JSON.stringify(entry.privilegesOverride) : null,
            entry.createdAt, entry.createdBy, entry.updatedAt, entry.version,
          ],
        );
      }
      if (entry.privilegesOverride === undefined) {
        await on.query("DELETE FROM workspace_admin_scopes WHERE workspace_id = $1 AND id = $2", [entry.workspaceId, entry.id]);
      }
      const [row] = (await on.query<AdminRoleAssignmentRow>(
        `SELECT a.*,
           CASE WHEN a.principal_kind = 'user' THEN u.name ELSE g.name END AS principal_name,
           CASE WHEN a.principal_kind = 'user' THEN u.email ELSE g.email END AS principal_email
         FROM workspace_admin_role_assignments AS a
         LEFT JOIN users AS u ON a.principal_kind = 'user' AND u.id = a.principal_id
         LEFT JOIN workspace_groups AS g ON a.principal_kind = 'group' AND g.workspace_id = a.workspace_id AND g.id = a.principal_id
         WHERE a.workspace_id = $1 AND a.id = $2`,
        [entry.workspaceId, entry.id],
      )).rows;
      return adminRoleAssignmentRow(row);
    },
    async deleteAdminRoleAssignment(on, workspace, id) {
      const removed = ((await on.query("DELETE FROM workspace_admin_role_assignments WHERE workspace_id = $1 AND id = $2", [workspace, id])).rowCount ?? 0) > 0;
      await on.query("DELETE FROM workspace_admin_scopes WHERE workspace_id = $1 AND id = $2", [workspace, id]);
      return removed;
    },
    orgRoles: async (on, workspace) => (await on.query<OrgRoleRow>(
      `SELECT r.*, (SELECT COUNT(*)::integer FROM workspace_org_role_holders AS h WHERE h.workspace_id = r.workspace_id AND h.role_id = r.id) AS holder_count
       FROM workspace_org_roles AS r WHERE r.workspace_id = $1 ORDER BY lower(r.name) COLLATE "C", r.id COLLATE "C"`,
      [workspace],
    )).rows.map(orgRoleRow),
    async orgRole(on, workspace, id) {
      const [row] = (await on.query<OrgRoleRow>(
        `SELECT r.*, (SELECT COUNT(*)::integer FROM workspace_org_role_holders AS h WHERE h.workspace_id = r.workspace_id AND h.role_id = r.id) AS holder_count
         FROM workspace_org_roles AS r WHERE r.workspace_id = $1 AND r.id = $2`,
        [workspace, id],
      )).rows;
      return row && orgRoleRow(row);
    },
    async orgRoleByName(on, workspace, name) {
      const [row] = (await on.query<OrgRoleRow>(
        `SELECT r.*, (SELECT COUNT(*)::integer FROM workspace_org_role_holders AS h WHERE h.workspace_id = r.workspace_id AND h.role_id = r.id) AS holder_count
         FROM workspace_org_roles AS r WHERE r.workspace_id = $1 AND lower(r.name) = lower($2)`,
        [workspace, name],
      )).rows;
      return row && orgRoleRow(row);
    },
    async createOrgRole(on, role) {
      await on.query(
        `INSERT INTO workspace_org_roles (
           id, workspace_id, name, description, approval_limit_amount, approval_limit_currency, attributes_json,
           created_at, created_by, updated_at, version
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
        [
          role.id, role.workspaceId, role.name, role.description,
          role.approvalLimit ? role.approvalLimit.amount : null, role.approvalLimit ? role.approvalLimit.currency : null,
          JSON.stringify(role.attributes ?? {}), role.createdAt, role.createdBy, role.updatedAt, role.version,
        ],
      );
      const [row] = (await on.query<OrgRoleRow>(
        `SELECT r.*, (SELECT COUNT(*)::integer FROM workspace_org_role_holders AS h WHERE h.workspace_id = r.workspace_id AND h.role_id = r.id) AS holder_count
         FROM workspace_org_roles AS r WHERE r.workspace_id = $1 AND r.id = $2`,
        [role.workspaceId, role.id],
      )).rows;
      return orgRoleRow(row);
    },
    async updateOrgRole(on, role, expectedVersion) {
      const res = expectedVersion === undefined
        ? await on.query(
            `UPDATE workspace_org_roles
             SET name = $1, description = $2, approval_limit_amount = $3, approval_limit_currency = $4, attributes_json = $5,
                 updated_at = $6, version = $7
             WHERE workspace_id = $8 AND id = $9`,
            [
              role.name, role.description, role.approvalLimit ? role.approvalLimit.amount : null,
              role.approvalLimit ? role.approvalLimit.currency : null, JSON.stringify(role.attributes ?? {}),
              role.updatedAt, role.version, role.workspaceId, role.id,
            ],
          )
        : await on.query(
            `UPDATE workspace_org_roles
             SET name = $1, description = $2, approval_limit_amount = $3, approval_limit_currency = $4, attributes_json = $5,
                 updated_at = $6, version = $7
             WHERE workspace_id = $8 AND id = $9 AND version = $10`,
            [
              role.name, role.description, role.approvalLimit ? role.approvalLimit.amount : null,
              role.approvalLimit ? role.approvalLimit.currency : null, JSON.stringify(role.attributes ?? {}),
              role.updatedAt, role.version, role.workspaceId, role.id, expectedVersion,
            ],
          );
      if ((res.rowCount ?? 0) === 0) throw new WorkspaceError("conflict", "That organization role was changed by someone else. Read it again and retry.");
      const [row] = (await on.query<OrgRoleRow>(
        `SELECT r.*, (SELECT COUNT(*)::integer FROM workspace_org_role_holders AS h WHERE h.workspace_id = r.workspace_id AND h.role_id = r.id) AS holder_count
         FROM workspace_org_roles AS r WHERE r.workspace_id = $1 AND r.id = $2`,
        [role.workspaceId, role.id],
      )).rows;
      return orgRoleRow(row);
    },
    deleteOrgRole: async (on, workspace, id) => ((await on.query(
      "DELETE FROM workspace_org_roles WHERE workspace_id = $1 AND id = $2", [workspace, id],
    )).rowCount ?? 0) > 0,
    activeOrgRoleIds: async (on, workspace, userId) =>
      (await on.query<{ role_id: string }>(activeOrgRoleIdsSql("postgres"), [workspace, userId])).rows.map(row => row.role_id).sort(),
    async orgRoleHolders(on, workspace, filter) {
      const rows = (await on.query<OrgRoleHolderRow>(
        `SELECT h.*, r.name AS role_name, d.name AS department_name, u.name AS user_name, u.email AS user_email
         FROM workspace_org_role_holders AS h
         JOIN workspace_org_roles AS r ON r.workspace_id = h.workspace_id AND r.id = h.role_id
         LEFT JOIN workspace_departments AS d ON d.workspace_id = h.workspace_id AND d.id = h.department_id
         LEFT JOIN users AS u ON u.id = h.user_id
         WHERE h.workspace_id = $1 ORDER BY lower(r.name) COLLATE "C", h.created_at, h.id COLLATE "C"`,
        [workspace],
      )).rows.map(orgRoleHolderRow);
      if (!filter) return rows;
      return rows.filter((entry) =>
        (filter.roleId === undefined || entry.roleId === filter.roleId)
        && (filter.departmentId === undefined || entry.departmentId === filter.departmentId)
        && (filter.userId === undefined || entry.userId === filter.userId),
      );
    },
    async orgRoleHolder(on, workspace, id) {
      const [row] = (await on.query<OrgRoleHolderRow>(
        `SELECT h.*, r.name AS role_name, d.name AS department_name, u.name AS user_name, u.email AS user_email
         FROM workspace_org_role_holders AS h
         JOIN workspace_org_roles AS r ON r.workspace_id = h.workspace_id AND r.id = h.role_id
         LEFT JOIN workspace_departments AS d ON d.workspace_id = h.workspace_id AND d.id = h.department_id
         LEFT JOIN users AS u ON u.id = h.user_id
         WHERE h.workspace_id = $1 AND h.id = $2`,
        [workspace, id],
      )).rows;
      return row && orgRoleHolderRow(row);
    },
    async putOrgRoleHolder(on, holder) {
      const existing = holder.departmentId === null
        ? (await on.query<{ id: string }>(
            "SELECT id FROM workspace_org_role_holders WHERE workspace_id = $1 AND role_id = $2 AND department_id IS NULL AND user_id = $3",
            [holder.workspaceId, holder.roleId, holder.userId],
          )).rows[0]
        : (await on.query<{ id: string }>(
            "SELECT id FROM workspace_org_role_holders WHERE workspace_id = $1 AND role_id = $2 AND department_id = $3 AND user_id = $4",
            [holder.workspaceId, holder.roleId, holder.departmentId, holder.userId],
          )).rows[0];
      const targetId = existing ? existing.id : holder.id;
      if (existing) {
        await on.query(
          "UPDATE workspace_org_role_holders SET scope = $1, updated_at = $2 WHERE workspace_id = $3 AND id = $4",
          [holder.scope, holder.updatedAt, holder.workspaceId, targetId],
        );
      } else {
        await on.query(
          `INSERT INTO workspace_org_role_holders (id, workspace_id, role_id, department_id, user_id, scope, created_at, created_by, updated_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
          [holder.id, holder.workspaceId, holder.roleId, holder.departmentId, holder.userId, holder.scope, holder.createdAt, holder.createdBy, holder.updatedAt],
        );
      }
      const [row] = (await on.query<OrgRoleHolderRow>(
        `SELECT h.*, r.name AS role_name, d.name AS department_name, u.name AS user_name, u.email AS user_email
         FROM workspace_org_role_holders AS h
         JOIN workspace_org_roles AS r ON r.workspace_id = h.workspace_id AND r.id = h.role_id
         LEFT JOIN workspace_departments AS d ON d.workspace_id = h.workspace_id AND d.id = h.department_id
         LEFT JOIN users AS u ON u.id = h.user_id
         WHERE h.workspace_id = $1 AND h.id = $2`,
        [holder.workspaceId, targetId],
      )).rows;
      return orgRoleHolderRow(row);
    },
    removeOrgRoleHolder: async (on, workspace, id) => ((await on.query(
      "DELETE FROM workspace_org_role_holders WHERE workspace_id = $1 AND id = $2", [workspace, id],
    )).rowCount ?? 0) > 0,
    orgRoleConflicts: async (on, workspace) => (await on.query<OrgRoleConflictRow>(
      `SELECT c.*, ra.name AS role_a_name, rb.name AS role_b_name
       FROM workspace_org_role_conflicts AS c
       JOIN workspace_org_roles AS ra ON ra.workspace_id = c.workspace_id AND ra.id = c.role_a_id
       JOIN workspace_org_roles AS rb ON rb.workspace_id = c.workspace_id AND rb.id = c.role_b_id
       WHERE c.workspace_id = $1 ORDER BY c.created_at, c.id COLLATE "C"`,
      [workspace],
    )).rows.map(orgRoleConflictRow),
    async orgRoleConflict(on, workspace, id) {
      const [row] = (await on.query<OrgRoleConflictRow>(
        `SELECT c.*, ra.name AS role_a_name, rb.name AS role_b_name
         FROM workspace_org_role_conflicts AS c
         JOIN workspace_org_roles AS ra ON ra.workspace_id = c.workspace_id AND ra.id = c.role_a_id
         JOIN workspace_org_roles AS rb ON rb.workspace_id = c.workspace_id AND rb.id = c.role_b_id
         WHERE c.workspace_id = $1 AND c.id = $2`,
        [workspace, id],
      )).rows;
      return row && orgRoleConflictRow(row);
    },
    async putOrgRoleConflict(on, conflict) {
      const [roleAId, roleBId] = conflict.roleAId < conflict.roleBId ? [conflict.roleAId, conflict.roleBId] : [conflict.roleBId, conflict.roleAId];
      await on.query(
        `INSERT INTO workspace_org_role_conflicts (id, workspace_id, role_a_id, role_b_id, reason, created_at, created_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7)
         ON CONFLICT (workspace_id, role_a_id, role_b_id) DO UPDATE SET reason = excluded.reason`,
        [conflict.id, conflict.workspaceId, roleAId, roleBId, conflict.reason, conflict.createdAt, conflict.createdBy],
      );
      const [row] = (await on.query<OrgRoleConflictRow>(
        `SELECT c.*, ra.name AS role_a_name, rb.name AS role_b_name
         FROM workspace_org_role_conflicts AS c
         JOIN workspace_org_roles AS ra ON ra.workspace_id = c.workspace_id AND ra.id = c.role_a_id
         JOIN workspace_org_roles AS rb ON rb.workspace_id = c.workspace_id AND rb.id = c.role_b_id
         WHERE c.workspace_id = $1 AND c.role_a_id = $2 AND c.role_b_id = $3`,
        [conflict.workspaceId, roleAId, roleBId],
      )).rows;
      return orgRoleConflictRow(row);
    },
    removeOrgRoleConflict: async (on, workspace, id) => ((await on.query(
      "DELETE FROM workspace_org_role_conflicts WHERE workspace_id = $1 AND id = $2", [workspace, id],
    )).rowCount ?? 0) > 0,
    allGroupMemberEdges: async (on, workspace) => (await on.query<{ group_id: string; member_kind: "user" | "group"; member_id: string }>(
      "SELECT group_id, member_kind, member_id FROM workspace_group_members WHERE workspace_id = $1", [workspace],
    )).rows.map((row) => ({ groupId: row.group_id, memberKind: row.member_kind, memberId: row.member_id })),
    dynamicGroupRules: async (on, workspace) => (await on.query<DynamicGroupRuleRow>(
      `SELECT * FROM workspace_dynamic_group_rules WHERE workspace_id = $1 ORDER BY group_id COLLATE "C"`, [workspace],
    )).rows.map(dynamicGroupRuleRow),
    dynamicGroupRule: async (on, workspace, groupId) => {
      const [row] = (await on.query<DynamicGroupRuleRow>(
        "SELECT * FROM workspace_dynamic_group_rules WHERE workspace_id = $1 AND group_id = $2", [workspace, groupId],
      )).rows;
      return row && dynamicGroupRuleRow(row);
    },
    async putDynamicGroupRule(on, record) {
      await on.query(
        `INSERT INTO workspace_dynamic_group_rules (workspace_id, group_id, rule_json, expression, last_evaluated_at, member_count, updated_at, updated_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
         ON CONFLICT (workspace_id, group_id) DO UPDATE SET
           rule_json = excluded.rule_json, expression = excluded.expression, last_evaluated_at = excluded.last_evaluated_at,
           member_count = excluded.member_count, updated_at = excluded.updated_at, updated_by = excluded.updated_by`,
        [
          record.workspaceId, record.groupId, JSON.stringify(record.rule), record.expression,
          record.lastEvaluatedAt ?? null, record.memberCount, record.updatedAt, record.updatedBy,
        ],
      );
      const [row] = (await on.query<DynamicGroupRuleRow>(
        "SELECT * FROM workspace_dynamic_group_rules WHERE workspace_id = $1 AND group_id = $2",
        [record.workspaceId, record.groupId],
      )).rows;
      return dynamicGroupRuleRow(row);
    },
    async updateDynamicGroupEvaluation(on, workspace, groupId, memberCount, lastEvaluatedAt) {
      await on.query(
        "UPDATE workspace_dynamic_group_rules SET member_count = $1, last_evaluated_at = $2 WHERE workspace_id = $3 AND group_id = $4",
        [memberCount, lastEvaluatedAt, workspace, groupId],
      );
    },
    memberCustomAttributes: async (on, workspace, userId) => (await (userId
      ? on.query<MemberCustomAttributeRow>(
          `SELECT * FROM workspace_member_custom_attributes WHERE workspace_id = $1 AND user_id = $2 ORDER BY attr_key COLLATE "C"`,
          [workspace, userId],
        )
      : on.query<MemberCustomAttributeRow>(
          `SELECT * FROM workspace_member_custom_attributes WHERE workspace_id = $1 ORDER BY user_id COLLATE "C", attr_key COLLATE "C"`,
          [workspace],
        )
    )).rows.map(memberCustomAttributeRow),
    async putMemberCustomAttribute(on, entry) {
      await on.query(
        `INSERT INTO workspace_member_custom_attributes (workspace_id, user_id, attr_key, value_json, updated_at, updated_by)
         VALUES ($1, $2, $3, $4, $5, $6)
         ON CONFLICT (workspace_id, user_id, attr_key) DO UPDATE SET
           value_json = excluded.value_json, updated_at = excluded.updated_at, updated_by = excluded.updated_by`,
        [entry.workspaceId, entry.userId, entry.key, JSON.stringify(entry.value), entry.updatedAt, entry.updatedBy],
      );
    },
    removeMemberCustomAttribute: async (on, workspace, userId, key) => ((await on.query(
      "DELETE FROM workspace_member_custom_attributes WHERE workspace_id = $1 AND user_id = $2 AND attr_key = $3",
      [workspace, userId, key],
    )).rowCount ?? 0) > 0,
    starterPacks: async (on, workspace) => (await on.query<StarterPackDbRow>(
      'SELECT * FROM organization_starter_packs WHERE workspace_id = $1 ORDER BY applied_at ASC, pack_id COLLATE "C" ASC',
      [workspace],
    )).rows.map(starterPackRow),
    async starterPack(on, workspace, packId) {
      const [row] = (await on.query<StarterPackDbRow>(
        "SELECT * FROM organization_starter_packs WHERE workspace_id = $1 AND pack_id = $2",
        [workspace, packId],
      )).rows;
      return row && starterPackRow(row);
    },
    async putStarterPack(on, entry) {
      await on.query(
        `INSERT INTO organization_starter_packs (workspace_id, pack_id, status, components, resources, applied_by, applied_at, removed_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
         ON CONFLICT (workspace_id, pack_id) DO UPDATE SET
           status = excluded.status, components = excluded.components, resources = excluded.resources,
           applied_by = excluded.applied_by, applied_at = excluded.applied_at, removed_at = excluded.removed_at`,
        [
          entry.workspace, entry.packId, entry.status,
          JSON.stringify(entry.components), JSON.stringify(entry.resources),
          entry.appliedBy, entry.appliedAt, entry.removedAt ?? null,
        ],
      );
    },
  }, { lock: "organization", reads: ["access", "config", "identity"], readJoins: ["member", "members", "memberPage", "reportIds", "licensedSeats", "activeRoles", "membershipsOf", "domains", "trustedDomains", "groupsOf", "group", "groupAvatars", "groupByEmail", "groupMemberRole", "groupResponsibilities", "groupPreferences", "groupJoinedAt", "groupSettings", "allGroupSettings", "targetAudiences", "targetAudience", "adminScopes", "adminRoles", "adminRole", "adminRoleAssignments", "adminRoleAssignment", "orgRoles", "orgRole", "orgRoleByName", "activeOrgRoleIds", "orgRoleHolders", "orgRoleHolder", "orgRoleConflicts", "orgRoleConflict", "departments", "department", "departmentHeads", "memberDepartments", "allMemberDepartments", "directoryAttributes", "directoryAttribute", "allGroupMemberEdges", "dynamicGroupRules", "dynamicGroupRule", "memberCustomAttributes", "starterPacks", "starterPack"] });
  return { ...store, withTransactionReads: (work) => withTransactionReads(database, work) };
}
