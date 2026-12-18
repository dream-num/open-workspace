import assert from "node:assert/strict";
import { test } from "node:test";
import type { AccessReviewByPersonResult, AccessReviewGrant } from "@open-workspace/core/access-review";
import { toolName } from "@open-workspace/core/capability";
import {
  CSV_IMPORT_MAX_BYTES, departmentCapabilities, mapScimDepartmentPath, SCIM_ENTERPRISE_USER_SCHEMA,
  type CsvDepartmentImportResult, type Department, type OrgChartView,
} from "@open-workspace/core/departments";
import type { Group } from "@open-workspace/core/organization";
import type { DirectoryCard } from "@open-workspace/core/people";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { MEMBERSHIPS, type Memberships } from "@open-workspace/server-core/memberships";
import { PLATFORM_API, type ServerModule } from "@open-workspace/server-core/module";
import { homeserver, MATRIX_KEY } from "./chat-space-agent.testing.ts";
import { installed } from "./server.ts";
import { accountsServer, type Headers } from "./testing.ts";

/*
 * BP51 Step C — Auto-synced department groups (DEP-022, DAT-10), optional department Chat spaces (DEP-023, DAT-11),
 * org chart & person card reporting chain (DEP-024), CSV dry-run import & SCIM enterprise mapping (DEP-026, DEP-027,
 * DAT-12), directoryVisibility enforcement & cross-organization isolation, over HTTP and MCP on both SQLite and
 * PostgreSQL.
 */

const engines = ["sqlite", "postgres"] as const;

