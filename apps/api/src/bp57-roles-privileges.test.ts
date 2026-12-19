import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { ORGANIZATION_ROLE_SUBJECT } from "@open-workspace/core/access";
import { adminPrivilegeIds, DEPARTMENT_ADMIN_ROLE_ID, prebuiltAdminRoleIds, SUPER_ADMIN_ROLE_ID, type AdminPrivilegeDefinition, type AdminRole, type AdminRoleAssignment } from "@open-workspace/core/admin-roles";
import { toolName } from "@open-workspace/core/capability";
import type { ExecutionContext } from "@open-workspace/core/context";
import type { Department } from "@open-workspace/core/departments";
import type { OrgRoleCsvImportResult, OrganizationRole, OrganizationRoleConflict, OrganizationRoleHolder, ResolvedRoleHolders } from "@open-workspace/core/org-roles";
import type { Group } from "@open-workspace/core/organization";
import { SCIM_CONTENT_TYPE, scimRoutes, scimSchemas } from "@open-workspace/core/scim";
import { removeTestDirectory } from "@open-workspace/database/testing/directory";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import {
  grantedAdminPrivilege, isUnrestrictedOrgAdmin, originalWorkspaceRole, stripAdminPrivilege, withAdminPrivilege,
} from "@open-workspace/server-core/admin-roles";
import { accountsServer, type Headers } from "./testing.ts";

/*
 * BP57 Steps A & B — Privilege catalog, 8 prebuilt & custom admin roles, scoped assignments,
 * privilege/scope ceilings, <=5s revocation & audit, functional organization roles with Workday-style
 * nearest-ancestor inheritance & DoA approval limits, Separation of Duties (SoD), CSV imports,
 * Drive `organization.role` sharing + noExternalSharing, BP52 published data node grants, and
 * adversarial privilege-escalation regressions (decision 0076; ROL-BP-001 to ROL-BP-007; ROL-BP-AT-01 to ROL-BP-AT-04),
 * tested on both SQLite and PostgreSQL over HTTP and MCP.
 */

const engines = ["sqlite", "postgres"] as const;

test("stripAdminPrivilege restores original context.role and tracks true underlying role", () => {
  const memberCtx: ExecutionContext = {
    workspace: "default",
    actor: { id: "u1", name: "u1", kind: "person" },
    role: "member",
    scopes: ["read", "write"],
    channel: "http",
    requestId: "req-1",
  };
  const elevated = withAdminPrivilege(memberCtx, {
    mode: "organization",
    privilegeId: "people.manage",
    roleId: "prebuilt:user_management",
    roleName: "User management",
  });
  assert.equal(elevated.role, "admin");
  assert.equal(originalWorkspaceRole(elevated), "member");
  assert.equal(isUnrestrictedOrgAdmin(elevated), false);
  assert.equal(grantedAdminPrivilege(elevated)?.mode, "organization");

  const stripped = stripAdminPrivilege(elevated);
  assert.equal(stripped.role, "member");
  assert.equal(originalWorkspaceRole(stripped), "member");
  assert.equal(grantedAdminPrivilege(stripped), undefined);

  // Undefined original role stays absent after stripAdminPrivilege (never leaks "admin").
  const noRoleCtx: ExecutionContext = {
    workspace: "default",
    actor: { id: "u2", name: "u2", kind: "person" },
    scopes: ["read", "write"],
    channel: "http",
    requestId: "req-2",
  };
  const elevatedNoRole = withAdminPrivilege(noRoleCtx, {
    mode: "organization",
    privilegeId: "audit.read",
    roleId: "prebuilt:audit_reader",
    roleName: "Audit reader",
  });
  assert.equal(elevatedNoRole.role, "admin");
  const strippedNoRole = stripAdminPrivilege(elevatedNoRole);
  assert.equal(strippedNoRole.role, undefined);
  assert.equal("role" in strippedNoRole, false);

  // Super admin grant counts as unrestricted; baseline owner/admin also counts as unrestricted.
  const superGranted = withAdminPrivilege(memberCtx, {
    mode: "organization",
    privilegeId: "*",
    roleId: SUPER_ADMIN_ROLE_ID,
    roleName: "Super administrator",
  });
  assert.equal(isUnrestrictedOrgAdmin(superGranted), true);
  assert.equal(isUnrestrictedOrgAdmin({ ...memberCtx, role: "owner" }), true);
  assert.equal(isUnrestrictedOrgAdmin({ ...memberCtx, role: "admin" }), true);
  // Delegated app without administer is never unrestricted even for an owner!
  assert.equal(isUnrestrictedOrgAdmin({
    ...memberCtx,
    role: "owner",
    delegation: { client: "app-1", name: "App", grant: "g-1" },
  }), false);
});

