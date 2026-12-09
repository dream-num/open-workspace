import assert from "node:assert/strict";
import { test } from "node:test";
import { ORGANIZATION_ROLE_SUBJECT } from "@open-workspace/core/access";
import type {
  AccessReviewByPersonResult,
  AccessReviewBySubjectResult,
  AccessReviewExportResult,
} from "@open-workspace/core/access-review";
import { escapeCsvCell, type AppAdoptionReport, type OrganizationTrendReport } from "@open-workspace/core/admin-reports";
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
  applyComplementarySuppression,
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

  // Finding #3: prototype keys are rejected in parser & validator and ignored in evaluator
  for (const protoKey of ["constructor", "prototype", "__proto__"]) {
    assert.equal(parseDynamicRuleCel(`custom.${protoKey} exists`).ok, false, `CEL must reject custom.${protoKey}`);
    assert.equal(
      validateDynamicGroupRule({ op: "exists", attribute: `custom.${protoKey}` }).ok,
      false,
      `validator must reject custom.${protoKey}`,
    );
    assert.equal(
      evaluateDynamicGroupRule(
        { op: "exists", attribute: `custom.${protoKey}` },
        {
          userId: "u3",
          name: "Eve",
          departmentIds: new Set(),
          departmentPaths: [],
          ancestorDepartmentIds: new Set(),
          ancestorDepartmentPaths: new Set(),
          groupIds: new Set(),
          customAttributes: {},
        },
      ),
      false,
      `evaluator must not match inherited prototype key custom.${protoKey}`,
    );
  }

  // Finding #11: deeply nested unary negations fail cleanly without stack overflow
  const deepNot = parseDynamicRuleCel(`${"!".repeat(64)}title == "CEO"`);
  assert.equal(deepNot.ok, false, "deep unary negation must fail cleanly");

  // Finding #5: OWASP CSV formula injection neutralization with leading whitespace / control chars
  assert.equal(escapeCsvCell("=1+1"), "'=1+1");
  assert.equal(escapeCsvCell(" =1+1"), "' =1+1");
  assert.equal(escapeCsvCell("\n=1+1"), `"\'\n=1+1"`);
  assert.equal(escapeCsvCell("\t+1+1"), "'\t+1+1");
  assert.equal(escapeCsvCell("\r@SUM(A1)"), `"\'\r@SUM(A1)"`);
  assert.equal(escapeCsvCell("\x00-cmd"), "'\x00-cmd");
  assert.equal(escapeCsvCell("Normal Name"), "Normal Name");
});

