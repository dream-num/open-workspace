import { rewriteSubtreePath } from "@open-workspace/core/departments";
import { WorkspaceError } from "@open-workspace/core/errors";
import type { GroupJoinRequestState, GroupRole, GroupSettings, TargetAudience } from "@open-workspace/core/groups";
import type { Group, GroupMember, Invitation, JoinPolicy, Organization, OrganizationDomain, WorkspaceRole } from "@open-workspace/core/organization";
import type { TrustedDomain } from "@open-workspace/core/trusted-domains";
import { publicDestination } from "@open-workspace/organization-server/repository";
import type { ActiveMemberRole, InvitationFor, MemberDepartureSnapshot, MemberSnapshotRecord, MembershipOf, OrganizationRepository } from "@open-workspace/organization-server/repository";
import {
  activeOrgRoleIdsSql, directoryCandidateSql, directoryColumns, reportIdsSql, adminRoleAssignmentRow, type AdminRoleAssignmentRow, adminRoleRow, type AdminRoleRow,
  adminScopeRow, type AdminScopeRow, departmentHeadRow, type DepartmentHeadRow, departmentMemberRow, type DepartmentMemberRow, departmentRow, type DepartmentRow, destinationOf, directoryAttributeRow, type DirectoryAttributeRow, domainRow,
  dynamicGroupRuleRow, type DynamicGroupRuleRow, encodeInvitationMeta,
  groupJoinRequestRow, type GroupJoinRequestRow, groupMemberRoleOf, groupResponsibilitiesSql, type GroupResponsibilityRow, groupPostRow, type GroupPostRow, groupRow, groupSettingsRow, type GroupSettingsRow, groupTopicRow, type GroupTopicRow,
  invitationRow, memberCustomAttributeRow, type MemberCustomAttributeRow, memberRow, memberSnapshotRow, orgRoleConflictRow, type OrgRoleConflictRow, orgRoleHolderRow, type OrgRoleHolderRow, orgRoleRow, type OrgRoleRow,
  organizationRow, targetAudienceRow, type TargetAudienceRow, trustedDomainRow, type DomainRow, type GroupRow, type InvitationRow, type MemberRow, type OrganizationRow, type TrustedDomainRow,
} from "../schema/organization.ts";
import { starterPackRow, type StarterPackDbRow } from "../schema/onboarding.ts";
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
  const memberColumns = `memberships.user_id, users.name, users.email, users.picture, users.bio, memberships.reading, memberships.role, memberships.state, memberships.source, memberships.joined_at, memberships.title, memberships.manager_id, memberships.employee_id, memberships.cost_center, memberships.employee_type, memberships.phone, memberships.location, memberships.directory_hidden, memberships.custom_attributes, memberships.departed_at, memberships.departed_by, memberships.erased_at, memberships.snapshot_name, memberships.snapshot_email, memberships.snapshot_picture, memberships.snapshot_title, memberships.snapshot_department_path
    FROM memberships JOIN users ON users.id = memberships.user_id`;
  const member = sql(`SELECT ${memberColumns} WHERE memberships.workspace_id = ? AND memberships.user_id = ?`);
  const workspaceMembers = `SELECT ${memberColumns} WHERE memberships.workspace_id = ?`;
  const byName = "ORDER BY users.name COLLATE NOCASE, users.id";
  const members = sql(`${workspaceMembers} ${byName}`);
  const pageCandidates = `${workspaceMembers}
    AND memberships.state <> 'departed' AND (? = 0 OR memberships.state = 'active')
    AND (? IS NULL OR memberships.user_id IN (SELECT value FROM json_each(?)))
    AND (? IS NULL OR memberships.user_id IN (
      SELECT member_id FROM workspace_department_members WHERE workspace_id = ? AND department_id = ?
    ))`;
  const memberPage = sql(`${pageCandidates} ${byName} LIMIT ? OFFSET ?`);
  // SQLite lower() folds ASCII only. Include non-ASCII candidates and apply Unicode casing before pagination.
  const searchMembers = sql(`${pageCandidates}
    AND (instr(lower(users.name), ?) > 0 OR instr(lower(users.email), ?) > 0
      OR length(CAST(users.name AS BLOB)) <> length(users.name)
      OR length(CAST(users.email AS BLOB)) <> length(users.email))
    ${byName}`);
  const activeDirectory = `SELECT ${directoryColumns} WHERE memberships.workspace_id = ? AND memberships.state = 'active'`;
  const directory = sql(`${activeDirectory} AND ${directoryCandidateSql("sqlite", false)}`);
  const byEmail = sql(`${activeDirectory} AND ${directoryCandidateSql("sqlite", true)} ${byName}`);
  const selectedMembers = sql(`${workspaceMembers} AND memberships.user_id IN (SELECT value FROM json_each(?)) ${byName}`);
  const offboardMemberSql = sql(`
    UPDATE memberships SET
      state = 'departed', departed_at = ?, departed_by = ?, erased_at = NULL,
      snapshot_name = ?, snapshot_email = ?, snapshot_picture = ?, snapshot_title = ?, snapshot_department_path = ?
    WHERE workspace_id = ? AND user_id = ? AND state != 'departed'
  `);
  const rehireMemberSql = sql(`
    UPDATE memberships SET
      role = ?, state = 'active', departed_at = NULL, departed_by = NULL,
      snapshot_name = NULL, snapshot_email = NULL, snapshot_picture = NULL, snapshot_title = NULL, snapshot_department_path = NULL
    WHERE workspace_id = ? AND user_id = ? AND state = 'departed' AND erased_at IS NULL
  `);
  const eraseDepartedMemberSql = sql(`
    UPDATE memberships SET
      erased_at = ?,
      snapshot_name = NULL, snapshot_email = NULL, snapshot_picture = NULL, snapshot_title = NULL, snapshot_department_path = NULL,
      reading = NULL, title = NULL, phone = NULL, location = NULL, employee_id = NULL, cost_center = NULL, custom_attributes = NULL
    WHERE workspace_id = ? AND user_id = ? AND state = 'departed' AND erased_at IS NULL
  `);
  const clearMemberCustomAttrsSql = sql("DELETE FROM workspace_member_custom_attributes WHERE workspace_id = ? AND user_id = ?");
  const clearMemberDepartmentHeadsSql = sql("DELETE FROM workspace_department_heads WHERE workspace_id = ? AND member_id = ?");
  const clearMemberOrgRoleHoldersSql = sql("DELETE FROM workspace_org_role_holders WHERE workspace_id = ? AND user_id = ?");
  const formerMembersCountSql = sql("SELECT COUNT(*) AS count FROM memberships WHERE workspace_id = ? AND state = 'departed'");
  const formerMembersPageSql = sql(`
    SELECT ${memberColumns}
    WHERE memberships.workspace_id = ? AND memberships.state = 'departed'
    ORDER BY COALESCE(memberships.departed_at, 0) DESC, memberships.user_id ASC
    LIMIT ? OFFSET ?
  `);
  const formerMembersSearchFilter = `memberships.workspace_id = ?1 AND memberships.state = 'departed' AND memberships.erased_at IS NULL AND (
    lower(COALESCE(memberships.snapshot_name, users.name)) LIKE ?2 ESCAPE '\\'
    OR lower(COALESCE(memberships.snapshot_email, users.email, '')) LIKE ?2 ESCAPE '\\'
    OR lower(COALESCE(memberships.snapshot_title, '')) LIKE ?2 ESCAPE '\\'
    OR lower(COALESCE(memberships.snapshot_department_path, '')) LIKE ?2 ESCAPE '\\'
  )`;
  const formerMembersSearchCountSql = sql(`SELECT COUNT(*) AS count FROM memberships JOIN users ON users.id = memberships.user_id WHERE ${formerMembersSearchFilter}`);
  const formerMembersSearchPageSql = sql(`
    SELECT ${memberColumns}
    WHERE ${formerMembersSearchFilter}
    ORDER BY COALESCE(memberships.departed_at, 0) DESC, memberships.user_id ASC
    LIMIT ?3 OFFSET ?4
  `);
  const reportIds = sql(reportIdsSql("sqlite"));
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
  const groupColumns = `workspace_groups.id, workspace_groups.workspace_id, workspace_groups.name, workspace_groups.email,
    workspace_groups.description, workspace_groups.created_at, workspace_groups.kind, workspace_groups.department_id,
    workspace_groups.include_descendants, workspace_groups.policy_only, (SELECT COUNT(*) FROM workspace_group_members WHERE group_id = workspace_groups.id) AS member_count,
    dgr.expression AS rule_expression, dgr.last_evaluated_at AS last_evaluated_at
    FROM workspace_groups
    LEFT JOIN workspace_dynamic_group_rules AS dgr ON dgr.workspace_id = workspace_groups.workspace_id AND dgr.group_id = workspace_groups.id`;
  const workspaceGroups = `SELECT ${groupColumns} WHERE workspace_groups.workspace_id = ?`;
  const byGroupName = "ORDER BY workspace_groups.name COLLATE NOCASE, workspace_groups.id";
  const groups = sql(`${workspaceGroups} ${byGroupName}`);
  const groupAvatars = sql("SELECT id, avatar_png FROM workspace_groups WHERE workspace_id = ? AND id IN (SELECT value FROM json_each(?)) AND avatar_png IS NOT NULL");
  const setGroupAvatar = sql("UPDATE workspace_groups SET avatar_png = ? WHERE workspace_id = ? AND id = ?");
  const selectedGroups = sql(`${workspaceGroups} AND workspace_groups.id IN (SELECT value FROM json_each(?)) ${byGroupName}`);
  const group = sql(`SELECT ${groupColumns} WHERE workspace_groups.workspace_id = ? AND workspace_groups.id = ?`);
  const groupByEmail = sql(`SELECT ${groupColumns} WHERE workspace_groups.workspace_id = ? AND lower(workspace_groups.email) = lower(?)`);
  const allGroupMemberEdges = sql("SELECT group_id, member_kind, member_id FROM workspace_group_members WHERE workspace_id = ?");
  const listDynamicGroupRules = sql("SELECT * FROM workspace_dynamic_group_rules WHERE workspace_id = ? ORDER BY group_id");
  const getDynamicGroupRule = sql("SELECT * FROM workspace_dynamic_group_rules WHERE workspace_id = ? AND group_id = ?");
  const putDynamicGroupRule = sql(`
    INSERT INTO workspace_dynamic_group_rules (workspace_id, group_id, rule_json, expression, last_evaluated_at, member_count, updated_at, updated_by)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (workspace_id, group_id) DO UPDATE SET
      rule_json = excluded.rule_json, expression = excluded.expression, last_evaluated_at = excluded.last_evaluated_at,
      member_count = excluded.member_count, updated_at = excluded.updated_at, updated_by = excluded.updated_by
  `);
  const updateDynamicGroupEval = sql(`
    UPDATE workspace_dynamic_group_rules SET member_count = ?, last_evaluated_at = ?
    WHERE workspace_id = ? AND group_id = ?
  `);
  const listAllMemberCustomAttrs = sql("SELECT * FROM workspace_member_custom_attributes WHERE workspace_id = ? ORDER BY user_id, attr_key");
  const listUserMemberCustomAttrs = sql("SELECT * FROM workspace_member_custom_attributes WHERE workspace_id = ? AND user_id = ? ORDER BY attr_key");
  const putMemberCustomAttr = sql(`
    INSERT INTO workspace_member_custom_attributes (workspace_id, user_id, attr_key, value_json, updated_at, updated_by)
    VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT (workspace_id, user_id, attr_key) DO UPDATE SET
      value_json = excluded.value_json, updated_at = excluded.updated_at, updated_by = excluded.updated_by
  `);
  const removeMemberCustomAttr = sql("DELETE FROM workspace_member_custom_attributes WHERE workspace_id = ? AND user_id = ? AND attr_key = ?");
  const listStarterPacks = sql("SELECT * FROM organization_starter_packs WHERE workspace_id = ? ORDER BY applied_at ASC, pack_id ASC");
  const getStarterPack = sql("SELECT * FROM organization_starter_packs WHERE workspace_id = ? AND pack_id = ?");
  const putStarterPack = sql(`
    INSERT INTO organization_starter_packs (workspace_id, pack_id, status, components, resources, applied_by, applied_at, removed_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (workspace_id, pack_id) DO UPDATE SET
      status = excluded.status, components = excluded.components, resources = excluded.resources,
      applied_by = excluded.applied_by, applied_at = excluded.applied_at, removed_at = excluded.removed_at
  `);
  const putGroup = sql(`
    INSERT INTO workspace_groups (id, workspace_id, name, email, description, created_at, kind, department_id, include_descendants, policy_only) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (id) DO UPDATE SET name = excluded.name, email = excluded.email, description = excluded.description,
      policy_only = excluded.policy_only, kind = excluded.kind, department_id = excluded.department_id, include_descendants = excluded.include_descendants
    WHERE workspace_groups.workspace_id = excluded.workspace_id
  `);
  const removeGroup = sql("DELETE FROM workspace_groups WHERE workspace_id = ? AND id = ?");
  const pruneGroupMembers = sql(`DELETE FROM workspace_group_members WHERE workspace_id = ? AND group_id = ?
    AND (member_kind <> 'user' OR member_id NOT IN (SELECT value FROM json_each(?)))`);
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
    SELECT member_kind AS kind, member_id AS id, workspace_group_members.role AS role, COALESCE(users.name, inner_group.name, member_id) AS name, COALESCE(users.email, inner_group.email) AS email
    FROM workspace_group_members
    LEFT JOIN users ON member_kind = 'user' AND users.id = member_id
    LEFT JOIN workspace_groups AS inner_group ON member_kind = 'group' AND inner_group.id = member_id
    WHERE workspace_group_members.workspace_id = ? AND group_id = ? ORDER BY member_kind DESC, name COLLATE NOCASE
  `);
  const addGroupMember = sql(`
    INSERT INTO workspace_group_members (workspace_id, group_id, member_kind, member_id, role, joined_at) VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT (group_id, member_kind, member_id) DO NOTHING
  `);
  const upsertGroupMemberRole = sql(`
    INSERT INTO workspace_group_members (workspace_id, group_id, member_kind, member_id, role, joined_at) VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT (group_id, member_kind, member_id) DO UPDATE SET role = excluded.role
    WHERE workspace_group_members.workspace_id = excluded.workspace_id
  `);
  const setGroupMemberRole = sql("UPDATE workspace_group_members SET role = ? WHERE workspace_id = ? AND group_id = ? AND member_kind = 'user' AND member_id = ?");
  const groupMemberRole = sql("SELECT role FROM workspace_group_members WHERE workspace_id = ? AND group_id = ? AND member_kind = 'user' AND member_id = ?");
  const groupResponsibilities = sql(groupResponsibilitiesSql("sqlite"));
  const removeGroupMember = sql("DELETE FROM workspace_group_members WHERE workspace_id = ? AND group_id = ? AND member_kind = ? AND member_id = ?");
  const preferences = sql("SELECT user_id, preferences FROM workspace_group_preferences WHERE workspace_id = ? AND group_id = ?");
  const updatePreference = sql(`INSERT INTO workspace_group_preferences (workspace_id, group_id, user_id, preferences) VALUES (?, ?, ?, ?)
    ON CONFLICT (workspace_id, group_id, user_id) DO UPDATE SET preferences = excluded.preferences`);
  const joined = sql("SELECT joined_at FROM workspace_group_members WHERE workspace_id = ? AND group_id = ? AND member_id = ? AND member_kind = 'user'");
  const getGroupSettings = sql("SELECT * FROM workspace_group_settings WHERE workspace_id = ? AND group_id = ?");
  const listGroupSettings = sql("SELECT * FROM workspace_group_settings WHERE workspace_id = ?");
  const putGroupSettings = sql(`
    INSERT INTO workspace_group_settings (workspace_id, group_id, join_policy, post_policy, archive_visibility, discoverable, collaborative_inbox, moderation_policy, distribution_enabled, updated_at, updated_by)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (workspace_id, group_id) DO UPDATE SET
      join_policy = excluded.join_policy, post_policy = excluded.post_policy, archive_visibility = excluded.archive_visibility,
      discoverable = excluded.discoverable, collaborative_inbox = excluded.collaborative_inbox,
      moderation_policy = excluded.moderation_policy, distribution_enabled = excluded.distribution_enabled,
      updated_at = excluded.updated_at, updated_by = excluded.updated_by
  `);
  const topicColumns = `t.*, u.name AS author_name, u.email AS author_email, a.name AS assignee_name,
    (SELECT COUNT(*) FROM workspace_group_posts AS p WHERE p.workspace_id = t.workspace_id AND p.topic_id = t.id AND p.moderation_state = 'approved') AS post_count
    FROM workspace_group_topics AS t
    LEFT JOIN users AS u ON u.id = t.author_id
    LEFT JOIN users AS a ON a.id = t.assignee_id`;
  const listGroupTopics = sql(`SELECT ${topicColumns} WHERE t.workspace_id = ? AND t.group_id = ? ORDER BY t.last_post_at DESC, t.id`);
  const getGroupTopic = sql(`SELECT ${topicColumns} WHERE t.workspace_id = ? AND t.group_id = ? AND t.id = ?`);
  const putGroupTopic = sql(`
    INSERT INTO workspace_group_topics (id, workspace_id, group_id, subject, author_id, moderation_state, moderated_by, moderated_at, rejection_reason, status, assignee_id, resolution_note, created_at, updated_at, last_post_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (id) DO UPDATE SET
      subject = excluded.subject, moderation_state = excluded.moderation_state, moderated_by = excluded.moderated_by,
      moderated_at = excluded.moderated_at, rejection_reason = excluded.rejection_reason,
      status = excluded.status, assignee_id = excluded.assignee_id, resolution_note = excluded.resolution_note,
      updated_at = excluded.updated_at, last_post_at = excluded.last_post_at
    WHERE workspace_group_topics.workspace_id = excluded.workspace_id
  `);
  const postColumns = `p.*, u.name AS author_name, u.email AS author_email FROM workspace_group_posts AS p LEFT JOIN users AS u ON u.id = p.author_id`;
  const listGroupPosts = sql(`SELECT ${postColumns} WHERE p.workspace_id = ? AND p.group_id = ? AND p.topic_id = ? ORDER BY p.created_at ASC, p.id`);
  const getGroupPost = sql(`SELECT ${postColumns} WHERE p.workspace_id = ? AND p.group_id = ? AND p.id = ?`);
  const putGroupPost = sql(`
    INSERT INTO workspace_group_posts (id, workspace_id, group_id, topic_id, author_id, body, source, moderation_state, moderated_by, moderated_at, rejection_reason, created_at, distribute)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (id) DO UPDATE SET
      moderation_state = excluded.moderation_state, moderated_by = excluded.moderated_by,
      moderated_at = excluded.moderated_at, rejection_reason = excluded.rejection_reason
    WHERE workspace_group_posts.workspace_id = excluded.workspace_id
  `);
  const hasApprovedGroupPost = sql("SELECT 1 AS found FROM workspace_group_posts WHERE workspace_id = ? AND group_id = ? AND author_id = ? AND moderation_state = 'approved' LIMIT 1");
  const joinRequestColumns = `r.*, u.name AS user_name, u.email AS user_email FROM workspace_group_join_requests AS r LEFT JOIN users AS u ON u.id = r.user_id`;
  const listGroupJoinRequests = sql(`SELECT ${joinRequestColumns} WHERE r.workspace_id = ? AND r.group_id = ? ORDER BY r.created_at DESC, r.id`);
  const listGroupJoinRequestsByState = sql(`SELECT ${joinRequestColumns} WHERE r.workspace_id = ? AND r.group_id = ? AND r.state = ? ORDER BY r.created_at DESC, r.id`);
  const getGroupJoinRequest = sql(`SELECT ${joinRequestColumns} WHERE r.workspace_id = ? AND r.group_id = ? AND r.id = ?`);
  const pendingJoinRequestFor = sql(`SELECT ${joinRequestColumns} WHERE r.workspace_id = ? AND r.group_id = ? AND r.user_id = ? AND r.state = 'pending' LIMIT 1`);
  const putGroupJoinRequest = sql(`
    INSERT INTO workspace_group_join_requests (id, workspace_id, group_id, user_id, message, state, reviewed_by, reviewed_at, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (id) DO UPDATE SET
      message = excluded.message, state = excluded.state, reviewed_by = excluded.reviewed_by, reviewed_at = excluded.reviewed_at
    WHERE workspace_group_join_requests.workspace_id = excluded.workspace_id
  `);
  const listTargetAudiences = sql("SELECT * FROM workspace_target_audiences WHERE workspace_id = ? ORDER BY is_default DESC, name COLLATE NOCASE, id");
  const getTargetAudience = sql("SELECT * FROM workspace_target_audiences WHERE workspace_id = ? AND id = ?");
  const putTargetAudience = sql(`
    INSERT INTO workspace_target_audiences (id, workspace_id, name, description, group_ids_json, department_targets_json, entire_organization, is_default, created_by, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (id) DO UPDATE SET
      name = excluded.name, description = excluded.description, group_ids_json = excluded.group_ids_json,
      department_targets_json = excluded.department_targets_json, entire_organization = excluded.entire_organization,
      is_default = excluded.is_default, updated_at = excluded.updated_at
    WHERE workspace_target_audiences.workspace_id = excluded.workspace_id
  `);
  const removeTargetAudience = sql("DELETE FROM workspace_target_audiences WHERE workspace_id = ? AND id = ?");
  const updateDirectoryProfile = sql(`
    UPDATE memberships SET
      phone = CASE WHEN ? = 1 THEN ? ELSE phone END,
      location = CASE WHEN ? = 1 THEN ? ELSE location END,
      directory_hidden = CASE WHEN ? = 1 THEN ? ELSE directory_hidden END,
      custom_attributes = CASE WHEN ? = 1 THEN ? ELSE custom_attributes END
    WHERE workspace_id = ? AND user_id = ?
  `);
  const listDirectoryAttributes = sql("SELECT * FROM workspace_directory_attributes WHERE workspace_id = ? ORDER BY key");
  const getDirectoryAttribute = sql("SELECT * FROM workspace_directory_attributes WHERE workspace_id = ? AND key = ?");
  const putDirectoryAttribute = sql(`
    INSERT INTO workspace_directory_attributes (id, workspace_id, key, label, value_type, visibility, self_editable, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (workspace_id, key) DO UPDATE SET
      label = excluded.label, value_type = excluded.value_type, visibility = excluded.visibility,
      self_editable = excluded.self_editable, updated_at = excluded.updated_at
  `);
  const removeDirectoryAttribute = sql("DELETE FROM workspace_directory_attributes WHERE workspace_id = ? AND key = ?");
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
  const organizationHeads = sql("SELECT user_id FROM memberships WHERE workspace_id = ? AND state = 'active' AND role <> 'guest' AND business_head_order IS NOT NULL ORDER BY business_head_order");
  const clearOrganizationHeads = sql("UPDATE memberships SET business_head_order = NULL WHERE workspace_id = ? AND business_head_order IS NOT NULL");
  const setOrganizationHead = sql("UPDATE memberships SET business_head_order = ? WHERE workspace_id = ? AND user_id = ?");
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
      cost_center = CASE WHEN ?7 = 1 THEN ?8 ELSE cost_center END,
      employee_type = CASE WHEN ?9 = 1 THEN ?10 ELSE employee_type END
    WHERE workspace_id = ?11 AND user_id = ?12
  `);
  const listAdminRoles = sql("SELECT * FROM workspace_admin_roles WHERE workspace_id = ? ORDER BY lower(name), id");
  const getAdminRole = sql("SELECT * FROM workspace_admin_roles WHERE workspace_id = ? AND id = ?");
  const insertAdminRole = sql(`
    INSERT INTO workspace_admin_roles (id, workspace_id, name, description, privileges_json, created_at, created_by, updated_at, version)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const updateAdminRoleSql = sql(`
    UPDATE workspace_admin_roles SET name = ?, description = ?, privileges_json = ?, updated_at = ?, version = ?
    WHERE workspace_id = ? AND id = ?
  `);
  const updateAdminRoleVersioned = sql(`
    UPDATE workspace_admin_roles SET name = ?, description = ?, privileges_json = ?, updated_at = ?, version = ?
    WHERE workspace_id = ? AND id = ? AND version = ?
  `);
  const deleteAssignmentsByRole = sql("DELETE FROM workspace_admin_role_assignments WHERE workspace_id = ? AND role_id = ?");
  const deleteAdminRoleSql = sql("DELETE FROM workspace_admin_roles WHERE workspace_id = ? AND id = ?");
  const adminAssignmentColumns = `a.*,
    CASE WHEN a.principal_kind = 'user' THEN u.name ELSE g.name END AS principal_name,
    CASE WHEN a.principal_kind = 'user' THEN u.email ELSE g.email END AS principal_email
    FROM workspace_admin_role_assignments AS a
    LEFT JOIN users AS u ON a.principal_kind = 'user' AND u.id = a.principal_id
    LEFT JOIN workspace_groups AS g ON a.principal_kind = 'group' AND g.workspace_id = a.workspace_id AND g.id = a.principal_id`;
  const listAdminRoleAssignments = sql(`SELECT ${adminAssignmentColumns} WHERE a.workspace_id = ? ORDER BY a.created_at, a.id`);
  const getAdminRoleAssignment = sql(`SELECT ${adminAssignmentColumns} WHERE a.workspace_id = ? AND a.id = ?`);
  const upsertAdminRoleAssignment = sql(`
    INSERT INTO workspace_admin_role_assignments (
      id, workspace_id, role_id, principal_kind, principal_id, scope_kind, scopes_json, privileges_override_json,
      created_at, created_by, updated_at, version
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (id) DO UPDATE SET
      role_id = excluded.role_id, principal_kind = excluded.principal_kind, principal_id = excluded.principal_id,
      scope_kind = excluded.scope_kind, scopes_json = excluded.scopes_json,
      privileges_override_json = excluded.privileges_override_json, updated_at = excluded.updated_at, version = excluded.version
    WHERE workspace_admin_role_assignments.workspace_id = excluded.workspace_id
  `);
  const updateAdminRoleAssignmentVersioned = sql(`
    UPDATE workspace_admin_role_assignments
    SET role_id = ?, principal_kind = ?, principal_id = ?, scope_kind = ?, scopes_json = ?, privileges_override_json = ?,
        updated_at = ?, version = ?
    WHERE workspace_id = ? AND id = ? AND version = ?
  `);
  const deleteAdminRoleAssignmentSql = sql("DELETE FROM workspace_admin_role_assignments WHERE workspace_id = ? AND id = ?");
  const removePrincipalAdminRoleAssignments = sql("DELETE FROM workspace_admin_role_assignments WHERE workspace_id = ? AND principal_kind = ? AND principal_id = ?");
  const removeMemberFromAllGroups = sql("DELETE FROM workspace_group_members WHERE workspace_id = ? AND member_kind = 'user' AND member_id = ?");

  const orgRoleColumns = `r.*, (SELECT COUNT(*) FROM workspace_org_role_holders AS h WHERE h.workspace_id = r.workspace_id AND h.role_id = r.id) AS holder_count
    FROM workspace_org_roles AS r`;
  const listOrgRoles = sql(`SELECT ${orgRoleColumns} WHERE r.workspace_id = ? ORDER BY lower(r.name), r.id`);
  const getOrgRole = sql(`SELECT ${orgRoleColumns} WHERE r.workspace_id = ? AND r.id = ?`);
  const getOrgRoleByName = sql(`SELECT ${orgRoleColumns} WHERE r.workspace_id = ? AND lower(r.name) = lower(?)`);
  const insertOrgRole = sql(`
    INSERT INTO workspace_org_roles (
      id, workspace_id, name, description, approval_limit_amount, approval_limit_currency, attributes_json,
      created_at, created_by, updated_at, version
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const updateOrgRoleSql = sql(`
    UPDATE workspace_org_roles
    SET name = ?, description = ?, approval_limit_amount = ?, approval_limit_currency = ?, attributes_json = ?,
        updated_at = ?, version = ?
    WHERE workspace_id = ? AND id = ?
  `);
  const updateOrgRoleVersioned = sql(`
    UPDATE workspace_org_roles
    SET name = ?, description = ?, approval_limit_amount = ?, approval_limit_currency = ?, attributes_json = ?,
        updated_at = ?, version = ?
    WHERE workspace_id = ? AND id = ? AND version = ?
  `);
  const deleteOrgRoleSql = sql("DELETE FROM workspace_org_roles WHERE workspace_id = ? AND id = ?");
  const orgRoleHolderColumns = `h.*, r.name AS role_name, d.name AS department_name, u.name AS user_name, u.email AS user_email
    FROM workspace_org_role_holders AS h
    JOIN workspace_org_roles AS r ON r.workspace_id = h.workspace_id AND r.id = h.role_id
    LEFT JOIN workspace_departments AS d ON d.workspace_id = h.workspace_id AND d.id = h.department_id
    LEFT JOIN users AS u ON u.id = h.user_id`;
  const activeOrgRoleIds = sql(activeOrgRoleIdsSql("sqlite"));
  const listOrgRoleHolders = sql(`SELECT ${orgRoleHolderColumns} WHERE h.workspace_id = ? ORDER BY lower(r.name), h.created_at, h.id`);
  const getOrgRoleHolder = sql(`SELECT ${orgRoleHolderColumns} WHERE h.workspace_id = ? AND h.id = ?`);
  const findOrgRoleHolderDept = sql("SELECT id FROM workspace_org_role_holders WHERE workspace_id = ? AND role_id = ? AND department_id = ? AND user_id = ?");
  const findOrgRoleHolderRoot = sql("SELECT id FROM workspace_org_role_holders WHERE workspace_id = ? AND role_id = ? AND department_id IS NULL AND user_id = ?");
  const insertOrgRoleHolder = sql(`
    INSERT INTO workspace_org_role_holders (id, workspace_id, role_id, department_id, user_id, scope, created_at, created_by, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const updateOrgRoleHolderScope = sql("UPDATE workspace_org_role_holders SET scope = ?, updated_at = ? WHERE workspace_id = ? AND id = ?");
  const deleteOrgRoleHolderSql = sql("DELETE FROM workspace_org_role_holders WHERE workspace_id = ? AND id = ?");
  const orgRoleConflictColumns = `c.*, ra.name AS role_a_name, rb.name AS role_b_name
    FROM workspace_org_role_conflicts AS c
    JOIN workspace_org_roles AS ra ON ra.workspace_id = c.workspace_id AND ra.id = c.role_a_id
    JOIN workspace_org_roles AS rb ON rb.workspace_id = c.workspace_id AND rb.id = c.role_b_id`;
  const listOrgRoleConflicts = sql(`SELECT ${orgRoleConflictColumns} WHERE c.workspace_id = ? ORDER BY c.created_at, c.id`);
  const getOrgRoleConflict = sql(`SELECT ${orgRoleConflictColumns} WHERE c.workspace_id = ? AND c.id = ?`);
  const upsertOrgRoleConflict = sql(`
    INSERT INTO workspace_org_role_conflicts (id, workspace_id, role_a_id, role_b_id, reason, created_at, created_by)
    VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (workspace_id, role_a_id, role_b_id) DO UPDATE SET reason = excluded.reason
  `);
  const getOrgRoleConflictByPair = sql(`SELECT ${orgRoleConflictColumns} WHERE c.workspace_id = ? AND c.role_a_id = ? AND c.role_b_id = ?`);
  const deleteOrgRoleConflictSql = sql("DELETE FROM workspace_org_role_conflicts WHERE workspace_id = ? AND id = ?");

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
    members: (workspace, userIds, candidates) => {
      if (!userIds && candidates) {
        const rows = "emails" in candidates ? byEmail.all(workspace, JSON.stringify(candidates.emails))
          : directory.all(workspace, candidates.text, candidates.text, candidates.text, candidates.text);
        return (rows as MemberRow[]).map(memberRow);
      }
      const rows = userIds ? selectedMembers.all(workspace, JSON.stringify(userIds)) : members.all(workspace);
      return (rows as MemberRow[]).map(memberRow);
    },
    memberPage: (workspace, page, userIds) => {
      const ids = userIds ? JSON.stringify(userIds) : null;
      const department = page.department || null;
      const term = page.query?.trim().toLowerCase() ?? "";
      const params = [workspace, page.activeOnly ? 1 : 0, ids, ids, department, workspace, department];
      let skip = page.offset ?? 0;
      if (!term) return (memberPage.all(...params, page.limit ?? -1, skip) as MemberRow[]).map(memberRow);
      const matches: MemberRow[] = [];
      for (const row of searchMembers.iterate(...params, term, term) as Iterable<MemberRow>) {
        if (!row.name.toLowerCase().includes(term) && !row.email?.toLowerCase().includes(term)) continue;
        if (skip > 0) { skip--; continue; }
        matches.push(row);
        if (matches.length === page.limit) break;
      }
      return matches.map(memberRow);
    },
    reportIds: (workspace, manager) => (reportIds.all(manager, workspace, manager) as { id: string }[]).map(row => row.id),
    activeRoles: (workspace, userIds) => activeRoles.all(workspace, JSON.stringify(userIds)) as ActiveMemberRole[],
    putMember: (workspace, userId, role: WorkspaceRole, state, source, now, destination) => {
      putMember.run(workspace, userId, role, state, source, now, destination ? JSON.stringify(destination) : null);
      if (state !== "active" || role === "guest") setOrganizationHead.run(null, workspace, userId);
    },
    acceptedDestination,
    arrival: (workspace, userId) => publicDestination(acceptedDestination(workspace, userId)),
    removeMember: (workspace, userId) => {
      clearDirectReportManager.run(workspace, userId);
      removePrincipalAdminScopes.run(workspace, "user", userId);
      removePrincipalAdminRoleAssignments.run(workspace, "user", userId);
      removeMemberFromAllGroups.run(workspace, userId);
      removeMember.run(workspace, userId);
    },
    offboardMember: (workspace, userId, departedBy, departedAt, snapshot: MemberDepartureSnapshot) => {
      const changed = offboardMemberSql.run(
        departedAt,
        departedBy,
        snapshot.name,
        snapshot.email ?? null,
        snapshot.picture ?? null,
        snapshot.title ?? null,
        snapshot.departmentPath ?? null,
        workspace,
        userId,
      ).changes > 0;
      if (!changed) return false;
      clearDirectReportManager.run(workspace, userId);
      removePrincipalAdminScopes.run(workspace, "user", userId);
      removePrincipalAdminRoleAssignments.run(workspace, "user", userId);
      removeMemberFromAllGroups.run(workspace, userId);
      clearMemberDepartments.run(workspace, userId);
      clearMemberDepartmentHeadsSql.run(workspace, userId);
      setOrganizationHead.run(null, workspace, userId);
      clearMemberOrgRoleHoldersSql.run(workspace, userId);
      return true;
    },
    rehireMember: (workspace, userId, role: WorkspaceRole) => rehireMemberSql.run(role, workspace, userId).changes > 0,
    eraseDepartedMember: (workspace, userId, erasedAt) => {
      const changed = eraseDepartedMemberSql.run(erasedAt, workspace, userId).changes > 0;
      if (!changed) return false;
      clearMemberCustomAttrsSql.run(workspace, userId);
      return true;
    },
    formerMembers: (workspace, options) => {
      const limit = Math.max(1, Math.min(options?.limit ?? 50, 200));
      const offset = Math.max(0, options?.offset ?? 0);
      const q = options?.query?.trim().toLowerCase();
      if (q) {
        const escaped = q.replace(/[\\%_]/g, (ch) => `\\${ch}`);
        const pattern = `%${escaped}%`;
        const total = Number((formerMembersSearchCountSql.get(workspace, pattern) as { count: number }).count);
        const rows = formerMembersSearchPageSql.all(workspace, pattern, limit, offset) as MemberRow[];
        return { members: rows.map(memberSnapshotRow) as MemberSnapshotRecord[], total };
      }
      const total = Number((formerMembersCountSql.get(workspace) as { count: number }).count);
      const rows = formerMembersPageSql.all(workspace, limit, offset) as MemberRow[];
      return { members: rows.map(memberSnapshotRow) as MemberSnapshotRecord[], total };
    },
    memberSnapshots: (workspace, userIds) => {
      if (!userIds.length) return [];
      const rows = selectedMembers.all(workspace, JSON.stringify(userIds)) as MemberRow[];
      return rows.map(memberSnapshotRow) as MemberSnapshotRecord[];
    },
    setReading: (workspace, userId, reading) => setReading.run(reading ?? null, workspace, userId).changes > 0,
    owners: (workspace) => (owners.get(workspace) as { owners: number }).owners,
    invitations: (workspace) => (invitations.all(workspace) as InvitationRow[]).map(invitationRow),
    invitation: (id) => {
      const row = invitation.get(id) as InvitationRow | undefined;
      return row && invitationRow(row);
    },
    invitationsFor: (email, now) => (invitationsFor.all(email.toLowerCase(), now) as (InvitationRow & { workspace_name: string; invited_by_name: string })[])
      .map((row): InvitationFor => {
        const dest = destinationOf(row.destination);
        return { ...invitationRow(row), ...(dest ? { destination: dest } : {}), workspaceName: row.workspace_name, invitedByName: row.invited_by_name };
      }),
    putInvitation: (entry: Invitation, destination) => void putInvitation.run(entry.id, entry.workspace, entry.email.toLowerCase(), entry.role, entry.invitedBy, entry.createdAt, entry.expiresAt, encodeInvitationMeta(destination, entry.primaryDepartmentId)),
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
      const dest = destinationOf(row.destination);
      return { ...invitationRow(row), ...(dest ? { destination: dest } : {}), workspaceName: row.workspace_name, invitedByName: row.invited_by_name };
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
    groups: (workspace, groupIds) => {
      const rows = groupIds ? selectedGroups.all(workspace, JSON.stringify(groupIds)) : groups.all(workspace);
      return (rows as GroupRow[]).map(groupRow);
    },
    group: (workspace, id) => {
      const row = group.get(workspace, id) as GroupRow | undefined;
      return row && groupRow(row);
    },
    groupAvatars: (workspace, ids) => {
      const rows = groupAvatars.all(workspace, JSON.stringify(ids)) as { id: string; avatar_png: string }[];
      return new Map(rows.map(row => [row.id, row.avatar_png]));
    },
    setGroupAvatar: (workspace, id, png) => void setGroupAvatar.run(png, workspace, id),
    groupByEmail: (workspace, email) => {
      const row = groupByEmail.get(workspace, email.trim().toLowerCase()) as GroupRow | undefined;
      return row && groupRow(row);
    },
    putGroup: (entry: Omit<Group, "memberCount" | "membershipLocked" | "membershipLockSettings">) => void putGroup.run(
      entry.id, entry.workspace, entry.name, entry.email ?? null, entry.description ?? null, entry.createdAt,
      entry.kind ?? "standard", entry.departmentId ?? null, entry.includeDescendants === false ? 0 : 1, entry.policyOnly ? 1 : 0,
    ),
    removeGroup: (workspace, id) => {
      removePrincipalAdminScopes.run(workspace, "group", id);
      removePrincipalAdminRoleAssignments.run(workspace, "group", id);
      removeGroup.run(workspace, id);
    },
    groupMembers: (workspace, id) => (groupMembers.all(workspace, id) as { kind: GroupMember["kind"]; id: string; role: string | null; name: string; email: string | null }[])
      .map((row) => {
        const role = row.kind === "user" ? groupMemberRoleOf(row.role) : undefined;
        return { kind: row.kind, id: row.id, name: row.name, ...(row.email ? { email: row.email } : {}), ...(role ? { role } : {}) };
      }),
    addGroupMember: (workspace, id, kind, memberId, role?: GroupRole) => {
      if (role !== undefined && kind === "user") upsertGroupMemberRole.run(workspace, id, kind, memberId, role, Date.now());
      else addGroupMember.run(workspace, id, kind, memberId, "member", Date.now());
    },
    setGroupMemberRole: (workspace, id, userId, role: GroupRole) => setGroupMemberRole.run(role, workspace, id, userId).changes > 0,
    groupResponsibilities: (workspace, userId, groupId) =>
      (groupResponsibilities.all(workspace, userId, groupId ?? null) as GroupResponsibilityRow[]).map(row => ({ ...row, lastOwner: Boolean(row.lastOwner) })),
    groupMemberRole: (workspace, id, userId) => {
      const row = groupMemberRole.get(workspace, id, userId) as { role: string } | undefined;
      return row ? (row.role as GroupRole) : undefined;
    },
    removeGroupMember: (workspace, id, kind, memberId) => void removeGroupMember.run(workspace, id, kind, memberId),
    setGroupUserMembers: (workspace, id, userIds) => {
      pruneGroupMembers.run(workspace, id, JSON.stringify(userIds));
      for (const userId of userIds) addGroupMember.run(workspace, id, "user", userId, "member", Date.now());
    },
    groupsOf: (workspace, userId) => (groupsOf.all(workspace, userId) as { id: string }[]).map((row) => row.id),
    groupsHolding: (workspace, id) => (groupsHolding.all(workspace, id) as { id: string }[]).map((row) => row.id),
    groupPreferences: (workspace, group) => new Map((preferences.all(workspace, group) as { user_id: string; preferences: string }[])
      .map(row => [row.user_id, JSON.parse(row.preferences)])),
    putGroupPreference: (workspace, group, user, preference) => void updatePreference.run(workspace, group, user, JSON.stringify(preference)),
    groupJoinedAt: (workspace, group, user) => (joined.get(workspace, group, user) as { joined_at?: number } | undefined)?.joined_at ?? undefined,
    groupSettings: (workspace, groupId) => {
      const row = getGroupSettings.get(workspace, groupId) as GroupSettingsRow | undefined;
      return row && groupSettingsRow(row);
    },
    allGroupSettings: (workspace) => new Map((listGroupSettings.all(workspace) as GroupSettingsRow[]).map((row) => [row.group_id, groupSettingsRow(row)])),
    putGroupSettings: (entry: GroupSettings) => void putGroupSettings.run(
      entry.workspace, entry.groupId, entry.joinPolicy, entry.postPolicy, entry.archiveVisibility,
      entry.discoverable ? 1 : 0, entry.collaborativeInbox ? 1 : 0, entry.moderationPolicy, entry.distributionEnabled ? 1 : 0,
      entry.updatedAt, entry.updatedBy ?? null,
    ),
    groupTopics: (workspace, groupId) => (listGroupTopics.all(workspace, groupId) as GroupTopicRow[]).map(groupTopicRow),
    groupTopic: (workspace, groupId, topicId) => {
      const row = getGroupTopic.get(workspace, groupId, topicId) as GroupTopicRow | undefined;
      return row && groupTopicRow(row);
    },
    putGroupTopic: (entry) => void putGroupTopic.run(
      entry.id, entry.workspace, entry.groupId, entry.subject, entry.authorId, entry.moderationState,
      entry.moderatedBy ?? null, entry.moderatedAt ?? null, entry.rejectionReason ?? null,
      entry.status, entry.assigneeId ?? null, entry.resolutionNote ?? null,
      entry.createdAt, entry.updatedAt, entry.lastPostAt,
    ),
    groupPosts: (workspace, groupId, topicId) => (listGroupPosts.all(workspace, groupId, topicId) as GroupPostRow[]).map(groupPostRow),
    groupPost: (workspace, groupId, postId) => {
      const row = getGroupPost.get(workspace, groupId, postId) as GroupPostRow | undefined;
      return row && groupPostRow(row);
    },
    putGroupPost: (entry) => void putGroupPost.run(
      entry.id, entry.workspace, entry.groupId, entry.topicId, entry.authorId, entry.body, entry.source,
      entry.moderationState, entry.moderatedBy ?? null, entry.moderatedAt ?? null, entry.rejectionReason ?? null, entry.createdAt, entry.distribute === false ? 0 : 1,
    ),
    hasApprovedGroupPost: (workspace, groupId, userId) => Boolean(hasApprovedGroupPost.get(workspace, groupId, userId)),
    groupJoinRequests: (workspace, groupId, state?: GroupJoinRequestState) =>
      ((state ? listGroupJoinRequestsByState.all(workspace, groupId, state) : listGroupJoinRequests.all(workspace, groupId)) as GroupJoinRequestRow[]).map(groupJoinRequestRow),
    groupJoinRequest: (workspace, groupId, requestId) => {
      const row = getGroupJoinRequest.get(workspace, groupId, requestId) as GroupJoinRequestRow | undefined;
      return row && groupJoinRequestRow(row);
    },
    pendingGroupJoinRequestFor: (workspace, groupId, userId) => {
      const row = pendingJoinRequestFor.get(workspace, groupId, userId) as GroupJoinRequestRow | undefined;
      return row && groupJoinRequestRow(row);
    },
    putGroupJoinRequest: (entry) => void putGroupJoinRequest.run(
      entry.id, entry.workspace, entry.groupId, entry.userId, entry.message ?? null, entry.state,
      entry.reviewedBy ?? null, entry.reviewedAt ?? null, entry.createdAt,
    ),
    targetAudiences: (workspace) => (listTargetAudiences.all(workspace) as TargetAudienceRow[]).map(targetAudienceRow),
    targetAudience: (workspace, id) => {
      const row = getTargetAudience.get(workspace, id) as TargetAudienceRow | undefined;
      return row && targetAudienceRow(row);
    },
    putTargetAudience: (entry: TargetAudience) => void putTargetAudience.run(
      entry.id, entry.workspace, entry.name, entry.description ?? null,
      JSON.stringify(entry.groupIds), JSON.stringify(entry.departmentTargets),
      entry.entireOrganization ? 1 : 0, entry.isDefault ? 1 : 0, entry.createdBy, entry.createdAt, entry.updatedAt,
    ),
    removeTargetAudience: (workspace, id) => removeTargetAudience.run(workspace, id).changes > 0,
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
    organizationHeads: workspace => (organizationHeads.all(workspace) as { user_id: string }[]).map(row => row.user_id),
    setOrganizationHeads: (workspace, memberIds) => {
      clearOrganizationHeads.run(workspace);
      memberIds.forEach((id, index) => setOrganizationHead.run(index, workspace, id));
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
      "employeeType" in profile ? 1 : 0, profile.employeeType ?? null,
      workspace, userId,
    ).changes > 0,
    updateDirectoryProfile: (workspace, userId, profile) => updateDirectoryProfile.run(
      "phone" in profile ? 1 : 0, profile.phone ?? null,
      "location" in profile ? 1 : 0, profile.location ?? null,
      "hiddenFromDirectory" in profile ? 1 : 0, profile.hiddenFromDirectory ? 1 : 0,
      "customAttributes" in profile ? 1 : 0,
      profile.customAttributes && Object.keys(profile.customAttributes).length > 0 ? JSON.stringify(profile.customAttributes) : null,
      workspace, userId,
    ).changes > 0,
    directoryAttributes: (workspace) => (listDirectoryAttributes.all(workspace) as DirectoryAttributeRow[]).map(directoryAttributeRow),
    directoryAttribute: (workspace, attrKey) => {
      const row = getDirectoryAttribute.get(workspace, attrKey) as DirectoryAttributeRow | undefined;
      return row && directoryAttributeRow(row);
    },
    putDirectoryAttribute: (attribute) => void putDirectoryAttribute.run(
      attribute.id, attribute.workspaceId, attribute.key, attribute.label, attribute.valueType, attribute.visibility,
      attribute.selfEditable ? 1 : 0, attribute.createdAt, attribute.updatedAt,
    ),
    removeDirectoryAttribute: (workspace, attrKey) => removeDirectoryAttribute.run(workspace, attrKey).changes > 0,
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
    adminRoles: (workspace) => (listAdminRoles.all(workspace) as AdminRoleRow[]).map(adminRoleRow),
    adminRole: (workspace, id) => {
      const row = getAdminRole.get(workspace, id) as AdminRoleRow | undefined;
      return row && adminRoleRow(row);
    },
    createAdminRole: (role) => {
      insertAdminRole.run(
        role.id, role.workspaceId!, role.name, role.description, JSON.stringify(role.privileges),
        role.createdAt ?? Date.now(), role.createdBy ?? "", role.updatedAt ?? Date.now(), role.version,
      );
      return adminRoleRow(getAdminRole.get(role.workspaceId!, role.id) as AdminRoleRow);
    },
    updateAdminRole: (role, expectedVersion) => {
      const result = expectedVersion === undefined
        ? updateAdminRoleSql.run(role.name, role.description, JSON.stringify(role.privileges), role.updatedAt ?? Date.now(), role.version, role.workspaceId!, role.id)
        : updateAdminRoleVersioned.run(role.name, role.description, JSON.stringify(role.privileges), role.updatedAt ?? Date.now(), role.version, role.workspaceId!, role.id, expectedVersion);
      if (result.changes === 0) throw new WorkspaceError("conflict", "That admin role was changed by someone else. Read it again and retry.");
      return adminRoleRow(getAdminRole.get(role.workspaceId!, role.id) as AdminRoleRow);
    },
    deleteAdminRole: (workspace, id) => {
      const revokedAssignments = deleteAssignmentsByRole.run(workspace, id).changes;
      const deleted = deleteAdminRoleSql.run(workspace, id).changes > 0;
      return { deleted, revokedAssignments };
    },
    adminRoleAssignments: (workspace) => (listAdminRoleAssignments.all(workspace) as AdminRoleAssignmentRow[]).map(adminRoleAssignmentRow),
    adminRoleAssignment: (workspace, id) => {
      const row = getAdminRoleAssignment.get(workspace, id) as AdminRoleAssignmentRow | undefined;
      return row && adminRoleAssignmentRow(row);
    },
    saveAdminRoleAssignment: (entry, expectedVersion) => {
      if (expectedVersion !== undefined) {
        const result = updateAdminRoleAssignmentVersioned.run(
          entry.roleId, entry.principalKind, entry.principalId, entry.scopeKind, JSON.stringify(entry.scopes),
          entry.privilegesOverride ? JSON.stringify(entry.privilegesOverride) : null, entry.updatedAt, entry.version,
          entry.workspaceId, entry.id, expectedVersion,
        );
        if (result.changes === 0) throw new WorkspaceError("conflict", "That admin role assignment was changed by someone else. Read it again and retry.");
      } else {
        upsertAdminRoleAssignment.run(
          entry.id, entry.workspaceId, entry.roleId, entry.principalKind, entry.principalId, entry.scopeKind,
          JSON.stringify(entry.scopes), entry.privilegesOverride ? JSON.stringify(entry.privilegesOverride) : null,
          entry.createdAt, entry.createdBy, entry.updatedAt, entry.version,
        );
      }
      if (entry.privilegesOverride === undefined) {
        removeAdminScope.run(entry.workspaceId, entry.id);
      }
      return adminRoleAssignmentRow(getAdminRoleAssignment.get(entry.workspaceId, entry.id) as AdminRoleAssignmentRow);
    },
    deleteAdminRoleAssignment: (workspace, id) => {
      const removed = deleteAdminRoleAssignmentSql.run(workspace, id).changes > 0;
      removeAdminScope.run(workspace, id);
      return removed;
    },
    orgRoles: (workspace) => (listOrgRoles.all(workspace) as OrgRoleRow[]).map(orgRoleRow),
    orgRole: (workspace, id) => {
      const row = getOrgRole.get(workspace, id) as OrgRoleRow | undefined;
      return row && orgRoleRow(row);
    },
    orgRoleByName: (workspace, name) => {
      const row = getOrgRoleByName.get(workspace, name) as OrgRoleRow | undefined;
      return row && orgRoleRow(row);
    },
    createOrgRole: (role) => {
      insertOrgRole.run(
        role.id, role.workspaceId, role.name, role.description,
        role.approvalLimit ? role.approvalLimit.amount : null, role.approvalLimit ? role.approvalLimit.currency : null,
        JSON.stringify(role.attributes ?? {}), role.createdAt, role.createdBy, role.updatedAt, role.version,
      );
      return orgRoleRow(getOrgRole.get(role.workspaceId, role.id) as OrgRoleRow);
    },
    updateOrgRole: (role, expectedVersion) => {
      const result = expectedVersion === undefined
        ? updateOrgRoleSql.run(
            role.name, role.description, role.approvalLimit ? role.approvalLimit.amount : null,
            role.approvalLimit ? role.approvalLimit.currency : null, JSON.stringify(role.attributes ?? {}),
            role.updatedAt, role.version, role.workspaceId, role.id,
          )
        : updateOrgRoleVersioned.run(
            role.name, role.description, role.approvalLimit ? role.approvalLimit.amount : null,
            role.approvalLimit ? role.approvalLimit.currency : null, JSON.stringify(role.attributes ?? {}),
            role.updatedAt, role.version, role.workspaceId, role.id, expectedVersion,
          );
      if (result.changes === 0) throw new WorkspaceError("conflict", "That organization role was changed by someone else. Read it again and retry.");
      return orgRoleRow(getOrgRole.get(role.workspaceId, role.id) as OrgRoleRow);
    },
    deleteOrgRole: (workspace, id) => deleteOrgRoleSql.run(workspace, id).changes > 0,
    activeOrgRoleIds: (workspace, userId) =>
      (activeOrgRoleIds.all(workspace, userId) as { role_id: string }[]).map(row => row.role_id).sort(),
    orgRoleHolders: (workspace, filter) => {
      const rows = (listOrgRoleHolders.all(workspace) as OrgRoleHolderRow[]).map(orgRoleHolderRow);
      if (!filter) return rows;
      return rows.filter((entry) =>
        (filter.roleId === undefined || entry.roleId === filter.roleId)
        && (filter.departmentId === undefined || entry.departmentId === filter.departmentId)
        && (filter.userId === undefined || entry.userId === filter.userId),
      );
    },
    orgRoleHolder: (workspace, id) => {
      const row = getOrgRoleHolder.get(workspace, id) as OrgRoleHolderRow | undefined;
      return row && orgRoleHolderRow(row);
    },
    putOrgRoleHolder: (holder) => {
      const existing = (holder.departmentId === null
        ? findOrgRoleHolderRoot.get(holder.workspaceId, holder.roleId, holder.userId)
        : findOrgRoleHolderDept.get(holder.workspaceId, holder.roleId, holder.departmentId, holder.userId)) as { id: string } | undefined;
      const targetId = existing ? existing.id : holder.id;
      if (existing) {
        updateOrgRoleHolderScope.run(holder.scope, holder.updatedAt, holder.workspaceId, targetId);
      } else {
        insertOrgRoleHolder.run(
          holder.id, holder.workspaceId, holder.roleId, holder.departmentId, holder.userId,
          holder.scope, holder.createdAt, holder.createdBy, holder.updatedAt,
        );
      }
      return orgRoleHolderRow(getOrgRoleHolder.get(holder.workspaceId, targetId) as OrgRoleHolderRow);
    },
    removeOrgRoleHolder: (workspace, id) => deleteOrgRoleHolderSql.run(workspace, id).changes > 0,
    orgRoleConflicts: (workspace) => (listOrgRoleConflicts.all(workspace) as OrgRoleConflictRow[]).map(orgRoleConflictRow),
    orgRoleConflict: (workspace, id) => {
      const row = getOrgRoleConflict.get(workspace, id) as OrgRoleConflictRow | undefined;
      return row && orgRoleConflictRow(row);
    },
    putOrgRoleConflict: (conflict) => {
      const [roleAId, roleBId] = conflict.roleAId < conflict.roleBId ? [conflict.roleAId, conflict.roleBId] : [conflict.roleBId, conflict.roleAId];
      upsertOrgRoleConflict.run(conflict.id, conflict.workspaceId, roleAId, roleBId, conflict.reason, conflict.createdAt, conflict.createdBy);
      return orgRoleConflictRow(getOrgRoleConflictByPair.get(conflict.workspaceId, roleAId, roleBId) as OrgRoleConflictRow);
    },
    removeOrgRoleConflict: (workspace, id) => deleteOrgRoleConflictSql.run(workspace, id).changes > 0,
    allGroupMemberEdges: (workspace) => (allGroupMemberEdges.all(workspace) as { group_id: string; member_kind: "user" | "group"; member_id: string }[]).map((row) => ({
      groupId: row.group_id,
      memberKind: row.member_kind,
      memberId: row.member_id,
    })),
    dynamicGroupRules: (workspace) => (listDynamicGroupRules.all(workspace) as DynamicGroupRuleRow[]).map(dynamicGroupRuleRow),
    dynamicGroupRule: (workspace, groupId) => {
      const row = getDynamicGroupRule.get(workspace, groupId) as DynamicGroupRuleRow | undefined;
      return row && dynamicGroupRuleRow(row);
    },
    putDynamicGroupRule: (record) => {
      putDynamicGroupRule.run(
        record.workspaceId,
        record.groupId,
        JSON.stringify(record.rule),
        record.expression,
        record.lastEvaluatedAt ?? null,
        record.memberCount,
        record.updatedAt,
        record.updatedBy,
      );
      return dynamicGroupRuleRow(getDynamicGroupRule.get(record.workspaceId, record.groupId) as DynamicGroupRuleRow);
    },
    updateDynamicGroupEvaluation: (workspace, groupId, memberCount, lastEvaluatedAt) => {
      updateDynamicGroupEval.run(memberCount, lastEvaluatedAt, workspace, groupId);
    },
    memberCustomAttributes: (workspace, userId) => (
      (userId ? listUserMemberCustomAttrs.all(workspace, userId) : listAllMemberCustomAttrs.all(workspace)) as MemberCustomAttributeRow[]
    ).map(memberCustomAttributeRow),
    putMemberCustomAttribute: (entry) => {
      putMemberCustomAttr.run(
        entry.workspaceId,
        entry.userId,
        entry.key,
        JSON.stringify(entry.value),
        entry.updatedAt,
        entry.updatedBy,
      );
    },
    removeMemberCustomAttribute: (workspace, userId, key) => removeMemberCustomAttr.run(workspace, userId, key).changes > 0,
    starterPacks: (workspace) => (listStarterPacks.all(workspace) as StarterPackDbRow[]).map(starterPackRow),
    starterPack: (workspace, packId) => {
      const row = getStarterPack.get(workspace, packId) as StarterPackDbRow | undefined;
      return row && starterPackRow(row);
    },
    putStarterPack: (entry) => void putStarterPack.run(
      entry.workspace, entry.packId, entry.status,
      JSON.stringify(entry.components), JSON.stringify(entry.resources),
      entry.appliedBy, entry.appliedAt, entry.removedAt ?? null,
    ),
  }, { readJoins: ["member", "members", "memberPage", "activeRoles", "membershipsOf", "domains", "trustedDomains", "groupsOf", "group", "groupAvatars", "groupByEmail", "groupMemberRole", "groupResponsibilities", "groupPreferences", "groupJoinedAt", "groupSettings", "allGroupSettings", "targetAudiences", "targetAudience", "adminScopes", "adminRoles", "adminRole", "adminRoleAssignments", "adminRoleAssignment", "orgRoles", "orgRole", "orgRoleByName", "activeOrgRoleIds", "orgRoleHolders", "orgRoleHolder", "orgRoleConflicts", "orgRoleConflict", "departments", "department", "departmentHeads", "memberDepartments", "allMemberDepartments", "directoryAttributes", "directoryAttribute", "allGroupMemberEdges", "dynamicGroupRules", "dynamicGroupRule", "memberCustomAttributes", "starterPacks", "starterPack"] });
  return { ...store, withTransactionReads: (work) => withTransactionReads(database, work) };
}
