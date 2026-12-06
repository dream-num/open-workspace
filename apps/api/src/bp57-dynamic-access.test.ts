import assert from "node:assert/strict";
import { test } from "node:test";
import { ORGANIZATION_ROLE_SUBJECT } from "@open-workspace/core/access";
import type {
  AccessReviewByPersonResult,
  AccessReviewBySubjectResult,
  AccessReviewExportResult,
} from "@open-workspace/core/access-review";
import type { AppAdoptionReport, OrganizationTrendReport } from "@open-workspace/core/admin-reports";
import {
  prebuiltAdminRoleIds,
  type AdminMeResult,
  type AdminRole,
  type AdminRoleAssignment,
  type AdminWhoCanResult,
} from "@open-workspace/core/admin-roles";
import { toolName } from "@open-workspace/core/capability";
import type { Department } from "@open-workspace/core/departments";
import {
  evaluateDynamicGroupRule,
  formatDynamicRuleCel,
  parseDynamicRuleCel,
  validateDynamicGroupRule,
  type DynamicGroupRule,
} from "@open-workspace/core/dynamic-groups";
import type { OrganizationRole } from "@open-workspace/core/org-roles";
import type { Group, GroupMember } from "@open-workspace/core/organization";
import {
  DEFAULT_MINIMUM_GROUP_SIZE,
  HARD_FLOOR_MINIMUM_GROUP_SIZE,
  MINIMUM_GROUP_SIZE_SETTING_KEY,
  suppressSmallGroup,
  validateMinimumGroupSize,
  type OrganizationPrivacySettings,
} from "@open-workspace/core/privacy";
import { SCIM_CONTENT_TYPE, scimRoutes, scimSchemas } from "@open-workspace/core/scim";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { accountsServer, type Headers } from "./testing.ts";

/*
 * BP57 Steps C & D + Part S.1 Minimum Group Size + `admin.me` / `admin.whoCan`
 * (Issue #1199 + Part of Issue #1209; ROL-BP-AT-05, ROL-BP-AT-06; Part S.1, Part O.1/O.6):
 * Tested across both SQLite and PostgreSQL, over both HTTP and MCP.
 */

const engines = ["sqlite", "postgres"] as const;

// ============================================================================
// Pure unit tests for dynamic group rule parser/evaluator & S.1 helpers
// ============================================================================

test("dynamic group rule CEL parser, printer, validator, and evaluator enforce bounds and attribute allowlist", () => {
  const parsed = parseDynamicRuleCel('title == "Sales manager" && department_and_below == "/Sales" && !memberOf in ["grp-excluded"]');
  assert.equal(parsed.ok, true);
  if (!parsed.ok) return;
  const formatted = formatDynamicRuleCel(parsed.rule);
  assert.ok(formatted.includes('title == "Sales manager"'));
  const reparsed = parseDynamicRuleCel(formatted);
  assert.equal(reparsed.ok, true);

  // Disallow unknown / self-editable / non-directory attributes
  const badAttr = parseDynamicRuleCel('phone == "555-0100"');
  assert.equal(badAttr.ok, false);
  const badReading = parseDynamicRuleCel('reading == "Yamada"');
  assert.equal(badReading.ok, false);

  // Depth limit enforced
  let deep: DynamicGroupRule = { op: "eq", attribute: "title", value: "Manager" };
  for (let i = 0; i < 10; i++) deep = { op: "not", rule: deep };
  const deepCheck = validateDynamicGroupRule(deep);
  assert.equal(deepCheck.ok, false);

  // Evaluator handles custom.<key>, startsWith, contains, exists, department_and_below
  const rule: DynamicGroupRule = {
    op: "and",
    rules: [
      { op: "startsWith", attribute: "title", value: "Sales" },
      { op: "department_and_below", attribute: "department_and_below", value: "/Sales" } as unknown as DynamicGroupRule,
    ],
  };
  assert.equal(validateDynamicGroupRule(rule).ok, false, "invalid operator must be refused");

  const validRule: DynamicGroupRule = {
    op: "and",
    rules: [
      { op: "startsWith", attribute: "title", value: "Sales" },
      { op: "eq", attribute: "department_and_below", value: "/Sales" },
      { op: "eq", attribute: "custom.region_tier", value: "tier1" },
      { op: "exists", attribute: "employeeType" },
    ],
  };
  assert.equal(
    evaluateDynamicGroupRule(validRule, {
      userId: "u1",
      name: "Alice",
      title: "Sales Manager",
      employeeType: "FTE",
      departmentIds: new Set(["d-east"]),
      departmentPaths: ["/Sales/East"],
      ancestorDepartmentIds: new Set(["d-sales", "d-east"]),
      ancestorDepartmentPaths: new Set(["/Sales", "/Sales/East"]),
      groupIds: new Set(),
      customAttributes: { region_tier: "tier1" },
    }),
    true,
  );
  assert.equal(
    evaluateDynamicGroupRule(validRule, {
      userId: "u2",
      name: "Bob",
      title: "Sales Manager",
      employeeType: "FTE",
      departmentIds: new Set(["d-eng"]),
      departmentPaths: ["/Engineering"],
      ancestorDepartmentIds: new Set(["d-eng"]),
      ancestorDepartmentPaths: new Set(["/Engineering"]),
      groupIds: new Set(),
      customAttributes: { region_tier: "tier1" },
    }),
    false,
  );
});