test("S.1 validateMinimumGroupSize, suppressSmallGroup & complementary suppression", () => {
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

  // Finding #10: complementary suppression prevents differencing (11 total = 4 small + 7 large at min=5 -> large must also suppress!)
  const overall = new Set(["u1", "u2", "u3", "u4", "u5", "u6", "u7", "u8", "u9", "u10", "u11"]);
  type CompRow = { id: string; suppressed: boolean; headcount: number; minimumGroupSize?: number; message?: string; metric?: number };
  const compRows = applyComplementarySuppression<CompRow>(overall, 5, [
    {
      row: { id: "small", suppressed: true, headcount: 4, minimumGroupSize: 5, message: "Fewer than 5 people" },
      userIds: new Set(["u1", "u2", "u3", "u4"]),
      suppress: () => ({ id: "small", suppressed: true, headcount: 4, minimumGroupSize: 5, message: "Fewer than 5 people" }),
    },
    {
      row: { id: "large", suppressed: false, headcount: 7, metric: 99 },
      userIds: new Set(["u5", "u6", "u7", "u8", "u9", "u10", "u11"]),
      suppress: () => ({ id: "large", suppressed: true, headcount: 7, minimumGroupSize: 5, message: "Suppressed for privacy" }),
    },
  ]);
  assert.equal(compRows.find((r) => r.id === "small")!.suppressed, true);
  assert.equal(compRows.find((r) => r.id === "large")!.suppressed, true, "single visible complement must be complementarily suppressed when remainder < minSize");
  assert.equal(compRows.find((r) => r.id === "large")!.metric, undefined);

  // Round 2 item #2: parent-child strict-subset differencing —
  // /Sales(6) + /Engineering(10) -> {/Platform(7), /Security(3)} at min=5:
  // /Engineering - /Platform = /Security(3) < 5 => /Platform must be complementarily suppressed,
  // while /Engineering(10) and unrelated sibling /Sales(6) remain visible!
  const salesUsers = new Set(["s1", "s2", "s3", "s4", "s5", "s6"]);
  const platformUsers = new Set(["p1", "p2", "p3", "p4", "p5", "p6", "p7"]);
  const securityUsers = new Set(["sec1", "sec2", "sec3"]);
  const engUsers = new Set([...platformUsers, ...securityUsers]);
  const treeOverall = new Set([...salesUsers, ...engUsers]);
  const treeRows = applyComplementarySuppression<CompRow>(treeOverall, 5, [
    {
      row: { id: "sales", suppressed: false, headcount: 6, metric: 60 },
      userIds: salesUsers,
      suppress: () => ({ id: "sales", suppressed: true, headcount: 6, minimumGroupSize: 5, message: "Suppressed for privacy" }),
    },
    {
      row: { id: "engineering", suppressed: false, headcount: 10, metric: 100 },
      userIds: engUsers,
      suppress: () => ({ id: "engineering", suppressed: true, headcount: 10, minimumGroupSize: 5, message: "Suppressed for privacy" }),
    },
    {
      row: { id: "platform", suppressed: false, headcount: 7, metric: 70 },
      userIds: platformUsers,
      suppress: () => ({ id: "platform", suppressed: true, headcount: 7, minimumGroupSize: 5, message: "Suppressed for privacy" }),
    },
    {
      row: { id: "security", suppressed: true, headcount: 3, minimumGroupSize: 5, message: "Fewer than 5 people" },
      userIds: securityUsers,
      suppress: () => ({ id: "security", suppressed: true, headcount: 3, minimumGroupSize: 5, message: "Fewer than 5 people" }),
    },
  ]);
  assert.equal(treeRows.find((r) => r.id === "security")!.suppressed, true);
  assert.equal(treeRows.find((r) => r.id === "platform")!.suppressed, true, "/Platform(7) must be complementarily suppressed so /Engineering(10) - /Platform(7) cannot expose /Security(3)");
  assert.equal(treeRows.find((r) => r.id === "platform")!.metric, undefined);
  assert.equal(treeRows.find((r) => r.id === "engineering")!.suppressed, false, "/Engineering(10) must remain visible once /Platform(7) is suppressed");
  assert.equal(treeRows.find((r) => r.id === "sales")!.suppressed, false, "unrelated sibling /Sales(6) must remain visible");

  // Multi-department overlap with parentResidual === 0: P(12) covered by C1(7) ∪ C2(7) overlapping on suppressed S(2) -> must suppress one child.
  const overlapP = new Set(["o1", "o2", "o3", "o4", "o5", "o6", "o7", "o8", "o9", "o10", "o11", "o12"]);
  const overlapC1 = new Set(["o1", "o2", "o3", "o4", "o5", "o6", "o7"]);
  const overlapC2 = new Set(["o6", "o7", "o8", "o9", "o10", "o11", "o12"]);
  const overlapS = new Set(["o6", "o7"]);
  const overlapRows = applyComplementarySuppression<CompRow>(overlapP, 5, [
    {
      row: { id: "p", suppressed: false, headcount: 12, metric: 120 },
      userIds: overlapP,
      suppress: () => ({ id: "p", suppressed: true, headcount: 12, minimumGroupSize: 5 }),
    },
    {
      row: { id: "c1", suppressed: false, headcount: 7, metric: 70 },
      userIds: overlapC1,
      suppress: () => ({ id: "c1", suppressed: true, headcount: 7, minimumGroupSize: 5 }),
    },
    {
      row: { id: "c2", suppressed: false, headcount: 7, metric: 70 },
      userIds: overlapC2,
      suppress: () => ({ id: "c2", suppressed: true, headcount: 7, minimumGroupSize: 5 }),
    },
    {
      row: { id: "s", suppressed: true, headcount: 2, minimumGroupSize: 5 },
      userIds: overlapS,
      suppress: () => ({ id: "s", suppressed: true, headcount: 2, minimumGroupSize: 5 }),
    },
  ]);
  assert.equal(overlapRows.find((r) => r.id === "p")!.suppressed, false);
  assert.equal(overlapRows.find((r) => r.id === "c1")!.suppressed, true, "overlapping child must be suppressed when C1 + C2 - P would expose S(2)");
  assert.equal(overlapRows.find((r) => r.id === "c2")!.suppressed, false, "remaining complement |P \\ C2| = 5 >= 5 is safe");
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
  // Seed a configured stub model connection so model-gated L/M/R capabilities are ready for BP57 privilege assertions (BP70 / Part P.3).
  await server.database.models.putConnection({
    id: "stub-conn", name: "Stub", preset: "self-hosted", address: "http://127.0.0.1:1/v1",
    private: true, limits: { concurrency: 2, timeoutMs: 30_000 }, enabled: true, version: 1,
    createdAt: Date.now(), changedAt: Date.now(), changedBy: "ada",
  });
  await server.database.models.putModel({
    connection: "stub-conn", model: "stub-chat", name: "Stub Chat",
    capabilities: ["chat", "tools", "structured-output"], corrected: true, enabled: true,
  });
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
  await ok("admin.featureSuites.set", { suiteId: "ai.operations", enabled: true }, owner);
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

// ============================================================================
// Adversarial Security Regression Suite (SQLite + PostgreSQL) — Findings #1-#13
// ============================================================================

for (const engine of engines) test(`${engine}: adversarial security regressions for BP57 Steps C/D, S.1, admin.me and admin.whoCan`, { timeout: 180_000 }, async (t) => {
  const pg = engine === "postgres" ? await startTestPostgres() : undefined;
  if (pg) t.after(() => pg.stop());

  const server = await accountsServer(t, {
    WORKSPACE_MODULES: "organization,admin,authorization,files,drive,office,models,copilot",
    WORKSPACE_DATABASE: engine,
    WORKSPACE_TESTING: "1",
    ...(pg ? { WORKSPACE_DATABASE_URL: await pg.database() } : {}),
  });
  const { capability, mcp, person, app, organization, call } = server;

  const ok = async <T>(id: string, input: object, who: Headers) => {
    const answer = await capability(id, input, who);
    assert.equal(answer.status, 200, `${id}: ${answer.status} ${JSON.stringify(answer.body)}`);
    return answer.body as T;
  };
  const callTool = async (who: Headers, id: string, args: object) =>
    (await mcp("tools/call", { name: toolName(id), arguments: args }, who)).body.result as { isError?: boolean; content: { text: string }[] };

  const owner = await person("ada", "owner");
  // Seed a configured stub model connection so model-gated L/M/R capabilities are ready for adversarial privilege assertions (BP70 / Part P.3).
  await server.database.models.putConnection({
    id: "stub-conn", name: "Stub", preset: "self-hosted", address: "http://127.0.0.1:1/v1",
    private: true, limits: { concurrency: 2, timeoutMs: 30_000 }, enabled: true, version: 1,
    createdAt: Date.now(), changedAt: Date.now(), changedBy: "ada",
  });
  await server.database.models.putModel({
    connection: "stub-conn", model: "stub-chat", name: "Stub Chat",
    capabilities: ["chat", "tools", "structured-output"], corrected: true, enabled: true,
  });
  const auditReader = await person("auditor", "member");
  const reportsReader = await person("analyst", "member");
  const groupsAdmin = await person("grpadmin", "member");
  const deptAdmin = await person("deptadmin", "member");
  const engDeptAdmin = await person("engadmin", "member");
  const multiHolder = await person("multi", "member");
  const groupOwner = await person("gowner", "member");
  const alice = await person("alice", "member");
  const bob = await person("bob", "member");
  const carol = await person("carol", "member");

  // --------------------------------------------------------------------------
  // Finding #1 [HIGH]: Non-administering delegated app token calling admin.me
  // --------------------------------------------------------------------------
  const nonAdminApp = await app("ReadWriteOnlyApp", owner, "read write");
  const appMeHttp = await ok<AdminMeResult>("admin.me", {}, nonAdminApp.headers);
  assert.equal(appMeHttp.isUnrestrictedAdmin, false, "non-administering app token must not report unrestricted admin");
  assert.equal(appMeHttp.hasAnyAdminAccess, false, "non-administering app token must report hasAnyAdminAccess=false");
  assert.deepEqual(appMeHttp.privileges, []);
  assert.deepEqual(appMeHttp.orgWidePrivileges, []);
  assert.deepEqual(appMeHttp.roles, []);

  const appMeMcp = await callTool(nonAdminApp.headers, "admin.me", {});
  assert.equal(Boolean(appMeMcp.isError), false);
  const appMeMcpBody = JSON.parse(appMeMcp.content[0]!.text) as AdminMeResult;
  assert.equal(appMeMcpBody.hasAnyAdminAccess, false, "MCP non-administering app token must report empty standing");
  assert.deepEqual(appMeMcpBody.privileges, []);

  // --------------------------------------------------------------------------
  // Finding #13 [LOW]: audit.read and admin.reports.read can read organization.privacy.get
  // --------------------------------------------------------------------------
  await ok("admin.role.assignment.assign", {
    roleId: prebuiltAdminRoleIds[6], // prebuilt:audit_reader
    principalKind: "user",
    principalId: "auditor",
    scopeKind: "organization",
  }, owner);
  const reportsOnlyRole = await ok<AdminRole>("admin.role.create", {
    name: "Reports Analyst",
    description: "Read-only reports",
    privileges: ["admin.reports.read"],
  }, owner);
  await ok("admin.role.assignment.assign", {
    roleId: reportsOnlyRole.id,
    principalKind: "user",
    principalId: "analyst",
    scopeKind: "organization",
  }, owner);
  const auditorPrivacy = await ok<OrganizationPrivacySettings>("organization.privacy.get", {}, auditReader);
  assert.equal(auditorPrivacy.minimumGroupSize, 10);
  const analystPrivacy = await ok<OrganizationPrivacySettings>("organization.privacy.get", {}, reportsReader);
  assert.equal(analystPrivacy.minimumGroupSize, 10);
  assert.equal((await capability("organization.privacy.update", { minimumGroupSize: 5 }, auditReader)).status, 403);
  assert.equal((await capability("organization.privacy.update", { minimumGroupSize: 5 }, reportsReader)).status, 403);

  // --------------------------------------------------------------------------
  // Setup departments for Findings #2, #7, #9, #10
  // --------------------------------------------------------------------------
  const sales = await ok<Department>("organization.department.create", { name: "Sales" }, owner);
  const eng = await ok<Department>("organization.department.create", { name: "Engineering" }, owner);
  const emptyDept = await ok<Department>("organization.department.create", { name: "LegalEmpty" }, owner);
  const archivedDept = await ok<Department>("organization.department.create", { name: "DeprecatedDept" }, owner);

  // Put 4 people in Engineering and 7 people in Sales (total 11 active non-guest members, 0 unassigned!)
  for (const uid of ["engadmin", "alice", "bob", "carol"]) {
    await ok("organization.member.departments.set", { userId: uid, primaryDepartmentId: eng.id }, owner);
  }
  for (const uid of ["ada", "auditor", "analyst", "grpadmin", "deptadmin", "multi", "gowner"]) {
    await ok("organization.member.departments.set", { userId: uid, primaryDepartmentId: sales.id }, owner);
  }

  // --------------------------------------------------------------------------
  // Finding #3 [HIGH]: Prototype property keys rejected across custom attribute & directory attribute APIs
  // --------------------------------------------------------------------------
  for (const protoKey of ["constructor", "prototype", "__proto__"]) {
    assert.equal(
      (await capability("organization.member.customattribute.set", { userId: "alice", attributes: { [protoKey]: "x" } }, owner)).status,
      400,
      `customattribute.set must reject ${protoKey}`,
    );
    assert.equal(
      (await capability("organization.directory.attribute.save", { key: protoKey, label: "Bad", valueType: "text", selfEditable: false }, owner)).status,
      400,
      `directory.attribute.save must reject ${protoKey}`,
    );
  }

  // --------------------------------------------------------------------------
  // Finding #4 [HIGH] & Finding #6 [HIGH]: Indirect memberOf cycles, open-group memberOf,
  // self-leave refusal, IT-lock backward propagation, group.delete guard, admin.setting.change guard
  // --------------------------------------------------------------------------
  // Open group cannot be referenced in memberOf
  const openGroup = await ok<{ id: string }>("organization.group.create", {
    name: "Open Club",
    settings: { joinPolicy: "open" },
  }, owner);
  assert.equal(
    (await capability("organization.group.dynamic.create", {
      name: "Bad Open Dynamic",
      expression: `memberOf == "${openGroup.id}"`,
    }, owner)).status,
    409,
    "memberOf referencing open group must be refused 409",
  );

  // Create a closed standard group owned by `gowner` (non-admin) with `alice` as member
  const closedStd = await ok<{ id: string }>("organization.group.create", {
    name: "Closed Core",
    settings: { joinPolicy: "invited_only" },
  }, owner);
  await ok("organization.group.member.add", { id: closedStd.id, kind: "user", member: "gowner", role: "owner" }, owner);
  await ok("organization.group.member.add", { id: closedStd.id, kind: "user", member: "alice", role: "member" }, owner);

  // Create dynamic group D referencing `closedStd` via memberOf and `title`
  const dynRef = await ok<{ id: string; members: { userId: string }[] }>("organization.group.dynamic.create", {
    name: "Dynamic Over Core",
    expression: `memberOf == "${closedStd.id}" || title == "Principal"`,
  }, owner);
  assert.ok(dynRef.members.some((m) => m.userId === "alice"));

  // Finding #4: Indirect cycle — nesting `dynRef` into `closedStd` via BOTH group.add AND group.member.add MUST fail 409!
  assert.equal(
    (await capability("organization.group.add", { id: closedStd.id, kind: "group", member: dynRef.id }, owner)).status,
    409,
    "organization.group.add must block indirect dynamic memberOf cycle",
  );
  assert.equal(
    (await capability("organization.group.member.add", { id: closedStd.id, kind: "group", member: dynRef.id }, owner)).status,
    409,
    "organization.group.member.add must block indirect dynamic memberOf cycle",
  );

  // Finding #6: Cannot open joinPolicy on `closedStd` while referenced by `dynRef`
  assert.equal(
    (await capability("organization.group.settings.update", { id: closedStd.id, settings: { joinPolicy: "open" } }, owner)).status,
    409,
    "group.settings.update must refuse opening joinPolicy on memberOf-referenced group",
  );
  assert.equal(
    (await capability("organization.group.settings.update", { id: closedStd.id, settings: { joinPolicy: "ask" } }, owner)).status,
    409,
    "group.settings.update must refuse ask joinPolicy on memberOf-referenced group",
  );

  // Finding #6: Cannot nest an open group inside `closedStd` while referenced by `dynRef`
  assert.equal(
    (await capability("organization.group.add", { id: closedStd.id, kind: "group", member: openGroup.id }, owner)).status,
    409,
    "group.add must refuse nesting open group into memberOf-referenced group",
  );

  // Finding #6: Non-admin member cannot self-leave `closedStd` while referenced by `dynRef`
  assert.equal(
    (await capability("organization.group.leave", { id: closedStd.id }, alice)).status,
    403,
    "group.leave must refuse non-admin self-leave on memberOf-referenced group",
  );
  assert.equal(
    (await capability("organization.group.member.remove", { id: closedStd.id, kind: "user", member: "alice" }, alice)).status,
    403,
    "group.member.remove self-leave must be refused on memberOf-referenced group",
  );

  // Finding #6: IT policy exception on dynamic group `dynRef` locks `closedStd` transitively backwards!
  await ok("admin.setting.change", {
    key: "copilot.agentExternalActions",
    value: "forbidden",
    expectedVersion: 0,
    groupId: dynRef.id,
  }, owner);
  assert.equal(
    (await capability("organization.group.member.add", { id: closedStd.id, kind: "user", member: "bob" }, groupOwner)).status,
    403,
    "non-admin group owner cannot add members to closedStd when referencing dynamic group is IT-locked",
  );

  // Delegated `Groups administrator` (non-unrestricted) cannot delete IT-locked `dynRef` OR `closedStd`!
  await ok("admin.role.assignment.assign", {
    roleId: prebuiltAdminRoleIds[2], // prebuilt:groups_admin
    principalKind: "user",
    principalId: "grpadmin",
    scopeKind: "organization",
  }, owner);
  assert.equal(
    (await capability("organization.group.delete", { id: dynRef.id }, groupsAdmin)).status,
    403,
    "non-unrestricted groups admin cannot delete IT-locked dynamic group",
  );
  assert.equal(
    (await capability("organization.group.delete", { id: closedStd.id }, groupsAdmin)).status,
    403,
    "non-unrestricted groups admin cannot delete group transitively IT-locked via dynamic rule",
  );

  // Finding #6: `admin.setting.preview` and `admin.setting.change` refuse making `title` self-editable while `dynRef` references it!
  assert.equal(
    (await capability("admin.setting.preview", {
      key: "organization.directoryEditableFields",
      value: ["reading", "phone", "title"],
      expectedVersion: 0,
    }, owner)).status,
    409,
    "admin.setting.preview must refuse adding dynamic-group-referenced title to directoryEditableFields",
  );
  assert.equal(
    (await capability("admin.setting.change", {
      key: "organization.directoryEditableFields",
      value: ["reading", "phone", "title"],
      expectedVersion: 0,
    }, owner)).status,
    409,
    "admin.setting.change must refuse adding dynamic-group-referenced title to directoryEditableFields",
  );

  // --------------------------------------------------------------------------
  // Finding #11 [MEDIUM]: CSV import dynamic refusal, SCIM PATCH/PUT dynamic refusal, directory attribute delete refusal
  // --------------------------------------------------------------------------
  const csvDynamic = await ok<{ errors: number; rows: { action: string; error?: string }[] }>(
    "organization.member.import.csv",
    {
      csv: "email,name,groups\ncsvtest@example.com,Csv Test,Dynamic Over Core",
      dryRun: false,
    },
    owner,
  );
  assert.equal(csvDynamic.errors, 1);
  assert.match(csvDynamic.rows[0]?.error ?? "", /dynamic group/i);

  // SCIM PATCH (rename-only) and PUT on dynamic group must be rejected 409!
  const scimIssued = await ok<{ bearerToken: string }>("identity.scim.token.create", { name: "SCIM Guard Test" }, owner);
  const scimHeaders: Headers = { authorization: `Bearer ${scimIssued.bearerToken}`, "content-type": SCIM_CONTENT_TYPE };
  const scimPatchRename = await call("PATCH", `${scimRoutes.groups}/${dynRef.id}`, {
    schemas: [scimSchemas.patchOp],
    Operations: [{ op: "replace", path: "displayName", value: "Hijacked Name" }],
  }, scimHeaders);
  assert.equal(scimPatchRename.status, 409, "SCIM PATCH rename-only on dynamic group must return 409");
  const scimPutDynamic = await call("PUT", `${scimRoutes.groups}/${dynRef.id}`, {
    schemas: [scimSchemas.group],
    displayName: "Hijacked Put",
    members: [],
  }, scimHeaders);
  assert.equal(scimPutDynamic.status, 409, "SCIM PUT on dynamic group must return 409");

  // Directory attribute referenced by active dynamic group cannot be deleted!
  await ok("organization.directory.attribute.save", {
    key: "clearance_lvl",
    label: "Clearance",
    valueType: "text",
    selfEditable: false,
  }, owner);
  const dynAttr = await ok<{ id: string }>("organization.group.dynamic.create", {
    name: "Clearance Holders",
    expression: 'custom.clearance_lvl == "top"',
  }, owner);
  assert.equal(
    (await capability("organization.directory.attribute.delete", { key: "clearance_lvl" }, owner)).status,
    409,
    "directory.attribute.delete must refuse deleting custom attribute used by dynamic group",
  );
  await ok("organization.group.delete", { id: dynAttr.id }, owner);
  await ok("organization.directory.attribute.delete", { key: "clearance_lvl" }, owner);

  // --------------------------------------------------------------------------
  // Finding #7 [HIGH] & Finding #9 [MEDIUM]: admin.whoCan empty out-of-scope dept 403,
  // multi-dept scope non-leakage, archived department cleanup in whoCan/admin.me/Access Review,
  // and multi-assignment explanation merging in Access Review bySubject(admin.role)
  // --------------------------------------------------------------------------
  // Create a department-scopable role carrying `audit.read`
  const deptAuditRole = await ok<AdminRole>("admin.role.create", {
    name: "Department Audit Reader",
    description: "Department-scoped audit reader",
    privileges: ["audit.read"],
  }, owner);
  // Give `deptadmin` department-scoped `audit.read` over `/Sales` only
  await ok("admin.role.assignment.assign", {
    roleId: deptAuditRole.id,
    principalKind: "user",
    principalId: "deptadmin",
    scopeKind: "department",
    scopes: [{ departmentId: sales.id, includeDescendants: true }],
  }, owner);
  // Give `multi` department-scoped `audit.read` over BOTH `/Sales` and `/LegalEmpty` (multi-dept holder)
  await ok("admin.role.assignment.assign", {
    roleId: deptAuditRole.id,
    principalKind: "user",
    principalId: "multi",
    scopeKind: "department",
    scopes: [
      { departmentId: sales.id, includeDescendants: true },
      { departmentId: emptyDept.id, includeDescendants: true },
    ],
  }, owner);
  // Also give `multi` a SECOND assignment of `deptAuditRole` via a group over `/Engineering` (for Finding #9 merging!)
  const engAuditGrp = await ok<{ id: string }>("organization.group.create", {
    name: "Eng Auditors",
    settings: { joinPolicy: "invited_only" },
  }, owner);
  await ok("organization.group.member.add", { id: engAuditGrp.id, kind: "user", member: "multi" }, owner);
  await ok("admin.role.assignment.assign", {
    roleId: deptAuditRole.id,
    principalKind: "group",
    principalId: engAuditGrp.id,
    scopeKind: "department",
    scopes: [{ departmentId: eng.id, includeDescendants: true }],
  }, owner);

  // Give `carol` an assignment over `archivedDept` AND an org role over `archivedDept`, then archive `archivedDept`!
  await ok("admin.role.assignment.assign", {
    roleId: deptAuditRole.id,
    principalKind: "user",
    principalId: "carol",
    scopeKind: "department",
    scopes: [{ departmentId: archivedDept.id, includeDescendants: true }],
  }, owner);
  const archRole = await ok<OrganizationRole>("organization.role.create", {
    name: "Archived Approver",
    description: "Approver on a soon-to-be-archived dept",
  }, owner);
  await ok("organization.role.holder.assign", {
    roleId: archRole.id,
    userId: "carol",
    departmentId: archivedDept.id,
    scope: "department_and_below",
  }, owner);
  await ok("organization.department.archive", { id: archivedDept.id }, owner);

  // Finding #7a: deptAdmin (scoped to Sales) querying empty out-of-scope dept `/LegalEmpty` MUST get 403!
  assert.equal(
    (await capability("admin.whoCan", { privilege: "audit.read", departmentId: emptyDept.id }, deptAdmin)).status,
    403,
    "dept-scoped admin must get 403 on empty out-of-scope department",
  );

  // Finding #7b: deptAdmin querying `/Sales` must NOT see `emptyDept.id` leaked in `multi`'s returned scopes!
  const whoSales = await ok<AdminWhoCanResult>("admin.whoCan", { privilege: "audit.read", departmentId: sales.id }, deptAdmin);
  const multiInWho = whoSales.holders.find((h) => h.userId === "multi");
  assert.ok(multiInWho, "multi should appear in Sales whoCan");
  const leakedEmpty = multiInWho.scopes.some((s) => s.departmentId === emptyDept.id);
  assert.equal(leakedEmpty, false, "whoCan must not leak out-of-scope departmentId from multi-dept holder");

  // Finding #7c: archived department holder `carol` must NOT appear in `admin.whoCan` or `admin.me`!
  const whoAll = await ok<AdminWhoCanResult>("admin.whoCan", { privilege: "audit.read" }, owner);
  assert.equal(whoAll.holders.some((h) => h.userId === "carol"), false, "archived-department assignment must not appear in whoCan");
  const carolMe = await ok<AdminMeResult>("admin.me", {}, carol);
  assert.equal(carolMe.hasAnyAdminAccess, false, "archived-department assignment must not grant standing in admin.me");

  // Finding #9a: archived-department org role holder `carol` must NOT appear in Access Review!
  const archRoleReview = await ok<AccessReviewBySubjectResult>("authorization.review.bySubject", {
    subjectKind: "organization.role",
    subjectId: archRole.id,
  }, owner);
  assert.equal(archRoleReview.people.some((p) => p.userId === "carol"), false, "archived-dept org role holder must be excluded from Access Review");

  // Finding #9b: Access Review bySubject(admin.role) merges ALL active assignments for `multi` AND excludes archived `carol`!
  const auditRoleReview = await ok<AccessReviewBySubjectResult>("authorization.review.bySubject", {
    subjectKind: "admin.role",
    subjectId: deptAuditRole.id,
  }, owner);
  assert.equal(auditRoleReview.people.some((p) => p.userId === "carol"), false, "archived-dept admin role assignment must be excluded from Access Review");
  const multiReview = auditRoleReview.people.find((p) => p.userId === "multi");
  assert.ok(multiReview, "multi must appear in admin.role Access Review");
  assert.ok(multiReview.explanation.includes("directly"), "multi explanation must include direct assignment");
  assert.ok(multiReview.explanation.includes("Eng Auditors"), "multi explanation must also include group assignment");

  // --------------------------------------------------------------------------
  // Finding #2 [HIGH] & Finding #10 [MEDIUM]: S.1 strict enforcement on top-level reports,
  // dept-scoped admin reports, learning capture.list, complementary suppression, declined rate
  // --------------------------------------------------------------------------
  // Lower threshold to 5 so Sales(7) >= 5, Engineering(4) < 5, Total = 11 (complementary remainder 11 - 7 = 4 < 5!)
  await ok("organization.privacy.update", { minimumGroupSize: 5 }, owner);

  // Give `engadmin` department-scoped `admin.reports.read` over `/Engineering` (4 active members < 5)
  const deptReportsRole = await ok<AdminRole>("admin.role.create", {
    name: "Dept Reports Reader",
    description: "Department-scoped reports",
    privileges: ["admin.reports.read"],
  }, owner);
  await ok("admin.role.assignment.assign", {
    roleId: deptReportsRole.id,
    principalKind: "user",
    principalId: "engadmin",
    scopeKind: "department",
    scopes: [{ departmentId: eng.id, includeDescendants: true }],
  }, owner);

  // Generate Drive & Learning activity (including `outcome: "declined"`!)
  await ok("admin.featureSuites.set", { suiteId: "ai.operations", enabled: true }, owner);
  await ok("drive.folder.create", { name: "Eng Work" }, alice);
  await ok("drive.folder.create", { name: "Sales Work" }, owner);
  await ok("models.learning.capture.record", { kind: "ai_outcome", app: "copilot", outcome: "accepted" }, alice);
  await ok("models.learning.capture.record", { kind: "ai_outcome", app: "copilot", outcome: "declined" }, bob);
  await ok("models.learning.capture.record", { kind: "ai_outcome", app: "copilot", outcome: "accepted" }, owner);

  // Finding #2a: Dept-scoped admin over `/Engineering` (4 members < 5) calling reports WITHOUT filter MUST be suppressed!
  const engScopedTrends = await ok<OrganizationTrendReport>("admin.report.trends", { days: 7 }, engDeptAdmin);
  assert.equal(engScopedTrends.suppressed, true, "dept-scoped admin with < minSize scope must be suppressed without filter");
  assert.equal(engScopedTrends.headcount, 4);
  assert.equal(engScopedTrends.totals, undefined);
  assert.equal(engScopedTrends.series, undefined);

  const engScopedApps = await ok<AppAdoptionReport>("admin.report.apps", { days: 7, byDepartment: true }, engDeptAdmin);
  assert.equal(engScopedApps.suppressed, true);
  assert.equal(engScopedApps.apps, undefined);
  assert.ok(engScopedApps.byDepartment?.every((d) => d.departmentId === eng.id), "byDepartment must NEVER include out-of-scope departments for dept-scoped admin");

  // Finding #10a: Complementary suppression on org-wide `admin.report.apps(byDepartment: true)` and `models.learning.stats(byDepartment: true)`:
  // Overall has 11 members (Sales=7, Eng=4, 0 unassigned) at minSize=5 -> remainder 11 - 7 = 4 < 5 -> Sales MUST be complementarily suppressed!
  const orgAppsComp = await ok<AppAdoptionReport>("admin.report.apps", { days: 7, byDepartment: true }, owner);
  assert.equal(orgAppsComp.suppressed, false);
  const salesAppsRow = orgAppsComp.byDepartment?.find((d) => d.departmentId === sales.id);
  const engAppsRow = orgAppsComp.byDepartment?.find((d) => d.departmentId === eng.id);
  assert.equal(engAppsRow?.suppressed, true);
  assert.equal(salesAppsRow?.suppressed, true, "Sales(7) must be complementarily suppressed when overall(11) - Sales(7) = 4 < 5");

  const orgLearningComp = await ok<{
    suppressed: boolean;
    totalCaptures?: number;
    rejectionRate?: number;
    outcomes?: Record<string, number>;
    byDepartment?: { departmentId: string; suppressed: boolean; totalCaptures?: number }[];
  }>("models.learning.stats", { byDepartment: true }, owner);
  assert.equal(orgLearningComp.suppressed, false);
  // Finding #10b: `declined` outcome must be counted in `outcomes.declined` & `rejectionRate`!
  assert.equal(orgLearningComp.outcomes?.declined, 1, "declined outcome must be recorded in outcomes");
  assert.equal(orgLearningComp.rejectionRate, 0.3333, "rejectionRate must include declined outcomes (1/3)");
  assert.equal(
    orgLearningComp.byDepartment?.find((d) => d.departmentId === sales.id)?.suppressed,
    true,
    "learning stats byDepartment must also apply complementary suppression",
  );

  // Finding #2b & Round 2 #1: `models.learning.capture.list` strips `userId` AND strips `departmentId`
  // of any suppressed or complementarily suppressed department, and suppresses direct cohort queries < minSize!
  const orgCaptures = await ok<{ suppressed: boolean; captures: Record<string, unknown>[] }>("models.learning.capture.list", {}, owner);
  assert.equal(orgCaptures.suppressed, false);
  assert.ok(orgCaptures.captures.length >= 3);
  for (const row of orgCaptures.captures) {
    assert.equal("userId" in row, false, "models.learning.capture.list must strip userId");
    assert.notEqual(row.departmentId, eng.id, "models.learning.capture.list({}) must not leak departmentId of suppressed < minSize department");
    assert.notEqual(row.departmentId, sales.id, "models.learning.capture.list({}) must not leak departmentId of complementarily suppressed department");
  }
  const smallCaptures = await ok<{ suppressed: boolean; headcount: number; captures: unknown[] }>(
    "models.learning.capture.list",
    { departmentId: eng.id },
    owner,
  );
  assert.equal(smallCaptures.suppressed, true, "models.learning.capture.list must suppress cohorts < minSize");
  assert.equal(smallCaptures.headcount, 4);
  assert.deepEqual(smallCaptures.captures, []);
  const compSalesCaptures = await ok<{ suppressed: boolean; headcount: number; captures: unknown[] }>(
    "models.learning.capture.list",
    { departmentId: sales.id },
    owner,
  );
  assert.equal(compSalesCaptures.suppressed, true, "models.learning.capture.list must also suppress complementarily suppressed department");
  assert.equal(compSalesCaptures.headcount, 7);
  assert.deepEqual(compSalesCaptures.captures, []);

  // Finding #2c: Small second org (only 2 active members < 10) is suppressed at top level on trends, apps, and capture.list!
  await organization("tiny-org", "Tiny Org");
  const tinyOwner = await person("tiny-ada", "owner", "tiny-org");
  await person("tiny-bob", "member", "tiny-org");
  await ok("admin.featureSuites.set", { suiteId: "ai.operations", enabled: true }, tinyOwner);
  const tinyTrends = await ok<OrganizationTrendReport>("admin.report.trends", { days: 7 }, tinyOwner);
  assert.equal(tinyTrends.suppressed, true, "small org top-level trends must be suppressed");
  assert.equal(tinyTrends.totals, undefined);
  const tinyApps = await ok<AppAdoptionReport>("admin.report.apps", { days: 7 }, tinyOwner);
  assert.equal(tinyApps.suppressed, true, "small org top-level apps must be suppressed");
  assert.equal(tinyApps.apps, undefined);
  const tinyCaptures = await ok<{ suppressed: boolean; captures: unknown[] }>("models.learning.capture.list", {}, tinyOwner);
  assert.equal(tinyCaptures.suppressed, true, "small org top-level capture.list must be suppressed");
  assert.deepEqual(tinyCaptures.captures, []);
});