for (const engine of engines) test(`${engine}: BP57 privilege catalog, prebuilt/custom admin roles, scoped enforcement, org roles, inheritance, SoD, Drive & BP52 (ROL-BP-AT-01 to ROL-BP-AT-04)`, { timeout: 180_000 }, async (t) => {
  const pg = engine === "postgres" ? await startTestPostgres() : undefined;
  if (pg) t.after(() => pg.stop());

  // External SQLite source database for verifying BP52 data node grants to `organization.role`.
  const extDir = mkdtempSync(join(tmpdir(), "bp57-ext-db-"));
  t.after(() => removeTestDirectory(extDir));
  const extDbPath = join(extDir, "finance.sqlite");
  {
    const extDb = new DatabaseSync(extDbPath);
    extDb.exec(`
      CREATE TABLE budgets (id INTEGER PRIMARY KEY, region TEXT NOT NULL, amount INTEGER NOT NULL);
      INSERT INTO budgets (region, amount) VALUES ('East', 50000), ('West', 35000);
    `);
    extDb.close();
  }

  const server = await accountsServer(t, {
    WORKSPACE_MODULES: "organization,admin,authorization,files,drive,chat,automation,models,copilot",
    WORKSPACE_DATABASE: engine,
    WORKSPACE_TESTING: "1",
    WORKSPACE_DATA_SYNC_SQLITE_DIRS: extDir,
    ...(pg ? { WORKSPACE_DATABASE_URL: await pg.database() } : {}),
  });
  const { capability, mcp, person } = server;

  const ok = async <T>(id: string, input: object, who: Headers) => {
    const answer = await capability(id, input, who);
    assert.equal(answer.status, 200, `${id}: ${answer.status} ${JSON.stringify(answer.body)}`);
    return answer.body as T;
  };
  const callTool = async (who: Headers, id: string, args: object) =>
    (await mcp("tools/call", { name: toolName(id), arguments: args }, who)).body.result as { isError?: boolean; content: { text: string }[] };

  const owner = await person("ada", "owner");
  const orgAdmin = await person("alan", "admin");
  const salesOps = await person("grace", "member");
  const securityAdmin = await person("sec", "member");
  const alice = await person("alice", "member");
  const bob = await person("bob", "member");
  const carol = await person("carol", "member");
  const dave = await person("dave", "member");
  const guest = await person("guest1", "guest");

  // Enable MCP administration for testing MCP admin paths too.
  await ok("admin.setting.change", { key: "workspace.mcpAdministration", value: true, expectedVersion: 0 }, owner);

  // Build department tree:
  //   /Sales -> /Sales/East -> /Sales/East/SMB
  //          -> /Sales/West -> /Sales/West/Field
  //   /Engineering
  const sales = await ok<Department>("organization.department.create", { name: "Sales", code: "SLS" }, owner);
  const east = await ok<Department>("organization.department.create", { name: "East", parentId: sales.id }, owner);
  const smb = await ok<Department>("organization.department.create", { name: "SMB", parentId: east.id }, owner);
  const west = await ok<Department>("organization.department.create", { name: "West", parentId: sales.id }, owner);
  const field = await ok<Department>("organization.department.create", { name: "Field", parentId: west.id }, owner);
  const engineering = await ok<Department>("organization.department.create", { name: "Engineering", code: "ENG" }, owner);

  // Place members in departments so audit filtering & userId resolution can be tested accurately.
  await ok("organization.member.departments.set", { userId: "alice", primaryDepartmentId: smb.id }, owner);
  await ok("organization.member.departments.set", { userId: "bob", primaryDepartmentId: field.id }, owner);
  await ok("organization.member.departments.set", { userId: "carol", primaryDepartmentId: engineering.id }, owner);
  await ok("organization.member.departments.set", { userId: "dave", primaryDepartmentId: east.id }, owner);

  // ============================================================================
  // ROL-BP-AT-02: Privilege catalog, 8 read-only prebuilt roles, backward-compat
  //               admin -> Super administrator, owner holds all privileges
  // ============================================================================
  const catalog = await ok<{ privileges: AdminPrivilegeDefinition[] }>("admin.privileges.list", {}, owner);
  assert.ok(catalog.privileges.length >= 25, "Expected declared privileges across workspace modules");
  assert.ok(catalog.privileges.some((p) => p.id === "chat.policy.manage" && p.departmentScopable));
  assert.ok(catalog.privileges.some((p) => p.id === "audit.read" && p.departmentScopable));
  assert.ok(catalog.privileges.some((p) => p.id === "drive.sharing.manage"));
  assert.ok(catalog.privileges.some((p) => p.id === "organization.roles.manage"));
  assert.ok(catalog.privileges.some((p) => p.id === "people.manage" && p.departmentScopable));
  // The Admin pages name privileges by these ids: one no module declares would leave its page closed to every role.
  const declared = new Set(catalog.privileges.map((p) => p.id));
  // admin.services.manage is named by Flows alone, beside automation.flows.manage, and no page relies on it.
  assert.deepEqual(Object.values(adminPrivilegeIds).filter((id) => !declared.has(id)), [adminPrivilegeIds.adminServicesManage]);

  const rolesList = await ok<{ roles: AdminRole[] }>("admin.role.list", {}, owner);
  const prebuiltIds = rolesList.roles.filter((r) => r.prebuilt).map((r) => r.id);
  for (const expectedId of prebuiltAdminRoleIds) {
    assert.ok(prebuiltIds.includes(expectedId), `Missing prebuilt admin role ${expectedId}`);
  }
  assert.equal(prebuiltIds.length, 8, "Must expose exactly 8 prebuilt admin roles");

  // Prebuilt roles cannot be updated or deleted.
  assert.equal(
    (await capability("admin.role.update", { id: "prebuilt:audit_reader", name: "Hacked", expectedVersion: 1 }, owner)).status,
    403,
  );
  assert.equal(
    (await capability("admin.role.delete", { id: "prebuilt:security" }, owner)).status,
    403,
  );

  // Existing `admin` retains full Super administrator powers (can create roles, change settings, read audit).
  const adminTestRole = await ok<AdminRole>("admin.role.create", {
    name: "Temp Admin Role",
    description: "Created by legacy org admin",
    privileges: ["audit.read"],
  }, orgAdmin);
  await ok("admin.role.delete", { id: adminTestRole.id }, orgAdmin);

  // Legacy BP51 `organization.adminscope.assign` syncs cleanly into BP57 assignments and revokes cleanly.
  const legacyScope = await ok<{ id: string }>("organization.adminscope.assign", {
    principalKind: "user",
    principalId: "dave",
    scopes: [{ departmentId: east.id, includeDescendants: true }],
    privileges: ["people.manage"],
  }, owner);
  const syncedList = await ok<{ assignments: AdminRoleAssignment[] }>("admin.role.assignment.list", { principalId: "dave" }, owner);
  assert.ok(syncedList.assignments.some((a) => a.id === legacyScope.id && a.roleId === DEPARTMENT_ADMIN_ROLE_ID));
  await ok("organization.adminscope.revoke", { id: legacyScope.id }, owner);

  // ============================================================================
  // ROL-BP-AT-01: Custom role (`chat.policy.manage` + `audit.read`) scoped to
  //               Sales & below allows Sales/sub-Sales Chat settings + Sales audit,
  //               refuses Drive settings, org-wide settings, and Engineering!
  // ============================================================================
  const salesChatOps = await ok<AdminRole>("admin.role.create", {
    name: "Sales Chat Ops",
    description: "Manages Chat policies and reads audit logs for Sales.",
    privileges: ["chat.policy.manage", "audit.read"],
  }, owner);
  assert.equal(salesChatOps.prebuilt, false);
  assert.equal(salesChatOps.departmentScopable, true);

  // Verify MCP can also inspect roles & privileges when mcpAdministration is enabled.
  const mcpRolesRes = await callTool(owner, "admin.role.list", {});
  assert.ok(!mcpRolesRes.isError, `MCP admin.role.list failed: ${JSON.stringify(mcpRolesRes)}`);
  assert.ok(mcpRolesRes.content[0].text.includes("Sales Chat Ops"));

  // Assign `Sales Chat Ops` to `grace` scoped to Sales & below.
  const salesAssignment = await ok<AdminRoleAssignment>("admin.role.assignment.assign", {
    roleId: salesChatOps.id,
    principalKind: "user",
    principalId: "grace",
    scopeKind: "department",
    scopes: [{ departmentId: sales.id, includeDescendants: true }],
  }, owner);
  assert.equal(salesAssignment.scopeKind, "department");

  // Generate an audited action by alice (in Sales/East/SMB) and carol (in Engineering) via folder creation.
  await ok("drive.folder.create", { name: "Sales Q4" }, alice);
  await ok("drive.folder.create", { name: "Eng Spec" }, carol);

  // 1) Grace CAN change Chat settings on Sales and on descendant East via BOTH admin.setting.change & chat.policy.update.
  await ok("admin.setting.change", {
    departmentId: sales.id,
    key: "chat.historyDefault",
    value: "off",
    expectedVersion: 0,
  }, salesOps);
  const eastPolicy = await ok<{ historyDefault: string }>("chat.policy.update", {
    departmentId: east.id,
    historyDefault: "on",
  }, salesOps);
  assert.equal(eastPolicy.historyDefault, "on");

  // 2) Grace CAN read and export Sales audit (sees alice's Sales events, NEVER carol's Engineering events!).
  const salesAudit = await ok<{ actor: { id: string } }[]>("admin.audit.list", {
    departmentId: sales.id,
    limit: 100,
  }, salesOps);
  assert.ok(salesAudit.length > 0, "Expected Sales audit records");
  assert.ok(salesAudit.every((r) => r.actor.id !== "carol"), "Sales audit must not expose Engineering member carol");
  const salesExport = await ok<{ mediaType: string; content: string; count: number }>("admin.audit.export", {
    departmentId: sales.id,
    format: "json",
  }, salesOps);
  assert.equal(salesExport.mediaType, "application/json");
  assert.ok(salesExport.count > 0);

  // 3) Grace is REFUSED on:
  //    - Engineering Chat setting (outside Sales scope)
  assert.equal(
    (await capability("admin.setting.change", { departmentId: engineering.id, key: "chat.historyDefault", value: "off", expectedVersion: 0 }, salesOps)).status,
    403,
  );
  assert.equal(
    (await capability("chat.policy.update", { departmentId: engineering.id, historyDefault: "off" }, salesOps)).status,
    403,
  );
  //    - Engineering audit (outside Sales scope)
  assert.equal(
    (await capability("admin.audit.list", { departmentId: engineering.id }, salesOps)).status,
    403,
  );
  //    - Org-wide Chat setting (department-scoped admin cannot change org-wide settings)
  assert.equal(
    (await capability("admin.setting.change", { key: "chat.historyDefault", value: "off", expectedVersion: 0 }, salesOps)).status,
    403,
  );
  //    - Drive settings on Sales (does NOT hold drive/settings privilege!)
  assert.equal(
    (await capability("admin.setting.change", { departmentId: sales.id, key: "organization.directoryVisibility", value: "own_and_descendants", expectedVersion: 0 }, salesOps)).status,
    403,
  );
  assert.equal(
    (await capability("admin.setting.change", { key: "authorization.shareWithMembers", value: false, expectedVersion: 0 }, salesOps)).status,
    403,
  );
  //    - Drive admin capabilities
  assert.equal(
    (await capability("drive.label.definition.create", { name: "Secret", description: "Nope" }, salesOps)).status,
    403,
  );

  // Group-based admin role assignment works too!
  const chatOpsGroup = await ok<Group>("organization.group.save", { name: "East Chat Ops Group" }, owner);
  await ok("organization.group.add", { id: chatOpsGroup.id, kind: "user", member: "dave" }, owner);
  const groupAssign = await ok<AdminRoleAssignment>("admin.role.assignment.assign", {
    roleId: salesChatOps.id,
    principalKind: "group",
    principalId: chatOpsGroup.id,
    scopeKind: "department",
    scopes: [{ departmentId: east.id, includeDescendants: true }],
  }, owner);
  await ok("chat.policy.update", { departmentId: smb.id, historyDefault: "off" }, dave);
  assert.equal((await capability("chat.policy.update", { departmentId: west.id, historyDefault: "off" }, dave)).status, 403);
  await ok("admin.role.assignment.revoke", { id: groupAssign.id }, owner);
  // Immediate revocation takes effect right away (<= 5s):
  assert.equal((await capability("chat.policy.update", { departmentId: smb.id, historyDefault: "on" }, dave)).status, 403);

  // ============================================================================
  // ROL-BP-AT-03: Privilege & scope ceiling (nobody grants what they don't hold),
  //               immediate revocation (<= 5s), and full audit trail
  // ============================================================================
  // Assign prebuilt `Security` role (which has `admin.roles.manage` + security privs, NOT `chat.policy.manage`) to `sec`.
  const secAssign = await ok<AdminRoleAssignment>("admin.role.assignment.assign", {
    roleId: "prebuilt:security",
    principalKind: "user",
    principalId: "sec",
    scopeKind: "organization",
  }, owner);

  // `sec` CANNOT author a custom role containing `chat.policy.manage` (which `sec` does not hold!).
  assert.equal(
    (await capability("admin.role.create", {
      name: "Escalation Attempt",
      privileges: ["chat.policy.manage"],
    }, securityAdmin)).status,
    403,
  );
  // `sec` CANNOT assign `Sales Chat Ops` (which includes `chat.policy.manage`) or `Super administrator` (`*`).
  assert.equal(
    (await capability("admin.role.assignment.assign", {
      roleId: salesChatOps.id,
      principalKind: "user",
      principalId: "bob",
      scopeKind: "department",
      scopes: [{ departmentId: sales.id, includeDescendants: true }],
    }, securityAdmin)).status,
    403,
  );
  assert.equal(
    (await capability("admin.role.assignment.assign", {
      roleId: SUPER_ADMIN_ROLE_ID,
      principalKind: "user",
      principalId: "bob",
      scopeKind: "organization",
    }, securityAdmin)).status,
    403,
  );
  // `sec` CAN author & assign a subset of privileges `sec` DOES hold (e.g. `audit.read`).
  const secCustom = await ok<AdminRole>("admin.role.create", {
    name: "Security Auditor",
    privileges: ["audit.read"],
  }, securityAdmin);
  await ok("admin.role.update", {
    id: secCustom.id,
    description: "Read-only audit review",
    expectedVersion: secCustom.version,
  }, securityAdmin);
  await ok("admin.role.delete", { id: secCustom.id }, securityAdmin);

  // Revoke `grace`'s Sales Chat Ops assignment -> takes effect immediately (within <= 5s)!
  await ok("admin.role.assignment.revoke", { id: salesAssignment.id }, owner);
  assert.equal(
    (await capability("chat.policy.update", { departmentId: east.id, historyDefault: "off" }, salesOps)).status,
    403,
  );
  assert.equal(
    (await capability("admin.audit.list", { departmentId: sales.id }, salesOps)).status,
    403,
  );
  await ok("admin.role.assignment.revoke", { id: secAssign.id }, owner);
  await ok("admin.role.delete", { id: salesChatOps.id }, owner);

  // Verify EVERY create/update/delete/assign/revoke wrote an audit record!
  const roleAudit = await ok<{ capability: string }[]>("admin.audit.list", { kind: "admin.role.", limit: 100 }, owner);
  const auditedCaps = new Set(roleAudit.map((r) => r.capability));
  for (const expectedCap of [
    "admin.role.create",
    "admin.role.update",
    "admin.role.delete",
    "admin.role.assignment.assign",
    "admin.role.assignment.revoke",
  ]) {
    assert.ok(auditedCaps.has(expectedCap), `Expected audit record for ${expectedCap}, saw: ${[...auditedCaps].join(", ")}`);
  }

  // ============================================================================
  // ROL-BP-AT-04: Organization roles, DoA approval limits, Workday-style
  //               nearest-ancestor inheritance, department_only, root default,
  //               and multiple holders
  // ============================================================================
  const financeRole = await ok<OrganizationRole>("organization.role.create", {
    name: "Finance partner",
    description: "Reviews departmental budgets and financial approvals.",
    approvalLimit: { amount: 50_000, currency: "USD" },
  }, owner);
  assert.equal(financeRole.approvalLimit?.amount, 50_000);
  assert.equal(financeRole.approvalLimit?.currency, "USD");

  const budgetOwnerRole = await ok<OrganizationRole>("organization.role.create", {
    name: "Budget owner",
    description: "Owns departmental cost center budgets.",
    approvalLimit: { amount: 100_000, currency: "USD" },
  }, owner);

  // Guests cannot list or resolve organization roles.
  assert.equal((await capability("organization.role.list", {}, guest)).status, 403);
  assert.equal((await capability("organization.role.resolve", { roleId: financeRole.id }, guest)).status, 403);

  // Assign holders for Finance partner:
  //   - Root default (/): carol
  //   - /Sales/East (department_and_below): alice AND dave (multiple holders!)
  //   - /Sales/West (department_only): bob (does NOT cascade to /Sales/West/Field!)
  const rootHolder = await ok<OrganizationRoleHolder>("organization.role.holder.assign", {
    roleId: financeRole.id,
    userId: "carol",
    departmentId: null,
  }, owner);
  const eastHolderAlice = await ok<OrganizationRoleHolder>("organization.role.holder.assign", {
    roleId: financeRole.id,
    userId: "alice",
    departmentId: east.id,
    scope: "department_and_below",
  }, owner);
  const eastHolderDave = await ok<OrganizationRoleHolder>("organization.role.holder.assign", {
    roleId: financeRole.id,
    userId: "dave",
    departmentId: east.id,
    scope: "department_and_below",
  }, owner);
  await ok<OrganizationRoleHolder>("organization.role.holder.assign", {
    roleId: financeRole.id,
    userId: "bob",
    departmentId: west.id,
    scope: "department_only",
  }, owner);

  // 1) Resolve /Sales/East/SMB -> inherits [alice, dave] from /Sales/East + $50,000 USD limit!
  const resSmb = await ok<ResolvedRoleHolders>("organization.role.resolve", {
    roleId: financeRole.id,
    departmentId: smb.id,
  }, alice);
  assert.equal(resSmb.source, "inherited");
  assert.equal(resSmb.matchedDepartmentId, east.id);
  assert.equal(resSmb.matchedDepartmentPath, "/Sales/East");
  assert.deepEqual(resSmb.approvalLimit, { amount: 50_000, currency: "USD" });
  assert.deepEqual(resSmb.holders.map((h) => h.userId).sort(), ["alice", "dave"]);

  // 2) Resolve via MCP using `userId: "alice"` (whose primary dept is /Sales/East/SMB)!
  const mcpResolve = await callTool(alice, "organization.role.resolve", {
    roleId: financeRole.id,
    userId: "alice",
  });
  assert.ok(!mcpResolve.isError, `MCP organization.role.resolve failed: ${JSON.stringify(mcpResolve)}`);
  const mcpResolved = JSON.parse(mcpResolve.content[0].text) as ResolvedRoleHolders;
  assert.equal(mcpResolved.source, "inherited");
  assert.deepEqual(mcpResolved.holders.map((h) => h.userId).sort(), ["alice", "dave"]);

  // 3) Resolve /Sales/West directly -> direct [bob]
  const resWest = await ok<ResolvedRoleHolders>("organization.role.resolve", {
    roleId: financeRole.id,
    departmentId: west.id,
  }, alice);
  assert.equal(resWest.source, "direct");
  assert.deepEqual(resWest.holders.map((h) => h.userId), ["bob"]);

  // 4) Resolve /Sales/West/Field -> bob is `department_only`, so it skips West and falls back to root default [carol]!
  const resField = await ok<ResolvedRoleHolders>("organization.role.resolve", {
    roleId: financeRole.id,
    departmentId: field.id,
  }, alice);
  assert.equal(resField.source, "root_default");
  assert.equal(resField.matchedDepartmentId, null);
  assert.deepEqual(resField.holders.map((h) => h.userId), ["carol"]);

  // 5) Resolve /Engineering (unrelated department) -> falls back to root default [carol]!
  const resEng = await ok<ResolvedRoleHolders>("organization.role.resolve", {
    roleId: financeRole.id,
    departmentId: engineering.id,
  }, alice);
  assert.equal(resEng.source, "root_default");
  assert.deepEqual(resEng.holders.map((h) => h.userId), ["carol"]);

  // ============================================================================
  // Separation of Duties (SoD) — direct, inherited, root, shadow-holder,
  // department.move, and CSV (ROL-BP-006; ROL-BP-AT-04)
  // ============================================================================
  const sodRule = await ok<OrganizationRoleConflict>("organization.role.conflict.add", {
    roleAId: financeRole.id,
    roleBId: budgetOwnerRole.id,
    reason: "Dual-control financial approval",
  }, owner);
  assert.equal(sodRule.reason, "Dual-control financial approval");

  // 1) Direct overlap in same department (/Sales/East): alice already holds Finance partner -> REFUSED (409)!
  assert.equal(
    (await capability("organization.role.holder.assign", {
      roleId: budgetOwnerRole.id,
      userId: "alice",
      departmentId: east.id,
    }, owner)).status,
    409,
  );
  // 2) Inherited overlap in descendant (/Sales/East/SMB): alice inherits Finance partner from /Sales/East -> REFUSED (409)!
  assert.equal(
    (await capability("organization.role.holder.assign", {
      roleId: budgetOwnerRole.id,
      userId: "alice",
      departmentId: smb.id,
    }, owner)).status,
    409,
  );
  // 3) Root overlap: carol holds Finance partner at root (effective in Engineering & root) -> Budget owner in Engineering REFUSED (409)!
  assert.equal(
    (await capability("organization.role.holder.assign", {
      roleId: budgetOwnerRole.id,
      userId: "carol",
      departmentId: engineering.id,
    }, owner)).status,
    409,
  );
  // 4) Disjoint department ALLOWED: alice holds Finance partner in /Sales/East, CAN hold Budget owner in /Engineering!
  const aliceEngBudget = await ok<OrganizationRoleHolder>("organization.role.holder.assign", {
    roleId: budgetOwnerRole.id,
    userId: "alice",
    departmentId: engineering.id,
    scope: "department_only",
  }, owner);
  assert.equal(aliceEngBudget.departmentId, engineering.id);

  // 5) CSV import dry-run and apply enforce SoD (rejecting alice in /Sales/East/SMB, accepting grace in /Sales/West)!
  const orgRoleCsv = [
    "role,email,department_path,scope",
    "Budget owner,alice@example.com,/Sales/East/SMB,department_only",
    "Budget owner,grace@example.com,/Sales/West,department_and_below",
  ].join("\n");
  const csvPreview = await ok<OrgRoleCsvImportResult>("organization.role.import.csv", {
    csv: orgRoleCsv,
    dryRun: true,
  }, owner);
  assert.equal(csvPreview.dryRun, true);
  assert.equal(csvPreview.errors, 1);
  assert.equal(csvPreview.assigned, 1);
  assert.match(csvPreview.rows[0].error ?? "", /Separation of duties/i);

  const csvApplied = await ok<OrgRoleCsvImportResult>("organization.role.import.csv", {
    csv: orgRoleCsv,
    dryRun: false,
  }, owner);
  assert.equal(csvApplied.errors, 1);
  assert.equal(csvApplied.assigned, 1);
  const resWestBudget = await ok<ResolvedRoleHolders>("organization.role.resolve", {
    roleId: budgetOwnerRole.id,
    departmentId: field.id,
  }, owner);
  assert.deepEqual(resWestBudget.holders.map((h) => h.userId), ["grace"]);

  // 6) Member CSV import (`organization.member.import.csv`) with `organization_roles` column also enforces SoD & assigns roles!
  const memberCsv = [
    "email,name,department,organization_roles",
    "alice@example.com,alice,/Sales/East/SMB,Budget owner",
    "nina@example.com,Nina New,/Sales/West,Budget owner@/Sales/West:only",
  ].join("\n");
  const memberCsvDry = await ok<{ dryRun: boolean; errors: number; created: number; rows: { email: string; action: string; error?: string }[] }>(
    "organization.member.import.csv",
    { csv: memberCsv, dryRun: true },
    owner,
  );
  assert.equal(memberCsvDry.errors, 1);
  assert.match(memberCsvDry.rows.find((r) => r.email === "alice@example.com")?.error ?? "", /Separation of duties/i);
  assert.equal(memberCsvDry.rows.find((r) => r.email === "nina@example.com")?.action, "create");

  const memberCsvApplied = await ok<{ errors: number; created: number }>(
    "organization.member.import.csv",
    { csv: memberCsv, dryRun: false },
    owner,
  );
  assert.equal(memberCsvApplied.errors, 1);
  assert.equal(memberCsvApplied.created, 1);
  const resWestBudgetAfterMemberCsv = await ok<ResolvedRoleHolders>("organization.role.resolve", {
    roleId: budgetOwnerRole.id,
    departmentId: west.id,
  }, owner);
  assert.ok(resWestBudgetAfterMemberCsv.holders.some((h) => h.email === "nina@example.com"));

  // ============================================================================
  // Drive sharing (`organization.role` subject + admin grant/revoke + dynamic
  // holder updates + `via: "role"` + `noExternalSharing`) & BP52 Data Node (ROL-BP-007)
  // ============================================================================
  // Create a Drive folder with a `noExternalSharing` sensitivity label + child folder.
  const confidentialLabel = await ok<{ id: string }>("drive.label.definition.create", {
    name: "Finance Confidential",
    description: "Internal finance only",
    rules: { noExternalSharing: true },
  }, owner);
  const financeFolder = await ok<{ id: string }>("drive.folder.create", { name: "Finance Vault" }, owner);
  await ok("drive.file.label.set", { id: financeFolder.id, labelId: confidentialLabel.id }, owner);
  const financeChild = await ok<{ id: string }>("drive.folder.create", { name: "Q4 Ledger", folder: financeFolder.id }, owner);

  // Share the folder with `organization.role` (`Finance partner`) — allowed even under `noExternalSharing`!
  await ok("drive.access.grant", {
    id: financeFolder.id,
    subject: { kind: ORGANIZATION_ROLE_SUBJECT, id: financeRole.id },
    role: "editor",
  }, owner);

  // `authorization.grant.list` reports the `organization.role` grant.
  const roleGrants = await ok<{ grants: { type: string; id: string; role: string }[] }>("authorization.grant.list", {
    subject: { kind: ORGANIZATION_ROLE_SUBJECT, id: financeRole.id },
  }, owner);
  assert.ok(roleGrants.grants.some((g) => g.type === "drive.file" && g.id === financeFolder.id && g.role === "editor"));

  // Current holders (alice, dave, bob, carol) CAN access the folder & child; non-holder `grace` CANNOT!
  const aliceExplain = await ok<{ role: string | null; sources: { via: string; subject?: { kind: string; id?: string } }[] }>(
    "drive.access.explain",
    { id: financeFolder.id },
    alice,
  );
  assert.equal(aliceExplain.role, "editor");
  assert.ok(aliceExplain.sources.some((s) => s.via === "role" && s.subject?.kind === ORGANIZATION_ROLE_SUBJECT && s.subject?.id === financeRole.id));
  await ok("drive.file.read", { id: financeChild.id }, alice);
  assert.equal((await capability("drive.file.read", { id: financeChild.id }, salesOps)).status, 404);

  // Dynamic membership update: remove `dave` from Finance partner -> loses Drive access IMMEDIATELY!
  await ok("organization.role.holder.remove", { id: eastHolderDave.id }, owner);
  assert.equal((await capability("drive.file.read", { id: financeChild.id }, dave)).status, 404);

  // Re-add `dave` to Finance partner -> regains Drive access IMMEDIATELY!
  await ok("organization.role.holder.assign", {
    roleId: financeRole.id,
    userId: "dave",
    departmentId: east.id,
    scope: "department_and_below",
  }, owner);
  await ok("drive.file.read", { id: financeChild.id }, dave);

  // BP52 Data Node granted to `organization.role` (`Finance partner`)!
  const conn = await ok<{ id: string }>("automation.dataconnection.admin.create", {
    layer: "organization",
    name: "Finance SQLite",
    kind: "sqlite",
    address: extDbPath,
    config: { sqlitePath: extDbPath },
    accessMode: "read_only",
  }, owner);
  const node = await ok<{ id: string }>("automation.datanode.create", {
    connectionId: conn.id,
    name: "Department Budgets",
    description: "Reads departmental budgets",
    kind: "database_query",
    accessMode: "read",
    spec: { queryTemplate: "SELECT region, amount FROM budgets ORDER BY id ASC" },
    allowedTables: ["budgets"],
  }, owner);

  const nodeGrant = await ok<{ id: string; subjectKind: string; subjectName?: string }>("automation.datanode.grant.create", {
    nodeId: node.id,
    subjectKind: ORGANIZATION_ROLE_SUBJECT,
    subjectId: financeRole.id,
  }, owner);
  assert.equal(nodeGrant.subjectKind, ORGANIZATION_ROLE_SUBJECT);
  assert.equal(nodeGrant.subjectName, "Finance partner");

  const listedGrants = await ok<{ grants: { subjectKind: string; subjectName?: string }[] }>("automation.datanode.grant.list", {
    nodeId: node.id,
  }, owner);
  assert.ok(listedGrants.grants.some((g) => g.subjectKind === ORGANIZATION_ROLE_SUBJECT && g.subjectName === "Finance partner"));

  // Current holder `alice` CAN run `automation.datanode.read`; non-holder `grace` CANNOT!
  const aliceRows = await ok<{ rowCount: number; sampleRows: { region: string; amount: number }[] }>("automation.datanode.read", {
    nodeId: node.id,
  }, alice);
  assert.equal(aliceRows.rowCount, 2);
  assert.equal(aliceRows.sampleRows.length, 2);
  assert.equal((await capability("automation.datanode.read", { nodeId: node.id }, salesOps)).status, 403);

  // Remove `alice` from Finance partner -> immediately loses BP52 data node access too!
  await ok("organization.role.holder.remove", { id: eastHolderAlice.id }, owner);
  assert.equal((await capability("automation.datanode.read", { nodeId: node.id }, alice)).status, 403);

  // Clean up remaining root holder check.
  await ok("organization.role.holder.remove", { id: rootHolder.id }, owner);

  // ============================================================================
  // Adversarial Security & Edge-Case Regression Suite (Findings #1-#14)
  // ============================================================================

  // Finding #14: drive.admin.access.grant & drive.admin.access.revoke accept `organization.role`!
  const adminGrantFolder = await ok<{ id: string }>("drive.folder.create", { name: "Admin Role Shared Folder" }, alice);
  const adminGranted = await ok<{ grants: { subject: { kind: string; id?: string }; role: string }[] }>("drive.admin.access.grant", {
    id: adminGrantFolder.id,
    subject: { kind: ORGANIZATION_ROLE_SUBJECT, id: financeRole.id },
    role: "viewer",
  }, owner);
  assert.ok(adminGranted.grants.some((g) => g.subject.kind === ORGANIZATION_ROLE_SUBJECT && g.subject.id === financeRole.id && g.role === "viewer"));
  const adminRevoked = await ok<{ grants: { subject: { kind: string; id?: string } }[] }>("drive.admin.access.revoke", {
    id: adminGrantFolder.id,
    subject: { kind: ORGANIZATION_ROLE_SUBJECT, id: financeRole.id },
  }, owner);
  assert.ok(!adminRevoked.grants.some((g) => g.subject.kind === ORGANIZATION_ROLE_SUBJECT && g.subject.id === financeRole.id));

  // Finding #1: Delegated OAuth apps without `administer` scope CANNOT bypass admin authorization!
  const secRoleMgrAssign = await ok<AdminRoleAssignment>("admin.role.assignment.assign", {
    roleId: "prebuilt:security",
    principalKind: "user",
    principalId: "sec",
    scopeKind: "organization",
  }, owner);
  const orgRoleMgrRole = await ok<AdminRole>("admin.role.create", {
    name: "Org Role Manager",
    privileges: ["organization.roles.manage", "chat.policy.manage"],
  }, owner);
  const secOrgRoleAssign = await ok<AdminRoleAssignment>("admin.role.assignment.assign", {
    roleId: orgRoleMgrRole.id,
    principalKind: "user",
    principalId: "sec",
    scopeKind: "organization",
  }, owner);
  const secNoAdminApp = await server.app("Sec Regular App", securityAdmin, "read write");
  assert.equal((await capability("admin.role.list", {}, secNoAdminApp.headers)).status, 403);
  assert.equal((await capability("organization.role.create", { name: "Unauthorized App Role" }, secNoAdminApp.headers)).status, 403);
  assert.equal((await capability("admin.setting.change", { key: "chat.historyDefault", value: "off", expectedVersion: 0 }, secNoAdminApp.headers)).status, 403);
  // Owner's OAuth app without `administer` is also refused, while with `administer` succeeds!
  const ownerNoAdminApp = await server.app("Owner Regular App", owner, "read write");
  assert.equal((await capability("admin.role.list", {}, ownerNoAdminApp.headers)).status, 403);
  const ownerAdminApp = await server.app("Owner Admin App", owner, "read write administer");
  await ok("admin.role.list", {}, ownerAdminApp.headers);
  await ok("admin.role.assignment.revoke", { id: secOrgRoleAssign.id }, owner);
  await ok("admin.role.delete", { id: orgRoleMgrRole.id }, owner);

  // Finding #2: `prebuilt:user_management` CANNOT promote to admin/owner, invite admin, CSV-import admin,
  //             or suspend/remove an admin/owner/higher-privileged role holder!
  const userMgr = await person("usermgr", "member");
  const userMgrAssign = await ok<AdminRoleAssignment>("admin.role.assignment.assign", {
    roleId: "prebuilt:user_management",
    principalKind: "user",
    principalId: "usermgr",
    scopeKind: "organization",
  }, owner);
  // Cannot promote self or bob to admin or owner.
  assert.equal((await capability("organization.member.update", { userId: "usermgr", role: "admin" }, userMgr)).status, 403);
  assert.equal((await capability("organization.member.update", { userId: "bob", role: "admin" }, userMgr)).status, 403);
  assert.equal((await capability("organization.member.update", { userId: "bob", role: "owner" }, userMgr)).status, 403);
  // Cannot invite an admin or owner.
  assert.equal((await capability("organization.invitation.create", { email: "newadmin@example.com", role: "admin" }, userMgr)).status, 403);
  assert.equal((await capability("organization.invitation.create", { email: "newowner@example.com", role: "owner" }, userMgr)).status, 403);
  // Cannot suspend or remove an org admin, owner, or `prebuilt:security` role holder (`sec`)!
  assert.equal((await capability("organization.member.update", { userId: "alan", state: "suspended" }, userMgr)).status, 403);
  assert.equal((await capability("organization.member.remove", { userId: "alan" }, userMgr)).status, 403);
  assert.equal((await capability("organization.member.update", { userId: "ada", state: "suspended" }, userMgr)).status, 403);
  assert.equal((await capability("organization.member.update", { userId: "sec", state: "suspended" }, userMgr)).status, 403);
  // Cannot promote via CSV import!
  const escCsv = await ok<{ errors: number; rows: { email: string; action: string; error?: string }[] }>(
    "organization.member.import.csv",
    { csv: "email,name,role\nbob@example.com,bob,admin\nnewadm@example.com,New Adm,admin\nsec@example.com,sec,member\n", dryRun: false },
    userMgr,
  );
  assert.equal(escCsv.errors, 3);
  assert.ok(escCsv.rows.every((r) => r.action === "error"));
  // CAN manage a regular non-privileged member (suspend & reactivate bob).
  await ok("organization.member.update", { userId: "bob", state: "suspended" }, userMgr);
  await ok("organization.member.update", { userId: "bob", state: "active" }, userMgr);
  await ok("admin.role.assignment.revoke", { id: userMgrAssign.id }, owner);

  // Finding #4: Privilege escalation via group membership on role-assigned groups!
  const openGroup = await ok<Group>("organization.group.save", { name: "Open Social Group" }, owner);
  await ok("organization.group.settings.update", { id: openGroup.id, settings: { joinPolicy: "open" } }, owner);
  // Refuses assigning an admin role to an open group (409)!
  assert.equal(
    (await capability("admin.role.assignment.assign", {
      roleId: SUPER_ADMIN_ROLE_ID,
      principalKind: "group",
      principalId: openGroup.id,
      scopeKind: "organization",
    }, owner)).status,
    409,
  );
  // Refuses assigning an admin role to an invite-only parent group that nests an open subgroup (409)!
  const parentOfOpen = await ok<Group>("organization.group.save", { name: "Parent Holding Open" }, owner);
  await ok("organization.group.add", { id: parentOfOpen.id, kind: "group", member: openGroup.id }, owner);
  assert.equal(
    (await capability("admin.role.assignment.assign", {
      roleId: SUPER_ADMIN_ROLE_ID,
      principalKind: "group",
      principalId: parentOfOpen.id,
      scopeKind: "organization",
    }, owner)).status,
    409,
  );

  // Create an invite-only Super Admin group + nested subgroup, with non-admin `alice` as group owner.
  const superGroup = await ok<Group>("organization.group.save", { name: "Super Admins Group" }, owner);
  const superChildGroup = await ok<Group>("organization.group.save", { name: "Super Admins Nested Child" }, owner);
  await ok("organization.group.member.add", { id: superGroup.id, kind: "user", member: "alice", role: "owner" }, owner);
  await ok("organization.group.add", { id: superGroup.id, kind: "group", member: superChildGroup.id }, owner);
  assert.equal((await capability("organization.adminscope.list", {}, alice)).status, 403);
  const superGroupAssign = await ok<AdminRoleAssignment>("admin.role.assignment.assign", {
    roleId: SUPER_ADMIN_ROLE_ID,
    principalKind: "group",
    principalId: superGroup.id,
    scopeKind: "organization",
  }, owner);
  // An inherited super administrator can review the same department grants as the owner.
  assert.deepEqual(await ok("organization.adminscope.list", {}, alice), await ok("organization.adminscope.list", {}, owner));
  // Cannot switch joinPolicy to open/ask on either the role-assigned group or its nested child (403)!
  assert.equal((await capability("organization.group.settings.update", { id: superGroup.id, settings: { joinPolicy: "open" } }, owner)).status, 403);
  assert.equal((await capability("organization.group.settings.update", { id: superChildGroup.id, settings: { joinPolicy: "ask" } }, owner)).status, 403);
  // Cannot nest an open group underneath a role-assigned group (409)!
  assert.equal((await capability("organization.group.add", { id: superGroup.id, kind: "group", member: openGroup.id }, owner)).status, 409);
  // Self-join blocked (403)!
  assert.equal((await capability("organization.group.join", { id: superGroup.id }, bob)).status, 403);
  // Non-admin group owner (`alice`) is blocked from adding/removing members in the role-assigned group (403)!
  // Note: Alice is currently inside superGroup as a member so she actually inherits Super Admin! Use `carol` as non-admin owner of a separate role-assigned group!
  const secGroup = await ok<Group>("organization.group.save", { name: "Security Ops Group" }, owner);
  await ok("organization.group.member.add", { id: secGroup.id, kind: "user", member: "carol", role: "owner" }, owner);
  const secGroupAssign = await ok<AdminRoleAssignment>("admin.role.assignment.assign", {
    roleId: "prebuilt:security",
    principalKind: "group",
    principalId: secGroup.id,
    scopeKind: "organization",
  }, owner);
  // Wait: carol is in secGroup (which has prebuilt:security -> admin.roles.manage!). Make a group holding Super Admin owned by a member NOT in the group, OR give secGroup a role WITHOUT admin.roles.manage (`prebuilt:audit_reader`)!
  const auditGroup = await ok<Group>("organization.group.save", { name: "Audit Group" }, owner);
  await ok("organization.group.member.add", { id: auditGroup.id, kind: "user", member: "bob", role: "owner" }, owner);
  const auditGroupAssign = await ok<AdminRoleAssignment>("admin.role.assignment.assign", {
    roleId: "prebuilt:audit_reader",
    principalKind: "group",
    principalId: auditGroup.id,
    scopeKind: "organization",
  }, owner);
  // Non-admin group owner `bob` (holds only audit_reader, NOT admin.roles.manage) CANNOT add/remove members!
  assert.equal((await capability("organization.group.member.add", { id: auditGroup.id, kind: "user", member: "grace" }, bob)).status, 403);
  assert.equal((await capability("organization.group.member.remove", { id: auditGroup.id, kind: "user", member: "bob" }, bob)).status, 403);

  // `prebuilt:groups` holder (`grpAdmin`) CANNOT add self/others/subgroup to `Super Admins Group`, its nested child,
  // delete it, or add via CSV import `groups` column!
  const grpAdmin = await person("grpadmin", "member");
  const grpAdminAssign = await ok<AdminRoleAssignment>("admin.role.assignment.assign", {
    roleId: "prebuilt:groups",
    principalKind: "user",
    principalId: "grpadmin",
    scopeKind: "organization",
  }, owner);
  assert.equal((await capability("organization.group.add", { id: superGroup.id, kind: "user", member: "grpadmin" }, grpAdmin)).status, 403);
  assert.equal((await capability("organization.group.add", { id: superChildGroup.id, kind: "user", member: "grpadmin" }, grpAdmin)).status, 403);
  assert.equal((await capability("organization.group.member.add", { id: superGroup.id, kind: "user", member: "grpadmin" }, grpAdmin)).status, 403);
  assert.equal((await capability("organization.group.member.add", { id: superChildGroup.id, kind: "user", member: "grpadmin" }, grpAdmin)).status, 403);
  assert.equal((await capability("organization.group.delete", { id: superGroup.id }, grpAdmin)).status, 403);
  // Even with `people.manage` + `prebuilt:groups`, CSV import `groups` column CANNOT add to `Super Admins Group`!
  const grpPeopleAssign = await ok<AdminRoleAssignment>("admin.role.assignment.assign", {
    roleId: "prebuilt:user_management",
    principalKind: "user",
    principalId: "grpadmin",
    scopeKind: "organization",
  }, owner);
  const csvGroupEsc = await ok<{ errors: number; rows: { action: string; error?: string }[] }>(
    "organization.member.import.csv",
    { csv: "email,name,groups\ngrpadmin@example.com,grpadmin,Super Admins Group\n", dryRun: false },
    grpAdmin,
  );
  assert.equal(csvGroupEsc.errors, 1);
  assert.equal(csvGroupEsc.rows[0].action, "error");
  // Clean up group assignments before next checks.
  await ok("admin.role.assignment.revoke", { id: grpPeopleAssign.id }, owner);
  await ok("admin.role.assignment.revoke", { id: grpAdminAssign.id }, owner);
  await ok("admin.role.assignment.revoke", { id: auditGroupAssign.id }, owner);
  await ok("admin.role.assignment.revoke", { id: secGroupAssign.id }, owner);
  await ok("admin.role.assignment.revoke", { id: superGroupAssign.id }, owner);
  assert.equal((await capability("organization.adminscope.list", {}, alice)).status, 403);

  // Finding #5: Scope/privilege escalation via `admin.role.update` and cross-dept revocation via `admin.role.delete`!
  const salesChatRole = await ok<AdminRole>("admin.role.create", {
    name: "Sales Chat Helper",
    privileges: ["chat.policy.manage"],
  }, owner);
  const secSalesChatAssign = await ok<AdminRoleAssignment>("admin.role.assignment.assign", {
    roleId: salesChatRole.id,
    principalKind: "user",
    principalId: "sec",
    scopeKind: "department",
    scopes: [{ departmentId: sales.id, includeDescendants: true }],
  }, owner);
  // `sec` holds org-wide `prebuilt:security` (`admin.roles.manage`, `audit.read`) + Sales-only `chat.policy.manage`.
  const secOwnedRole = await ok<AdminRole>("admin.role.create", {
    name: "Sec Audit Wrapper",
    privileges: ["audit.read"],
  }, securityAdmin);
  const secSelfOrgAssign = await ok<AdminRoleAssignment>("admin.role.assignment.assign", {
    roleId: secOwnedRole.id,
    principalKind: "user",
    principalId: "sec",
    scopeKind: "organization",
  }, securityAdmin);
  // Trying to widen `Sec Audit Wrapper` with `chat.policy.manage` while it has an org-wide assignment MUST fail (403)!
  assert.equal(
    (await capability("admin.role.update", {
      id: secOwnedRole.id,
      privileges: ["audit.read", "chat.policy.manage"],
      expectedVersion: secOwnedRole.version,
    }, securityAdmin)).status,
    403,
  );
  // Cross-department `admin.role.delete`: `bob` holds Sales-scoped `admin.roles.manage` + `audit.read`,
  // while `Eng Audit Role` is assigned to `carol` at Engineering -> `bob` MUST be refused (403) deleting it!
  const salesRoleMgrRole = await ok<AdminRole>("admin.role.create", {
    name: "Sales Role Manager",
    privileges: ["admin.roles.manage", "audit.read"],
  }, owner);
  const bobSalesMgrAssign = await ok<AdminRoleAssignment>("admin.role.assignment.assign", {
    roleId: salesRoleMgrRole.id,
    principalKind: "user",
    principalId: "bob",
    scopeKind: "department",
    scopes: [{ departmentId: sales.id, includeDescendants: true }],
  }, owner);
  const engAuditRole = await ok<AdminRole>("admin.role.create", {
    name: "Eng Audit Role",
    privileges: ["audit.read"],
  }, owner);
  const carolEngAssign = await ok<AdminRoleAssignment>("admin.role.assignment.assign", {
    roleId: engAuditRole.id,
    principalKind: "user",
    principalId: "carol",
    scopeKind: "department",
    scopes: [{ departmentId: engineering.id, includeDescendants: true }],
  }, owner);
  assert.equal((await capability("admin.role.delete", { id: engAuditRole.id }, bob)).status, 403);

  // Finding #9: Department-scoped `admin.roles.manage` (`bob` at Sales) calling `admin.role.assignment.list`
  //             sees ONLY self + Sales assignments, NEVER org-wide (`sec`) or Engineering (`carol`) assignments!
  const bobVisibleAssignments = await ok<{ assignments: AdminRoleAssignment[] }>("admin.role.assignment.list", {}, bob);
  assert.ok(bobVisibleAssignments.assignments.some((a) => a.id === bobSalesMgrAssign.id), "Expected caller's own assignment");
  assert.ok(bobVisibleAssignments.assignments.some((a) => a.id === secSalesChatAssign.id), "Expected Sales-scoped assignment");
  assert.ok(!bobVisibleAssignments.assignments.some((a) => a.id === secRoleMgrAssign.id), "Must NOT expose org-wide assignment");
  assert.ok(!bobVisibleAssignments.assignments.some((a) => a.id === carolEngAssign.id), "Must NOT expose Engineering assignment");

  await ok("admin.role.assignment.revoke", { id: carolEngAssign.id }, owner);
  await ok("admin.role.delete", { id: engAuditRole.id }, owner);
  await ok("admin.role.assignment.revoke", { id: bobSalesMgrAssign.id }, owner);
  await ok("admin.role.delete", { id: salesRoleMgrRole.id }, owner);
  await ok("admin.role.assignment.revoke", { id: secSelfOrgAssign.id }, owner);
  await ok("admin.role.delete", { id: secOwnedRole.id }, owner);
  await ok("admin.role.assignment.revoke", { id: secSalesChatAssign.id }, owner);
  await ok("admin.role.delete", { id: salesChatRole.id }, owner);

  // Finding #6: Updating a legacy `workspace_admin_scopes` assignment via `admin.role.assignment.assign`
  //             immediately supersedes the stale legacy row!
  const upgradedScope = await ok<{ id: string }>("organization.adminscope.assign", {
    principalKind: "user",
    principalId: "dave",
    scopes: [{ departmentId: sales.id, includeDescendants: true }],
    privileges: ["people.manage"],
  }, owner);
  // Before narrowing, dave can manage bob (in /Sales/West/Field).
  await ok("organization.member.update", { userId: "bob", state: "suspended" }, dave);
  await ok("organization.member.update", { userId: "bob", state: "active" }, dave);
  // Narrow the SAME assignment id via BP57 `admin.role.assignment.assign` to East-only (`prebuilt:department_admin`)!
  const narrowed = await ok<AdminRoleAssignment>("admin.role.assignment.assign", {
    id: upgradedScope.id,
    roleId: DEPARTMENT_ADMIN_ROLE_ID,
    principalKind: "user",
    principalId: "dave",
    scopeKind: "department",
    scopes: [{ departmentId: east.id, includeDescendants: true }],
    expectedVersion: 1,
  }, owner);
  assert.equal(narrowed.scopes[0].departmentId, east.id);
  // Dave MUST immediately lose access to bob (in /Sales/West/Field) — stale legacy Sales row must NOT override!
  assert.equal((await capability("organization.member.update", { userId: "bob", state: "suspended" }, dave)).status, 403);
  await ok("admin.role.assignment.revoke", { id: upgradedScope.id }, owner);

  // Finding #7: Org-wide admin `departmentId` filter on audit.list/export + 404 for unknown dept + audit_reader != reports!
  const engOnlyAudit = await ok<{ actor: { id: string } }[]>("admin.audit.list", {
    departmentId: engineering.id,
    limit: 100,
  }, owner);
  assert.ok(engOnlyAudit.length > 0, "Expected Engineering audit events");
  assert.ok(engOnlyAudit.every((r) => r.actor.id === "carol"), `Org admin departmentId filter leaked non-Engineering actor: ${engOnlyAudit.map((r) => r.actor.id).join(",")}`);
  const engOnlyExport = await ok<{ content: string; count: number }>("admin.audit.export", {
    departmentId: engineering.id,
    format: "json",
  }, owner);
  const exportedEntries = JSON.parse(engOnlyExport.content) as { actor: { id: string } }[];
  assert.ok(exportedEntries.length > 0 && exportedEntries.every((r) => r.actor.id === "carol"));
  assert.equal((await capability("admin.audit.list", { departmentId: "no-such-dept" }, owner)).status, 404);
  assert.equal((await capability("admin.audit.export", { departmentId: "no-such-dept", format: "json" }, owner)).status, 404);
  // Custom `audit.read`-only role holder (`dave`) CANNOT call `admin.report.trends` (`403`)!
  const auditOnlyRole = await ok<AdminRole>("admin.role.create", {
    name: "Dept Audit Only",
    privileges: ["audit.read"],
  }, owner);
  const auditOnlyAssign = await ok<AdminRoleAssignment>("admin.role.assignment.assign", {
    roleId: auditOnlyRole.id,
    principalKind: "user",
    principalId: "dave",
    scopeKind: "department",
    scopes: [{ departmentId: sales.id, includeDescendants: true }],
  }, owner);
  assert.equal((await capability("admin.report.trends", { days: 7 }, dave)).status, 403);
  await ok("admin.role.assignment.revoke", { id: auditOnlyAssign.id }, owner);
  await ok("admin.role.delete", { id: auditOnlyRole.id }, owner);

  // Finding #8: Department-scoped `prebuilt:help_desk` (`identity.sessions.manage`) vs org-only `identity.transport.read`!
  const helpDeskAssign = await ok<AdminRoleAssignment>("admin.role.assignment.assign", {
    roleId: "prebuilt:help_desk",
    principalKind: "user",
    principalId: "dave",
    scopeKind: "department",
    scopes: [{ departmentId: sales.id, includeDescendants: true }],
  }, owner);
  // In-scope regular member (`alice` in /Sales/East/SMB) -> 200!
  await ok("identity.session.list", { user: "alice" }, dave);
  // Out-of-scope member (`carol` in /Engineering), org admin (`alan`), owner (`ada`), and org-only `identity.transport.get` -> 403!
  assert.equal((await capability("identity.session.list", { user: "carol" }, dave)).status, 403);
  assert.equal((await capability("identity.session.list", { user: "alan" }, dave)).status, 403);
  assert.equal((await capability("identity.session.list", { user: "ada" }, dave)).status, 403);
  assert.equal((await capability("identity.transport.get", {}, dave)).status, 403);
  // `prebuilt:security` (`sec`) CAN call org-only `identity.transport.get` (`200`)!
  await ok("identity.transport.get", {}, securityAdmin);
  await ok("admin.role.assignment.revoke", { id: helpDeskAssign.id }, owner);
  await ok("admin.role.assignment.revoke", { id: secRoleMgrAssign.id }, owner);

  // Finding #10: SoD bypass defenses — shadow-holder overlap AND `organization.department.move`!
  // Re-assign `alice` to `Finance partner` at `/Sales/East` (`department_and_below`), AND shadow her at `/Sales/East/SMB` with `bob`.
  const aliceEastFinAgain = await ok<OrganizationRoleHolder>("organization.role.holder.assign", {
    roleId: financeRole.id,
    userId: "alice",
    departmentId: east.id,
    scope: "department_and_below",
  }, owner);
  const bobShadowSmb = await ok<OrganizationRoleHolder>("organization.role.holder.assign", {
    roleId: financeRole.id,
    userId: "bob",
    departmentId: smb.id,
    scope: "department_only",
  }, owner);
  // Even though `bob` shadows `alice` at `/Sales/East/SMB`, assigning `alice` to conflicting `Budget owner` at `/Sales/East/SMB` MUST be refused (409)!
  assert.equal(
    (await capability("organization.role.holder.assign", {
      roleId: budgetOwnerRole.id,
      userId: "alice",
      departmentId: smb.id,
      scope: "department_only",
    }, owner)).status,
    409,
  );
  // `alice` already holds `Budget owner` in `/Engineering` (from `aliceEngBudget`) and `Finance partner` in `/Sales/East` (`department_and_below`).
  // Moving `/Engineering` under `/Sales/East` would create an SoD conflict -> MUST be refused with 409!
  assert.equal(
    (await capability("organization.department.move", {
      id: engineering.id,
      parentId: east.id,
    }, owner)).status,
    409,
  );
  await ok("organization.role.holder.remove", { id: bobShadowSmb.id }, owner);
  await ok("organization.role.holder.remove", { id: aliceEastFinAgain.id }, owner);

  // Finding #11: Member CSV import dry-run with `createDepartments: true` preserves disjoint new departments!
  const disjointNewDeptCsv = [
    "email,name,organization_roles",
    "disjoint@example.com,Disjoint User,Finance partner@/NewAlpha:only;Budget owner@/NewBeta:only",
  ].join("\n");
  const disjointDry = await ok<{ errors: number; created: number; rows: { action: string; error?: string }[] }>(
    "organization.member.import.csv",
    { csv: disjointNewDeptCsv, dryRun: true, createDepartments: true },
    owner,
  );
  assert.equal(disjointDry.errors, 0, `Disjoint new departments should not collide at root: ${JSON.stringify(disjointDry.rows)}`);
  assert.equal(disjointDry.created, 1);
  // Meanwhile, conflicting roles across a new parent + child department ARE caught in dry-run!
  const nestedNewDeptCsv = [
    "email,name,organization_roles",
    "nested@example.com,Nested User,Finance partner@/NewParent:below;Budget owner@/NewParent/Child:only",
  ].join("\n");
  const nestedDry = await ok<{ errors: number; rows: { action: string; error?: string }[] }>(
    "organization.member.import.csv",
    { csv: nestedNewDeptCsv, dryRun: true, createDepartments: true },
    owner,
  );
  assert.equal(nestedDry.errors, 1);
  assert.match(nestedDry.rows[0].error ?? "", /Separation of duties/i);
  // Apply the disjoint CSV and confirm both new departments and non-conflicting holders apply cleanly!
  const disjointApplied = await ok<{ errors: number; created: number }>(
    "organization.member.import.csv",
    { csv: disjointNewDeptCsv, dryRun: false, createDepartments: true },
    owner,
  );
  assert.equal(disjointApplied.errors, 0);
  assert.equal(disjointApplied.created, 1);

  // ============================================================================
  // Round 2 Security Regression Tests (Cross-scope admin.roles.manage,
  // suspended high-privilege assignees, and legacy adminscope self-join groups)
  // ============================================================================

  // R2-1: Cross-scope delegation bypass — caller with org-wide `prebuilt:audit_reader` + `/Sales`-scoped
  //       `admin.roles.manage` CANNOT assign/revoke `prebuilt:audit_reader` org-wide or edit an org-wide audit group!
  const salesRolesOnly = await ok<AdminRole>("admin.role.create", {
    name: "Sales Roles Only",
    privileges: ["admin.roles.manage"],
  }, owner);
  const carolOrgAudit = await ok<AdminRoleAssignment>("admin.role.assignment.assign", {
    roleId: "prebuilt:audit_reader",
    principalKind: "user",
    principalId: "carol",
    scopeKind: "organization",
  }, owner);
  const carolSalesRolesMgr = await ok<AdminRoleAssignment>("admin.role.assignment.assign", {
    roleId: salesRolesOnly.id,
    principalKind: "user",
    principalId: "carol",
    scopeKind: "department",
    scopes: [{ departmentId: sales.id, includeDescendants: true }],
  }, owner);
  // Attempting to assign `prebuilt:audit_reader` organization-wide MUST fail (403) because carol holds `admin.roles.manage` only in `/Sales`!
  assert.equal(
    (await capability("admin.role.assignment.assign", {
      roleId: "prebuilt:audit_reader",
      principalKind: "user",
      principalId: "bob",
      scopeKind: "organization",
    }, carol)).status,
    403,
  );
  // Attempting to revoke an org-wide `prebuilt:audit_reader` assignment or mutate an org-wide `prebuilt:audit_reader` group MUST fail (403)!
  assert.equal((await capability("admin.role.assignment.revoke", { id: carolOrgAudit.id }, carol)).status, 403);
  const orgAuditGrp = await ok<Group>("organization.group.save", { name: "Org Wide Audit Group" }, owner);
  const orgAuditGrpAssign = await ok<AdminRoleAssignment>("admin.role.assignment.assign", {
    roleId: "prebuilt:audit_reader",
    principalKind: "group",
    principalId: orgAuditGrp.id,
    scopeKind: "organization",
  }, owner);
  assert.equal((await capability("organization.group.add", { id: orgAuditGrp.id, kind: "user", member: "bob" }, carol)).status, 403);
  await ok("admin.role.assignment.revoke", { id: orgAuditGrpAssign.id }, owner);
  await ok("admin.role.assignment.revoke", { id: carolSalesRolesMgr.id }, owner);
  await ok("admin.role.assignment.revoke", { id: carolOrgAudit.id }, owner);
  await ok("admin.role.delete", { id: salesRolesOnly.id }, owner);

  // R2-2: Suspended high-privilege assignee cannot be reactivated, removed, or session-managed by `prebuilt:user_management` or dept `people.manage`!
  const suspSuper = await person("suspsuper", "member");
  assert.ok(suspSuper.cookie);
  await ok("organization.member.departments.set", { userId: "suspsuper", primaryDepartmentId: smb.id }, owner);
  const suspSuperAssign = await ok<AdminRoleAssignment>("admin.role.assignment.assign", {
    roleId: SUPER_ADMIN_ROLE_ID,
    principalKind: "user",
    principalId: "suspsuper",
    scopeKind: "organization",
  }, owner);
  // Owner suspends `suspsuper`.
  await ok("organization.member.update", { userId: "suspsuper", state: "suspended" }, owner);
  // Org-wide `prebuilt:user_management` (`userMgr`) CANNOT reactivate, remove, or CSV-reactivate `suspsuper`!
  const userMgrAssign2 = await ok<AdminRoleAssignment>("admin.role.assignment.assign", {
    roleId: "prebuilt:user_management",
    principalKind: "user",
    principalId: "usermgr",
    scopeKind: "organization",
  }, owner);
  assert.equal((await capability("organization.member.update", { userId: "suspsuper", state: "active" }, userMgr)).status, 403);
  assert.equal((await capability("organization.member.remove", { userId: "suspsuper" }, userMgr)).status, 403);
  const suspCsvRes = await ok<{ errors: number; rows: { action: string }[] }>(
    "organization.member.import.csv",
    { csv: "email,state\nsuspsuper@example.com,active\n", dryRun: false },
    userMgr,
  );
  assert.equal(suspCsvRes.errors, 1);
  assert.equal(suspCsvRes.rows[0].action, "error");
  // Department-scoped `people.manage` (`dave` at Sales) ALSO cannot reactivate or remove `suspsuper`!
  const daveDeptPeople = await ok<AdminRoleAssignment>("admin.role.assignment.assign", {
    roleId: DEPARTMENT_ADMIN_ROLE_ID,
    principalKind: "user",
    principalId: "dave",
    scopeKind: "department",
    scopes: [{ departmentId: sales.id, includeDescendants: true }],
  }, owner);
  assert.equal((await capability("organization.member.update", { userId: "suspsuper", state: "active" }, dave)).status, 403);
  assert.equal((await capability("organization.member.remove", { userId: "suspsuper" }, dave)).status, 403);
  // Org-wide `prebuilt:help_desk` (`dave`) ALSO cannot inspect sessions of suspended `suspsuper`!
  const helpDeskOrgAssign = await ok<AdminRoleAssignment>("admin.role.assignment.assign", {
    roleId: "prebuilt:help_desk",
    principalKind: "user",
    principalId: "dave",
    scopeKind: "organization",
  }, owner);
  assert.equal((await capability("identity.session.list", { user: "suspsuper" }, dave)).status, 403);
  await ok("admin.role.assignment.revoke", { id: helpDeskOrgAssign.id }, owner);
  await ok("admin.role.assignment.revoke", { id: daveDeptPeople.id }, owner);
  await ok("admin.role.assignment.revoke", { id: userMgrAssign2.id }, owner);
  await ok("admin.role.assignment.revoke", { id: suspSuperAssign.id }, owner);

  // R2-3: Legacy `organization.adminscope.assign` refuses open groups AND parent groups nesting an open subgroup (409)!
  assert.equal(
    (await capability("organization.adminscope.assign", {
      principalKind: "group",
      principalId: openGroup.id,
      scopes: [{ departmentId: sales.id, includeDescendants: true }],
      privileges: ["people.manage"],
    }, owner)).status,
    409,
  );
  assert.equal(
    (await capability("organization.adminscope.assign", {
      principalKind: "group",
      principalId: parentOfOpen.id,
      scopes: [{ departmentId: sales.id, includeDescendants: true }],
      privileges: ["people.manage"],
    }, owner)).status,
    409,
  );

  // ============================================================================
  // Round 3 Security Regression Tests (adminscope ceiling, SCIM role-group lock,
  // guest-demoted admin protection & purge on removeMember/removeGroup, and
  // automatic department-group disqualification)
  // ============================================================================

  // R3-1: Org-wide `["adminscopes.manage"]`-only custom role CANNOT delegate `people.manage` or revoke scopes holding privileges it lacks!
  const scopeMgrOnlyRole = await ok<AdminRole>("admin.role.create", {
    name: "Admin Scopes Only",
    privileges: ["adminscopes.manage"],
  }, owner);
  const bobScopeMgrOnly = await ok<AdminRoleAssignment>("admin.role.assignment.assign", {
    roleId: scopeMgrOnlyRole.id,
    principalKind: "user",
    principalId: "bob",
    scopeKind: "organization",
  }, owner);
  assert.equal(
    (await capability("organization.adminscope.assign", {
      principalKind: "user",
      principalId: "dave",
      scopes: [{ departmentId: sales.id, includeDescendants: true }],
      privileges: ["people.manage"],
    }, bob)).status,
    403,
  );
  const daveRealScope = await ok<{ id: string }>("organization.adminscope.assign", {
    principalKind: "user",
    principalId: "dave",
    scopes: [{ departmentId: sales.id, includeDescendants: true }],
    privileges: ["people.manage"],
  }, owner);
  const listed = await ok<{ scopes: { id: string }[] }>("organization.adminscope.list", {}, bob);
  assert.ok(listed.scopes.some(scope => scope.id === daveRealScope.id));
  assert.equal((await capability("organization.adminscope.revoke", { id: daveRealScope.id }, bob)).status, 403);
  await ok("organization.adminscope.revoke", { id: daveRealScope.id }, owner);
  await ok("admin.role.assignment.revoke", { id: bobScopeMgrOnly.id }, owner);
  await ok("admin.role.delete", { id: scopeMgrOnlyRole.id }, owner);

  // R3-2: `prebuilt:security` minting a SCIM token CANNOT mutate or delete a role-assigned group (direct OR nested child) via SCIM!
  const secForScim = await ok<AdminRoleAssignment>("admin.role.assignment.assign", {
    roleId: "prebuilt:security",
    principalKind: "user",
    principalId: "sec",
    scopeKind: "organization",
  }, owner);
  const scimTokenRes = await ok<{ bearerToken: string; token: { id: string } }>("identity.scim.token.create", { name: "Sec Audit SCIM" }, securityAdmin);
  const scimHeaders: Headers = {
    authorization: `Bearer ${scimTokenRes.bearerToken}`,
    "content-type": SCIM_CONTENT_TYPE,
  };
  const scimSuperAssign = await ok<AdminRoleAssignment>("admin.role.assignment.assign", {
    roleId: SUPER_ADMIN_ROLE_ID,
    principalKind: "group",
    principalId: superGroup.id,
    scopeKind: "organization",
  }, owner);
  for (const targetGroup of [superGroup, superChildGroup]) {
    const patchRes = await server.call("PATCH", scimRoutes.group(targetGroup.id), {
      schemas: [scimSchemas.patchOp],
      Operations: [{ op: "add", path: "members", value: [{ value: "sec" }] }],
    }, scimHeaders);
    assert.equal(patchRes.status, 403, `SCIM PATCH on ${targetGroup.name} must be 403, got ${patchRes.status}: ${JSON.stringify(patchRes.body)}`);

    const putRes = await server.call("PUT", scimRoutes.group(targetGroup.id), {
      schemas: [scimSchemas.group],
      displayName: targetGroup.name,
      members: [{ value: "sec" }],
    }, scimHeaders);
    assert.equal(putRes.status, 403, `SCIM PUT on ${targetGroup.name} must be 403, got ${putRes.status}: ${JSON.stringify(putRes.body)}`);

    const delRes = await server.call("DELETE", scimRoutes.group(targetGroup.id), undefined, scimHeaders);
    assert.equal(delRes.status, 403, `SCIM DELETE on ${targetGroup.name} must be 403, got ${delRes.status}: ${JSON.stringify(delRes.body)}`);
  }
  await ok("identity.scim.token.revoke", { id: scimTokenRes.token.id }, owner);
  await ok("admin.role.assignment.revoke", { id: secForScim.id }, owner);

  // R3-3: Demoted-to-guest high-privilege assignee cannot be re-promoted by `prebuilt:user_management`;
  //       `removeMember` purges assignments & group memberships so rejoining has zero admin power;
  //       `removeGroup` purges group role assignments.
  const guestSuper = await person("guestsuper", "member");
  const guestSuperAssign = await ok<AdminRoleAssignment>("admin.role.assignment.assign", {
    roleId: SUPER_ADMIN_ROLE_ID,
    principalKind: "user",
    principalId: "guestsuper",
    scopeKind: "organization",
  }, owner);
  // Owner demotes `guestsuper` to guest while assignment remains stored.
  await ok("organization.member.update", { userId: "guestsuper", role: "guest" }, owner);
  // Guest holds zero active admin power.
  assert.equal((await capability("admin.role.list", {}, guestSuper)).status, 403);
  // `prebuilt:user_management` CANNOT promote guest-downgraded `prebuilt:super_admin` back to member or remove them!
  const userMgrAssign3 = await ok<AdminRoleAssignment>("admin.role.assignment.assign", {
    roleId: "prebuilt:user_management",
    principalKind: "user",
    principalId: "usermgr",
    scopeKind: "organization",
  }, owner);
  assert.equal((await capability("organization.member.update", { userId: "guestsuper", role: "member" }, userMgr)).status, 403);
  assert.equal((await capability("organization.member.remove", { userId: "guestsuper" }, userMgr)).status, 403);
  const guestCsvRes = await ok<{ errors: number; rows: { action: string }[] }>(
    "organization.member.import.csv",
    { csv: "email,role\nguestsuper@example.com,member\n", dryRun: false },
    userMgr,
  );
  assert.equal(guestCsvRes.errors, 1);
  assert.equal(guestCsvRes.rows[0].action, "error");
  await ok("admin.role.assignment.revoke", { id: userMgrAssign3.id }, owner);
  await ok("admin.role.assignment.revoke", { id: guestSuperAssign.id }, owner);

  // Removing a member with direct + group-inherited `prebuilt:super_admin` purges BOTH assignments and group memberships!
  const rejoinSuper = await person("rejoinsuper", "member");
  await ok<AdminRoleAssignment>("admin.role.assignment.assign", {
    roleId: SUPER_ADMIN_ROLE_ID,
    principalKind: "user",
    principalId: "rejoinsuper",
    scopeKind: "organization",
  }, owner);
  await ok("organization.group.add", { id: superGroup.id, kind: "user", member: "rejoinsuper" }, owner);
  await ok("admin.role.list", {}, rejoinSuper);
  await ok("organization.member.remove", { userId: "rejoinsuper" }, owner);
  // Simulate `rejoinsuper` rejoining the workspace as a regular member.
  await server.database.organization.putMember("default", "rejoinsuper", "member", "active", "test", Date.now());
  assert.equal((await capability("admin.role.list", {}, rejoinSuper)).status, 403);
  const rejoinAssignments = await ok<{ assignments: AdminRoleAssignment[] }>("admin.role.assignment.list", { principalId: "rejoinsuper" }, owner);
  assert.equal(rejoinAssignments.assignments.length, 0, "Removed member's direct admin role assignments must be purged");
  const superMembersAfterRemove = await ok<{ kind: string; id: string }[]>("organization.group.members", { id: superGroup.id }, owner);
  assert.ok(!superMembersAfterRemove.some((m) => m.kind === "user" && m.id === "rejoinsuper"), "Removed member must be purged from all groups");

  // Deleting a role-assigned group purges its `workspace_admin_role_assignments` rows!
  const ephemeralRoleGroup = await ok<Group>("organization.group.save", { name: "Ephemeral Audit Group" }, owner);
  const ephemeralAssign = await ok<AdminRoleAssignment>("admin.role.assignment.assign", {
    roleId: "prebuilt:audit_reader",
    principalKind: "group",
    principalId: ephemeralRoleGroup.id,
    scopeKind: "organization",
  }, owner);
  await ok("organization.group.delete", { id: ephemeralRoleGroup.id }, owner);
  const afterGroupDelete = await ok<{ assignments: AdminRoleAssignment[] }>("admin.role.assignment.list", { principalId: ephemeralRoleGroup.id }, owner);
  assert.ok(!afterGroupDelete.assignments.some((a) => a.id === ephemeralAssign.id), "Deleted group's admin role assignments must be purged");

  // R3-4: Automatic department groups (`kind === "department"`) CANNOT receive admin roles/scopes OR be nested under a role-assigned group!
  const allGroups = await ok<(Group & { kind?: string })[]>("organization.group.list", {}, owner);
  const deptGroup = allGroups.find((g) => g.kind === "department");
  assert.ok(deptGroup, "Expected at least one automatic department group");
  // Direct assignment refused (409) in both BP57 and legacy adminscope!
  assert.equal(
    (await capability("admin.role.assignment.assign", {
      roleId: SUPER_ADMIN_ROLE_ID,
      principalKind: "group",
      principalId: deptGroup.id,
      scopeKind: "organization",
    }, owner)).status,
    409,
  );
  assert.equal(
    (await capability("organization.adminscope.assign", {
      principalKind: "group",
      principalId: deptGroup.id,
      scopes: [{ departmentId: sales.id, includeDescendants: true }],
      privileges: ["people.manage"],
    }, owner)).status,
    409,
  );
  // Standard parent group nesting an automatic department group is also disqualified (409)!
  const wrapperForDeptGroup = await ok<Group>("organization.group.save", { name: "Wrapper For Dept Group" }, owner);
  await ok("organization.group.add", { id: wrapperForDeptGroup.id, kind: "group", member: deptGroup.id }, owner);
  assert.equal(
    (await capability("admin.role.assignment.assign", {
      roleId: SUPER_ADMIN_ROLE_ID,
      principalKind: "group",
      principalId: wrapperForDeptGroup.id,
      scopeKind: "organization",
    }, owner)).status,
    409,
  );
  assert.equal(
    (await capability("organization.adminscope.assign", {
      principalKind: "group",
      principalId: wrapperForDeptGroup.id,
      scopes: [{ departmentId: sales.id, includeDescendants: true }],
      privileges: ["people.manage"],
    }, owner)).status,
    409,
  );
  // Nesting a department group (or a wrapper holding one) inside a role-assigned group (`superGroup`) is refused (409) via BOTH group.add and group.member.add!
  assert.equal((await capability("organization.group.add", { id: superGroup.id, kind: "group", member: deptGroup.id }, owner)).status, 409);
  assert.equal((await capability("organization.group.add", { id: superGroup.id, kind: "group", member: wrapperForDeptGroup.id }, owner)).status, 409);
  assert.equal((await capability("organization.group.member.add", { id: superGroup.id, kind: "group", member: deptGroup.id }, owner)).status, 409);
  await ok("admin.role.assignment.revoke", { id: scimSuperAssign.id }, owner);
});
