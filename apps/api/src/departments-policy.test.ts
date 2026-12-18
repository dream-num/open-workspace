import assert from "node:assert/strict";
import { test } from "node:test";
import { toolName } from "@open-workspace/core/capability";
import type { AdminScope, Department } from "@open-workspace/core/departments";
import type { Group } from "@open-workspace/core/organization";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { accountsServer, type Headers } from "./testing.ts";

/*
 * BP51 Step B — Departments policy layer, ordered IT group exceptions, safety floors, IT-locked groups,
 * removal of W16 group administrators, delegated department administrators, and directory visibility
 * (decision 0074; DEP-013 to DEP-021, DEP-028, DEP-029; DAT-05 to DAT-09), over HTTP and MCP on both
 * SQLite and PostgreSQL.
 */

const engines = ["sqlite", "postgres"] as const;

interface SettingRow {
  key: string;
  floor?: boolean;
  effective: {
    key: string;
    value?: unknown;
    source: string;
    sourceDepartment?: string;
    sourceGroups?: string[];
    sourceGroupRank?: number;
    locked?: { by: string; reason: string; departmentId?: string; groupId?: string };
  };
  own?: { value?: unknown; lock?: string; version: number };
}

for (const engine of engines) test(`${engine}: department policy inheritance, locks, IT group exceptions, safety floors, delegated admin and directory visibility (DAT-05 to DAT-09)`, { timeout: 180_000 }, async (t) => {
  const pg = engine === "postgres" ? await startTestPostgres() : undefined;
  if (pg) t.after(() => pg.stop());
  const server = await accountsServer(t, {
    WORKSPACE_MODULES: "organization,admin,authorization,models,copilot",
    WORKSPACE_DATABASE: engine,
    WORKSPACE_COPILOT_AGENT_EXTERNAL_ACTIONS: "allowed",
    ...(pg ? { WORKSPACE_DATABASE_URL: await pg.database() } : {}),
  });
  const { capability, mcp, person, app, database } = server;

  const ok = async <T>(id: string, input: object, who: Headers) => {
    const answer = await capability(id, input, who);
    assert.equal(answer.status, 200, `${id}: ${answer.status} ${JSON.stringify(answer.body)}`);
    return answer.body as T;
  };
  const callTool = async (who: Headers, id: string, args: object) =>
    (await mcp("tools/call", { name: toolName(id), arguments: args }, who)).body.result as { isError?: boolean; content: { text: string }[] };

  const ada = await person("ada", "owner");
  const grace = await person("grace", "member");
  const lee = await person("lee", "member");
  const kai = await person("kai", "member");
  const maya = await person("maya", "member");

  // Enable MCP administration for testing MCP paths too.
  await ok("admin.setting.change", { key: "workspace.mcpAdministration", value: true, expectedVersion: 0 }, ada);

  // Technical control and the root business approval chain are independent.
  const signatories = async () => (await ok<{ headIds?: string[] }>("organization.organization.get", {}, ada)).headIds;
  assert.deepEqual(await signatories(), []);
  await ok("organization.organization.update", { headIds: ["grace", "lee"], expectedHeadIds: [] }, ada);
  assert.deepEqual(await signatories(), ["grace", "lee"]);
  assert.equal((await capability("organization.organization.update", { headIds: ["kai"] }, grace)).status, 403);
  assert.equal((await capability("organization.organization.update", { headIds: ["kai"], expectedHeadIds: [] }, ada)).status, 409);
  assert.equal((await capability("organization.organization.update", { headIds: ["unknown"] }, ada)).status, 400);
  assert.deepEqual(await signatories(), ["grace", "lee"]);
  await ok("organization.member.update", { userId: "lee", state: "suspended" }, ada);
  assert.deepEqual(await signatories(), ["grace"]);
  await ok("organization.member.update", { userId: "lee", state: "active" }, ada);
  assert.deepEqual(await signatories(), ["grace"]);
  await ok("organization.organization.update", { headIds: [] }, ada);

  // Build 3-level tree: Sales -> EMEA -> Enterprise, plus sibling Engineering.
  const sales = await ok<Department>("organization.department.create", { name: "Sales", code: "SLS" }, ada);
  const emea = await ok<Department>("organization.department.create", { name: "EMEA", parentId: sales.id }, ada);
  const enterprise = await ok<Department>("organization.department.create", { name: "Enterprise", parentId: emea.id }, ada);
  const engineering = await ok<Department>("organization.department.create", { name: "Engineering", code: "ENG" }, ada);

  // Assign members: lee -> primary=Enterprise, secondary=Engineering; kai -> primary=Engineering, secondary=Sales; ada (owner) -> primary=Enterprise; maya -> primary=EMEA.
  await ok("organization.member.departments.set", { userId: "lee", primaryDepartmentId: enterprise.id, secondaryDepartmentIds: [engineering.id] }, ada);
  await ok("organization.member.departments.set", { userId: "kai", primaryDepartmentId: engineering.id, secondaryDepartmentIds: [sales.id] }, ada);
  await ok("organization.member.departments.set", { userId: "ada", primaryDepartmentId: enterprise.id }, ada);
  await ok("organization.member.departments.set", { userId: "maya", primaryDepartmentId: emea.id }, ada);

  const userEffective = async (who: Headers, key: string) => {
    const rows = await ok<SettingRow[]>("admin.setting.list", { scope: "user" }, who);
    const found = rows.find((row) => row.key === key);
    assert.ok(found, `setting ${key} should appear in user scope`);
    return found.effective;
  };

  // --- DAT-05: Policy inheritance via primary department (3 levels down), secondary ignored, ancestor & org locks ---
  await ok("admin.setting.change", { departmentId: sales.id, key: "copilot.agentDailyBudget", value: 250, expectedVersion: 0 }, ada);
  await ok("admin.setting.change", { departmentId: engineering.id, key: "copilot.agentDailyBudget", value: 900, expectedVersion: 0 }, ada);

  // Lee inherits 250 from Sales (primary chain Sales -> EMEA -> Enterprise); secondary Engineering (900) does NOT apply.
  const leeFromSales = await userEffective(lee, "copilot.agentDailyBudget");
  assert.equal(leeFromSales.value, 250);
  assert.equal(leeFromSales.source, "department");
  assert.equal(leeFromSales.sourceDepartment, sales.id);

  // Drafts are evaluated for the real members. A rollback must restore both the primary and secondary groups.
  const assignment = { primaryDepartmentId: engineering.id, secondaryDepartmentIds: [] };
  const preview = await ok<{ settings: (SettingRow & { next: { value: unknown } })[]; groups: string[]; nextGroups: string[] }>(
    "admin.setting.member", { userId: "lee", assignment }, ada);
  const budget = preview.settings.find(row => row.key === "copilot.agentDailyBudget")!;
  assert.equal(budget.effective.value, 250);
  assert.equal(budget.next.value, 900);
  assert.ok(preview.groups.length > preview.nextGroups.length);
  assert.equal((await capability("admin.setting.member", { userId: "lee" }, grace)).status, 403);
  await ok("authorization.review.byPerson", { userId: "lee", assignment }, ada);
  const current = await ok<{ groups: string[] }>("admin.setting.member", { userId: "lee" }, ada);
  assert.deepEqual(current.groups.sort(), preview.groups.sort());
  assert.equal((await userEffective(lee, "copilot.agentDailyBudget")).value, 250);
  const impact = await ok<{ impact: { changed: number; evaluated: number } }>("admin.setting.preview", {
    departmentId: sales.id, key: "copilot.agentDailyBudget", value: 275, expectedVersion: 1, includeImpact: true,
  }, ada);
  assert.equal(impact.impact.evaluated, 3);
  assert.equal(impact.impact.changed, 3);

  // Closer ancestor EMEA overrides Sales to 150.
  await ok("admin.setting.change", { departmentId: emea.id, key: "copilot.agentDailyBudget", value: 150, expectedVersion: 0 }, ada);
  const leeFromEmea = await userEffective(lee, "copilot.agentDailyBudget");
  assert.equal(leeFromEmea.value, 150);
  assert.equal(leeFromEmea.source, "department");
  assert.equal(leeFromEmea.sourceDepartment, emea.id);

  // Organization lock stops department overrides below it.
  await ok("admin.setting.change", { key: "copilot.agentMemory", value: false, lock: "Org compliance lock", expectedVersion: 0 }, ada);
  assert.equal((await capability("admin.setting.change", { departmentId: sales.id, key: "copilot.agentMemory", value: true, expectedVersion: 0 }, ada)).status, 403);
  const lockedMem = await userEffective(lee, "copilot.agentMemory");
  assert.equal(lockedMem.value, false);
  assert.equal(lockedMem.locked?.by, "organization");
  assert.equal(lockedMem.locked?.reason, "Org compliance lock");

  // Ancestor department lock stops child department overrides.
  await ok("admin.setting.change", { departmentId: sales.id, key: "copilot.agentProactive", value: false, lock: "Sales policy lock", expectedVersion: 0 }, ada);
  assert.equal((await capability("admin.setting.change", { departmentId: emea.id, key: "copilot.agentProactive", value: true, expectedVersion: 0 }, ada)).status, 403);
  const lockedPro = await userEffective(lee, "copilot.agentProactive");
  assert.equal(lockedPro.locked?.by, "department");
  assert.equal(lockedPro.locked?.departmentId, sales.id);

  // --- DAT-07: Ordered IT group exceptions, loosening department values, IT-locked groups, W16 removal ---
  // W16 group administrator capabilities are gone.
  assert.equal((await capability("organization.group.admin.add", { groupId: "g", userId: "grace" }, ada)).status, 404);
  assert.equal((await capability("organization.group.admin.groups", {}, grace)).status, 404);

  const managed = await ok<Group>("organization.group.save", { name: "IT only", policyOnly: true }, ada);
  await ok("organization.group.add", { id: managed.id, kind: "user", member: "lee" }, ada);
  assert.equal((await ok<Group[]>("organization.group.list", {}, lee)).some(group => group.id === managed.id), false);
  assert.equal((await capability("organization.group.get", { id: managed.id }, lee)).status, 404);
  assert.equal((await capability("organization.group.members.expanded", { id: managed.id }, lee)).status, 404);
  await ok("organization.group.members.expanded", { id: managed.id }, ada);
  const vip = await ok<Group>("organization.group.save", { name: "VIP" }, ada);
  const pilot = await ok<Group>("organization.group.save", { name: "Pilot" }, ada);
  await ok("organization.group.add", { id: vip.id, kind: "user", member: "lee" }, ada);
  await ok("organization.group.add", { id: pilot.id, kind: "user", member: "lee" }, ada);

  // Group exceptions can loosen non-floor department setting (150 -> 500 or 300).
  await ok("admin.setting.change", { groupId: vip.id, key: "copilot.agentDailyBudget", value: 500, expectedVersion: 0 }, ada);
  await ok("admin.setting.change", { groupId: pilot.id, key: "copilot.agentDailyBudget", value: 300, expectedVersion: 0 }, ada);

  // Define exception order: Pilot beats VIP.
  const order1 = await ok<{ groupIds: string[]; version: number }>("admin.setting.exception.order.set", {
    key: "copilot.agentDailyBudget", groupIds: [pilot.id, vip.id], expectedVersion: 0,
  }, ada);
  assert.deepEqual(order1.groupIds, [pilot.id, vip.id]);
  const leePilotWins = await userEffective(lee, "copilot.agentDailyBudget");
  assert.equal(leePilotWins.value, 300);
  assert.equal(leePilotWins.source, "group");
  assert.deepEqual(leePilotWins.sourceGroups, [pilot.id]);
  assert.equal(leePilotWins.sourceGroupRank, 1);

  // Reorder: VIP beats Pilot -> lee gets 500 (loosening EMEA's 150!).
  await ok("admin.setting.exception.order.set", {
    key: "copilot.agentDailyBudget", groupIds: [vip.id, pilot.id], expectedVersion: 1,
  }, ada);
  const leeVipWins = await userEffective(lee, "copilot.agentDailyBudget");
  assert.equal(leeVipWins.value, 500);
  assert.equal(leeVipWins.source, "group");
  assert.deepEqual(leeVipWins.sourceGroups, [vip.id]);
  assert.equal(leeVipWins.sourceGroupRank, 1);

  // Groups carrying IT exceptions report membershipLocked: true with locking setting keys (DEP-017).
  const groupsWithLock = await ok<Group[]>("organization.group.list", {}, ada);
  const vipListed = groupsWithLock.find((g) => g.id === vip.id)!;
  assert.equal(vipListed.membershipLocked, true);
  assert.deepEqual(vipListed.membershipLockSettings, ["copilot.agentDailyBudget"]);
  // Non-IT user cannot change membership of an IT-locked group and sees why.
  const lockedAdd = await capability("organization.group.add", { id: vip.id, kind: "user", member: "maya" }, grace);
  assert.equal(lockedAdd.status, 403);
  assert.match(String((lockedAdd.body as { message?: string }).message ?? ""), /locked to IT administrators/);
  assert.doesNotMatch(String((lockedAdd.body as { message?: string }).message ?? ""), /copilot\.agentDailyBudget/);

  // Removing the last exception unlocks membership.
  await ok("admin.setting.change", { groupId: vip.id, key: "copilot.agentDailyBudget", expectedVersion: 1 }, ada);
  const groupsAfterReset = await ok<Group[]>("organization.group.list", {}, ada);
  assert.equal(groupsAfterReset.find((g) => g.id === vip.id)?.membershipLocked, false);

  // --- DAT-08: Safety floors cannot be loosened by department settings or IT group exceptions ---
  await ok("admin.setting.change", { key: "copilot.agentExternalActions", value: "ask", expectedVersion: 0 }, ada);
  await ok("admin.setting.change", { key: "copilot.agentDestructiveActions", value: "forbidden", expectedVersion: 0 }, ada);

  // Department and group cannot loosen safety floors.
  assert.equal((await capability("admin.setting.change", { departmentId: sales.id, key: "copilot.agentExternalActions", value: "allowed", expectedVersion: 0 }, ada)).status, 403);
  assert.equal((await capability("admin.setting.change", { groupId: vip.id, key: "copilot.agentExternalActions", value: "allowed", expectedVersion: 0 }, ada)).status, 403);
  assert.equal((await capability("admin.setting.change", { departmentId: sales.id, key: "copilot.agentDestructiveActions", value: "ask", expectedVersion: 0 }, ada)).status, 403);
  assert.equal((await capability("admin.setting.change", { groupId: pilot.id, key: "copilot.agentDestructiveActions", value: "ask", expectedVersion: 0 }, ada)).status, 403);

  // Tightening a safety floor works, and across two groups strictest ALWAYS wins even against exception order.
  await ok("admin.setting.change", { groupId: vip.id, key: "copilot.agentExternalActions", value: "ask", expectedVersion: 0 }, ada);
  await ok("admin.setting.change", { groupId: pilot.id, key: "copilot.agentExternalActions", value: "forbidden", expectedVersion: 0 }, ada);
  await ok("admin.setting.exception.order.set", { key: "copilot.agentExternalActions", groupIds: [vip.id, pilot.id], expectedVersion: 0 }, ada);
  const floorEff = await userEffective(lee, "copilot.agentExternalActions");
  assert.equal(floorEff.value, "forbidden", "safety floor always takes the strictest value across groups");

  // --- DAT-06: Delegated department administrators, strict boundaries, org admin immunity, audit & revocation ---
  const scope = await ok<AdminScope>("organization.adminscope.assign", {
    principalKind: "user",
    principalId: "grace",
    role: "sales_admin",
    scopes: [{ departmentId: sales.id, includeDescendants: true }],
    privileges: ["people.manage", "departments.manage", "departments.membership", "settings.department", "reports.read", "adminscopes.manage"],
  }, ada);
  assert.equal(scope.role, "sales_admin");

  // Grace sees her own scope via mine: true.
  const myScopes = await ok<{ scopes: AdminScope[] }>("organization.adminscope.list", { mine: true }, grace);
  assert.equal(myScopes.scopes.length, 1);

  // Grace CAN manage sub-departments, members, and unlocked settings inside Sales subtree.
  const north = await ok<Department>("organization.department.create", { name: "North", parentId: emea.id }, grace);
  assert.equal(north.parentId, emea.id);
  const updatedLee = await ok<{ title?: string }>("organization.member.profile.update", { userId: "lee", title: "Account Executive" }, grace);
  assert.equal(updatedLee.title, "Account Executive");
  await ok("admin.setting.change", { departmentId: north.id, key: "copilot.agentDailyBudget", value: 120, expectedVersion: 0 }, grace);

  // Grace's delegated acts are audited with adminScope metadata (DEP-020).
  const graceAudit = await database.work.audit.list({ workspace: "default", actor: "grace", capability: "organization.member.profile.update", limit: 10 });
  assert.ok(graceAudit.some((entry) => entry.outcome === "done" && entry.operation?.adminScope?.scopeId === scope.id));

  // Grace CANNOT act outside Sales, create top-level departments, touch Engineering/kai (secondary Sales only!), touch org admin ada, or touch org locks/groups/domains.
  assert.equal((await capability("organization.department.create", { name: "TopSecret", parentId: null }, grace)).status, 403);
  assert.equal((await capability("organization.department.update", { id: engineering.id, name: "Hacked" }, grace)).status, 403);
  assert.equal((await capability("organization.department.move", { id: north.id, parentId: engineering.id }, grace)).status, 403);
  assert.equal((await capability("organization.member.profile.update", { userId: "kai", title: "Nope" }, grace)).status, 403, "secondary department does not put kai in scope");
  assert.equal((await capability("organization.member.profile.update", { userId: "ada", title: "Nope" }, grace)).status, 403, "org owner is never within a department admin's reach");
  assert.equal((await capability("organization.member.update", { userId: "lee", role: "admin" }, grace)).status, 403, "cannot escalate org role");
  assert.equal((await capability("admin.setting.change", { departmentId: sales.id, key: "copilot.agentMemory", value: true, expectedVersion: 0 }, grace)).status, 403, "org lock blocks dept admin");
  assert.equal((await capability("admin.setting.change", { groupId: vip.id, key: "copilot.agentDailyBudget", value: 10, expectedVersion: 2 }, grace)).status, 403, "dept admin cannot edit arbitrary group exceptions");
  assert.equal((await capability("organization.domain.add", { domain: "evil.example" }, grace)).status, 403, "domains cannot be delegated");

  // Sub-delegation: Grace can sub-delegate EMEA to maya with a subset of privileges, but cannot widen to Engineering or add privileges she lacks.
  const subScope = await ok<AdminScope>("organization.adminscope.assign", {
    principalKind: "user", principalId: "maya", role: "emea_helper",
    scopes: [{ departmentId: emea.id, includeDescendants: true }],
    privileges: ["people.manage"],
  }, grace);
  assert.equal(subScope.principalId, "maya");
  assert.equal((await capability("organization.adminscope.assign", {
    principalKind: "user", principalId: "maya", scopes: [{ departmentId: engineering.id, includeDescendants: true }], privileges: ["people.manage"],
  }, grace)).status, 403);
  assert.equal((await capability("organization.adminscope.assign", {
    principalKind: "user", principalId: "maya", scopes: [{ departmentId: emea.id, includeDescendants: true }], privileges: ["groups.department"],
  }, grace)).status, 403, "cannot grant a privilege caller does not hold");
  await ok("organization.adminscope.revoke", { id: subScope.id }, grace);

  // Scoped audit log: Grace with reports.read sees in-scope actors, never kai (out of scope).
  await ok("organization.people.search", { query: "Ada" }, kai);
  const scopedAudit = await ok<{ actor: { id: string } }[]>("admin.audit.list", { limit: 50 }, grace);
  assert.equal(scopedAudit.some((entry) => entry.actor.id === "kai"), false, "out-of-scope actor must not appear in dept admin audit");

  // Moving a sub-department out of Sales immediately removes Grace's authority over it and its members, and emits policy.changed!
  await ok("organization.department.move", { id: enterprise.id, parentId: engineering.id }, ada);
  assert.equal((await capability("organization.department.update", { id: enterprise.id, name: "StillMine?" }, grace)).status, 403);
  assert.equal((await capability("organization.member.profile.update", { userId: "lee", title: "StillMine?" }, grace)).status, 403);
  const policyMovedEvents = await database.work.outbox.list({ workspace: "default", type: "organization.department.policy.changed", limit: 10 });
  assert.ok(policyMovedEvents.length >= 1, "moving a department with ancestor policies emits organization.department.policy.changed");

  // Revoking Grace's scope immediately revokes authority over Sales and EMEA.
  await ok("organization.adminscope.revoke", { id: scope.id }, ada);
  assert.equal((await capability("organization.department.update", { id: emea.id, name: "AfterRevoke" }, grace)).status, 403);
  assert.equal((await capability("admin.setting.change", { departmentId: emea.id, key: "copilot.agentDailyBudget", value: 99, expectedVersion: 1 }, grace)).status, 403);

  // --- DAT-09: Directory visibility enforced across HTTP, MCP and CSV export while name lookup works ---
  // Configure own_and_descendants on Engineering (where kai and lee now live).
  await ok("admin.setting.change", { departmentId: engineering.id, key: "organization.directoryVisibility", value: "own_and_descendants", expectedVersion: 0 }, ada);

  // Kai (primary=Engineering, secondary=Sales) sees Engineering+Enterprise and Sales+EMEA+North? Let's test lee (primary=Enterprise, secondary=Engineering) vs maya (primary=EMEA).
  // Set organization-wide own_and_descendants so maya (only in EMEA) cannot see Engineering or Sales!
  await ok("admin.setting.change", { key: "organization.directoryVisibility", value: "own_and_descendants", expectedVersion: 0 }, ada);
  const mayaDepts = await ok<{ departments: Department[] }>("organization.department.list", {}, maya);
  const mayaDeptIds = mayaDepts.departments.map((d) => d.id);
  assert.ok(mayaDeptIds.includes(emea.id) && mayaDeptIds.includes(north.id), "maya sees EMEA and its child North");
  assert.equal(mayaDeptIds.includes(engineering.id), false, "maya cannot see Engineering");
  assert.equal(mayaDeptIds.includes(sales.id), false, "maya cannot see parent Sales");

  // Direct get and members on hidden department return 404 (not leaked).
  assert.equal((await capability("organization.department.get", { id: engineering.id }, maya)).status, 404);
  assert.equal((await capability("organization.department.members", { id: engineering.id }, maya)).status, 404);

  // Enforced identically over MCP!
  const mayaApp = await app("Maya's assistant", maya, "read");
  const mcpList = await callTool(mayaApp.headers, "organization.department.list", {});
  assert.equal(mcpList.isError ?? false, false);
  const mcpDepts = JSON.parse(mcpList.content[0].text).departments as Department[];
  assert.equal(mcpDepts.some((d) => d.id === engineering.id), false, "MCP hides Engineering too");
  const mcpGetHidden = await callTool(mayaApp.headers, "organization.department.get", { id: engineering.id });
  assert.equal(mcpGetHidden.isError, true, "MCP refuses hidden department");

  // CSV export strips hidden departments and refuses filtering by a hidden department.
  const exported = await ok<{ csv: string; includeDepartments: boolean }>("organization.directory.export", {}, maya);
  assert.equal(exported.includeDepartments, true);
  assert.equal(exported.csv.includes("Engineering"), false, "hidden Engineering must not leak in CSV export");
  assert.equal(exported.csv.includes("EMEA"), true, "visible EMEA appears in CSV export");
  assert.equal((await capability("organization.directory.export", { departmentId: engineering.id }, maya)).status, 404);

  // Name lookup continues to work where allowed!
  const foundPeople = await ok<{ results: { id: string }[] }>("organization.people.search", { query: "kai" }, maya);
  assert.ok(foundPeople.results.some((p) => p.id === "kai"), "name lookup still finds colleague");

  // Organization admin still sees ALL departments regardless of visibility setting.
  const adaDepts = await ok<{ departments: Department[] }>("organization.department.list", {}, ada);
  assert.ok(adaDepts.departments.some((d) => d.id === engineering.id) && adaDepts.departments.some((d) => d.id === sales.id));

  // --- Cross-organization isolation: scopes, department policies and exception orders never leak across workspaces ---
  await server.organization("other-org", "Other Org");
  const otherOwner = await person("other-owner", "owner", "other-org");
  const otherDept = await ok<Department>("organization.department.create", { name: "Other Sales" }, otherOwner);
  // Org A cannot read or change Org B's department settings, nor assign a scope targeting Org B's department.
  assert.equal((await capability("admin.setting.list", { scope: "department", departmentId: otherDept.id }, ada)).status, 404);
  assert.equal((await capability("admin.setting.change", { departmentId: otherDept.id, key: "copilot.agentDailyBudget", value: 10, expectedVersion: 0 }, ada)).status, 404);
  assert.equal((await capability("organization.adminscope.assign", {
    principalKind: "user", principalId: "grace", scopes: [{ departmentId: otherDept.id, includeDescendants: true }], privileges: ["departments.manage"],
  }, ada)).status, 404);
  // Org B's exception order for the same setting key is completely independent from Org A's.
  const otherOrder = await ok<{ groupIds: string[] }>("admin.setting.exception.order.get", { key: "copilot.agentDailyBudget" }, otherOwner);
  assert.deepEqual(otherOrder.groupIds, []);
});

