import { rewriteSubtreePath } from "@open-workspace/core/departments";
import type { Group, GroupMember, Invitation, JoinPolicy, Organization, OrganizationDomain, WorkspaceRole } from "@open-workspace/core/organization";
import type { TrustedDomain } from "@open-workspace/core/trusted-domains";
import { publicDestination } from "@open-workspace/organization-server/repository";
import type { ActiveMemberRole, InvitationFor, MembershipOf, OrganizationRepository } from "@open-workspace/organization-server/repository";
import {
  adminScopeRow, type AdminScopeRow, departmentHeadRow, type DepartmentHeadRow, departmentMemberRow, type DepartmentMemberRow, departmentRow, type DepartmentRow, destinationOf, domainRow, groupRow, invitationRow, memberRow, organizationRow, trustedDomainRow, type DomainRow, type GroupRow, type InvitationRow, type MemberRow, type OrganizationRow, type TrustedDomainRow,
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
  const memberColumns = `memberships.user_id, users.name, users.email, users.picture, memberships.reading, memberships.role, memberships.state, memberships.source, memberships.joined_at, memberships.title, memberships.manager_id, memberships.employee_id, memberships.cost_center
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
  const clearDirectReportManager = sql("UPDATE memberships SET manager_id = NULL WHERE workspace_id = ? AND manager_id = ?");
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
    INSERT INTO workspace_groups (id, workspace_id, name, email, description, created_at, kind, department_id, include_descendants) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (id) DO UPDATE SET name = excluded.name, email = excluded.email, description = excluded.description,
      kind = excluded.kind, department_id = excluded.department_id, include_descendants = excluded.include_descendants
    WHERE workspace_groups.workspace_id = excluded.workspace_id
  `);
  const removeGroup = sql("DELETE FROM workspace_groups WHERE workspace_id = ? AND id = ?");
  const clearGroupMembers = sql("DELETE FROM workspace_group_members WHERE workspace_id = ? AND group_id = ?");
  const removePrincipalAdminScopes = sql("DELETE FROM workspace_admin_scopes WHERE workspace_id = ? AND principal_kind = ? AND principal_id = ?");
  const adminScopeSelect = `
    SELECT s.*,
      CASE WHEN s.principal_kind = 'user' THEN u.name ELSE g.name END AS principal_name,
      CASE WHEN s.principal_kind = 'user' THEN u.email ELSE g.email END AS principal_email
    FROM workspace_admin_scopes AS s
    LEFT JOIN users AS u ON s.principal_kind = 'user' AND u.id = s.principal_id
    LEFT JOIN workspace_groups AS g ON s.principal_kind = 'group' AND g.workspace_id = s.workspace_id AND g.id = s.principal_id
  `;
  const listAdminScopes = sql(`${adminScopeSelect} WHERE s.workspace_id = ? ORDER BY s.created_at, s.id`);
  const getAdminScope = sql(`${adminScopeSelect} WHERE s.workspace_id = ? AND s.id = ?`);
  const putAdminScope = sql(`
    INSERT INTO workspace_admin_scopes (id, workspace_id, principal_kind, principal_id, role, scopes_json, privileges_json, created_at, created_by, updated_at, version)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (id) DO UPDATE SET principal_kind = excluded.principal_kind, principal_id = excluded.principal_id,
      role = excluded.role, scopes_json = excluded.scopes_json, privileges_json = excluded.privileges_json,
      updated_at = excluded.updated_at, version = excluded.version
    WHERE workspace_admin_scopes.workspace_id = excluded.workspace_id
  `);
  const removeAdminScope = sql("DELETE FROM workspace_admin_scopes WHERE workspace_id = ? AND id = ?");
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
  const departmentColumns = `workspace_departments.*, (SELECT COUNT(*) FROM workspace_department_members WHERE workspace_id = workspace_departments.workspace_id AND department_id = workspace_departments.id) AS direct_member_count
    FROM workspace_departments`;
  const activeDepartments = sql(`SELECT ${departmentColumns} WHERE workspace_id = ? AND state = 'active' ORDER BY length(path), sort_order, lower(name), id`);
  const allDepartments = sql(`SELECT ${departmentColumns} WHERE workspace_id = ? ORDER BY length(path), sort_order, lower(name), id`);
  const department = sql(`SELECT ${departmentColumns} WHERE workspace_id = ? AND id = ?`);
  const departmentSubtree = sql(`
    SELECT * FROM workspace_departments
    WHERE workspace_id = ?1 AND (path = ?2 OR (path >= ?3 AND path < ?4))
    ORDER BY length(path), sort_order, lower(name), id
  `);
  const createDepartment = sql(`
    INSERT INTO workspace_departments (id, workspace_id, parent_id, name, code, sort_order, path, state, created_at, updated_at, version)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const updateDepartment = sql(`
    UPDATE workspace_departments SET name = ?, code = ?, sort_order = ?, state = ?, updated_at = ?, version = ?
    WHERE workspace_id = ? AND id = ?
  `);
  const setDepartmentChatSpace = sql(`
    UPDATE workspace_departments SET chat_space_id = ?, chat_space_include_descendants = ?, updated_at = ?, version = ?
    WHERE workspace_id = ? AND id = ?
  `);
  const updateMovedRoot = sql(`
    UPDATE workspace_departments SET parent_id = ?, sort_order = ?, path = ?, updated_at = ?, version = version + 1
    WHERE workspace_id = ? AND id = ?
  `);
  const updateMovedDescendant = sql(`
    UPDATE workspace_departments SET path = ?, updated_at = ?, version = version + 1
    WHERE workspace_id = ? AND id = ?
  `);
  const allDepartmentHeads = sql(`
    SELECT h.department_id, h.member_id, h.sort_order, u.name, u.email, u.picture
    FROM workspace_department_heads AS h JOIN users AS u ON u.id = h.member_id
    WHERE h.workspace_id = ? ORDER BY h.department_id, h.sort_order, h.member_id
  `);
  const singleDepartmentHeads = sql(`
    SELECT h.department_id, h.member_id, h.sort_order, u.name, u.email, u.picture
    FROM workspace_department_heads AS h JOIN users AS u ON u.id = h.member_id
    WHERE h.workspace_id = ? AND h.department_id = ? ORDER BY h.sort_order, h.member_id
  `);
  const clearDepartmentHeads = sql("DELETE FROM workspace_department_heads WHERE workspace_id = ? AND department_id = ?");
  const addDepartmentHead = sql("INSERT INTO workspace_department_heads (workspace_id, department_id, member_id, sort_order) VALUES (?, ?, ?, ?)");
  const departmentMemberCount = sql("SELECT COUNT(*) AS count FROM workspace_department_members WHERE workspace_id = ? AND department_id = ?");
  const directDepartmentMembers = sql(`
    SELECT dm.department_id, d.name AS department_name, length(d.path) AS department_path_len, dm.member_id, dm.is_primary, dm.added_at,
      u.name, u.email, u.picture, m.title, m.manager_id, m.employee_id, m.cost_center
    FROM workspace_department_members AS dm
    JOIN workspace_departments AS d ON d.workspace_id = dm.workspace_id AND d.id = dm.department_id
    JOIN memberships AS m ON m.workspace_id = dm.workspace_id AND m.user_id = dm.member_id
    JOIN users AS u ON u.id = dm.member_id
    WHERE dm.workspace_id = ? AND dm.department_id = ?
    ORDER BY dm.is_primary DESC, lower(u.name), u.id
  `);
  const subtreeDepartmentMembers = sql(`
    SELECT dm.department_id, d.name AS department_name, length(d.path) AS department_path_len, dm.member_id, dm.is_primary, dm.added_at,
      u.name, u.email, u.picture, m.title, m.manager_id, m.employee_id, m.cost_center
    FROM workspace_department_members AS dm
    JOIN workspace_departments AS d ON d.workspace_id = dm.workspace_id AND d.id = dm.department_id
    JOIN memberships AS m ON m.workspace_id = dm.workspace_id AND m.user_id = dm.member_id
    JOIN users AS u ON u.id = dm.member_id
    WHERE dm.workspace_id = ?1 AND (d.path = ?2 OR (d.path >= ?3 AND d.path < ?4))
    ORDER BY dm.is_primary DESC, length(d.path), lower(u.name), u.id
  `);
  const memberDepartments = sql(`
    SELECT department_id, is_primary FROM workspace_department_members
    WHERE workspace_id = ? AND member_id = ? ORDER BY added_at, department_id
  `);
  const allMemberDepartments = sql(`
    SELECT member_id, department_id, is_primary FROM workspace_department_members
    WHERE workspace_id = ? ORDER BY added_at, department_id
  `);
  const selectedMemberDepartments = sql(`
    SELECT member_id, department_id, is_primary FROM workspace_department_members
    WHERE workspace_id = ? AND member_id IN (SELECT value FROM json_each(?)) ORDER BY added_at, department_id
  `);
  const clearMemberDepartments = sql("DELETE FROM workspace_department_members WHERE workspace_id = ? AND member_id = ?");
  const addMemberDepartment = sql("INSERT INTO workspace_department_members (workspace_id, department_id, member_id, is_primary, added_at) VALUES (?, ?, ?, ?, ?)");
  const updateMemberProfile = sql(`
    UPDATE memberships SET
      title = CASE WHEN ?1 = 1 THEN ?2 ELSE title END,
      manager_id = CASE WHEN ?3 = 1 THEN ?4 ELSE manager_id END,
      employee_id = CASE WHEN ?5 = 1 THEN ?6 ELSE employee_id END,
      cost_center = CASE WHEN ?7 = 1 THEN ?8 ELSE cost_center END
    WHERE workspace_id = ?9 AND user_id = ?10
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
    removeMember: (workspace, userId) => {
      clearDirectReportManager.run(workspace, userId);
      removePrincipalAdminScopes.run(workspace, "user", userId);
      removeMember.run(workspace, userId);
    },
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
    putGroup: (entry: Omit<Group, "memberCount" | "membershipLocked" | "membershipLockSettings">) => void putGroup.run(
      entry.id, entry.workspace, entry.name, entry.email ?? null, entry.description ?? null, entry.createdAt,
      entry.kind ?? "standard", entry.departmentId ?? null, entry.includeDescendants === false ? 0 : 1,
    ),
    removeGroup: (workspace, id) => {
      removePrincipalAdminScopes.run(workspace, "group", id);
      removeGroup.run(workspace, id);
    },
    groupMembers: (workspace, id) => (groupMembers.all(workspace, id) as { kind: GroupMember["kind"]; id: string; name: string; email: string | null }[])
      .map((row) => ({ kind: row.kind, id: row.id, name: row.name, ...(row.email ? { email: row.email } : {}) })),
    addGroupMember: (workspace, id, kind, memberId) => void addGroupMember.run(workspace, id, kind, memberId),
    removeGroupMember: (workspace, id, kind, memberId) => void removeGroupMember.run(workspace, id, kind, memberId),
    setGroupUserMembers: (workspace, id, userIds) => {
      clearGroupMembers.run(workspace, id);
      for (const userId of userIds) addGroupMember.run(workspace, id, "user", userId);
    },
    groupsOf: (workspace, userId) => (groupsOf.all(workspace, userId) as { id: string }[]).map((row) => row.id),
    groupsHolding: (workspace, id) => (groupsHolding.all(workspace, id) as { id: string }[]).map((row) => row.id),
    departments: (workspace, options) => ((options?.includeArchived ? allDepartments.all(workspace) : activeDepartments.all(workspace)) as DepartmentRow[]).map(departmentRow),
    department: (workspace, id) => {
      const row = department.get(workspace, id) as DepartmentRow | undefined;
      return row && departmentRow(row);
    },
    departmentSubtree: (workspace, path) => (departmentSubtree.all(workspace, path, `${path}/`, `${path}0`) as DepartmentRow[]).map(departmentRow),
    createDepartment: (entry) => void createDepartment.run(entry.id, entry.workspaceId, entry.parentId, entry.name, entry.code ?? null, entry.sortOrder, entry.path, entry.state, entry.createdAt, entry.updatedAt, entry.version),
    updateDepartment: (workspace, id, fields) => void updateDepartment.run(fields.name, fields.code ?? null, fields.sortOrder, fields.state, fields.updatedAt, fields.version, workspace, id),
    setDepartmentChatSpace: (workspace, id, chatSpaceId, includeDescendants, updatedAt, version) =>
      void setDepartmentChatSpace.run(chatSpaceId, includeDescendants ? 1 : 0, updatedAt, version, workspace, id),
    moveDepartmentSubtree: (workspace, id, newParentId, newSortOrder, oldPath, newPath, now) => {
      const rows = departmentSubtree.all(workspace, oldPath, `${oldPath}/`, `${oldPath}0`) as DepartmentRow[];
      for (const row of rows) {
        const rewritten = rewriteSubtreePath(row.path, oldPath, newPath);
        if (row.id === id) updateMovedRoot.run(newParentId, newSortOrder, rewritten, now, workspace, row.id);
        else updateMovedDescendant.run(rewritten, now, workspace, row.id);
      }
      return rows.map((row) => row.id);
    },
    departmentHeads: (workspace, departmentId) => ((departmentId === undefined ? allDepartmentHeads.all(workspace) : singleDepartmentHeads.all(workspace, departmentId)) as DepartmentHeadRow[]).map(departmentHeadRow),
    setDepartmentHeads: (workspace, departmentId, memberIds) => {
      clearDepartmentHeads.run(workspace, departmentId);
      memberIds.forEach((memberId, index) => void addDepartmentHead.run(workspace, departmentId, memberId, index));
    },
    departmentMemberCount: (workspace, departmentId) => (departmentMemberCount.get(workspace, departmentId) as { count: number }).count,
    departmentMembers: (workspace, departmentId, includeDescendants) => {
      const target = department.get(workspace, departmentId) as DepartmentRow | undefined;
      if (!target) return [];
      if (!includeDescendants) return (directDepartmentMembers.all(workspace, departmentId) as DepartmentMemberRow[]).map(departmentMemberRow);
      const rows = (subtreeDepartmentMembers.all(workspace, target.path, `${target.path}/`, `${target.path}0`) as DepartmentMemberRow[]).map(departmentMemberRow);
      const seen = new Set<string>();
      const deduped = [];
      for (const row of rows) {
        if (seen.has(row.memberId)) continue;
        seen.add(row.memberId);
        deduped.push(row);
      }
      return deduped;
    },
    memberDepartments: (workspace, userId) => {
      const rows = memberDepartments.all(workspace, userId) as { department_id: string; is_primary: number }[];
      let primaryDepartmentId: string | null = null;
      const secondaryDepartmentIds: string[] = [];
      for (const row of rows) {
        if (Number(row.is_primary) === 1) primaryDepartmentId = row.department_id;
        else secondaryDepartmentIds.push(row.department_id);
      }
      return { primaryDepartmentId, secondaryDepartmentIds };
    },
    allMemberDepartments: (workspace, userIds) => {
      const rows = (userIds ? selectedMemberDepartments.all(workspace, JSON.stringify(userIds)) : allMemberDepartments.all(workspace)) as { member_id: string; department_id: string; is_primary: number }[];
      const map = new Map<string, { primaryDepartmentId: string | null; secondaryDepartmentIds: string[] }>();
      for (const row of rows) {
        let bucket = map.get(row.member_id);
        if (!bucket) { bucket = { primaryDepartmentId: null, secondaryDepartmentIds: [] }; map.set(row.member_id, bucket); }
        if (Number(row.is_primary) === 1) bucket.primaryDepartmentId = row.department_id;
        else bucket.secondaryDepartmentIds.push(row.department_id);
      }
      return map;
    },
    setMemberDepartments: (workspace, userId, primaryDepartmentId, secondaryDepartmentIds, at) => {
      clearMemberDepartments.run(workspace, userId);
      if (primaryDepartmentId !== null) {
        addMemberDepartment.run(workspace, primaryDepartmentId, userId, 1, at);
        for (const deptId of secondaryDepartmentIds) addMemberDepartment.run(workspace, deptId, userId, 0, at);
      }
    },
    updateMemberProfile: (workspace, userId, profile) => updateMemberProfile.run(
      "title" in profile ? 1 : 0, profile.title ?? null,
      "managerId" in profile ? 1 : 0, profile.managerId ?? null,
      "employeeId" in profile ? 1 : 0, profile.employeeId ?? null,
      "costCenter" in profile ? 1 : 0, profile.costCenter ?? null,
      workspace, userId,
    ).changes > 0,
    adminScopes: (workspace) => (listAdminScopes.all(workspace) as AdminScopeRow[]).map(adminScopeRow),
    adminScope: (workspace, id) => {
      const row = getAdminScope.get(workspace, id) as AdminScopeRow | undefined;
      return row && adminScopeRow(row);
    },
    putAdminScope: (entry) => void putAdminScope.run(
      entry.id, entry.workspaceId, entry.principalKind, entry.principalId, entry.role,
      JSON.stringify(entry.scopes), JSON.stringify(entry.privileges), entry.createdAt, entry.createdBy, entry.updatedAt, entry.version,
    ),
    removeAdminScope: (workspace, id) => removeAdminScope.run(workspace, id).changes > 0,
  }, { readJoins: ["member", "members", "activeRoles", "membershipsOf", "domains", "trustedDomains", "groupsOf", "group", "adminScopes", "departments", "department", "memberDepartments", "allMemberDepartments"] });
  return { ...store, withTransactionReads: (work) => withTransactionReads(database, work) };
}
