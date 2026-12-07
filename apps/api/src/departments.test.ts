import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import {
  departmentCapabilities, departmentEvents, departmentSettingKeys,
  type Department, type DepartmentMember, type MemberDepartments,
} from "@open-workspace/core/departments";
import type { Member } from "@open-workspace/core/organization";
import { removeTestDirectory } from "@open-workspace/database/testing/directory";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { accountsServer, type Headers } from "./testing.ts";

/*
 * BP51 Step A — Departments contracts, tree, membership and profile fields (DEP-001 to DEP-012, DEP-025, DEP-028, DEP-029).
 * Runs on both SQLite and PostgreSQL over HTTP, MCP and the real CLI (DAT-01, DAT-02, DAT-03).
 */

const execFileAsync = promisify(execFile);
const cliEntry = fileURLToPath(new URL("../../cli/src/main.ts", import.meta.url));
type Engine = "sqlite" | "postgres";

async function on(context: TestContext, engine: Engine) {
  const pg = engine === "postgres" ? await startTestPostgres() : undefined;
  if (pg) context.after(() => pg.stop());

  const server = await accountsServer(context, {
    ...(pg ? { WORKSPACE_DATABASE: "postgres", WORKSPACE_DATABASE_URL: await pg.database() } : {}),
  });

  const ada = await server.person("ada", "owner");
  const bob = await server.person("bob", "member");
  const carol = await server.person("carol", "member");
  const guest = await server.person("guest", "guest");

  // Enable MCP administration so administrative department capabilities can be exercised via MCP too.
  const listed = (await server.capability("admin.setting.list", { scope: "organization" }, ada)).body as { key: string; own?: { version: number } }[];
  const mcpVersion = listed.find((entry) => entry.key === "workspace.mcpAdministration")?.own?.version ?? 0;
  assert.equal((await server.capability("admin.setting.change", { key: "workspace.mcpAdministration", value: true, expectedVersion: mcpVersion }, ada)).status, 200);

  const adminApp = await server.app("Departments CLI", ada, "read write administer");

  const tool = async (name: string, input: object, headers: Headers) => {
    const answer = await server.mcp("tools/call", { name: name.replaceAll(".", "_"), arguments: input }, headers);
    const result = answer.body?.result;
    if (!result) return { refused: true, body: answer.body as unknown };
    const text = (result.content as { text: string }[]).map((part) => part.text).join("");
    let body: unknown = text;
    try { body = JSON.parse(text); } catch { /* plain text refusal */ }
    return { refused: Boolean(result.isError), body: result.structuredContent ?? body };
  };

  // Start a real ephemeral HTTP listener for the real CLI binary to call.
  const baseUrl = await server.server.app.listen({ host: "127.0.0.1", port: 0 });
  const cliConfigRoot = mkdtempSync(join(tmpdir(), "ow-dept-cli-"));
  context.after(() => removeTestDirectory(cliConfigRoot));
  mkdirSync(join(cliConfigRoot, "open-workspace"), { recursive: true });
  writeFileSync(join(cliConfigRoot, "open-workspace", "cli.json"), JSON.stringify({
    server: baseUrl,
    clientId: adminApp.client,
    accessToken: adminApp.tokens.access_token,
    refreshToken: adminApp.tokens.refresh_token,
    expiresAt: Date.now() + 3_600_000,
    scope: "read write administer",
  }));

  const cli = async (...args: string[]) => {
    const env = { ...process.env, XDG_CONFIG_HOME: cliConfigRoot };
    try {
      const { stdout, stderr } = await execFileAsync(process.execPath, ["--experimental-strip-types", cliEntry, ...args], { env });
      return { code: 0, stdout, stderr, json: stdout.trim() ? JSON.parse(stdout) : undefined };
    } catch (error) {
      const failed = error as { code?: number; stdout?: string; stderr?: string };
      let parsed: unknown;
      if (failed.stdout?.trim()) {
        try { parsed = JSON.parse(failed.stdout); } catch { /* plain text */ }
      }
      return { code: failed.code ?? 1, stdout: failed.stdout ?? "", stderr: failed.stderr ?? "", json: parsed };
    }
  };

  return { server, ada, bob, carol, guest, adminApp, tool, cli };
}

