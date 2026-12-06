import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { ORGANIZATION_ROLE_SUBJECT } from "@open-workspace/core/access";
import { DEPARTMENT_ADMIN_ROLE_ID, prebuiltAdminRoleIds, SUPER_ADMIN_ROLE_ID, type AdminPrivilegeDefinition, type AdminRole, type AdminRoleAssignment } from "@open-workspace/core/admin-roles";
import { toolName } from "@open-workspace/core/capability";
import type { Department } from "@open-workspace/core/departments";
import type { OrgRoleCsvImportResult, OrganizationRole, OrganizationRoleConflict, OrganizationRoleHolder, ResolvedRoleHolders } from "@open-workspace/core/org-roles";
import type { Group } from "@open-workspace/core/organization";
import { removeTestDirectory } from "@open-workspace/database/testing/directory";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { accountsServer, type Headers } from "./testing.ts";

/*
 * BP57 Steps A & B — Privilege catalog, 8 prebuilt & custom admin roles, scoped assignments,
 * privilege/scope ceilings, <=5s revocation & audit, functional organization roles with Workday-style
 * nearest-ancestor inheritance & DoA approval limits, Separation of Duties (SoD), CSV imports,
 * Drive `organization.role` sharing + noExternalSharing, and BP52 published data node grants
 * (decision 0076; ROL-BP-001 to ROL-BP-007; ROL-BP-AT-01 to ROL-BP-AT-06),
 * tested on both SQLite and PostgreSQL over HTTP and MCP.
 */

const engines = ["sqlite", "postgres"] as const;

for (const engine of engines) test(`${engine}: BP57 privilege catalog, prebuilt/custom admin roles, scoped enforcement, org roles, inheritance, SoD, Drive & BP52 (ROL-BP-AT-01 to ROL-BP-AT-06)`, { timeout: 180_000 }, async (t) => {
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
  // ROL-BP-AT-05: Separation of Duties (SoD) — direct, inherited, root & CSV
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
  // ROL-BP-AT-06: Drive sharing (`organization.role` subject + dynamic holder
  //               updates + `via: "role"` + `noExternalSharing`) & BP52 Data Node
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
});