test("S.1 validateMinimumGroupSize & suppressSmallGroup enforce hard floor 5 and strip all metrics", () => {
  assert.equal(DEFAULT_MINIMUM_GROUP_SIZE, 10);
  assert.equal(HARD_FLOOR_MINIMUM_GROUP_SIZE, 5);
  assert.equal(validateMinimumGroupSize(3).ok, false);
  assert.equal(validateMinimumGroupSize(4).ok, false);
  assert.equal(validateMinimumGroupSize(5.5).ok, false);
  assert.equal(validateMinimumGroupSize("10").ok, false);
  assert.equal(validateMinimumGroupSize(5).ok, true);
  assert.equal(validateMinimumGroupSize(10).ok, true);

  const suppressed = suppressSmallGroup(7, 10, { acceptanceRate: 0.85, totalCaptures: 42 });
  assert.equal(suppressed.suppressed, true);
  assert.equal(suppressed.headcount, 7);
  assert.equal(suppressed.minimumGroupSize, 10);
  assert.equal(suppressed.message, "Fewer than 10 people");
  assert.equal("acceptanceRate" in suppressed, false);
  assert.equal("totalCaptures" in suppressed, false);

  const allowed = suppressSmallGroup(10, 10, { acceptanceRate: 0.85, totalCaptures: 42 });
  assert.equal(allowed.suppressed, false);
  if (!allowed.suppressed) {
    assert.equal(allowed.acceptanceRate, 0.85);
    assert.equal(allowed.totalCaptures, 42);
  }
});

// ============================================================================
// Dual-DB Integration Suite (SQLite + PostgreSQL, HTTP + MCP)
// ============================================================================