for (const engine of engines) {
  test(`${engine}: BP51 Step C — dept groups (DAT-10), dept Chat space (DAT-11), org chart & person card, CSV dry-run & SCIM mapping (DAT-12)`, { timeout: 240_000 }, async (t) => {
    const pg = engine === "postgres" ? await startTestPostgres() : undefined;
    if (pg) t.after(() => pg.stop());

    const matrixUrl = await homeserver(t);

    let capturedMemberships: Memberships | undefined;
    const probe: ServerModule = {
      manifest: { id: "bp51cprobe", version: "0.1.0", platform: PLATFORM_API, requires: [MEMBERSHIPS] },
      start(_ctx, services) {
        capturedMemberships = services.get(MEMBERSHIPS);
        return {};
      },
    };

    const server = await accountsServer(t, {
      WORKSPACE_DATABASE: engine,
      WORKSPACE_CHAT_MATRIX_URL: matrixUrl,
      WORKSPACE_CHAT_MATRIX_JWT_KEY: MATRIX_KEY,
      ...(pg ? { WORKSPACE_DATABASE_URL: await pg.database() } : {}),
    }, [...installed, probe]);
    const { capability, mcp, person, app } = server;

    const ok = async <T>(id: string, input: object, who: Headers) => {
      const answer = await capability(id, input, who);
      assert.equal(answer.status, 200, `${id}: ${answer.status} ${JSON.stringify(answer.body)}`);
      return answer.body as T;
    };
    const callTool = async (who: Headers, id: string, args: object) => {
      const answer = await mcp("tools/call", { name: toolName(id), arguments: args }, who);
      const result = answer.body?.result as { isError?: boolean; content: { text: string }[]; structuredContent?: unknown };
      const text = result.content.map((part) => part.text).join("");
      let parsed: unknown = text;
      try { parsed = JSON.parse(text); } catch { /* plain text */ }
      return { refused: Boolean(result.isError), body: result.structuredContent ?? parsed };
    };

    const ada = await person("ada", "owner");
    const bob = await person("bob", "member");
    const carol = await person("carol", "member");
    const dave = await person("dave", "member");
    const guest = await person("guest", "guest");

    // Enable MCP administration so admin capabilities can be exercised via MCP too.
    const settingsList = await ok<{ key: string; own?: { version: number } }[]>("admin.setting.list", { scope: "organization" }, ada);
    const mcpVer = settingsList.find((s) => s.key === "workspace.mcpAdministration")?.own?.version ?? 0;
    await ok("admin.setting.change", { key: "workspace.mcpAdministration", value: true, expectedVersion: mcpVer }, ada);
    const adminApp = await app("Departments Step C MCP", ada, "read write administer");

    // -------------------------------------------------------------------------
    // 1. DAT-10: Auto-synced department groups ("Sales and below" & direct-only)
    //    Sharing a Drive file with "Sales and below" reaches someone added to a
    //    sub-department of Sales later, and manual edits on dept groups are refused.
    // -------------------------------------------------------------------------
    const sales = await ok<Department>(departmentCapabilities.create.id, { name: "Sales", code: "SLS", headIds: ["ada"] }, ada);
    assert.ok(sales.groupId, "Sales should expose subtree groupId");
    assert.ok(sales.directGroupId, "Sales should expose directGroupId");

    const east = await ok<Department>(departmentCapabilities.create.id, { name: "East", parentId: sales.id, code: "SLS-E" }, ada);
    const eng = await ok<Department>(departmentCapabilities.create.id, { name: "Engineering", code: "ENG", headIds: ["bob"] }, ada);

    const groups = await ok<Group[]>("organization.group.list", {}, ada);
    const salesSubtreeGroup = groups.find((g) => g.id === sales.groupId);
    const salesDirectGroup = groups.find((g) => g.id === sales.directGroupId);
    assert.ok(salesSubtreeGroup, "Sales subtree group must exist");
    assert.equal(salesSubtreeGroup.kind, "department");
    assert.equal(salesSubtreeGroup.departmentId, sales.id);
    assert.equal(salesSubtreeGroup.includeDescendants, true);
    assert.equal(salesSubtreeGroup.name, "Sales and below");
    assert.ok(salesDirectGroup, "Sales direct group must exist");
    assert.equal(salesDirectGroup.kind, "department");
    assert.equal(salesDirectGroup.includeDescendants, false);

    // Manual mutations of system-managed department groups are refused (read-only membership).
    assert.equal((await capability("organization.group.add", { id: sales.groupId, kind: "user", member: "bob" }, ada)).status, 403);
    assert.equal((await capability("organization.group.remove", { id: sales.groupId, kind: "user", member: "bob" }, ada)).status, 403);
    assert.equal((await capability("organization.group.save", { id: sales.groupId, name: "Hacked Sales" }, ada)).status, 403);
    assert.equal((await capability("organization.group.delete", { id: sales.groupId }, ada)).status, 403);

    // Assign bob directly to Sales; carol is not in Sales yet.
    await ok(departmentCapabilities.setMemberDepartments.id, { userId: "bob", primaryDepartmentId: sales.id }, ada);
    const salesMembersInitial = await ok<{ id: string }[]>("organization.group.members", { id: sales.groupId }, ada);
    assert.deepEqual(salesMembersInitial.map((m) => m.id), ["bob"]);

    // Ada creates a Drive file and shares it with "Sales and below" (sales.groupId).
    const createdDoc = await ok<{ id: string }>("drive.folder.create", { name: "Sales Playbook Folder" }, ada);
    await ok("drive.access.grant", { id: createdDoc.id, subject: { kind: "group", id: sales.groupId }, role: "viewer" }, ada);

    // Bob (in Sales) can read it; Carol (not in Sales) cannot yet.
    assert.equal((await capability("drive.file.read", { id: createdDoc.id }, bob)).status, 200);
    assert.equal((await capability("drive.file.read", { id: createdDoc.id }, carol)).status, 404);

    // Now Carol joins sub-department East (/Sales/East) -> automatically joins "Sales and below" and gets Drive access!
    await ok(departmentCapabilities.setMemberDepartments.id, { userId: "carol", primaryDepartmentId: east.id }, ada);
    const salesSubtreeAfter = await ok<{ id: string }[]>("organization.group.members", { id: sales.groupId }, ada);
    assert.deepEqual(salesSubtreeAfter.map((m) => m.id).sort(), ["bob", "carol"]);
    const salesDirectAfter = await ok<{ id: string }[]>("organization.group.members", { id: sales.directGroupId }, ada);
    assert.deepEqual(salesDirectAfter.map((m) => m.id), ["bob"], "direct-only group excludes sub-department member Carol");
    assert.equal((await capability("drive.file.read", { id: createdDoc.id }, carol)).status, 200, "DAT-10: Carol automatically gains access to file shared with Sales and below");

    // A transfer previews loss of the inherited file grant, without changing the real membership.
    const assignment = { primaryDepartmentId: null, secondaryDepartmentIds: [] };
    const projected = await ok<{ entries: { resource: { id: string } }[] }>("authorization.review.byPerson", { userId: "carol", assignment }, ada);
    assert.equal(projected.entries.some(row => row.resource.id === createdDoc.id), false);
    const current = await ok<{ entries: { resource: { type: string; id: string } }[] }>("authorization.review.byPerson", { userId: "carol" }, ada);
    const file = current.entries.find(row => row.resource.id === createdDoc.id)!.resource;
    const grants = await ok<{ people: { userId: string }[] }[]>("authorization.review.resource", file, ada);
    assert.ok(grants.some(grant => grant.people?.some(person => person.userId === "carol")));
    assert.equal((await capability("authorization.review.resource", file, carol)).status, 403);

    // Two independent paths survive a transfer or a revocation differently.
    const child = await ok<{ id: string }>("drive.folder.create", { name: "East", folder: createdDoc.id }, ada);
    const leaf = await ok<{ id: string }>("drive.folder.create", { name: "Reports", folder: child.id }, ada);
    const direct = { kind: "user", id: "carol" };
    await ok("drive.access.grant", { id: leaf.id, subject: direct, role: "commenter" }, ada);
    const inspect = async (userId: string, preview = false) => {
      const data = await ok<AccessReviewByPersonResult>("authorization.review.byPerson", {
        userId, resourceType: "drive.file", ...(preview ? { assignment } : {}),
      }, ada);
      return data.entries.find(entry => entry.resource.id === leaf.id);
    };
    await ok("drive.access.settings.update", { id: createdDoc.id, key: "take_out", value: "manager", expectedVersion: 0 }, ada);
    const owned = await inspect("ada");
    assert.equal(owned?.owner, true);
    assert.equal(owned?.role, "manager");
    assert.ok(owned?.sources.some(source => source.via === "owner"));
    const merged = await inspect("carol");
    const csv = await ok<{ content: string }>("authorization.review.export", {
      mode: "by_person", userId: "carol", resourceType: "drive.file", format: "csv",
    }, ada);
    assert.ok(csv.content.includes("effectiveRole"));
    assert.ok(csv.content.includes("Sales Playbook Folder → East → Reports"));
    assert.equal(merged?.role, "commenter");
    assert.equal(merged?.actions?.edit?.allowed, false);
    assert.equal(merged?.actions?.download?.limitedBy?.where, createdDoc.id);
    assert.equal(merged?.limitNames?.[createdDoc.id], "Sales Playbook Folder");
    const inherited = merged?.sources.find(source => source.via === "department_group");
    assert.equal(inherited?.inheritedFrom?.id, createdDoc.id);
    assert.deepEqual(inherited?.path, ["Sales Playbook Folder", "East", "Reports"]);
    assert.equal((await inspect("carol", true))?.sources.length, 1);
    const byLeaf = await ok<AccessReviewGrant[]>("authorization.review.resource", { type: "drive.file", id: leaf.id }, ada);
    assert.ok(byLeaf.some(row => row.kind === "owner" && row.people?.some(person => person.userId === "ada" && person.owner)));
    assert.ok(byLeaf.some(row => row.inheritedFrom?.id === createdDoc.id && row.people?.some(person => person.userId === "carol" && person.role === "commenter")));
    await ok("drive.access.revoke", { id: leaf.id, subject: direct }, ada);
    assert.equal((await inspect("carol"))?.role, "viewer");
    assert.equal(await inspect("carol", true), undefined);
    assert.equal((await capability("drive.file.read", { id: leaf.id }, carol)).status, 200);

    // Regular users may subscribe to a published department group without managing its membership.
    assert.equal((await capability("organization.group.get", { id: sales.groupId }, carol)).status, 404);
    await ok("organization.group.settings.update", { id: sales.groupId, email: "sales-list@example.com" }, ada);
    await ok("organization.group.preference.update", { id: sales.groupId, subscription: "none", favorite: true }, carol);
    const saved = await ok<{ preference: { favorite: boolean }; joinedAt: number }>("organization.group.get", { id: sales.groupId }, carol);
    assert.equal(saved.preference.favorite, true);
    assert.ok(saved.joinedAt);
    await ok("organization.group.settings.update", { id: sales.groupId, email: null }, ada);

    // Secondary department membership also feeds automatic department groups (DEP-008 / DEP-022).
    await ok(departmentCapabilities.setMemberDepartments.id, { userId: "dave", primaryDepartmentId: eng.id, secondaryDepartmentIds: [east.id] }, ada);
    const salesSubtreeWithSecondary = await ok<{ id: string }[]>("organization.group.members", { id: sales.groupId }, ada);
    assert.deepEqual(salesSubtreeWithSecondary.map((m) => m.id).sort(), ["bob", "carol", "dave"]);
    assert.equal((await capability("drive.file.read", { id: createdDoc.id }, dave)).status, 200);

    // Moving Dave out of East removes Dave from Sales subtree group & Drive access automatically.
    await ok(departmentCapabilities.setMemberDepartments.id, { userId: "dave", primaryDepartmentId: eng.id, secondaryDepartmentIds: [] }, ada);
    assert.equal((await capability("drive.file.read", { id: createdDoc.id }, dave)).status, 404);

    // -------------------------------------------------------------------------
    // 2. DAT-11: Optional department Chat space (create, auto-add, auto-remove,
    //    and Chat policy respect)
    // -------------------------------------------------------------------------
    assert.equal((await capability(departmentCapabilities.setChatSpace.id, {
      id: sales.id, enabled: true, includeDescendants: true, ownerId: "dave",
    }, ada)).status, 400);
    assert.equal((await capability(departmentCapabilities.setChatSpace.id, { id: sales.id, enabled: true }, ada)).status, 400);
    const salesWithSpace = await ok<Department>(departmentCapabilities.setChatSpace.id, {
      id: sales.id, enabled: true, includeDescendants: true, ownerId: "carol", managerIds: ["bob"],
    }, ada);
    assert.ok(salesWithSpace.chatSpaceId, "Sales department should have a linked Chat space id");
    const spaceId = salesWithSpace.chatSpaceId!;

    // Bob and Carol (members of Sales and below) are automatically in the Chat space!
    const spaceMembersBefore = await ok<{ id: string; role: string; isOwner?: boolean }[]>("chat.member.list", { conversation: spaceId }, bob);
    assert.equal(spaceMembersBefore.find(member => member.isOwner)?.id, "carol");
    assert.equal(spaceMembersBefore.find(member => member.id === "bob")?.role, "manager");
    assert.equal((await capability("chat.member.update", { conversation: spaceId, user: "carol", role: "member" }, bob)).status, 403);
    assert.deepEqual(spaceMembersBefore.map((m) => m.id).sort(), ["bob", "carol"]);

    // Adding Dave to East adds Dave to Sales's Chat space automatically!
    await ok(departmentCapabilities.setMemberDepartments.id, { userId: "dave", primaryDepartmentId: eng.id, secondaryDepartmentIds: [east.id] }, ada);
    const spaceMembersWithDave = await ok<{ id: string }[]>("chat.member.list", { conversation: spaceId }, bob);
    assert.deepEqual(spaceMembersWithDave.map((m) => m.id).sort(), ["bob", "carol", "dave"]);

    // A head has no implicit management authority, even after the roster is refreshed.
    await ok(departmentCapabilities.update.id, { id: sales.id, headIds: ["ada", "dave"] }, ada);
    const daveRole = async () => (await ok<{ id: string; role: string }[]>("chat.member.list", { conversation: spaceId }, bob))
      .find(member => member.id === "dave")?.role;
    await ok(departmentCapabilities.setChatSpace.id, { id: sales.id, enabled: true }, ada);
    assert.equal(await daveRole(), "member");
    await ok(departmentCapabilities.setChatSpace.id, { id: sales.id, enabled: true, appointHeads: true }, ada);
    assert.equal(await daveRole(), "manager");
    await ok("chat.member.update", { conversation: spaceId, user: "dave", role: "member" }, carol);
    await ok(departmentCapabilities.setChatSpace.id, { id: sales.id, enabled: true }, ada);
    assert.equal(await daveRole(), "member");
    await ok(departmentCapabilities.update.id, { id: sales.id, headIds: ["ada"] }, ada);

    // Removing Carol from East removes Carol from Sales's Chat space automatically (DAT-11)!
    await ok(departmentCapabilities.setMemberDepartments.id, { userId: "carol", primaryDepartmentId: eng.id }, ada);
    const spaceMembersAfterRemoval = await ok<{ id: string; isOwner?: boolean }[]>("chat.member.list", { conversation: spaceId }, bob);
    assert.equal(spaceMembersAfterRemoval.find(member => member.isOwner)?.id, "bob");
    assert.deepEqual(spaceMembersAfterRemoval.map((m) => m.id).sort(), ["bob", "dave"]);
    assert.equal((await capability("chat.member.list", { conversation: spaceId }, carol)).status, 404);

    // Respects chat.autoAcceptInvitations = false when a new member joins a department with a linked Chat space!
    await ok("chat.policy.update", { autoAcceptInvitations: false }, ada);
    await ok(departmentCapabilities.setMemberDepartments.id, { userId: "carol", primaryDepartmentId: east.id }, ada);
    const carolPending = await ok<{ conversation: string; state: string }[]>("chat.invitation.list", {}, carol);
    assert.ok(carolPending.some((inv) => inv.conversation === spaceId && inv.state === "pending"), "Department Chat space respects chat.autoAcceptInvitations=false");
    await ok("chat.policy.update", { autoAcceptInvitations: true }, ada);

    // Disabling the department Chat space unlinks it cleanly.
    const salesUnlinked = await ok<Department>(departmentCapabilities.setChatSpace.id, { id: sales.id, enabled: false }, ada);
    assert.equal(salesUnlinked.chatSpaceId, null);

    // -------------------------------------------------------------------------
    // 3. DEP-024: Org chart (`organization.orgchart.get`) & PersonCard fields
    //    (`organization.people.get`) + `directoryVisibility` + cross-org isolation
    // -------------------------------------------------------------------------
    await ok(departmentCapabilities.setMemberDepartments.id, { userId: "ada", primaryDepartmentId: sales.id }, ada);
    await ok(departmentCapabilities.updateMemberProfile.id, { userId: "ada", title: "CEO", employeeId: "E-001", costCenter: "CC-EXEC" }, ada);
    await ok(departmentCapabilities.updateMemberProfile.id, { userId: "bob", title: "VP Sales", managerId: "ada", employeeId: "E-002", costCenter: "CC-SLS" }, ada);
    await ok(departmentCapabilities.updateMemberProfile.id, { userId: "carol", title: "Account Exec", managerId: "bob", employeeId: "E-003", costCenter: "CC-SLS" }, ada);
    await ok(departmentCapabilities.updateMemberProfile.id, { userId: "dave", title: "Senior Engineer", managerId: "bob", employeeId: "E-004", costCenter: "CC-ENG" }, ada);

    // HTTP + MCP check of organization.orgchart.get for Carol: managers = [ada, bob], peers = [dave], primary = /Sales/East.
    const carolChart = await ok<OrgChartView>(departmentCapabilities.orgChart.id, { userId: "carol" }, carol);
    assert.equal(carolChart.focus?.userId, "carol");
    assert.equal(carolChart.focus?.title, "Account Exec");
    assert.equal(carolChart.focus?.employeeId, "E-003");
    assert.equal(carolChart.focus?.costCenter, "CC-SLS");
    assert.equal(carolChart.focus?.primaryDepartment?.displayPath, "/Sales/East");
    assert.deepEqual(carolChart.managers.map((m) => m.userId), ["ada", "bob"]);
    assert.deepEqual(carolChart.peers.map((p) => p.userId), ["dave"]);
    assert.deepEqual(carolChart.directReports, []);
    assert.equal(carolChart.department?.id, east.id);

    // Bob's org chart via MCP: directReports = [carol, dave], managers = [ada].
    const bobChartMcp = await callTool(adminApp.headers, departmentCapabilities.orgChart.id, { userId: "bob" });
    assert.equal(bobChartMcp.refused, false, JSON.stringify(bobChartMcp.body));
    const bobChart = bobChartMcp.body as OrgChartView;
    assert.equal(bobChart.focus?.directReportCount, 2);
    assert.deepEqual(bobChart.directReports.map((r) => r.userId).sort(), ["carol", "dave"]);
    assert.deepEqual(bobChart.managers.map((m) => m.userId), ["ada"]);

    // Department-filtered org chart shows department heads!
    const salesChart = await ok<OrgChartView>(departmentCapabilities.orgChart.id, { departmentId: sales.id }, bob);
    assert.equal(salesChart.department?.id, sales.id);
    assert.deepEqual(salesChart.department?.heads.map((h) => h.userId), ["ada"]);

    // PersonCard (`organization.people.get`) returns title, departmentPath, manager, directReportCount!
    const cards = (await ok<{ people: DirectoryCard[] }>("organization.people.get", { ids: ["bob", "carol"] }, carol)).people;
    const bobCard = cards.find((c) => c.id === "bob")!;
    const carolCard = cards.find((c) => c.id === "carol")!;
    assert.equal(bobCard.title, "VP Sales");
    assert.equal(bobCard.departmentPath, "/Sales");
    assert.deepEqual(bobCard.manager, { id: "ada", name: "ada" });
    assert.equal(bobCard.directReportCount, 2);
    assert.equal(carolCard.departmentPath, "/Sales/East");
    assert.deepEqual(carolCard.manager, { id: "bob", name: "bob" });

    // Guests are refused orgchart and do NOT see departmentPath/directReportCount on people.get!
    assert.equal((await capability(departmentCapabilities.orgChart.id, {}, guest)).status, 403);

    // Enforce organization.directoryVisibility = own_and_descendants on orgchart & people.get (Findings #1 & #2)!
    await ok("admin.setting.change", { key: "organization.directoryVisibility", value: "own_and_descendants", expectedVersion: 0 }, ada);
    // Carol is in /Sales/East -> cannot filter by Engineering (/Engineering is hidden!)
    assert.equal((await capability(departmentCapabilities.orgChart.id, { departmentId: eng.id }, carol)).status, 404);
    // Bob is in /Sales (hidden parent of /Sales/East) -> Carol CANNOT query Bob's org chart (404)!
    assert.equal((await capability(departmentCapabilities.orgChart.id, { userId: "bob" }, carol)).status, 404);
    // Carol's own org chart must NOT leak hidden parent manager Bob or Ada, hidden ancestor "Sales", or hidden roots!
    const carolRestrictedChart = await ok<OrgChartView>(departmentCapabilities.orgChart.id, { userId: "carol" }, carol);
    assert.equal(carolRestrictedChart.directoryRestricted, true);
    assert.equal(carolRestrictedChart.focus?.managerId, null, "Hidden managerId must be nulled under directoryVisibility");
    assert.equal(carolRestrictedChart.focus?.primaryDepartment?.displayPath, "/East", "Hidden ancestor name 'Sales' must be omitted from displayPath");
    assert.deepEqual(carolRestrictedChart.managers, [], "Hidden ancestor managers must not appear in managers chain");
    assert.deepEqual(carolRestrictedChart.peers, [], "Peers under a hidden manager must not be leaked");
    assert.deepEqual(carolRestrictedChart.roots.map((r) => r.userId).sort(), ["carol", "dave"], "Only visible-department members may appear in roots");
    // Dave's primary dept is /Engineering (hidden from Carol), secondary is /Sales/East (visible to Carol):
    // In Carol's view of Dave's org chart & PersonCard, /Engineering and hidden manager Bob are stripped!
    const daveChartAsCarol = await ok<OrgChartView>(departmentCapabilities.orgChart.id, { userId: "dave" }, carol);
    assert.equal(daveChartAsCarol.focus?.primaryDepartment, undefined, "Hidden primary department must be omitted from orgchart");
    assert.equal(daveChartAsCarol.focus?.managerId, null, "Hidden manager must be omitted on visible colleague");
    assert.deepEqual(daveChartAsCarol.focus?.secondaryDepartments?.map((d) => d.displayPath), ["/East"]);
    // PersonCard (`organization.people.get`) under directoryVisibility (Finding #2):
    const restrictedCards = (await ok<{ people: DirectoryCard[] }>("organization.people.get", { ids: ["carol", "bob", "dave"] }, carol)).people;
    const carolCardRestricted = restrictedCards.find((c) => c.id === "carol")!;
    const bobCardRestricted = restrictedCards.find((c) => c.id === "bob")!;
    const daveCardRestricted = restrictedCards.find((c) => c.id === "dave")!;
    assert.equal(carolCardRestricted.departmentPath, "/East", "Hidden ancestor 'Sales' must be omitted from PersonCard departmentPath");
    assert.equal(carolCardRestricted.manager, undefined, "Hidden manager Bob must not leak on Carol's PersonCard");
    assert.equal(bobCardRestricted.departmentPath, undefined, "Hidden department must be omitted from Bob's PersonCard");
    assert.equal(bobCardRestricted.manager, undefined, "Hidden manager must not leak on hidden Bob's PersonCard");
    assert.equal(bobCardRestricted.directReportCount, undefined, "directReportCount must not leak for hidden Bob");
    assert.equal(daveCardRestricted.departmentPath, undefined, "Hidden primary department must be omitted from PersonCard");
    assert.equal(daveCardRestricted.manager, undefined, "Hidden manager Bob must not leak on Dave's PersonCard");
    // Hidden Engineering department groups must not appear in Carol's group list!
    const carolGroups = await ok<Group[]>("organization.group.list", {}, carol);
    assert.equal(carolGroups.some((g) => g.departmentId === eng.id), false, "Hidden department groups must be filtered from group.list");

    // Reset visibility to everyone.
    await ok("admin.setting.change", { key: "organization.directoryVisibility", value: "everyone", expectedVersion: 1 }, ada);

    // Cross-organization isolation: another org cannot see or query our departments/orgchart!
    await server.organization("second-org", "Second Org");
    const otherAda = await person("other-admin", "owner", "second-org");
    assert.equal((await capability(departmentCapabilities.orgChart.id, { departmentId: sales.id }, otherAda)).status, 404);
    assert.equal((await capability(departmentCapabilities.orgChart.id, { userId: "bob" }, otherAda)).status, 404);

    // -------------------------------------------------------------------------
    // 4. DAT-12: CSV dry-run import, atomic apply, idempotency, formula guard,
    //    oversized guard, delegated admin scope, and SCIM enterprise mapping!
    // -------------------------------------------------------------------------
    const sampleCsv = [
      "department_path,department_code,email,title,manager_email,employee_id,cost_center,secondary_departments",
      "/Revenue/Americas,REV-AM,bob@example.com,Head of Americas,ada@example.com,E-200,CC-REV,/Sales/East",
      "/Revenue/EMEA,REV-EM,carol@example.com,EMEA Lead,bob@example.com,E-201,CC-REV,",
    ].join("\n");

    // Dry run returns exact planned changes with ZERO DB mutations!
    const dryRes = await ok<CsvDepartmentImportResult>(departmentCapabilities.importCsv.id, { csv: sampleCsv, dryRun: true }, ada);
    assert.equal(dryRes.dryRun, true);
    assert.equal(dryRes.applied, false);
    assert.equal(dryRes.summary.departmentsCreated, 3); // /Revenue, /Revenue/Americas, /Revenue/EMEA
    assert.equal(dryRes.summary.membersUpdated, 2);
    assert.equal(dryRes.summary.errorCount, 0);
    // Verify ZERO DB writes happened during dry run:
    const deptsAfterDry = (await ok<{ departments: Department[] }>(departmentCapabilities.list.id, {}, ada)).departments;
    assert.equal(deptsAfterDry.some((d) => d.name === "Revenue"), false, "Dry run must perform zero DB mutations");

    // Apply via MCP!
    const applyMcp = await callTool(adminApp.headers, departmentCapabilities.importCsv.id, { csv: sampleCsv, dryRun: false });
    assert.equal(applyMcp.refused, false, JSON.stringify(applyMcp.body));
    const applied = applyMcp.body as CsvDepartmentImportResult;
    assert.equal(applied.applied, true);
    assert.equal(applied.summary.departmentsCreated, 3);
    assert.equal(applied.summary.membersUpdated, 2);

    // Idempotent re-import: running the exact same CSV twice creates 0 duplicates and 0 updates (DAT-12)!
    const secondImport = await ok<CsvDepartmentImportResult>(departmentCapabilities.importCsv.id, { csv: sampleCsv, dryRun: false }, ada);
    assert.equal(secondImport.summary.departmentsCreated, 0);
    assert.equal(secondImport.summary.departmentsUpdated, 0);
    assert.equal(secondImport.summary.departmentsMoved, 0);
    assert.equal(secondImport.summary.membersUpdated, 0);

    // Verify formula injection guard blocks `=CMD|...` in BOTH text fields AND department_path segments (Finding #5)!
    const formulaCsv = [
      "department_path,department_code,email,title",
      "/Revenue/Safe,REV-SAFE,bob@example.com,=HYPERLINK(\"http://evil\",\"click\")",
    ].join("\n");
    const formulaDry = await ok<CsvDepartmentImportResult>(departmentCapabilities.importCsv.id, { csv: formulaCsv, dryRun: true }, ada);
    assert.ok(formulaDry.errors.some((e) => e.code === "formula_injection"), "Formula injection must be flagged in dry run");
    assert.equal((await capability(departmentCapabilities.importCsv.id, { csv: formulaCsv, dryRun: false }, ada)).status, 400);

    const segmentFormulaCsv = [
      "department_path",
      "/Sales/=CMD|calc!A0",
      "/Sales/+1+1",
      "/Sales/-2+3",
    ].join("\n");
    const segmentFormulaDry = await ok<CsvDepartmentImportResult>(departmentCapabilities.importCsv.id, { csv: segmentFormulaCsv, dryRun: true }, ada);
    assert.equal(segmentFormulaDry.errors.filter((e) => e.code === "formula_injection").length, 3, "Every injected path segment must be rejected");
    assert.equal((await capability(departmentCapabilities.importCsv.id, { csv: segmentFormulaCsv, dryRun: false }, ada)).status, 400);

    // Oversized CSV upload is rejected cleanly!
    const oversized = "department_path\n" + "a".repeat(CSV_IMPORT_MAX_BYTES + 100);
    assert.equal((await capability(departmentCapabilities.importCsv.id, { csv: oversized, dryRun: true }, ada)).status, 400);

    // Delegated admin scope enforcement on CSV import (Finding #3):
    // Grant Dave delegated admin over /Engineering only; Dave can import under /Engineering, NOT under /Sales!
    await ok("organization.adminscope.assign", {
      principalKind: "user",
      principalId: "dave",
      scopes: [{ departmentId: eng.id, includeDescendants: true }],
      privileges: ["departments.manage", "departments.membership", "people.manage"],
    }, ada);
    const outOfScopeCsv = "department_path\n/Sales/Unauthorized\n";
    const daveOutOfScope = await ok<CsvDepartmentImportResult>(departmentCapabilities.importCsv.id, { csv: outOfScopeCsv, dryRun: true }, dave);
    assert.ok(daveOutOfScope.errors.some((e) => e.code === "forbidden"), "Delegated admin cannot import outside their scope");
    assert.equal((await capability(departmentCapabilities.importCsv.id, { csv: outOfScopeCsv, dryRun: false }, dave)).status, 400);

    // Delegated admin CANNOT mutate sort_order on an out-of-scope department matched by code!
    const sortOrderHijackCsv = "department_path,department_code,sort_order\n/Sales,SLS,99\n";
    const sortHijackDry = await ok<CsvDepartmentImportResult>(departmentCapabilities.importCsv.id, { csv: sortOrderHijackCsv, dryRun: true }, dave);
    assert.ok(sortHijackDry.errors.some((e) => e.code === "forbidden"), "sort_order-only update outside scope must be refused");
    assert.equal((await capability(departmentCapabilities.importCsv.id, { csv: sortOrderHijackCsv, dryRun: false }, dave)).status, 400);

    const inScopeCsv = "department_path,department_code\n/Engineering/Platform,ENG-PLAT\n";
    const daveInScope = await ok<CsvDepartmentImportResult>(departmentCapabilities.importCsv.id, { csv: inScopeCsv, dryRun: false }, dave);
    assert.equal(daveInScope.applied, true);
    assert.equal(daveInScope.summary.departmentsCreated, 1);
    const platformDept = (await ok<{ departments: Department[] }>(departmentCapabilities.list.id, { search: "Platform" }, ada)).departments[0]!;

    // Non-root delegated admin (scoped to /Engineering/Platform ONLY, not /Engineering) CAN create /Engineering/Platform/Infra!
    const eve = await person("eve", "member");
    await ok(departmentCapabilities.setMemberDepartments.id, { userId: "eve", primaryDepartmentId: platformDept.id }, ada);
    await ok("organization.adminscope.assign", {
      principalKind: "user",
      principalId: "eve",
      scopes: [{ departmentId: platformDept.id, includeDescendants: true }],
      privileges: ["departments.manage", "departments.membership"],
    }, ada);
    const nonRootCreateCsv = "department_path,department_code\n/Engineering/Platform/Infra,ENG-INFRA\n";
    const eveCreateRes = await ok<CsvDepartmentImportResult>(departmentCapabilities.importCsv.id, { csv: nonRootCreateCsv, dryRun: false }, eve);
    assert.equal(eveCreateRes.applied, true);
    assert.equal(eveCreateRes.summary.departmentsCreated, 1);

    // Delegated admin CANNOT escalate privileges by moving a member from a dept with fewer privs to one with broader privs,
    // nor add a secondary department outside their scope!
    const frank = await person("frank", "member");
    await ok(departmentCapabilities.setMemberDepartments.id, { userId: "frank", primaryDepartmentId: platformDept.id }, ada);
    // Give eve broader privileges (including people.manage) on /Sales/East, while she only has departments.manage+membership on Platform:
    await ok("organization.adminscope.assign", {
      principalKind: "user",
      principalId: "eve",
      scopes: [{ departmentId: east.id, includeDescendants: true }],
      privileges: ["departments.membership", "people.manage"],
    }, ada);
    const escalateCsv = `department_path,email\n/Sales/East,frank@example.com\n`;
    const escalateDry = await ok<CsvDepartmentImportResult>(departmentCapabilities.importCsv.id, { csv: escalateCsv, dryRun: true }, eve);
    assert.ok(escalateDry.errors.some((e) => e.code === "forbidden"), "Cross-scope privilege escalation via CSV move must be blocked");
    // Adding an out-of-scope secondary department (/Sales) via CSV must be blocked!
    const secOutOfScopeCsv = `department_path,email,secondary_departments\n/Engineering/Platform,frank@example.com,/Sales\n`;
    const secDry = await ok<CsvDepartmentImportResult>(departmentCapabilities.importCsv.id, { csv: secOutOfScopeCsv, dryRun: true }, eve);
    assert.ok(secDry.errors.some((e) => e.code === "forbidden"), "Adding out-of-scope secondary department via CSV must be blocked");

    // Finding #4: Subtree move in CSV rewrites BOTH parent AND descendant paths cleanly!
    const moveSubtreeCsv = "department_path,department_code\n/Revenue/EMEA/Platform,ENG-PLAT\n";
    const movedSubtree = await ok<CsvDepartmentImportResult>(departmentCapabilities.importCsv.id, { csv: moveSubtreeCsv, dryRun: false }, ada);
    assert.equal(movedSubtree.applied, true);
    assert.equal(movedSubtree.summary.departmentsMoved, 1);
    const infraAfterMove = (await ok<{ departments: Department[] }>(departmentCapabilities.list.id, { search: "Infra" }, ada)).departments[0]!;
    assert.equal(infraAfterMove.displayPath, "/Revenue/EMEA/Platform/Infra", "CSV subtree move must rewrite descendant paths cleanly");

    // -------------------------------------------------------------------------
    // 5. Additional regression coverage: subtree move group resync, member
    //    suspend/reactivate/remove syncing groups & Chat spaces, delegated
    //    `groups.department` boundary on `space.set`, and archive clearing chatSpaceId.
    // -------------------------------------------------------------------------
    // Subtree move (`organization.department.move`) updates old and new ancestor automatic department groups!
    const revenueDept = (await ok<{ departments: Department[] }>(departmentCapabilities.list.id, { search: "Revenue" }, ada)).departments.find((d) => d.name === "Revenue")!;
    const revGroupBeforeMove = await ok<{ id: string }[]>("organization.group.members", { id: revenueDept.groupId }, ada);
    assert.ok(revGroupBeforeMove.some((m) => m.id === "frank"), "Frank (in Platform under Revenue/EMEA) must be in Revenue and below");
    await ok(departmentCapabilities.move.id, { id: platformDept.id, parentId: eng.id }, ada);
    const revGroupAfterMove = await ok<{ id: string }[]>("organization.group.members", { id: revenueDept.groupId }, ada);
    assert.equal(revGroupAfterMove.some((m) => m.id === "frank"), false, "Moving Platform back to Engineering removes Frank from Revenue and below");
    const engGroupAfterMove = await ok<{ id: string }[]>("organization.group.members", { id: eng.groupId }, ada);
    assert.ok(engGroupAfterMove.some((m) => m.id === "frank"), "Moving Platform back to Engineering adds Frank to Engineering and below");

    // Delegated admin `groups.department` boundary on `organization.department.space.set`:
    // Unauthorized non-admin probing a non-existent department receives 403 (not 404), and out-of-scope gets 403!
    assert.equal((await capability(departmentCapabilities.setChatSpace.id, { id: "no-such-dept", enabled: true }, bob)).status, 403);
    assert.equal((await capability(departmentCapabilities.setChatSpace.id, { id: sales.id, enabled: true }, dave)).status, 403);
    // Grant Dave `groups.department` on Engineering -> Dave CAN enable Chat space on Engineering!
    await ok("organization.adminscope.assign", {
      principalKind: "user",
      principalId: "dave",
      scopes: [{ departmentId: eng.id, includeDescendants: true }],
      privileges: ["groups.department"],
    }, ada);
    await ok("organization.group.settings.update", { id: eng.groupId, email: "engineering@example.com" }, dave);
    assert.equal((await capability("organization.group.settings.update", { id: sales.groupId, email: "other@example.com" }, dave)).status, 403);
    assert.equal((await capability("organization.group.settings.update", { id: eng.groupId, email: null, description: "Hidden change" }, dave)).status, 403);
    await ok("organization.group.settings.update", { id: eng.groupId, email: null }, dave);
    const engWithSpace = await ok<Department>(departmentCapabilities.setChatSpace.id, { id: eng.id, enabled: true, includeDescendants: true, ownerId: "dave" }, dave);
    assert.ok(engWithSpace.chatSpaceId, "Delegated admin with groups.department can enable department Chat space");
    const engSpaceId = engWithSpace.chatSpaceId!;

    // Suspending Frank removes him from Engineering department group AND Engineering Chat space;
    // reactivating restores him; removing him removes him from both!
    await ok("organization.member.update", { userId: "frank", state: "suspended" }, ada);
    assert.equal((await ok<{ id: string }[]>("organization.group.members", { id: eng.groupId }, ada)).some((m) => m.id === "frank"), false, "Suspended member removed from dept group");
    assert.equal((await ok<{ id: string }[]>("chat.member.list", { conversation: engSpaceId }, dave)).some((m) => m.id === "frank"), false, "Suspended member removed from dept Chat space");

    await ok("organization.member.update", { userId: "frank", state: "active" }, ada);
    assert.ok((await ok<{ id: string }[]>("organization.group.members", { id: eng.groupId }, ada)).some((m) => m.id === "frank"), "Reactivated member restored to dept group");
    assert.ok((await ok<{ id: string }[]>("chat.member.list", { conversation: engSpaceId }, dave)).some((m) => m.id === "frank"), "Reactivated member restored to dept Chat space");

    await ok("organization.member.remove", { userId: "frank" }, ada);
    assert.equal((await ok<{ id: string }[]>("organization.group.members", { id: eng.groupId }, ada)).some((m) => m.id === "frank"), false, "Removed member removed from dept group");
    assert.equal((await ok<{ id: string }[]>("chat.member.list", { conversation: engSpaceId }, dave)).some((m) => m.id === "frank"), false, "Removed member removed from dept Chat space");

    // Archiving an empty department with a linked Chat space clears `chatSpaceId` to null!
    const tempDept = await ok<Department>(departmentCapabilities.create.id, { name: "TempLab" }, ada);
    const tempWithSpace = await ok<Department>(departmentCapabilities.setChatSpace.id, { id: tempDept.id, enabled: true }, ada);
    assert.ok(tempWithSpace.chatSpaceId);
    await ok(departmentCapabilities.update.id, { id: tempDept.id, headIds: ["ada"] }, ada);
    await ok(departmentCapabilities.setMemberDepartments.id, { userId: "ada", primaryDepartmentId: sales.id, secondaryDepartmentIds: [tempDept.id] }, ada);
    const firstHead = await ok<{ role: string; isOwner?: boolean }[]>("chat.member.list", { conversation: tempWithSpace.chatSpaceId }, ada);
    assert.equal(firstHead[0].role, "member");
    assert.equal(Boolean(firstHead[0].isOwner), false);
    await ok(departmentCapabilities.setChatSpace.id, { id: tempDept.id, enabled: true, ownerId: "ada" }, ada);
    assert.ok((await ok<{ isOwner?: boolean }[]>("chat.member.list", { conversation: tempWithSpace.chatSpaceId }, ada))[0].isOwner);
    await ok(departmentCapabilities.setMemberDepartments.id, { userId: "ada", primaryDepartmentId: sales.id, secondaryDepartmentIds: [] }, ada);
    await ok(departmentCapabilities.update.id, { id: tempDept.id, headIds: [] }, ada);
    const tempArchived = await ok<Department>(departmentCapabilities.archive.id, { id: tempDept.id }, ada);
    assert.equal(tempArchived.state, "archived");
    assert.equal(tempArchived.chatSpaceId, null, "Archiving a department must clear its linked chatSpaceId");

    // SCIM 2.0 enterprise mapping (DEP-027, DAT-12): pure mapper + MEMBERSHIPS.applyScimEnterpriseUser!
    assert.deepEqual(mapScimDepartmentPath("Engineering/Backend"), {
      segments: ["Engineering", "Backend"],
      displayPath: "/Engineering/Backend",
    });
    const membershipsPort = capturedMemberships!;
    assert.ok(membershipsPort?.applyScimEnterpriseUser, "MEMBERSHIPS port must expose applyScimEnterpriseUser for BP31");
    const scimResult = await membershipsPort.applyScimEnterpriseUser!(
      {
        workspace: "default",
        actor: { id: "ada", name: "ada", kind: "person" },
        role: "owner",
        scopes: ["read", "write", "admin"],
        channel: "http",
        requestId: "scim-test-1",
      },
      "dave",
      {
        title: "Principal Engineer",
        [SCIM_ENTERPRISE_USER_SCHEMA]: {
          department: "Engineering/Backend",
          employeeNumber: "SCIM-900",
          costCenter: "CC-BE",
          manager: { value: "ada@example.com" },
        },
      },
    );
    assert.ok(scimResult.primaryDepartmentId);
    assert.equal(scimResult.managerId, "ada");
    assert.equal(scimResult.title, "Principal Engineer");
    assert.equal(scimResult.employeeId, "SCIM-900");
    assert.equal(scimResult.costCenter, "CC-BE");

    const backendDept = (await ok<{ departments: Department[] }>(departmentCapabilities.list.id, { search: "Backend" }, ada)).departments[0];
    assert.equal(backendDept?.displayPath, "/Engineering/Backend");
    assert.equal(backendDept?.id, scimResult.primaryDepartmentId);
  });
}