for (const engine of ["sqlite", "postgres"] as const) {
  const where = engine === "sqlite" ? "SQLite" : "PostgreSQL";

  test(`DAT-01, DAT-02 & DAT-03 on ${where}: department tree, primary/secondary membership, move, cycle/depth/archive refusals and profile over HTTP, MCP and CLI`, async (context) => {
    const { server, ada, bob, carol, guest, adminApp, tool, cli } = await on(context, engine);
    const { capability } = server;

    // 0. Before any active departments exist, inviting a member without primaryDepartmentId succeeds (root default).
    const preDeptInvite = await capability("organization.invitation.create", {
      email: "early-hire@example.com", role: "member",
    }, ada);
    assert.equal(preDeptInvite.status, 200, JSON.stringify(preDeptInvite.body));
    await capability("organization.invitation.revoke", { id: (preDeptInvite.body as { id: string }).id }, ada);

    // Guests cannot read departments; non-admin members can read but cannot mutate.
    assert.equal((await capability(departmentCapabilities.list.id, {}, guest)).status, 403);
    assert.equal((await capability(departmentCapabilities.create.id, { name: "Blocked" }, bob)).status, 403);

    // 1. Create a 3-level tree: /Engineering -> /Engineering/Platform -> /Engineering/Platform/Core, plus /Sales
    const engRes = await capability(departmentCapabilities.create.id, { name: "Engineering", code: "ENG", headIds: ["ada"] }, ada);
    assert.equal(engRes.status, 200, JSON.stringify(engRes.body));
    const eng = engRes.body as Department;
    assert.equal(eng.displayPath, "/Engineering");
    assert.equal(eng.code, "ENG");
    assert.equal(eng.heads?.length, 1);
    assert.equal(eng.heads?.[0].memberId, "ada");

    // Duplicate active sibling name and duplicate code are refused.
    assert.equal((await capability(departmentCapabilities.create.id, { name: "engineering" }, ada)).status, 409);
    assert.equal((await capability(departmentCapabilities.create.id, { name: "Eng 2", code: "ENG" }, ada)).status, 409);

    const platRes = await capability(departmentCapabilities.create.id, { name: "Platform", parentId: eng.id, code: "ENG-PLAT" }, ada);
    assert.equal(platRes.status, 200, JSON.stringify(platRes.body));
    const plat = platRes.body as Department;
    assert.equal(plat.displayPath, "/Engineering/Platform");

    // Create 3rd level via MCP!
    const coreMcp = await tool(departmentCapabilities.create.id, { name: "Core", parentId: plat.id, code: "ENG-CORE" }, adminApp.headers);
    assert.equal(coreMcp.refused, false, JSON.stringify(coreMcp.body));
    const core = coreMcp.body as Department;
    assert.equal(core.displayPath, "/Engineering/Platform/Core");
    assert.equal(core.path, `/${eng.id}/${plat.id}/${core.id}`);

    // Create /Sales via the real CLI!
    const salesCli = await cli("organization", "department", "create", "--name", "Sales", "--code", "SLS", "--json");
    assert.equal(salesCli.code, 0, salesCli.stderr || salesCli.stdout);
    const sales = salesCli.json as Department;
    assert.equal(sales.displayPath, "/Sales");

    // Non-admin member can list and get departments.
    const bobList = await capability(departmentCapabilities.list.id, {}, bob);
    assert.equal(bobList.status, 200);
    assert.equal((bobList.body as { departments: Department[] }).departments.length, 4);

    // 2. Assign primary + secondary department memberships
    // Secondary without primary is refused.
    assert.equal((await capability(departmentCapabilities.setMemberDepartments.id, {
      userId: "bob", primaryDepartmentId: null, secondaryDepartmentIds: [sales.id],
    }, ada)).status, 400);
    // Same department as both primary and secondary is refused.
    assert.equal((await capability(departmentCapabilities.setMemberDepartments.id, {
      userId: "bob", primaryDepartmentId: core.id, secondaryDepartmentIds: [core.id],
    }, ada)).status, 400);

    const bobAssigned = await capability(departmentCapabilities.setMemberDepartments.id, {
      userId: "bob", primaryDepartmentId: core.id, secondaryDepartmentIds: [sales.id],
    }, ada);
    assert.equal(bobAssigned.status, 200, JSON.stringify(bobAssigned.body));
    assert.deepEqual(bobAssigned.body as MemberDepartments, {
      userId: "bob", primaryDepartmentId: core.id, secondaryDepartmentIds: [sales.id],
    });

    const adaAssigned = await capability(departmentCapabilities.setMemberDepartments.id, {
      userId: "ada", primaryDepartmentId: eng.id,
    }, ada);
    assert.equal(adaAssigned.status, 200);

    // 3. Query department members with includeDescendants: true (default) vs false
    const engAll = (await capability(departmentCapabilities.members.id, { id: eng.id }, ada)).body as { includeDescendants: boolean; members: DepartmentMember[] };
    assert.equal(engAll.includeDescendants, true);
    assert.deepEqual(engAll.members.map((m) => m.memberId).sort(), ["ada", "bob"]);

    const engDirect = (await capability(departmentCapabilities.members.id, { id: eng.id, includeDescendants: false }, ada)).body as { includeDescendants: boolean; members: DepartmentMember[] };
    assert.equal(engDirect.includeDescendants, false);
    assert.deepEqual(engDirect.members.map((m) => m.memberId), ["ada"]);

    const salesDirectMcp = await tool(departmentCapabilities.members.id, { id: sales.id, includeDescendants: false }, adminApp.headers);
    assert.equal(salesDirectMcp.refused, false);
    const salesMembers = (salesDirectMcp.body as { members: DepartmentMember[] }).members;
    assert.deepEqual(salesMembers.map((m) => [m.memberId, m.isPrimary]), [["bob", false]]);

    // 4. Refuse cycle move (moving Engineering under Core or under itself)
    assert.equal((await capability(departmentCapabilities.move.id, { id: eng.id, parentId: core.id }, ada)).status, 409);
    assert.equal((await capability(departmentCapabilities.move.id, { id: eng.id, parentId: eng.id }, ada)).status, 409);
    const cycleCli = await cli("organization", "department", "move", "--id", eng.id, "--parentId", core.id, "--json");
    assert.notEqual(cycleCli.code, 0);

    // 5. Enforce organization.departmentDepthLimit (lower to 3, then creating a 4th level or moving a 2-level subtree under level 2 is refused)
    const depthSettingRes = await capability("admin.setting.change", { key: departmentSettingKeys.depthLimit, value: 3, expectedVersion: 0 }, ada);
    assert.equal(depthSettingRes.status, 200, JSON.stringify(depthSettingRes.body));
    const fourthLevel = await capability(departmentCapabilities.create.id, { name: "Kernel", parentId: core.id }, ada);
    assert.equal(fourthLevel.status, 409);
    assert.match(String(fourthLevel.body.message), /depth limit of 3/);

    // Moving Platform (height 2: Platform -> Core) under Sales (depth 1 -> Platform at 2, Core at 3) succeeds!
    const movedPlatRes = await capability(departmentCapabilities.move.id, { id: plat.id, parentId: sales.id }, ada);
    assert.equal(movedPlatRes.status, 200, JSON.stringify(movedPlatRes.body));
    const movedPlat = movedPlatRes.body as Department;
    assert.equal(movedPlat.path, `/${sales.id}/${plat.id}`);
    assert.equal(movedPlat.displayPath, "/Sales/Platform");

    // Verify descendant Core's path was rewritten atomically too.
    const movedCore = (await capability(departmentCapabilities.get.id, { id: core.id }, ada)).body as Department;
    assert.equal(movedCore.path, `/${sales.id}/${plat.id}/${core.id}`);
    assert.equal(movedCore.displayPath, "/Sales/Platform/Core");

    // Engineering subtree no longer includes bob; Sales subtree includes bob (deduplicated once, primary from Core).
    const engAfterMove = (await capability(departmentCapabilities.members.id, { id: eng.id, includeDescendants: true }, ada)).body as { members: DepartmentMember[] };
    assert.deepEqual(engAfterMove.members.map((m) => m.memberId), ["ada"]);
    const salesAfterMove = (await capability(departmentCapabilities.members.id, { id: sales.id, includeDescendants: true }, ada)).body as { members: DepartmentMember[] };
    assert.deepEqual(salesAfterMove.members.map((m) => [m.memberId, m.isPrimary]), [["bob", true]]);

    // Now moving Sales/Platform under a depth-2 node would make Core depth 4 > limit 3 -> refused.
    const eastRes = await capability(departmentCapabilities.create.id, { name: "East", parentId: eng.id }, ada);
    assert.equal(eastRes.status, 200);
    const east = eastRes.body as Department;
    const tooDeepMove = await capability(departmentCapabilities.move.id, { id: plat.id, parentId: east.id }, ada);
    assert.equal(tooDeepMove.status, 409);
    assert.match(String(tooDeepMove.body.message), /depth limit of 3/);

    // 6. Archive refusals while members or active sub-departments exist, then succeed once empty
    // Platform has active child Core -> refused.
    assert.equal((await capability(departmentCapabilities.archive.id, { id: plat.id }, ada)).status, 409);
    // Core has member bob -> refused.
    assert.equal((await capability(departmentCapabilities.archive.id, { id: core.id }, ada)).status, 409);
    // East is empty -> archives cleanly!
    const archivedEast = await capability(departmentCapabilities.archive.id, { id: east.id }, ada);
    assert.equal(archivedEast.status, 200, JSON.stringify(archivedEast.body));
    assert.equal((archivedEast.body as Department).state, "archived");
    // Archived department is omitted from default list, included when includeArchived: true.
    const activeList = (await capability(departmentCapabilities.list.id, {}, ada)).body as { departments: Department[] };
    assert.equal(activeList.departments.some((d) => d.id === east.id), false);
    const allList = (await capability(departmentCapabilities.list.id, { includeArchived: true }, ada)).body as { departments: Department[] };
    assert.equal(allList.departments.some((d) => d.id === east.id && d.state === "archived"), true);

    // 7. Member profile fields (title, managerId, employeeId, costCenter) & manager cycle refusal
    const bobProfile = await capability(departmentCapabilities.updateMemberProfile.id, {
      userId: "bob", title: "Principal Engineer", managerId: "ada", employeeId: "EMP-102", costCenter: "CC-ENG",
    }, ada);
    assert.equal(bobProfile.status, 200, JSON.stringify(bobProfile.body));
    const bobMember = bobProfile.body as Member;
    assert.equal(bobMember.title, "Principal Engineer");
    assert.equal(bobMember.managerId, "ada");
    assert.equal(bobMember.employeeId, "EMP-102");
    assert.equal(bobMember.costCenter, "CC-ENG");
    assert.equal(bobMember.primaryDepartmentId, core.id);

    // Set carol's manager to bob via CLI!
    const carolCli = await cli("organization", "member", "profile", "update", "--userId", "carol", "--title", "Senior Engineer", "--managerId", "bob", "--json");
    assert.equal(carolCli.code, 0, carolCli.stderr || carolCli.stdout);
    assert.equal((carolCli.json as Member).managerId, "bob");
    assert.equal((carolCli.json as Member).title, "Senior Engineer");

    // Self-management and transitive cycle (ada -> carol -> bob -> ada) are refused!
    assert.equal((await capability(departmentCapabilities.updateMemberProfile.id, { userId: "bob", managerId: "bob" }, ada)).status, 409);
    const cycleProfile = await capability(departmentCapabilities.updateMemberProfile.id, { userId: "ada", managerId: "carol" }, ada);
    assert.equal(cycleProfile.status, 409);
    assert.match(String(cycleProfile.body.message), /reporting cycle/);

    // Verify CLI list reads the departments cleanly.
    const listCli = await cli("organization", "department", "list", "--json");
    assert.equal(listCli.code, 0, listCli.stderr || listCli.stdout);
    assert.equal((listCli.json as { departments: Department[] }).departments.length, 4);

    // 8. Same-parent sortOrder reorder updates only the target without bumping descendant versions.
    const coreVersionBeforeReorder = ((await capability(departmentCapabilities.get.id, { id: core.id }, ada)).body as Department).version;
    const reorderedPlat = await capability(departmentCapabilities.move.id, { id: plat.id, parentId: sales.id, sortOrder: 5 }, ada);
    assert.equal(reorderedPlat.status, 200, JSON.stringify(reorderedPlat.body));
    assert.equal((reorderedPlat.body as Department).sortOrder, 5);
    assert.equal(((await capability(departmentCapabilities.get.id, { id: core.id }, ada)).body as Department).version, coreVersionBeforeReorder);

    // 9. Reject guests and suspended members as managerId or for department assignment (unassigning suspended is still allowed).
    assert.equal((await capability(departmentCapabilities.updateMemberProfile.id, { userId: "carol", managerId: "guest" }, ada)).status, 400);
    assert.equal((await capability(departmentCapabilities.setMemberDepartments.id, { userId: "guest", primaryDepartmentId: sales.id }, ada)).status, 400);

    const suspendedDave = await server.person("suspended-member", "member");
    assert.ok(suspendedDave);
    assert.equal((await capability(departmentCapabilities.setMemberDepartments.id, { userId: "suspended-member", primaryDepartmentId: eng.id }, ada)).status, 200);
    assert.equal((await capability("organization.member.update", { userId: "suspended-member", state: "suspended" }, ada)).status, 200);
    assert.equal((await capability(departmentCapabilities.updateMemberProfile.id, { userId: "carol", managerId: "suspended-member" }, ada)).status, 400);
    assert.equal((await capability(departmentCapabilities.setMemberDepartments.id, { userId: "suspended-member", primaryDepartmentId: sales.id }, ada)).status, 400);
    // Unassigning a suspended member is allowed so empty departments can be archived.
    assert.equal((await capability(departmentCapabilities.setMemberDepartments.id, { userId: "suspended-member", primaryDepartmentId: null }, ada)).status, 200);

    // 10. DAT-03: Removing a manager clears managerId on their direct reports.
    assert.equal((await capability("organization.member.remove", { userId: "bob" }, ada)).status, 200);
    const membersAfterRemove = (await capability("organization.member.list", {}, ada)).body as Member[];
    const carolAfterRemove = membersAfterRemove.find((m) => m.userId === "carol");
    assert.ok(carolAfterRemove);
    assert.equal(carolAfterRemove.managerId, undefined);

    // 11. Cross-organization isolation: Org B admin cannot access or reference Org A departments or members.
    await server.organization("org-b", "Org B");
    const orgBAdmin = await server.person("orgb-admin", "owner", "org-b");
    const orgBDeptRes = await capability(departmentCapabilities.create.id, { name: "Org B Dept" }, orgBAdmin);
    assert.equal(orgBDeptRes.status, 200);
    const orgBDept = orgBDeptRes.body as Department;

    assert.equal((await capability(departmentCapabilities.get.id, { id: eng.id }, orgBAdmin)).status, 404);
    assert.equal((await capability(departmentCapabilities.update.id, { id: eng.id, name: "Hijack" }, orgBAdmin)).status, 404);
    assert.equal((await capability(departmentCapabilities.move.id, { id: eng.id, parentId: null }, orgBAdmin)).status, 404);
    assert.equal((await capability(departmentCapabilities.move.id, { id: orgBDept.id, parentId: eng.id }, orgBAdmin)).status, 404);
    assert.equal((await capability(departmentCapabilities.archive.id, { id: eng.id }, orgBAdmin)).status, 404);
    assert.equal((await capability(departmentCapabilities.members.id, { id: eng.id }, orgBAdmin)).status, 404);
    assert.equal((await capability(departmentCapabilities.create.id, { name: "Child Under Org A", parentId: eng.id }, orgBAdmin)).status, 404);
    assert.equal((await capability(departmentCapabilities.setMemberDepartments.id, { userId: "orgb-admin", primaryDepartmentId: eng.id }, orgBAdmin)).status, 404);
    assert.equal((await capability(departmentCapabilities.create.id, { name: "Cross Org Head", headIds: ["ada"] }, orgBAdmin)).status, 400);
    assert.equal((await capability(departmentCapabilities.update.id, { id: orgBDept.id, headIds: ["ada"] }, orgBAdmin)).status, 400);
    assert.equal((await capability(departmentCapabilities.updateMemberProfile.id, { userId: "orgb-admin", managerId: "ada" }, orgBAdmin)).status, 404);

    // 12. Verify declared department & member events were emitted.
    const createdEvents = (await capability("admin.event.list", { type: departmentEvents.created.type }, ada)).body as { data: { departmentId: string } }[];
    assert.ok(createdEvents.some((e) => e.data.departmentId === eng.id));
    const movedEvents = (await capability("admin.event.list", { type: departmentEvents.moved.type }, ada)).body as { data: { departmentId: string; affectedDepartmentIds: string[] } }[];
    assert.ok(movedEvents.some((e) => e.data.departmentId === plat.id && e.data.affectedDepartmentIds.includes(core.id)));
    const archivedEvents = (await capability("admin.event.list", { type: departmentEvents.archived.type }, ada)).body as { data: { departmentId: string } }[];
    assert.ok(archivedEvents.some((e) => e.data.departmentId === east.id));
    const memberChangedEvents = (await capability("admin.event.list", { type: "organization.member.changed" }, ada)).body as { data: { userId: string; primaryDepartmentId?: string; secondaryDepartmentIds?: string[]; managerId?: string; title?: string } }[];
    assert.ok(memberChangedEvents.some((e) => e.data.userId === "bob" && e.data.primaryDepartmentId === core.id && e.data.secondaryDepartmentIds?.includes(sales.id)));
    assert.ok(memberChangedEvents.some((e) => e.data.userId === "bob" && e.data.title === "Principal Engineer" && e.data.managerId === "ada"));

    // 13. BP51 Required primaryDepartmentId on member invitations when active departments exist.
    const missingDeptInvite = await capability("organization.invitation.create", {
      email: "missing-dept@example.com", role: "member",
    }, ada);
    assert.equal(missingDeptInvite.status, 400);
    assert.match(String((missingDeptInvite.body as { message?: string }).message ?? ""), /primary department/i);

    const archivedDeptInvite = await capability("organization.invitation.create", {
      email: "archived-dept@example.com", role: "member", primaryDepartmentId: east.id,
    }, ada);
    assert.equal(archivedDeptInvite.status, 404);

    // Guests cannot have a primary department, and guest invitations without one succeed cleanly.
    const guestWithDept = await capability("organization.invitation.create", {
      email: "guest-with-dept@example.com", role: "guest", primaryDepartmentId: eng.id,
    }, ada);
    assert.equal(guestWithDept.status, 400);
    const guestNoDept = await capability("organization.invitation.create", {
      email: "guest-ok@example.com", role: "guest",
    }, ada);
    assert.equal(guestNoDept.status, 200, JSON.stringify(guestNoDept.body));

    // Member invitation WITH valid primaryDepartmentId succeeds and assigns primaryDepartmentId upon acceptance!
    const hire2Invite = await capability("organization.invitation.create", {
      email: "newhire2@example.com", role: "member", primaryDepartmentId: eng.id,
    }, ada);
    assert.equal(hire2Invite.status, 200, JSON.stringify(hire2Invite.body));
    const hire2Inv = hire2Invite.body as { id: string; primaryDepartmentId?: string };
    assert.equal(hire2Inv.primaryDepartmentId, eng.id);

    const hire2Headers = await server.person("newhire2", "member", "org-b");
    await server.call("PUT", "/workspace-api/session/workspace", { workspace: "org-b" }, hire2Headers);
    const answerRes = await server.call("POST", `/workspace-api/invitations/${hire2Inv.id}`, {}, hire2Headers);
    assert.equal(answerRes.status, 200, JSON.stringify(answerRes.body));
    const membersAfterHire = (await capability("organization.member.list", {}, ada)).body as Member[];
    const hired = membersAfterHire.find((m) => m.userId === "newhire2");
    assert.ok(hired, "Accepted invitee should appear in organization members");
    assert.equal(hired.primaryDepartmentId, eng.id, "Accepted invitee must be placed in invited primaryDepartmentId");
  });
}