for (const engine of engines) test(`${engine}: BP57 Steps C & D (ROL-BP-AT-05, ROL-BP-AT-06), S.1 Minimum Group Size, admin.me & admin.whoCan`, { timeout: 180_000 }, async (t) => {
  const pg = engine === "postgres" ? await startTestPostgres() : undefined;
  if (pg) t.after(() => pg.stop());

  const server = await accountsServer(t, {
    WORKSPACE_MODULES: "organization,admin,authorization,files,drive,office,chat,calendar,rtc,meet,sites,models,copilot",
    WORKSPACE_DATABASE: engine,
    WORKSPACE_TESTING: "1",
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

  // Seed users: owner + security + services + auditor + salesOps + 8 active cohort members + 1 formula-named user + 1 guest
  const owner = await person("ada", "owner");
  const secAdmin = await person("sec", "member");
  const svcAdmin = await person("svc", "member");
  const auditReader = await person("auditor", "member");
  const deptAdmin = await person("salesops", "member");
  const alice = await person("alice", "member");
  const bob = await person("bob", "member");
  const carol = await person("carol", "member");
  const dave = await person("dave", "member");
  const eve = await person("eve", "member");
  const frank = await person("frank", "member");
  const grace = await person("grace", "member");
  const heidi = await person("heidi", "member");
  const guest = await person("guest1", "guest");

  // Assign prebuilt roles (`Security`, `Services`, `Audit reader`) to test privilege gates accurately.
  await ok("admin.role.assignment.assign", {
    roleId: prebuiltAdminRoleIds[4], // prebuilt:security
    principalKind: "user",
    principalId: "sec",
    scopeKind: "organization",
  }, owner);
  await ok("admin.role.assignment.assign", {
    roleId: prebuiltAdminRoleIds[5], // prebuilt:services
    principalKind: "user",
    principalId: "svc",
    scopeKind: "organization",
  }, owner);
  await ok("admin.role.assignment.assign", {
    roleId: prebuiltAdminRoleIds[6], // prebuilt:audit_reader
    principalKind: "user",
    principalId: "auditor",
    scopeKind: "organization",
  }, owner);

  // Departments: /Sales -> /Sales/East (7 members), /Engineering (4 members)
  const sales = await ok<Department>("organization.department.create", { name: "Sales", code: "SLS" }, owner);
  const east = await ok<Department>("organization.department.create", { name: "East", parentId: sales.id }, owner);
  const eng = await ok<Department>("organization.department.create", { name: "Engineering", code: "ENG" }, owner);

  // Place 7 members in /Sales/East (alice, bob, carol, dave, eve, frank, salesops) and 4 in /Engineering (grace, heidi, sec, svc)
  for (const uid of ["alice", "bob", "carol", "dave", "eve", "frank", "salesops"]) {
    await ok("organization.member.departments.set", { userId: uid, primaryDepartmentId: east.id }, owner);
  }
  for (const uid of ["grace", "heidi", "sec", "svc"]) {
    await ok("organization.member.departments.set", { userId: uid, primaryDepartmentId: eng.id }, owner);
  }

  // Create custom department-scoped admin role for `salesops` (`chat.policy.manage` + `audit.read` on /Sales)
  const salesChatRole = await ok<AdminRole>("admin.role.create", {
    name: "Sales Chat Ops",
    description: "Manage Sales Chat policy and audit",
    privileges: ["chat.policy.manage", "audit.read"],
  }, owner);
  await ok<AdminRoleAssignment>("admin.role.assignment.assign", {
    roleId: salesChatRole.id,
    principalKind: "user",
    principalId: "salesops",
    scopeKind: "department",
    scopes: [{ departmentId: sales.id, includeDescendants: true }],
  }, owner);

  // Standard group with group-assigned admin role (for `admin.me` & `admin.whoCan` group source coverage)
  const secGroup = await ok<Group>("organization.group.save", { name: "Security Group" }, owner);
  await ok("organization.group.add", { id: secGroup.id, kind: "user", member: "heidi" }, owner);
  await ok("admin.role.assignment.assign", {
    roleId: prebuiltAdminRoleIds[6], // prebuilt:audit_reader
    principalKind: "group",
    principalId: secGroup.id,
    scopeKind: "organization",
  }, owner);

  // ============================================================================
  // PART 4a: `admin.me` BEFORE `workspace.mcpAdministration` is turned on
  // (SR-I.2 / Part O.1 — works for ANY active member on HTTP & MCP!)
  // ============================================================================
  const aliceMeHttp = await ok<AdminMeResult>("admin.me", {}, alice);
  assert.equal(aliceMeHttp.userId, "alice");
  assert.equal(aliceMeHttp.isUnrestrictedAdmin, false);
  assert.equal(aliceMeHttp.hasAnyAdminAccess, false);
  assert.deepEqual(aliceMeHttp.roles, []);

  // Even when `workspace.mcpAdministration` is OFF, regular member `alice` can call `admin.me` over MCP!
  const aliceMeMcpRes = await callTool(alice, "admin.me", {});
  assert.equal(Boolean(aliceMeMcpRes.isError), false, `admin.me must work over MCP for regular members: ${JSON.stringify(aliceMeMcpRes)}`);
  const aliceMeMcp = JSON.parse(aliceMeMcpRes.content[0]!.text) as AdminMeResult;
  assert.equal(aliceMeMcp.userId, "alice");
  assert.equal(aliceMeMcp.hasAnyAdminAccess, false);

  const ownerMe = await ok<AdminMeResult>("admin.me", {}, owner);
  assert.equal(ownerMe.isUnrestrictedAdmin, true);
  assert.equal(ownerMe.hasAnyAdminAccess, true);

  const secMe = await ok<AdminMeResult>("admin.me", {}, secAdmin);
  assert.equal(secMe.isUnrestrictedAdmin, false);
  assert.equal(secMe.hasAnyAdminAccess, true);
  assert.ok(secMe.orgWidePrivileges.includes("organization.privacy.manage"));
  assert.ok(secMe.orgWidePrivileges.includes("authorization.review.read"));

  const salesOpsMe = await ok<AdminMeResult>("admin.me", {}, deptAdmin);
  assert.equal(salesOpsMe.isUnrestrictedAdmin, false);
  assert.equal(salesOpsMe.hasAnyAdminAccess, true);
  assert.ok(salesOpsMe.departmentScopes.some((s) => s.privilege === "chat.policy.manage" && s.scopes.some((t) => t.departmentId === sales.id)));

  const heidiMe = await ok<AdminMeResult>("admin.me", {}, heidi);
  assert.ok(heidiMe.roles.some((r) => r.source === "group" && r.viaGroupId === secGroup.id));

  // Now enable MCP administration so administrative tools work over MCP too.
  await ok("admin.setting.change", { key: "workspace.mcpAdministration", value: true, expectedVersion: 0 }, owner);

  // ============================================================================
  // PART 4b: `admin.whoCan` (Part O.6)
  // ============================================================================
  // Regular member cannot call `admin.whoCan`.
  assert.equal((await capability("admin.whoCan", { privilege: "organization.privacy.manage" }, alice)).status, 403);

  const privacyHolders = await ok<AdminWhoCanResult>("admin.whoCan", { privilege: "organization.privacy.manage" }, auditReader);
  assert.equal(privacyHolders.privilege, "organization.privacy.manage");
  assert.ok(privacyHolders.holders.some((h) => h.userId === "ada" && h.via.some((v) => v.source === "workspace_role")));
  assert.ok(privacyHolders.holders.some((h) => h.userId === "sec" && h.via.some((v) => v.source === "direct")));
  assert.ok(!privacyHolders.holders.some((h) => h.userId === "svc"), "Services role must NOT hold organization.privacy.manage");

  // Department-scoped lookup for `chat.policy.manage` at `/Sales/East` includes `salesops` (inherited from `/Sales`), while at `/Engineering` does NOT!
  const eastChatHolders = await ok<AdminWhoCanResult>("admin.whoCan", { privilege: "chat.policy.manage", departmentId: east.id }, owner);
  assert.ok(eastChatHolders.holders.some((h) => h.userId === "salesops" && h.scopeKind === "department"));
  const engChatHolders = await ok<AdminWhoCanResult>("admin.whoCan", { privilege: "chat.policy.manage", departmentId: eng.id }, owner);
  assert.ok(!engChatHolders.holders.some((h) => h.userId === "salesops"));

  // Group-assigned holder appears in `admin.whoCan` for `audit.read`
  const auditHolders = await ok<AdminWhoCanResult>("admin.whoCan", { privilege: "audit.read" }, owner);
  assert.ok(auditHolders.holders.some((h) => h.userId === "heidi" && h.via.some((v) => v.source === "group" && v.groupId === secGroup.id)));

  // Verify `admin.whoCan` works over MCP too and records audit!
  const whoCanMcp = await callTool(owner, "admin.whoCan", { privilege: "organization.privacy.manage" });
  assert.equal(Boolean(whoCanMcp.isError), false);

  // ============================================================================
  // PART 1: BP57 Step C — Dynamic Groups (`ROL-BP-AT-05`)
  // ============================================================================
  // Set Alice's initial title to "Sales manager" and Bob's to "Account executive".
  await ok("organization.member.profile.update", { userId: "alice", title: "Sales manager", costCenter: "CC-100", employeeType: "FTE" }, owner);
  await ok("organization.member.profile.update", { userId: "bob", title: "Account executive", costCenter: "CC-100", employeeType: "Contractor" }, owner);

  // Live Preview before saving!
  const preview = await ok<{ matchCount: number; expression: string; members: { userId: string }[] }>(
    "organization.group.dynamic.preview",
    { expression: 'title == "Sales manager"' },
    owner,
  );
  assert.equal(preview.matchCount, 1);
  assert.deepEqual(preview.members.map((m) => m.userId), ["alice"]);

  // Create dynamic group `"Sales managers"` with rule `title == "Sales manager"`
  const salesMgrs = await ok<{ id: string; kind: string; memberCount: number; expression: string; members: { userId: string }[] }>(
    "organization.group.dynamic.create",
    { name: "Sales managers", expression: 'title == "Sales manager"' },
    owner,
  );
  assert.equal(salesMgrs.kind, "dynamic");
  assert.equal(salesMgrs.memberCount, 1);
  assert.deepEqual(salesMgrs.members.map((m) => m.userId), ["alice"]);

  // ROL-BP-AT-05: SCIM updates Bob's title to "Sales manager" -> Bob AUTOMATICALLY joins dynamic group!
  const scimToken = await ok<{ bearerToken: string; token: { id: string } }>("identity.scim.token.create", { name: "HR SCIM Sync" }, secAdmin);
  const scimHeaders: Headers = {
    authorization: `Bearer ${scimToken.bearerToken}`,
    "content-type": SCIM_CONTENT_TYPE,
  };
  const scimPromote = await server.call("PATCH", scimRoutes.user("bob"), {
    schemas: [scimSchemas.patchOp],
    Operations: [
      { op: "replace", path: "title", value: "Sales manager" },
      { op: "replace", path: "userType", value: "FTE" },
    ],
  }, scimHeaders);
  assert.equal(scimPromote.status, 200, JSON.stringify(scimPromote.body));

  let dynMembers = await ok<GroupMember[]>("organization.group.members", { id: salesMgrs.id }, owner);
  assert.deepEqual(dynMembers.map((m) => m.id).sort(), ["alice", "bob"], "ROL-BP-AT-05: SCIM title update must immediately add Bob to dynamic group");

  // SCIM changes Bob's title back -> Bob AUTOMATICALLY leaves dynamic group!
  const scimDemote = await server.call("PATCH", scimRoutes.user("bob"), {
    schemas: [scimSchemas.patchOp],
    Operations: [{ op: "replace", path: "title", value: "Senior AE" }],
  }, scimHeaders);
  assert.equal(scimDemote.status, 200);
  dynMembers = await ok<GroupMember[]>("organization.group.members", { id: salesMgrs.id }, owner);
  assert.deepEqual(dynMembers.map((m) => m.id), ["alice"], "ROL-BP-AT-05: SCIM title change must immediately remove Bob from dynamic group");

  // Admin-managed custom.<key> + employeeType + department_and_below + memberOf topological recompute!
  await ok("organization.member.customattribute.set", { userId: "carol", attributes: { region_tier: "tier1" } }, owner);
  const listedAttrs = await ok<{ attributes: { key: string; value: unknown }[] }>("organization.member.customattribute.list", { userId: "carol" }, owner);
  assert.ok(listedAttrs.attributes.some((a) => a.key === "region_tier" && a.value === "tier1"));

  const salesSubtreeDyn = await ok<{ id: string; memberCount: number; members: { userId: string }[] }>(
    "organization.group.dynamic.create",
    {
      name: "East Sales Tier1 or Managers",
      expression: `(department_and_below == "${sales.id}" && custom.region_tier == "tier1") || memberOf == "${salesMgrs.id}"`,
    },
    owner,
  );
  assert.deepEqual(salesSubtreeDyn.members.map((m) => m.userId).sort(), ["alice", "carol"]);

  // memberOf cycle refusal (409 conflict): salesMgrs cannot reference salesSubtreeDyn which references salesMgrs!
  const cycleRes = await capability("organization.group.dynamic.update", {
    id: salesMgrs.id,
    expression: `memberOf == "${salesSubtreeDyn.id}"`,
  }, owner);
  assert.equal(cycleRes.status, 409, `Expected 409 for memberOf cycle, got ${cycleRes.status}`);

  // Manual membership mutations on dynamic groups MUST all be refused (409 conflict)!
  assert.equal((await capability("organization.group.add", { id: salesMgrs.id, kind: "user", member: "dave" }, owner)).status, 409);
  assert.equal((await capability("organization.group.remove", { id: salesMgrs.id, kind: "user", member: "alice" }, owner)).status, 409);
  assert.equal((await capability("organization.group.member.add", { id: salesMgrs.id, kind: "user", member: "dave" }, owner)).status, 409);
  assert.equal((await capability("organization.group.member.remove", { id: salesMgrs.id, kind: "user", member: "alice" }, owner)).status, 409);
  assert.equal((await capability("organization.group.join", { id: salesMgrs.id }, dave)).status, 409);
  assert.equal((await capability("organization.group.leave", { id: salesMgrs.id }, alice)).status, 409);
  // SCIM group PATCH on dynamic group refused (409)!
  const scimGroupPatch = await server.call("PATCH", scimRoutes.group(salesMgrs.id), {
    schemas: [scimSchemas.patchOp],
    Operations: [{ op: "add", path: "members", value: [{ value: "dave" }] }],
  }, scimHeaders);
  assert.equal(scimGroupPatch.status, 409);

  // Security invariant: flipping `title` (used by `salesMgrs`) to self-editable MUST be refused (409)!
  const flipEditable = await capability("organization.directory.settings.update", {
    editableFields: ["reading", "phone", "title"],
  }, owner);
  assert.equal(flipEditable.status, 409, `Expected 409 when making dynamic-group attribute self-editable, got ${flipEditable.status}`);
  // And member self-edit of `title` MUST be refused (403)!
  assert.equal((await capability("organization.directory.profile.update", { title: "Sales manager" }, dave)).status, 403);

  // Dynamic group MUST be refused for admin role assignments (direct & nested inside standard group)!
  assert.equal((await capability("admin.role.assignment.assign", {
    roleId: prebuiltAdminRoleIds[6],
    principalKind: "group",
    principalId: salesMgrs.id,
    scopeKind: "organization",
  }, owner)).status, 409);
  const wrapperStdGroup = await ok<Group>("organization.group.save", { name: "Wrapper Group" }, owner);
  await ok("organization.group.add", { id: wrapperStdGroup.id, kind: "group", member: salesMgrs.id }, owner);
  assert.equal((await capability("admin.role.assignment.assign", {
    roleId: prebuiltAdminRoleIds[6],
    principalKind: "group",
    principalId: wrapperStdGroup.id,
    scopeKind: "organization",
  }, owner)).status, 409, "Standard group nesting a dynamic group must also be refused for admin role assignment");

  // Dynamic group WORKS for Drive sharing & IT policy exceptions!
  const dynFolder = await ok<{ id: string }>("drive.folder.create", { name: "Sales Managers Playbook" }, owner);
  await ok("drive.access.grant", { id: dynFolder.id, subject: { kind: "group", id: salesMgrs.id }, role: "editor" }, owner);
  // Alice (in salesMgrs) can read dynFolder; Dave (not in salesMgrs) cannot!
  assert.equal((await capability("drive.file.read", { id: dynFolder.id }, alice)).status, 200);
  assert.equal((await capability("drive.file.read", { id: dynFolder.id }, dave)).status, 404);

  // Revoke SCIM token cleanly.
  await ok("identity.scim.token.revoke", { id: scimToken.token.id }, owner);

  // ============================================================================
  // PART 2: BP57 Step D — App Resource-Role Mappings & Cross-App Access Review (`ROL-BP-AT-06`)
  // ============================================================================
  // 2a. Verify module resource-role mappings are published (`authorization.resourceroles.list`)
  const roleMappings = await ok<{ mappings: { resourceKind: string; roles: { role: string; coreRole: string }[]; note?: string }[] }>(
    "authorization.resourceroles.list",
    {},
    owner,
  );
  const byKind = new Map(roleMappings.mappings.map((m) => [m.resourceKind, m]));
  assert.ok(byKind.get("chat.conversation")?.roles.some((r) => r.role === "owner" && r.coreRole === "manager"));
  assert.ok(byKind.get("meet.meeting")?.roles.some((r) => r.role === "host" && r.coreRole === "manager"));
  assert.ok(byKind.get("calendar.calendar")?.roles.some((r) => r.role === "free_busy" && r.coreRole === "viewer"));
  assert.ok(byKind.get("sites.site")?.roles.length);
  assert.ok(byKind.get("office.document")?.note?.toLowerCase().includes("smart-table") || byKind.get("drive.file")?.roles.length);

  // 2b. Set up `ROL-BP-AT-06` scenario:
  // Functional organization role `"Finance partner"` held by Alice at `/Sales/East`, granted on a Drive folder!
  const financeRole = await ok<OrganizationRole>("organization.role.create", { name: "Finance partner" }, owner);
  await ok("organization.role.holder.assign", {
    roleId: financeRole.id,
    departmentId: east.id,
    userId: "alice",
    scope: "department_and_below",
  }, owner);
  const financeFolder = await ok<{ id: string }>("drive.folder.create", { name: "East Sales Finance Folder" }, owner);
  await ok("drive.access.grant", {
    id: financeFolder.id,
    subject: { kind: ORGANIZATION_ROLE_SUBJECT, id: financeRole.id },
    role: "editor",
  }, owner);

  // Also grant a direct file and a nested-standard-group file to Alice so multiple chains appear!
  const directFile = await ok<{ id: string }>("drive.folder.create", { name: "Direct Brief" }, owner);
  await ok("drive.access.grant", { id: directFile.id, subject: { kind: "user", id: "alice" }, role: "viewer" }, owner);

  // Regular member cannot run Access Review (403); Security & Audit reader CAN (200)!
  assert.equal((await capability("authorization.review.byPerson", { userId: "alice" }, alice)).status, 403);
  assert.equal((await capability("authorization.review.byPerson", { userId: "alice" }, svcAdmin)).status, 403);

  // ROL-BP-AT-06: By person review for Alice shows BOTH the organization-role folder AND the dynamic-group folder with explanations!
  const aliceReview = await ok<AccessReviewByPersonResult>("authorization.review.byPerson", { userId: "alice" }, secAdmin);
  assert.equal(aliceReview.person.userId, "alice");
  const finEntry = aliceReview.entries.find((e) => e.resource.id === financeFolder.id);
  assert.ok(finEntry, `Expected finance folder ${financeFolder.id} in Alice's access review`);
  assert.equal(finEntry.role, "editor");
  const orgRoleSource = finEntry.sources.find((s) => s.via === "organization_role");
  assert.ok(orgRoleSource, "Expected organization_role source on finance folder");
  assert.match(orgRoleSource.explanation, /Finance partner/);
  assert.match(orgRoleSource.explanation, /East/);

  const dynEntry = aliceReview.entries.find((e) => e.resource.id === dynFolder.id);
  assert.ok(dynEntry, "Expected dynamic-group folder in Alice's access review");
  assert.ok(dynEntry.sources.some((s) => s.via === "dynamic_group" && s.ruleExpression?.includes('title == "Sales manager"')));

  const directEntry = aliceReview.entries.find((e) => e.resource.id === directFile.id);
  assert.ok(directEntry && directEntry.sources.some((s) => s.via === "direct"));

  // By subject review for `organization.role` ("Finance partner")
  const roleReview = await ok<AccessReviewBySubjectResult>("authorization.review.bySubject", {
    subjectKind: "organization.role",
    subjectId: financeRole.id,
  }, auditReader);
  assert.equal(roleReview.subject.name, "Finance partner");
  assert.ok(roleReview.grants.some((g) => g.resource.id === financeFolder.id && g.role === "editor"));
  assert.ok(roleReview.people.some((p) => p.userId === "alice" && p.explanation.includes("East")));

  // By subject review for dynamic group (`Sales managers`)
  const dynGroupReview = await ok<AccessReviewBySubjectResult>("authorization.review.bySubject", {
    subjectKind: "group",
    subjectId: salesMgrs.id,
  }, owner);
  assert.ok(dynGroupReview.grants.some((g) => g.resource.id === dynFolder.id));
  assert.ok(dynGroupReview.people.some((p) => p.userId === "alice"));

  // By subject review for `admin.role` (`Sales Chat Ops`)
  const adminRoleReview = await ok<AccessReviewBySubjectResult>("authorization.review.bySubject", {
    subjectKind: "admin.role",
    subjectId: salesChatRole.id,
  }, owner);
  assert.ok(adminRoleReview.people.some((p) => p.userId === "salesops"));

  // Audit export (CSV & JSON) + OWASP formula neutralization check + MCP check!
  const evilRole = await ok<OrganizationRole>("organization.role.create", { name: "=CMD|' /C calc'!A0" }, owner);
  await ok("organization.role.holder.assign", { roleId: evilRole.id, departmentId: null, userId: "alice", scope: "department_and_below" }, owner);
  await ok("drive.access.grant", { id: directFile.id, subject: { kind: ORGANIZATION_ROLE_SUBJECT, id: evilRole.id }, role: "viewer" }, owner);

  const csvExport = await ok<AccessReviewExportResult>("authorization.review.export", {
    mode: "by_person",
    userId: "alice",
    format: "csv",
  }, secAdmin);
  assert.equal(csvExport.format, "csv");
  assert.equal(csvExport.mediaType, "text/csv; charset=utf-8");
  assert.ok(csvExport.rowCount >= 3);
  assert.ok(csvExport.content.includes("'=CMD|"), "CSV export must neutralize formula injection payloads starting with '='");
  assert.ok(csvExport.content.includes("Finance partner"));

  const jsonExportMcp = await callTool(secAdmin, "authorization.review.export", {
    mode: "by_subject",
    subjectKind: "organization.role",
    subjectId: financeRole.id,
    format: "json",
  });
  assert.equal(Boolean(jsonExportMcp.isError), false, `Access review export over MCP failed: ${JSON.stringify(jsonExportMcp)}`);
  const parsedExport = JSON.parse(jsonExportMcp.content[0]!.text) as AccessReviewExportResult;
  assert.equal(parsedExport.format, "json");
  assert.ok(JSON.parse(parsedExport.content).grants.length >= 1);

  // Audit log recorded Access Review queries & exports!
  const reviewAudit = await ok<{ capability: string; outcome: string }[]>("admin.audit.list", { capability: "authorization.review.export" }, owner);
  assert.ok(reviewAudit.some((r) => r.outcome === "done"), "authorization.review.export must be recorded in audit log");

  // ============================================================================
  // PART 3: Part S.1 — Minimum Group Size (`organization.privacy.minimumGroupSize`)
  // ============================================================================
  // Default is 10, hard floor is 5
  const initialPrivacy = await ok<OrganizationPrivacySettings>("organization.privacy.get", {}, secAdmin);
  assert.equal(initialPrivacy.minimumGroupSize, 10);
  assert.equal(initialPrivacy.defaultMinimumGroupSize, 10);
  assert.equal(initialPrivacy.hardFloor, 5);

  // Refuses < 5 (`3`) and non-integer (`5.5`) on HTTP and MCP, via BOTH `organization.privacy.update` AND `admin.setting.change`!
  assert.equal((await capability("organization.privacy.update", { minimumGroupSize: 3 }, owner)).status, 400);
  assert.equal((await capability("organization.privacy.update", { minimumGroupSize: 5.5 }, owner)).status, 400);
  assert.equal((await capability("admin.setting.change", { key: MINIMUM_GROUP_SIZE_SETTING_KEY, value: 3, expectedVersion: 0 }, owner)).status, 400);
  const mcpLow = await callTool(owner, "organization.privacy.update", { minimumGroupSize: 3 });
  assert.equal(Boolean(mcpLow.isError), true, "MCP must refuse minimumGroupSize < 5");

  // `Services` admin (has `admin.settings.manage`, lacks `organization.privacy.manage`) MUST be refused (403) on BOTH paths!
  assert.equal((await capability("organization.privacy.update", { minimumGroupSize: 8 }, svcAdmin)).status, 403);
  assert.equal((await capability("admin.setting.change", { key: MINIMUM_GROUP_SIZE_SETTING_KEY, value: 8, expectedVersion: 0 }, svcAdmin)).status, 403);

  // Seed learning captures across `/Sales/East` (7 active members) and `/Engineering` (4 active members)
  for (const who of [alice, bob, carol, dave, eve, frank, grace, heidi]) {
    await ok("models.learning.capture.record", {
      kind: "ai_outcome",
      app: "copilot",
      outcome: "accepted",
      capabilityIds: ["drive.file.create"],
    }, who);
  }
  // Ensure each member also generates a Drive audit record for `admin.report.*`
  await ok("drive.folder.create", { name: "Alice Doc" }, alice);
  await ok("drive.folder.create", { name: "Grace Doc" }, grace);

  // At default threshold (10):
  // - `/Sales/East` has 7 active members (< 10) -> MUST be suppressed!
  // - `/Engineering` has 4 active members (< 10) -> MUST be suppressed!
  // - Org-wide has 13 active non-guest members (>= 10) -> MUST NOT be suppressed!
  const eastLearning10 = await ok<Record<string, unknown>>("models.learning.stats", { departmentId: east.id }, owner);
  assert.equal(eastLearning10.suppressed, true);
  assert.equal(eastLearning10.headcount, 7);
  assert.equal(eastLearning10.minimumGroupSize, 10);
  assert.equal(eastLearning10.message, "Fewer than 10 people");
  assert.equal("totalCaptures" in eastLearning10, false, "Suppressed learning stats must omit totalCaptures");
  assert.equal("acceptanceRate" in eastLearning10, false, "Suppressed learning stats must omit acceptanceRate");

  // Combined filters (`departmentId: east` + `role: "members"` -> 7 people < 10) MUST be suppressed on BOTH HTTP & MCP!
  const eastTrends10 = await ok<OrganizationTrendReport>("admin.report.trends", { days: 7, departmentId: east.id, role: "members" }, owner);
  assert.equal(eastTrends10.suppressed, true);
  assert.equal(eastTrends10.headcount, 7);
  assert.equal(eastTrends10.message, "Fewer than 10 people");
  assert.equal(eastTrends10.totals, undefined);
  assert.equal(eastTrends10.series, undefined);

  const eastAppsMcp10 = await callTool(owner, "admin.report.apps", { days: 7, departmentId: east.id, role: "members", byDepartment: true });
  assert.equal(Boolean(eastAppsMcp10.isError), false);
  const eastAppsBody10 = JSON.parse(eastAppsMcp10.content[0]!.text) as AppAdoptionReport;
  assert.equal(eastAppsBody10.suppressed, true);
  assert.equal(eastAppsBody10.headcount, 7);
  assert.equal(eastAppsBody10.apps, undefined);
  assert.equal(eastAppsBody10.activeMembers, undefined);
  assert.ok(eastAppsBody10.byDepartment?.every((row) => row.suppressed === true && row.aiAdoptionRate === undefined));

  // Org-wide learning stats (13 active non-guest members >= 10) is NOT suppressed, while `byDepartment` suppresses both small departments!
  const orgLearning10 = await ok<{
    suppressed: boolean;
    headcount: number;
    totalCaptures?: number;
    byDepartment?: { departmentId: string; suppressed: boolean; headcount: number; totalCaptures?: number }[];
  }>("models.learning.stats", { byDepartment: true }, owner);
  assert.equal(orgLearning10.suppressed, false);
  assert.ok(orgLearning10.headcount >= 12);
  assert.ok((orgLearning10.totalCaptures ?? 0) >= 8);
  const engBucket10 = orgLearning10.byDepartment?.find((d) => d.departmentId === eng.id);
  assert.ok(engBucket10 && engBucket10.suppressed === true && engBucket10.headcount === 4 && engBucket10.totalCaptures === undefined);

  // `Security` admin (holds `organization.privacy.manage`) lowers threshold to hard floor `5`!
  const lowered = await ok<OrganizationPrivacySettings>("organization.privacy.update", { minimumGroupSize: 5 }, secAdmin);
  assert.equal(lowered.minimumGroupSize, 5);

  // Audit log recorded the privacy threshold change!
  const privacyAudit = await ok<{ capability: string; outcome: string }[]>("admin.audit.list", { capability: "organization.privacy.update" }, owner);
  assert.ok(privacyAudit.some((r) => r.outcome === "done"));

  // Now with threshold = 5:
  // - `/Sales/East` (7 people >= 5) is REVEALED!
  // - `/Engineering` (4 people < 5) REMAINS SUPPRESSED ("Fewer than 5 people")!
  const eastLearning5 = await ok<{ suppressed: boolean; headcount: number; totalCaptures?: number; acceptanceRate?: number }>(
    "models.learning.stats",
    { departmentId: east.id },
    owner,
  );
  assert.equal(eastLearning5.suppressed, false);
  assert.equal(eastLearning5.headcount, 7);
  assert.ok((eastLearning5.totalCaptures ?? 0) >= 6);
  assert.equal(eastLearning5.acceptanceRate, 1);

  const engLearning5 = await ok<Record<string, unknown>>("models.learning.stats", { departmentId: eng.id }, owner);
  assert.equal(engLearning5.suppressed, true);
  assert.equal(engLearning5.headcount, 4);
  assert.equal(engLearning5.minimumGroupSize, 5);
  assert.equal(engLearning5.message, "Fewer than 5 people");
  assert.equal("totalCaptures" in engLearning5, false);

  const eastTrends5 = await ok<OrganizationTrendReport>("admin.report.trends", { days: 7, departmentId: east.id }, owner);
  assert.equal(eastTrends5.suppressed, false);
  assert.ok(eastTrends5.totals && eastTrends5.totals.totalEvents >= 1);

  // Part S.1 exemption: a person's own learning notice (`models.learning.notice.get`) still works for 1 person!
  const aliceNotice = await ok<{ structureCaptureEnabled: boolean; optOut: { structureOptOut: boolean } }>("models.learning.notice.get", {}, alice);
  assert.equal(aliceNotice.structureCaptureEnabled, true);
  assert.equal(aliceNotice.optOut.structureOptOut, false);

  // Guest still has no access to admin/privacy/review endpoints.
  assert.equal((await capability("organization.privacy.get", {}, guest)).status, 403);
  assert.equal((await capability("authorization.review.byPerson", { userId: "alice" }, guest)).status, 403);
});