for (const engine of engines) test(`${engine}: delegated admin security boundaries prevent privilege escalation, subtree theft, archived writes, unauthorized revokes and guest disclosure`, { timeout: 180_000 }, async (t) => {
  const pg = engine === "postgres" ? await startTestPostgres() : undefined;
  if (pg) t.after(() => pg.stop());
  const server = await accountsServer(t, {
    WORKSPACE_MODULES: "organization,admin,authorization,models,copilot",
    WORKSPACE_DATABASE: engine,
    ...(pg ? { WORKSPACE_DATABASE_URL: await pg.database() } : {}),
  });
  const { capability, person } = server;
  const ok = async <T>(id: string, input: object, who: Headers) => {
    const answer = await capability(id, input, who);
    assert.equal(answer.status, 200, `${id}: ${answer.status} ${JSON.stringify(answer.body)}`);
    return answer.body as T;
  };

  const ada = await person("ada", "owner");
  const dAdmin = await person("dadmin", "member");
  const targetUser = await person("target", "member");
  const guest = await person("gus", "guest");

  // Tree: DeptA -> ChildA, DeptA -> DestA; DeptB -> ChildB; Sales -> SubSales & ArchivedSub; Engineering
  const deptA = await ok<Department>("organization.department.create", { name: "DeptA" }, ada);
  const childA = await ok<Department>("organization.department.create", { name: "ChildA", parentId: deptA.id }, ada);
  const destA = await ok<Department>("organization.department.create", { name: "DestA", parentId: deptA.id }, ada);
  const deptB = await ok<Department>("organization.department.create", { name: "DeptB" }, ada);
  const sales = await ok<Department>("organization.department.create", { name: "Sales" }, ada);
  const subSales = await ok<Department>("organization.department.create", { name: "SubSales", parentId: sales.id }, ada);
  const archivedSub = await ok<Department>("organization.department.create", { name: "ArchivedSub", parentId: sales.id }, ada);
  const engineering = await ok<Department>("organization.department.create", { name: "Engineering" }, ada);
  await ok("organization.department.archive", { id: archivedSub.id }, ada);

  // Finding #1a: includeDescendants: false scope cannot create sub-departments under its department.
  const shallowScope = await ok<AdminScope>("organization.adminscope.assign", {
    principalKind: "user", principalId: "dadmin", role: "shallow_admin",
    scopes: [{ departmentId: deptA.id, includeDescendants: false }],
    privileges: ["departments.manage"],
  }, ada);
  assert.equal((await capability("organization.department.create", { name: "BlockedChild", parentId: deptA.id }, dAdmin)).status, 403);
  await ok("organization.adminscope.revoke", { id: shallowScope.id }, ada);

  // Finding #1b & #1c: Two separate scopes (narrow on DeptA, broader on DeptB) cannot re-parent root DeptA or move ChildA under DeptB (privilege escalation / subtree theft).
  const scopeA = await ok<AdminScope>("organization.adminscope.assign", {
    principalKind: "user", principalId: "dadmin", role: "scope_a",
    scopes: [{ departmentId: deptA.id, includeDescendants: true }],
    privileges: ["departments.manage", "departments.membership"],
  }, ada);
  const scopeB = await ok<AdminScope>("organization.adminscope.assign", {
    principalKind: "user", principalId: "dadmin", role: "scope_b",
    scopes: [{ departmentId: deptB.id, includeDescendants: true }],
    privileges: ["departments.manage", "departments.membership", "people.manage", "settings.department"],
  }, ada);
  assert.equal((await capability("organization.department.move", { id: deptA.id, parentId: deptB.id }, dAdmin)).status, 403, "cannot re-parent top-level root department");
  assert.equal((await capability("organization.department.move", { id: childA.id, parentId: deptB.id }, dAdmin)).status, 403, "cannot move subtree across separate scopes or into broader-privilege parent");
  // Moving within the same single descending scope (ChildA -> DestA under DeptA) succeeds.
  const movedInside = await ok<Department>("organization.department.move", { id: childA.id, parentId: destA.id }, dAdmin);
  assert.equal(movedInside.parentId, destA.id);

  // Finding #2a: Cannot move a member's primary department from DeptA to DeptB where caller holds broader privileges (people.manage).
  await ok("organization.member.departments.set", { userId: "target", primaryDepartmentId: childA.id, secondaryDepartmentIds: [engineering.id] }, ada);
  assert.equal((await capability("organization.member.departments.set", {
    userId: "target", primaryDepartmentId: deptB.id, secondaryDepartmentIds: [engineering.id],
  }, dAdmin)).status, 403, "cannot escalate privileges by moving member across scopes");

  // Finding #2b: Cannot remove out-of-scope secondary department (Engineering) when updating member inside DeptA.
  assert.equal((await capability("organization.member.departments.set", {
    userId: "target", primaryDepartmentId: destA.id, secondaryDepartmentIds: [],
  }, dAdmin)).status, 403, "cannot strip out-of-scope secondary department");
  // Keeping out-of-scope secondary department intact while moving primary within DeptA succeeds.
  const keptSecondary = await ok<{ primaryDepartmentId: string; secondaryDepartmentIds: string[] }>("organization.member.departments.set", {
    userId: "target", primaryDepartmentId: destA.id, secondaryDepartmentIds: [engineering.id],
  }, dAdmin);
  assert.deepEqual(keptSecondary.secondaryDepartmentIds, [engineering.id]);

  await ok("organization.adminscope.revoke", { id: scopeA.id }, ada);
  await ok("organization.adminscope.revoke", { id: scopeB.id }, ada);

  // Finding #3: Low-privilege delegated admin cannot revoke a higher-privilege scope, and no delegated admin can modify/revoke an org admin's scope.
  const lowAdminScope = await ok<AdminScope>("organization.adminscope.assign", {
    principalKind: "user", principalId: "dadmin", role: "delegator_only",
    scopes: [{ departmentId: sales.id, includeDescendants: true }],
    privileges: ["adminscopes.manage"],
  }, ada);
  const highScope = await ok<AdminScope>("organization.adminscope.assign", {
    principalKind: "user", principalId: "target", role: "subsales_full",
    scopes: [{ departmentId: subSales.id, includeDescendants: true }],
    privileges: ["people.manage", "settings.department"],
  }, ada);
  assert.equal((await capability("organization.adminscope.revoke", { id: highScope.id }, dAdmin)).status, 403, "low-privilege admin cannot revoke higher-privilege scope");
  await ok("organization.adminscope.revoke", { id: lowAdminScope.id }, ada);

  const fullSalesScope = await ok<AdminScope>("organization.adminscope.assign", {
    principalKind: "user", principalId: "dadmin", role: "sales_full",
    scopes: [{ departmentId: sales.id, includeDescendants: true }],
    privileges: ["people.manage", "departments.manage", "departments.membership", "settings.department", "reports.read", "groups.department", "adminscopes.manage"],
  }, ada);
  const ownerScope = await ok<AdminScope>("organization.adminscope.assign", {
    principalKind: "user", principalId: "ada", role: "owner_tag",
    scopes: [{ departmentId: subSales.id, includeDescendants: true }],
    privileges: ["people.manage"],
  }, ada);
  assert.equal((await capability("organization.adminscope.assign", {
    id: ownerScope.id, principalKind: "user", principalId: "target",
    scopes: [{ departmentId: subSales.id, includeDescendants: true }], privileges: ["people.manage"],
  }, dAdmin)).status, 403, "delegated admin cannot modify an org admin's existing scope");
  assert.equal((await capability("organization.adminscope.revoke", { id: ownerScope.id }, dAdmin)).status, 403, "delegated admin cannot revoke an org admin's scope");

  // Finding #4: Delegated admin cannot read or write settings on an archived sub-department.
  assert.equal((await capability("admin.setting.list", { scope: "department", departmentId: archivedSub.id }, dAdmin)).status, 403);
  assert.equal((await capability("admin.setting.change", { departmentId: archivedSub.id, key: "copilot.agentDailyBudget", value: 50, expectedVersion: 0 }, dAdmin)).status, 403);
  await ok("organization.adminscope.revoke", { id: fullSalesScope.id }, ada);

  // Finding #5 & transitive IT group locks: guest receives generic guest refusal without group/setting disclosure, and nested child group inherits parent's IT lock.
  const parentGroup = await ok<Group>("organization.group.save", { name: "LockedParent" }, ada);
  const childGroup = await ok<Group>("organization.group.save", { name: "NestedChild" }, ada);
  await ok("organization.group.add", { id: parentGroup.id, kind: "group", member: childGroup.id }, ada);
  await ok("admin.setting.change", { groupId: parentGroup.id, key: "copilot.agentDailyBudget", value: 42, expectedVersion: 0 }, ada);

  const listed = await ok<Group[]>("organization.group.list", {}, ada);
  const childListed = listed.find((g) => g.id === childGroup.id)!;
  assert.equal(childListed.membershipLocked, true, "nested group inherits transitive IT lock");
  assert.deepEqual(childListed.membershipLockSettings, ["copilot.agentDailyBudget"]);

  // Non-IT member sees transitive lock reason on NestedChild.
  const memberBlocked = await capability("organization.group.add", { id: childGroup.id, kind: "user", member: "target" }, dAdmin);
  assert.equal(memberBlocked.status, 403);
  assert.match(String((memberBlocked.body as { message?: string }).message ?? ""), /locked to IT administrators/);
  assert.doesNotMatch(String((memberBlocked.body as { message?: string }).message ?? ""), /copilot\.agentDailyBudget/);

  // Guest gets generic guest refusal with zero disclosure of group existence or setting key.
  const guestAdd = await capability("organization.group.add", { id: parentGroup.id, kind: "user", member: "target" }, guest);
  assert.equal(guestAdd.status, 403);
  assert.equal(String((guestAdd.body as { message?: string }).message ?? "").includes("copilot.agentDailyBudget"), false);
  const guestRemove = await capability("organization.group.remove", { id: parentGroup.id, kind: "user", member: "target" }, guest);
  assert.equal(guestRemove.status, 403);
  assert.equal(String((guestRemove.body as { message?: string }).message ?? "").includes("copilot.agentDailyBudget"), false);

  // --- BP51 §7.5 & §7.6: Department admin holding `settings.department` CAN set IT policy exceptions
  // on in-scope `kind === "department"` groups while locks, floors, non-department groups, out-of-scope
  // department groups, and exception-order management stay protected. ---
  const deptGroups = await ok<(Group & { kind?: string; departmentId?: string })[]>("organization.group.list", {}, ada);
  const salesDeptGroup = deptGroups.find((g) => g.kind === "department" && g.departmentId === sales.id);
  const subSalesDeptGroup = deptGroups.find((g) => g.kind === "department" && g.departmentId === subSales.id);
  const engDeptGroup = deptGroups.find((g) => g.kind === "department" && g.departmentId === engineering.id);
  assert.ok(salesDeptGroup && subSalesDeptGroup && engDeptGroup, "Expected automatic department groups for Sales, SubSales, and Engineering");

  // Lock `copilot.agentMemory` at org level, lock `copilot.agentProactive` at Sales department level, and set safety floor `copilot.agentExternalActions = ask`.
  await ok("admin.setting.change", { key: "copilot.agentMemory", value: false, lock: "Org lock", expectedVersion: 0 }, ada);
  await ok("admin.setting.change", { departmentId: sales.id, key: "copilot.agentProactive", value: false, lock: "Sales lock", expectedVersion: 0 }, ada);
  await ok("admin.setting.change", { key: "copilot.agentExternalActions", value: "ask", expectedVersion: 0 }, ada);

  const deptSettingsScope = await ok<AdminScope>("organization.adminscope.assign", {
    principalKind: "user",
    principalId: "dadmin",
    role: "sales_policy_admin",
    scopes: [{ departmentId: sales.id, includeDescendants: true }],
    privileges: ["settings.department"],
  }, ada);

  // CAN list, preview, change, and view history on in-scope department groups (`salesDeptGroup` & `subSalesDeptGroup`).
  const listedSubSalesGroupSettings = await ok<SettingRow[]>("admin.setting.list", { scope: "group", groupId: subSalesDeptGroup.id }, dAdmin);
  assert.ok(listedSubSalesGroupSettings.some((row) => row.key === "copilot.agentDailyBudget"));
  const previewSubSales = await ok<{ value?: unknown }>("admin.setting.preview", {
    groupId: subSalesDeptGroup.id, key: "copilot.agentDailyBudget", value: 180, expectedVersion: 0,
  }, dAdmin);
  assert.equal(previewSubSales.value, 180);
  await ok("admin.setting.change", { groupId: subSalesDeptGroup.id, key: "copilot.agentDailyBudget", value: 180, expectedVersion: 0 }, dAdmin);
  await ok("admin.setting.change", { groupId: salesDeptGroup.id, key: "copilot.agentDailyBudget", value: 220, expectedVersion: 0 }, dAdmin);
  const historySubSales = await ok<unknown[]>("admin.setting.history", { groupId: subSalesDeptGroup.id, key: "copilot.agentDailyBudget" }, dAdmin);
  assert.ok(historySubSales.length >= 1);

  // Org lock, ancestor department lock, and safety floor are STILL strictly enforced on those department groups!
  assert.equal((await capability("admin.setting.change", { groupId: subSalesDeptGroup.id, key: "copilot.agentMemory", value: true, expectedVersion: 0 }, dAdmin)).status, 403);
  assert.equal((await capability("admin.setting.change", { groupId: subSalesDeptGroup.id, key: "copilot.agentProactive", value: true, expectedVersion: 0 }, dAdmin)).status, 403);
  assert.equal((await capability("admin.setting.change", { groupId: subSalesDeptGroup.id, key: "copilot.agentExternalActions", value: "allowed", expectedVersion: 0 }, dAdmin)).status, 403);

  // Non-department standard groups, dynamic groups, out-of-scope department groups, and exception-order remain restricted to org admins!
  const dynGroup = await ok<Group>("organization.group.dynamic.create", {
    name: "Sales Dynamic",
    expression: 'title == "AE"',
  }, ada);
  assert.equal((await capability("admin.setting.list", { scope: "group", groupId: parentGroup.id }, dAdmin)).status, 403);
  assert.equal((await capability("admin.setting.change", { groupId: parentGroup.id, key: "copilot.agentDailyBudget", value: 100, expectedVersion: 1 }, dAdmin)).status, 403);
  assert.equal((await capability("admin.setting.change", { groupId: dynGroup.id, key: "copilot.agentDailyBudget", value: 100, expectedVersion: 0 }, dAdmin)).status, 403);
  assert.equal((await capability("admin.setting.list", { scope: "group", groupId: engDeptGroup.id }, dAdmin)).status, 403);
  assert.equal((await capability("admin.setting.change", { groupId: engDeptGroup.id, key: "copilot.agentDailyBudget", value: 100, expectedVersion: 0 }, dAdmin)).status, 403);
  assert.equal((await capability("admin.setting.exception.order.get", { key: "copilot.agentDailyBudget" }, dAdmin)).status, 403);
  assert.equal((await capability("admin.setting.exception.order.set", { key: "copilot.agentDailyBudget", groupIds: [subSalesDeptGroup.id], expectedVersion: 0 }, dAdmin)).status, 403);

  await ok("organization.adminscope.revoke", { id: deptSettingsScope.id }, ada);
  assert.equal((await capability("admin.setting.change", { groupId: subSalesDeptGroup.id, key: "copilot.agentDailyBudget", value: 160, expectedVersion: 1 }, dAdmin)).status, 403);

  // --- Round 1 Finding 1: Shallow department admin (`includeDescendants: false`) on Sales CAN edit
  // `dept-group:<sales>:direct` (`includeDescendants: false`) and gets 403 on `dept-group:<sales>:subtree`! ---
  const salesDirectGroup = deptGroups.find((g) => g.kind === "department" && g.departmentId === sales.id && g.includeDescendants === false);
  const salesSubtreeGroup = deptGroups.find((g) => g.kind === "department" && g.departmentId === sales.id && g.includeDescendants !== false);
  assert.ok(salesDirectGroup && salesSubtreeGroup, "Expected both direct and subtree automatic department groups for Sales");

  const shallowSettingsScope = await ok<AdminScope>("organization.adminscope.assign", {
    principalKind: "user",
    principalId: "dadmin",
    role: "sales_direct_policy_admin",
    scopes: [{ departmentId: sales.id, includeDescendants: false }],
    privileges: ["settings.department"],
  }, ada);

  // Direct group (`includeDescendants: false`) is allowed:
  const directList = await ok<SettingRow[]>("admin.setting.list", { scope: "group", groupId: salesDirectGroup.id }, dAdmin);
  const directBudget = directList.find((row) => row.key === "copilot.agentDailyBudget");
  assert.ok(directBudget);
  await ok("admin.setting.change", { groupId: salesDirectGroup.id, key: "copilot.agentDailyBudget", value: 210, expectedVersion: directBudget.own?.version ?? 0 }, dAdmin);

  // Subtree group (`includeDescendants: true`) MUST be refused (403) for a shallow (`includeDescendants: false`) admin!
  assert.equal((await capability("admin.setting.list", { scope: "group", groupId: salesSubtreeGroup.id }, dAdmin)).status, 403);
  assert.equal((await capability("admin.setting.preview", { groupId: salesSubtreeGroup.id, key: "copilot.agentDailyBudget", value: 205, expectedVersion: 1 }, dAdmin)).status, 403);
  assert.equal((await capability("admin.setting.change", { groupId: salesSubtreeGroup.id, key: "copilot.agentDailyBudget", value: 205, expectedVersion: 1 }, dAdmin)).status, 403);
  assert.equal((await capability("admin.setting.history", { groupId: salesSubtreeGroup.id, key: "copilot.agentDailyBudget" }, dAdmin)).status, 403);
  await ok("organization.adminscope.revoke", { id: shallowSettingsScope.id }, ada);

  // --- Round 1 Finding 4: Prefix-scoped org admin holding ONLY `identity.scim.manage` CANNOT read or mutate
  // Copilot/Drive/Chat group policy exceptions via `admin.setting.{list,preview,change,history}`! ---
  const scimOnly = await person("scimonly", "member");
  const scimOnlyRole = await ok<{ id: string }>("admin.role.create", {
    name: "SCIM Only Role",
    privileges: ["identity.scim.manage"],
  }, ada);
  const scimOnlyAssign = await ok<{ id: string }>("admin.role.assignment.assign", {
    roleId: scimOnlyRole.id,
    principalKind: "user",
    principalId: "scimonly",
    scopeKind: "organization",
  }, ada);
  const scimGroupListRes = await capability("admin.setting.list", { scope: "group", groupId: parentGroup.id }, scimOnly);
  assert.equal(scimGroupListRes.status, 200);
  const scimGroupRows = scimGroupListRes.body as SettingRow[];
  assert.equal(scimGroupRows.some((row) => !row.key.startsWith("identity.scim.")), false, "SCIM-only admin must not read non-SCIM group policy exceptions");
  assert.equal((await capability("admin.setting.preview", { groupId: parentGroup.id, key: "copilot.agentDailyBudget", value: 99, expectedVersion: 1 }, scimOnly)).status, 403);
  assert.equal((await capability("admin.setting.change", { groupId: parentGroup.id, key: "copilot.agentDailyBudget", value: 99, expectedVersion: 1 }, scimOnly)).status, 403);
  assert.equal((await capability("admin.setting.history", { groupId: parentGroup.id, key: "copilot.agentDailyBudget" }, scimOnly)).status, 403);
  await ok("admin.role.assignment.revoke", { id: scimOnlyAssign.id }, ada);
  await ok("admin.role.delete", { id: scimOnlyRole.id }, ada);
});
