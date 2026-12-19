import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { memberCsvImportCapability, type MemberCsvImportResult } from "@open-workspace/core/csv-import";
import type {
  DirectoryAdminSettings,
  DirectoryAttributeDefinition,
  SeatOverview,
} from "@open-workspace/core/directory-admin";
import type { Member } from "@open-workspace/core/organization";
import type { DirectoryCard } from "@open-workspace/core/people";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { accountsServer, type Headers } from "./testing.ts";

/*
 * BP38 dual-database API & MCP verification suite (ORG-BP-001 to ORG-BP-004; ORG-BP-AT-01 to ORG-BP-AT-04):
 *  1. Business tenancy for 1–300 seats: seat overview, hard/soft enforcement, guest/suspended exclusion,
 *     bulk provisioning to 300 active seats, blocking seat #301, ACLs & cross-org isolation.
 *  2. Employee directory administration: sharing toggle, external sharing rules, visible/editable profile
 *     fields, per-member hide-from-directory, custom attributes (organization & admins_only, selfEditable),
 *     ACLs & cross-org isolation.
 *  3. Data region coverage: all 10 Phase 1 services covered & compliant in region.compliance.report,
 *     department/OU data region assignments with subtree inheritance, residency checks & policy refusal,
 *     capability pipeline residency gate, ACLs & cross-org isolation.
 *  4. Sites Business Plus parity: sites.publicPublishing policy, publicAccess, customDomain resolution,
 *     searchIndexing robots meta control, announcementBanner, anonymous /s/* & /p/* sandboxed delivery,
 *     sites.analytics.get, sites.release.unpublish & restore, ACLs & cross-org isolation.
 */

const engines = ["sqlite", "postgres"] as const;
const needsPostgres = (engine: (typeof engines)[number]) =>
  engine === "postgres" && !process.env.WORKSPACE_TEST_DATABASE_URL ? "requires the PostgreSQL test service" : false;

const SITES_ORIGIN = "http://sites.localhost:4998";
const SITES_ORIGIN_HOST = "sites.localhost:4998";

async function setupWorkspace(
  context: TestContext,
  engine: (typeof engines)[number],
  extraEnv: Record<string, string> = {},
) {
  const postgres = engine === "postgres" ? await startTestPostgres() : undefined;
  if (postgres) context.after(() => postgres.stop());
  const ws = await accountsServer(context, {
    WORKSPACE_SITES_ORIGIN: SITES_ORIGIN,
    ...extraEnv,
    ...(postgres ? { WORKSPACE_DATABASE: "postgres", WORKSPACE_DATABASE_URL: await postgres.database() } : {}),
  });
  const host = new URL(ws.config.url!).host;

  const inject = async (
    method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE",
    url: string,
    payload?: object | string,
    headers: Headers = {},
  ) => {
    const response = await ws.server.app.inject({
      method,
      url,
      ...(payload !== undefined ? { payload } : {}),
      headers: { host, ...headers },
    });
    const text = response.body;
    let body: unknown = text;
    if (text.startsWith("{") || text.startsWith("[")) {
      try { body = JSON.parse(text); } catch { body = text; }
    }
    return { status: response.statusCode, headers: response.headers, body, text };
  };

  const cap = (id: string, input: object, headers: Headers = {}) =>
    inject("POST", `/workspace-api/capabilities/${id}`, input, headers);

  const mcpCall = async (name: string, args: object, headers: Headers = {}) => {
    const response = await inject("POST", "/workspace-api/mcp?toolsets=all", {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: name.replaceAll(".", "_"), arguments: args },
    }, { ...headers, accept: "application/json, text/event-stream" });
    const rpc = response.body as { result?: { isError?: boolean; content?: { text?: string }[] }; error?: unknown };
    const text = rpc?.result?.content?.[0]?.text ?? "";
    let parsed: unknown = text;
    if (text.startsWith("{") || text.startsWith("[")) {
      try { parsed = JSON.parse(text); } catch { parsed = text; }
    }
    return { status: response.status, isError: Boolean(rpc?.result?.isError || rpc?.error), data: parsed, raw: rpc };
  };

  const ada = await ws.person("ada", "owner", "default");
  const bob = await ws.person("bob", "member", "default");
  await ws.organization("org-b", "Organization B");
  const carol = await ws.person("carol", "owner", "org-b");

  // Open MCP administration in default org so administrative capabilities are tested over both HTTP and MCP.
  const openMcp = await cap("admin.setting.change", { key: "workspace.mcpAdministration", value: true, expectedVersion: 0 }, ada);
  assert.equal(openMcp.status, 200);
  const adaApp = (await ws.app("Ada Admin CLI", ada, "read write administer")).headers;
  const bobApp = (await ws.app("Bob CLI", bob, "read write")).headers;

  return { ws, ada, bob, carol, adaApp, bobApp, inject, cap, mcpCall };
}

for (const engine of engines) {
  const label = engine === "sqlite" ? "SQLite" : "PostgreSQL";

  test(`Member search filters Unicode names before pagination on ${label}`, { skip: needsPostgres(engine) }, async (context) => {
    const { ws, ada, cap } = await setupWorkspace(context, engine);
    for (const [id, name] of [["first", "Élodie A"], ["second", "Élodie B"], ["third", "Ольга"]]) {
      await ws.person(id, "member");
      await ws.database.accounts.putUser({ id, name, email: `${id}@example.com` }, Date.now(), true);
    }
    const find = async (query: string, offset = 0) => {
      const result = await cap("organization.member.list", { query, activeOnly: true, limit: 1, offset }, ada);
      assert.equal(result.status, 200);
      return (result.body as Member[]).map(member => member.userId);
    };
    assert.deepEqual(await find("ÉLODIE", 1), ["second"]);
    assert.deepEqual(await find("ольга"), ["third"]);
    assert.deepEqual(await find("élo", 2), []);
  });

  test(`BP38 ORG-BP-AT-01: 1-300 seat tenancy, hard/soft enforcement, guest/suspended exclusion & 300-seat provisioning on ${label}`, { skip: needsPostgres(engine) }, async (context) => {
    const { ws, ada, bob, carol, adaApp, cap, mcpCall } = await setupWorkspace(context, engine);
    const guest = await ws.person("guest-seat", "guest", "default");

    // 1. Guests cannot read seat overview; non-admins cannot update seat capacity settings.
    assert.equal((await cap("organization.seats.get", {}, guest)).status, 403);
    assert.equal((await cap("organization.seats.update", { limit: 10 }, bob)).status, 403);

    // 2. Default organization starts at 1-300 seat parity (default 300, hard enforcement, guest excluded from activeSeats).
    const initialRes = await cap("organization.seats.get", {}, ada);
    assert.equal(initialRes.status, 200);
    const initial = initialRes.body as SeatOverview;
    assert.equal(initial.minSeats, 1);
    assert.equal(initial.maxSeats, 300);
    assert.equal(initial.limit, 300);
    assert.equal(initial.enforcement, "hard");
    assert.equal(initial.activeSeats, 2);
    assert.equal(initial.guests, 1);
    assert.equal(initial.status, "ok");

    // 3. Admin sets limit to 3 with hard enforcement and 50% warning threshold over HTTP, reads back over MCP.
    const setSmall = await cap("organization.seats.update", { limit: 3, enforcement: "hard", warningPercent: 50 }, ada);
    assert.equal(setSmall.status, 200, JSON.stringify(setSmall.body));
    const mcpSummary = await mcpCall("organization.seats.get", {}, adaApp);
    assert.equal(mcpSummary.isError, false, JSON.stringify(mcpSummary.raw));
    const summary3 = mcpSummary.data as SeatOverview;
    assert.equal(summary3.limit, 3);
    assert.equal(summary3.enforcement, "hard");
    assert.equal(summary3.warningPercent, 50);
    assert.equal(summary3.status, "warning"); // 2/3 = 67% >= 50%

    // 4. Adding a 3rd active member fills seat 3/3 (at_limit).
    await ws.person("dave", "member", "default");
    const atLimit = (await cap("organization.seats.get", {}, ada)).body as SeatOverview;
    assert.equal(atLimit.activeSeats, 3);
    assert.equal(atLimit.availableSeats, 0);
    assert.equal(atLimit.status, "at_limit");

    // 5. Hard enforcement blocks inviting a 4th active member (409 conflict).
    const blockedInvite = await cap("organization.invitation.create", { email: "fourth@example.com", role: "member" }, ada);
    assert.equal(blockedInvite.status, 409);

    // 6. Guests do NOT consume licensed seats — inviting a guest succeeds even at 3/3 active seats!
    const guestInvite = await cap("organization.invitation.create", { email: "partner-guest@example.com", role: "guest" }, ada);
    assert.equal(guestInvite.status, 200);

    // 6b. Seat-swap CSV at hard cap (3/3): new active member listed BEFORE suspending existing member succeeds atomically!
    const swapCsv = await cap(memberCsvImportCapability.id, {
      dryRun: false,
      csv: "email,name,role,state\nswap-new@example.com,Swap New,member,active\ndave@example.com,dave,member,suspended\n",
    }, ada);
    assert.equal(swapCsv.status, 200, JSON.stringify(swapCsv.body));
    const swapRes = swapCsv.body as MemberCsvImportResult;
    assert.equal(swapRes.created, 1);
    assert.equal(swapRes.suspended, 1);
    assert.equal(swapRes.errors, 0);
    assert.equal(((await cap("organization.seats.get", {}, ada)).body as SeatOverview).activeSeats, 3);

    // 7. Switching to soft enforcement allows exceeding the limit and reports over_limit.
    const toSoft = await cap("organization.seats.update", { enforcement: "soft" }, ada);
    assert.equal(toSoft.status, 200);
    const softCsv = await cap(memberCsvImportCapability.id, {
      dryRun: false,
      csv: "email,name,role\nsoft-user@example.com,Soft User,member\n",
    }, ada);
    assert.equal(softCsv.status, 200, JSON.stringify(softCsv.body));
    assert.equal((softCsv.body as MemberCsvImportResult).created, 1);

    const overLimit = (await cap("organization.seats.get", {}, ada)).body as SeatOverview;
    assert.equal(overLimit.activeSeats, 4);
    assert.equal(overLimit.overLimitBy, 1);
    assert.equal(overLimit.status, "over_limit");

    // 8. Cross-org isolation: org-b is completely unaffected by default's seat settings & usage.
    const orgBSeats = (await cap("organization.seats.get", {}, carol)).body as SeatOverview;
    assert.equal(orgBSeats.limit, 300);
    assert.equal(orgBSeats.activeSeats, 1);
    assert.equal(orgBSeats.status, "ok");

    // 9. Restore 300-seat hard cap and bulk-provision to exactly 300 active seats via CSV import (296 more seats).
    const to300 = await cap("organization.seats.update", { limit: 300, enforcement: "hard", warningPercent: 80 }, ada);
    assert.equal(to300.status, 200);

    const rows: string[] = ["email,name,role"];
    for (let i = 1; i <= 296; i += 1) {
      rows.push(`seat${i}@example.com,Seat Member ${i},member`);
    }
    const bulk300 = await cap(memberCsvImportCapability.id, { dryRun: false, csv: rows.join("\n") }, ada);
    assert.equal(bulk300.status, 200, JSON.stringify(bulk300.body));
    assert.equal((bulk300.body as MemberCsvImportResult).created, 296);

    const full300 = (await cap("organization.seats.get", {}, ada)).body as SeatOverview;
    assert.equal(full300.activeSeats, 300);
    assert.equal(full300.limit, 300);
    assert.equal(full300.availableSeats, 0);
    assert.equal(full300.status, "at_limit");

    // 10. Attempting seat #301 via invitation or CSV is refused (409) under hard enforcement.
    const seat301Invite = await cap("organization.invitation.create", { email: "seat301@example.com", role: "member" }, ada);
    assert.equal(seat301Invite.status, 409);
    const seat301Csv = await cap(memberCsvImportCapability.id, {
      dryRun: false,
      csv: "email,name,role\nseat301-csv@example.com,Seat 301,member\n",
    }, ada);
    assert.equal(seat301Csv.status, 200);
    const csv301Result = seat301Csv.body as MemberCsvImportResult;
    assert.equal(csv301Result.created, 0);
    assert.equal(csv301Result.errors, 1);
    assert.match(csv301Result.rows[0].error ?? "", /seat limit/i);
  });

  test(`BP38 ORG-BP-AT-02: Employee directory admin (sharing, field visibility, editability, custom attributes & external rules) on ${label}`, { skip: needsPostgres(engine) }, async (context) => {
    const { ws, ada, bob, carol, adaApp, bobApp, cap, mcpCall } = await setupWorkspace(context, engine);
    const dave = await ws.person("dave", "member", "default");
    const guest = await ws.person("guest-ext", "guest", "default");

    const members = (await cap("organization.member.list", {}, ada)).body as Member[];
    const adaMember = members.find((m) => m.email?.includes("ada"))!;
    const bobMember = members.find((m) => m.email?.includes("bob"))!;

    // 1. Guests cannot read directory settings; non-admins cannot mutate settings, attributes, or other users' profiles.
    assert.equal((await cap("organization.directory.settings.get", {}, guest)).status, 403);
    assert.equal((await cap("organization.directory.settings.update", { sharing: "disabled" }, bob)).status, 403);
    assert.equal((await cap("organization.directory.attribute.save", { key: "badge", label: "Badge", valueType: "text", visibility: "organization", selfEditable: false }, bob)).status, 403);
    assert.equal((await cap("organization.directory.profile.update", { userId: adaMember.userId, phone: "+1-555-9999" }, bob)).status, 403);

    // 2. Admin creates custom attributes (organization non-editable, self-editable, and admins_only).
    const attrEmpId = await cap("organization.directory.attribute.save", {
      key: "employee_id", label: "Employee ID", valueType: "text", visibility: "organization", selfEditable: false,
    }, ada);
    assert.equal(attrEmpId.status, 200, JSON.stringify(attrEmpId.body));
    const attrNick = await cap("organization.directory.attribute.save", {
      key: "nickname", label: "Nickname", valueType: "text", visibility: "organization", selfEditable: true,
    }, ada);
    assert.equal(attrNick.status, 200);
    const attrCost = await cap("organization.directory.attribute.save", {
      key: "cost_center", label: "Cost center", valueType: "text", visibility: "admins_only", selfEditable: false,
    }, ada);
    assert.equal(attrCost.status, 200);

    const listedAttrsMcp = await mcpCall("organization.directory.attribute.list", {}, adaApp);
    assert.equal(listedAttrsMcp.isError, false);
    assert.equal((listedAttrsMcp.data as DirectoryAttributeDefinition[]).length, 3);
    // Non-admin list hides admins_only attribute definitions!
    const bobAttrs = (await cap("organization.directory.attribute.list", {}, bob)).body as DirectoryAttributeDefinition[];
    assert.equal(bobAttrs.length, 2);
    assert.equal(bobAttrs.some((a) => a.key === "cost_center"), false);

    // 3. Admin populates Bob's directory profile including phone, location, and custom attributes.
    const adminProfile = await cap("organization.directory.profile.update", {
      userId: bobMember.userId,
      phone: "+1-555-0102",
      location: "Tokyo",
      title: "Staff Engineer",
      customAttributes: { employee_id: "E-1042", nickname: "Bobby", cost_center: "CC-900" },
    }, ada);
    assert.equal(adminProfile.status, 200, JSON.stringify(adminProfile.body));

    // 4. Non-admin (dave) sees organization-visible attributes & fields, NOT admins_only cost_center.
    const daveCardRes = await cap("organization.people.get", { ids: [bobMember.userId] }, dave);
    assert.equal(daveCardRes.status, 200);
    const daveCard = (daveCardRes.body as { people: DirectoryCard[] }).people[0];
    assert.ok(daveCard);
    assert.equal(daveCard.phone, "+1-555-0102");
    assert.equal(daveCard.location, "Tokyo");
    assert.deepEqual(daveCard.customAttributes, { employee_id: "E-1042", nickname: "Bobby" });

    // Admin (ada) DOES see admins_only cost_center!
    const adaCardRes = await cap("organization.people.get", { ids: [bobMember.userId] }, ada);
    assert.equal(adaCardRes.status, 200);
    assert.deepEqual((adaCardRes.body as { people: DirectoryCard[] }).people[0].customAttributes, { employee_id: "E-1042", nickname: "Bobby", cost_center: "CC-900" });

    // 5. Bob self-edits allowed field (phone) and selfEditable custom attribute (nickname) over MCP.
    const selfOk = await mcpCall("organization.directory.profile.update", {
      phone: "+1-555-0199",
      customAttributes: { nickname: "Bob-San" },
    }, bobApp);
    assert.equal(selfOk.isError, false, JSON.stringify(selfOk.raw));
    // Non-admin self-edit response AND self people.get card MUST NOT leak admins_only cost_center!
    assert.equal((selfOk.data as { customAttributes?: Record<string, unknown> }).customAttributes?.cost_center, undefined);
    const bobSelfCard = (await cap("organization.people.get", { ids: [bobMember.userId] }, bob)).body as { people: DirectoryCard[] };
    assert.equal(bobSelfCard.people[0].customAttributes?.cost_center, undefined);
    assert.equal(bobSelfCard.people[0].customAttributes?.nickname, "Bob-San");

    // Bob tries self-edit of non-selfEditable custom attribute (employee_id) -> refused 403!
    const selfBadAttr = await cap("organization.directory.profile.update", {
      customAttributes: { employee_id: "E-HACKED" },
    }, bob);
    assert.equal(selfBadAttr.status, 403);

    // Bob tries self-edit of field not in editableFields (title) -> refused 403!
    const selfBadField = await cap("organization.directory.profile.update", {
      title: "CEO",
    }, bob);
    assert.equal(selfBadField.status, 403);

    // 6. Admin narrows visibleFields (removes "phone") and verifies via MCP settings query.
    const hidePhone = await cap("organization.directory.settings.update", {
      visibleFields: ["title", "location", "customAttributes"],
    }, ada);
    assert.equal(hidePhone.status, 200, JSON.stringify(hidePhone.body));
    const settingsMcp = await mcpCall("organization.directory.settings.get", {}, adaApp);
    assert.equal(settingsMcp.isError, false);
    assert.deepEqual((settingsMcp.data as DirectoryAdminSettings).visibleFields, ["title", "location", "customAttributes"]);

    const daveCardNoPhone = (await cap("organization.people.get", { ids: [bobMember.userId] }, dave)).body as { people: DirectoryCard[] };
    assert.equal(daveCardNoPhone.people[0].phone, undefined);
    assert.equal(daveCardNoPhone.people[0].location, "Tokyo");

    // 7. Admin hides Bob from directory -> Dave cannot find Bob in people.search or people.get,
    // and hidden Bob is NOT leaked as Dave's manager to non-admins!
    const eve = await ws.person("eve", "member", "default");
    const daveMember = ((await cap("organization.member.list", {}, ada)).body as Member[]).find((m) => m.email?.includes("dave"))!;
    assert.equal((await cap("organization.member.profile.update", { userId: daveMember.userId, managerId: bobMember.userId }, ada)).status, 200);
    assert.equal((await cap("organization.directory.profile.update", { userId: bobMember.userId, hiddenFromDirectory: true }, ada)).status, 200);
    const searchHidden = (await cap("organization.people.search", { query: "bob" }, dave)).body as { results: { id: string }[] };
    assert.equal(searchHidden.results.some((p) => p.id === bobMember.userId), false);
    const hiddenGet = (await cap("organization.people.get", { ids: [bobMember.userId] }, dave)).body as { people: DirectoryCard[] };
    assert.equal(hiddenGet.people.length, 0);
    // Non-admin Eve viewing Dave's card does NOT see hidden manager Bob, while Admin Ada still sees him!
    const eveDaveCard = (await cap("organization.people.get", { ids: [daveMember.userId] }, eve)).body as { people: DirectoryCard[] };
    assert.equal(eveDaveCard.people[0].manager, undefined);
    const adaDaveCard = (await cap("organization.people.get", { ids: [daveMember.userId] }, ada)).body as { people: DirectoryCard[] };
    assert.equal(adaDaveCard.people[0].manager?.id, bobMember.userId);
    // Admin still sees Bob!
    const adminStillSees = (await cap("organization.people.get", { ids: [bobMember.userId] }, ada)).body as { people: DirectoryCard[] };
    assert.equal(adminStillSees.people.length, 1);

    // 8. Admin disables directory sharing -> non-admin search returns no other directory people.
    assert.equal((await cap("organization.directory.settings.update", { sharing: "disabled" }, ada)).status, 200);
    const searchDisabled = (await cap("organization.people.search", { query: "ada" }, dave)).body as { results: { id: string }[] };
    assert.equal(searchDisabled.results.some((p) => p.id === adaMember.userId), false);

    // 9. Re-enable sharing and test externalSharing: "none" blocks guest directory lookup.
    assert.equal((await cap("organization.directory.settings.update", { sharing: "enabled", externalSharing: "none" }, ada)).status, 200);
    const guestSearch = (await cap("organization.people.search", { query: "ada" }, guest)).body as { results: { id: string }[] };
    assert.equal(guestSearch.results.some((p) => p.id === adaMember.userId), false);

    // 10. Cross-org isolation: org-b has separate directory settings and zero custom attributes.
    const orgBSettings = (await cap("organization.directory.settings.get", {}, carol)).body as DirectoryAdminSettings;
    assert.equal(orgBSettings.sharing, "enabled");
    assert.equal(orgBSettings.customAttributes.length, 0);

    // 11. Admin deletes custom attribute cleanly.
    const deleted = await cap("organization.directory.attribute.delete", { key: "cost_center" }, ada);
    assert.equal(deleted.status, 200);
    assert.equal(((await cap("organization.directory.attribute.list", {}, ada)).body as DirectoryAttributeDefinition[]).length, 2);
  });

  test(`BP38 ORG-BP-AT-03: Data region coverage (all 10 Phase 1 modules), department/OU residency & pipeline gate on ${label}`, { skip: needsPostgres(engine) }, async (context) => {
    const { ws, ada, bob, carol, adaApp, cap, mcpCall } = await setupWorkspace(context, engine, {
      WORKSPACE_REGION_ID: "eu-central",
      WORKSPACE_TESTING: "1",
    });
    await ws.database.accounts.addAdministrator("olga@example.com", Date.now());
    const olga = await ws.person("olga", "admin", "default");
    await ws.database.accounts.claimAdministrator("olga@example.com", "olga");

    // 1. Compliance report covers ALL 10 Phase 1 services and reports compliant over HTTP and MCP!
    const reportHttp = await cap("region.compliance.report", {}, ada);
    assert.equal(reportHttp.status, 200, JSON.stringify(reportHttp.body));
    const report = reportHttp.body as {
      organizationRegion: { id: string; home: boolean };
      summary: { totalServices: number; coveredServices: number; compliantServices: number; nonCompliantServices: number; status: string };
      services: { service: string; covered: boolean; status: string; providers: { id: string }[] }[];
    };
    assert.equal(report.organizationRegion.id, "eu-central");
    assert.equal(report.organizationRegion.home, true);
    assert.equal(report.summary.totalServices, 10);
    assert.equal(report.summary.coveredServices, 10);
    assert.equal(report.summary.compliantServices, 10);
    assert.equal(report.summary.nonCompliantServices, 0);
    assert.equal(report.summary.status, "compliant");
    const coveredServices = report.services.map((s) => s.service).sort();
    assert.deepEqual(coveredServices, ["audit", "calendar", "chat", "copilot", "drive", "groups", "mail", "meet", "office", "sites"]);
    for (const svc of report.services) {
      assert.equal(svc.covered, true, `Expected ${svc.service} to be covered`);
      assert.equal(svc.status, "compliant", `Expected ${svc.service} to be compliant`);
      assert.ok(svc.providers.length >= 1, `Expected at least 1 provider for ${svc.service}`);
    }

    const reportMcp = await mcpCall("region.compliance.report", {}, adaApp);
    assert.equal(reportMcp.isError, false, JSON.stringify(reportMcp.raw));
    assert.equal((reportMcp.data as { summary: { coveredServices: number } }).summary.coveredServices, 10);

    // 2. Register a second region (us-east) so we can test department/OU-level assignments.
    const regUs = await cap("region.region.register", { id: "us-east", name: "US East", place: "Virginia, USA", expectedVersion: 0 }, olga);
    assert.equal(regUs.status, 200, JSON.stringify(regUs.body));

    // 3. Create parent department (Americas) and child department (Americas / New York).
    const americasRes = await cap("organization.department.create", { name: "Americas" }, ada);
    assert.equal(americasRes.status, 200);
    const americas = americasRes.body as { id: string };
    const nycRes = await cap("organization.department.create", { name: "New York", parentId: americas.id }, ada);
    assert.equal(nycRes.status, 200);
    const nyc = nycRes.body as { id: string };

    // 4. Non-admin cannot read compliance reports, list/set/clear department regions; nonexistent dept fails closed (404).
    assert.equal((await cap("region.compliance.report", {}, bob)).status, 403);
    assert.equal((await cap("region.department.list", {}, bob)).status, 403);
    assert.equal((await cap("region.department.set", { departmentId: americas.id, region: "us-east" }, bob)).status, 403);
    assert.equal((await cap("region.department.clear", { departmentId: americas.id }, bob)).status, 403);
    assert.equal((await cap("region.department.set", { departmentId: "does-not-exist", region: "us-east" }, ada)).status, 404);

    // 5. Admin assigns us-east to Americas; New York inherits us-east automatically!
    const setDept = await cap("region.department.set", { departmentId: americas.id, region: "us-east" }, ada);
    assert.equal(setDept.status, 200, JSON.stringify(setDept.body));

    const listMcp = await mcpCall("region.department.list", {}, adaApp);
    assert.equal(listMcp.isError, false, JSON.stringify(listMcp.raw));
    const deptViews = (listMcp.data as { departments: { departmentId: string; effectiveRegionId: string; assignedRegionId: string | null; inherited: boolean; compliant: boolean }[] }).departments;
    const americasView = deptViews.find((d) => d.departmentId === americas.id)!;
    const nycView = deptViews.find((d) => d.departmentId === nyc.id)!;
    assert.equal(americasView.effectiveRegionId, "us-east");
    assert.equal(americasView.assignedRegionId, "us-east");
    assert.equal(americasView.inherited, false);
    assert.equal(americasView.compliant, true);
    assert.equal(nycView.effectiveRegionId, "us-east");
    assert.equal(nycView.assignedRegionId, null);
    assert.equal(nycView.inherited, true);
    assert.equal(nycView.compliant, true);

    // 6. Residency check respects department effective region (us-east allowed for NYC, eu-central refused for NYC!).
    const checkNycUs = await cap("region.residency.check", { action: "store", region: "us-east", departmentId: nyc.id }, ada);
    assert.equal(checkNycUs.status, 200, JSON.stringify(checkNycUs.body));
    assert.equal((checkNycUs.body as { allowed: boolean }).allowed, true);
    const checkNycEu = await cap("region.residency.check", { action: "store", region: "eu-central", departmentId: nyc.id }, ada);
    assert.equal(checkNycEu.status, 200, JSON.stringify(checkNycEu.body));
    assert.equal((checkNycEu.body as { allowed: boolean }).allowed, false);

    // 7. Cross-org isolation: org-b does not see default's department region assignments.
    const orgBDepts = ((await cap("region.department.list", {}, carol)).body as { departments: { departmentId: string }[] }).departments;
    assert.equal(orgBDepts.some((d) => d.departmentId === americas.id), false);

    // 8. Clear Americas assignment -> both revert to org region eu-central.
    assert.equal((await cap("region.department.clear", { departmentId: americas.id }, ada)).status, 200);
    const afterClear = ((await cap("region.department.list", {}, ada)).body as { departments: { departmentId: string; effectiveRegionId: string }[] }).departments;
    assert.equal(afterClear.find((d) => d.departmentId === nyc.id)?.effectiveRegionId, "eu-central");

    // 9. Residency policy narrows allowed regions -> assigning a disallowed region to a department is refused 403!
    assert.equal((await cap("admin.setting.change", { key: "region.storeRegions", value: ["eu-central"], expectedVersion: 0 }, ada)).status, 200);
    const refusedDept = await cap("region.department.set", { departmentId: americas.id, region: "us-east" }, ada);
    assert.equal(refusedDept.status, 403);

    // 10. Pipeline residency gate blocks non-region data writes when the org's data lives in another region,
    // while keeping administrative recovery (`admin.setting.change`) operational!
    await ws.database.region.putAssignment({
      workspace: "default",
      region: "us-east",
      version: 2,
      assignedAt: Date.now(),
      assignedBy: { id: "olga", name: "olga" },
    });
    const gatedWrite = await cap("organization.group.create", { name: "Blocked By Residency Gate" }, ada);
    assert.equal(gatedWrite.status, 403);
    const recoverySetting = await cap("admin.setting.change", { key: "region.storeRegions", value: ["eu-central", "us-east"], expectedVersion: 1 }, ada);
    assert.equal(recoverySetting.status, 200);
  });

  test(`BP38 ORG-BP-AT-04: Sites parity (public publishing, custom domains, indexing, announcement banner, unpublish & analytics) on ${label}`, { skip: needsPostgres(engine) }, async (context) => {
    const { ws, ada, bob, carol, adaApp, inject, cap, mcpCall } = await setupWorkspace(context, engine);

    // 1. Create a Site and publish Release 1.
    const createdRes = await cap("sites.project.create", { name: "Acme Public Portal" }, ada);
    assert.equal(createdRes.status, 200);
    const site = createdRes.body as { id: string };
    const pubRes = await cap("sites.release.publish", { site: site.id }, ada);
    assert.equal(pubRes.status, 200, JSON.stringify(pubRes.body));
    const published = pubRes.body as { release: { id: string }; address: string };
    const address = published.address;

    // 2. Enabling publicAccess while org policy sites.publicPublishing is false is refused (403).
    const refusedPublic = await cap("sites.project.update", {
      site: site.id, publicAccess: true,
    }, ada);
    assert.equal(refusedPublic.status, 403, JSON.stringify(refusedPublic.body));

    // 3. Admin enables org-level sites.publicPublishing policy.
    assert.equal((await cap("admin.setting.change", { key: "sites.publicPublishing", value: true, expectedVersion: 0 }, ada)).status, 200);

    // 4. Unshared user (bob) gets 404 (existence hiding), and even a viewer gets 403 on update/analytics/unpublish.
    assert.equal((await cap("sites.project.update", { site: site.id, publicAccess: true }, bob)).status, 404);
    assert.equal((await cap("sites.analytics.get", { site: site.id }, bob)).status, 404);
    assert.equal((await cap("sites.release.unpublish", { site: site.id }, bob)).status, 404);
    const members = (await cap("organization.member.list", {}, ada)).body as Member[];
    const bobId = members.find((m) => m.email?.includes("bob"))!.userId;
    assert.equal((await cap("sites.access.grant", { site: site.id, subject: { kind: "user", id: bobId }, role: "viewer" }, ada)).status, 200);
    assert.equal((await cap("sites.project.update", { site: site.id, publicAccess: true }, bob)).status, 403);
    assert.equal((await cap("sites.analytics.get", { site: site.id }, bob)).status, 403);
    assert.equal((await cap("sites.release.unpublish", { site: site.id }, bob)).status, 403);

    // 5a. Protocol-relative and backslash open-redirect URLs in announcementBanner.linkUrl are rejected (400).
    for (const badUrl of ["//evil.example/phish", "/\\evil.example", "javascript:alert(1)"]) {
      const badBanner = await cap("sites.project.update", {
        site: site.id,
        announcementBanner: { enabled: true, message: "Alert", linkUrl: badUrl },
      }, ada);
      assert.equal(badBanner.status, 400, `Expected 400 for ${badUrl}`);
    }

    // 5b. Owner enables publicAccess, sets customDomain, disables searchIndexing, adds analyticsId & announcementBanner.
    const updatedRes = await cap("sites.project.update", {
      site: site.id,
      publicAccess: true,
      customDomain: "portal.acme.example",
      searchIndexing: false,
      analyticsId: "G-BP38TEST01",
      announcementBanner: {
        enabled: true,
        message: "Scheduled maintenance Friday 22:00 UTC",
        linkLabel: "Status page",
        linkUrl: "https://status.acme.example",
        color: "#b45309",
      },
    }, ada);
    assert.equal(updatedRes.status, 200, JSON.stringify(updatedRes.body));
    const updated = updatedRes.body as { publicAccess: boolean; customDomain: string; searchIndexing: boolean; analyticsId: string; publicUrl: string | null };
    assert.equal(updated.publicAccess, true);
    assert.equal(updated.customDomain, "portal.acme.example");
    assert.equal(updated.searchIndexing, false);
    assert.equal(updated.analyticsId, "G-BP38TEST01");
    assert.ok(updated.publicUrl?.includes(`/public/s/${address}`), `Unexpected publicUrl: ${updated.publicUrl}`);

    // 6. Anonymous GET /s/<address> redirects to /#/public-sites/<address>.
    const anonRedirect = await inject("GET", `/s/${address}`);
    assert.equal(anonRedirect.status, 302);
    assert.equal(anonRedirect.headers.location, `/#/public-sites/${address}`);

    // 7. Anonymous POST /workspace-api/sites/public-frame works by address AND by customDomain!
    const frameByAddr = await inject("POST", "/workspace-api/sites/public-frame", { site: address });
    assert.equal(frameByAddr.status, 200, JSON.stringify(frameByAddr.body));
    const publicAccess = async () => {
      const review = await cap("authorization.review.resource", { type: "drive.file", id: site.id }, ada);
      assert.equal(review.status, 200);
      return (review.body as { publication?: { action: string; id: string } }[])
        .some(row => row.publication?.action === "view" && row.publication.id === site.id);
    };
    assert.equal(await publicAccess(), true);
    const frame = frameByAddr.body as {
      url: string;
      info: { site: string; announcementBanner?: { enabled: boolean; message: string }; publicAccess?: boolean };
      customDomain: string | null;
      searchIndexing: boolean;
    };
    assert.equal(frame.info.site, site.id);
    assert.equal(frame.customDomain, "portal.acme.example");
    assert.equal(frame.searchIndexing, false);
    assert.equal(frame.info.announcementBanner?.enabled, true);
    assert.equal(frame.info.announcementBanner?.message, "Scheduled maintenance Friday 22:00 UTC");

    const frameByDomain = await inject("POST", "/workspace-api/sites/public-frame", { domain: "portal.acme.example" });
    assert.equal(frameByDomain.status, 200, JSON.stringify(frameByDomain.body));
    assert.equal((frameByDomain.body as { info: { site: string } }).info.site, site.id);

    // 8. Anonymous GET /p/<ticket>/ on Sites origin enforces strict sandbox CSP + noindex robots meta!
    const fetchOnOrigin = async (url: string) => {
      const { pathname } = new URL(url);
      const response = await ws.server.app.inject({ method: "GET", url: pathname, headers: { host: SITES_ORIGIN_HOST } });
      return { status: response.statusCode, body: response.body, headers: response.headers };
    };
    const renderedNoIndex = await fetchOnOrigin(frame.url);
    assert.equal(renderedNoIndex.status, 200);
    const csp = String(renderedNoIndex.headers["content-security-policy"] ?? "");
    assert.ok(csp.includes("sandbox allow-scripts"), `Expected sandbox CSP, got: ${csp}`);
    assert.ok(renderedNoIndex.body.includes('<meta name="robots" content="noindex, nofollow">'), "Expected noindex robots tag");
    assert.equal(renderedNoIndex.headers["x-robots-tag"], "noindex, nofollow");

    // 8b. A public ticket MUST NOT be accepted on the authenticated /t/* route (403)!
    const publicTicket = new URL(frame.url).pathname.split("/")[2];
    const pubOnAuthRoute = await fetchOnOrigin(`${SITES_ORIGIN}/t/${publicTicket}/`);
    assert.equal(pubOnAuthRoute.status, 403);

    // 8c. Bogus non-existent page paths on /sites/public-frame do NOT poison analytics!
    const bogusFrame = await inject("POST", "/workspace-api/sites/public-frame", { site: address, page: "bogus-does-not-exist-999.html" });
    assert.equal(bogusFrame.status, 200);

    // 9. Enabling searchIndexing removes the noindex robots tag and X-Robots-Tag header on next view!
    const indexOn = await cap("sites.project.update", {
      site: site.id, searchIndexing: true,
    }, ada);
    assert.equal(indexOn.status, 200);
    const frame2 = (await inject("POST", "/workspace-api/sites/public-frame", { site: address })).body as { url: string };
    const renderedIndexed = await fetchOnOrigin(frame2.url);
    assert.equal(renderedIndexed.status, 200);
    assert.equal(renderedIndexed.body.includes("noindex"), false);
    assert.equal(renderedIndexed.headers["x-robots-tag"], undefined);

    // 9b. Capture an authenticated /t/* ticket BEFORE unpublishing so we verify unpublish invalidates it immediately.
    const authFrameRes = await inject("POST", "/workspace-api/sites/frame", { site: address }, ada);
    assert.equal(authFrameRes.status, 200);
    const authFrameUrl = (authFrameRes.body as { url: string }).url;
    const authTicket = new URL(authFrameUrl).pathname.split("/")[2];
    assert.equal((await fetchOnOrigin(authFrameUrl)).status, 200);

    // 10. Anonymous POST /workspace-api/sites/public-frame-info returns banner and publicAccess.
    const ticket = new URL(frame2.url).pathname.split("/")[2];
    const infoRes = await inject("POST", "/workspace-api/sites/public-frame-info", { site: site.id, ticket });
    assert.equal(infoRes.status, 200, JSON.stringify(infoRes.body));
    assert.equal((infoRes.body as { publicAccess: boolean }).publicAccess, true);
    assert.equal((infoRes.body as { announcementBanner?: { enabled: boolean } }).announcementBanner?.enabled, true);

    // 11. Built-in privacy-safe analytics recorded valid page views (and ignored bogus paths) over HTTP and MCP!
    const analyticsHttp = await cap("sites.analytics.get", { site: site.id, days: 30 }, ada);
    assert.equal(analyticsHttp.status, 200);
    const analytics = analyticsHttp.body as { totalViews: number; analyticsId: string; topPages: { path: string; views: number }[]; days: { day: string; views: number }[] };
    assert.ok(analytics.totalViews >= 2, `Expected >= 2 page views, got ${analytics.totalViews}`);
    assert.equal(analytics.analyticsId, "G-BP38TEST01");
    assert.equal(analytics.topPages[0].path, "index.html");
    assert.equal(analytics.topPages.some((p) => p.path.includes("bogus-does-not-exist")), false, "Bogus pages must not pollute analytics");
    assert.ok(analytics.days.length >= 1);

    const analyticsMcp = await mcpCall("sites.analytics.get", { site: site.id, days: 7 }, adaApp);
    assert.equal(analyticsMcp.isError, false, JSON.stringify(analyticsMcp.raw));
    assert.ok((analyticsMcp.data as { totalViews: number }).totalViews >= 2);

    // 12. Cross-org isolation: carol in org-b cannot view analytics or unpublish default's site.
    assert.equal((await cap("sites.analytics.get", { site: site.id }, carol)).status, 404);
    assert.equal((await cap("sites.release.unpublish", { site: site.id }, carol)).status, 404);

    // 13. Unpublish over HTTP takes the site offline immediately while preserving release history!
    const unpub = await cap("sites.release.unpublish", { site: site.id }, ada);
    assert.equal(unpub.status, 200, JSON.stringify(unpub.body));
    const afterUnpub = unpub.body as { site: string; previousRelease: string; unpublishedAt: number };
    assert.equal(afterUnpub.previousRelease, published.release.id);
    assert.ok(typeof afterUnpub.unpublishedAt === "number");
    assert.equal(await publicAccess(), false);

    const siteAfterUnpub = (await cap("sites.project.get", { site: site.id }, ada)).body as { published: unknown; unpublishedAt: number | null };
    assert.equal(siteAfterUnpub.published, null);
    assert.equal(siteAfterUnpub.unpublishedAt, afterUnpub.unpublishedAt);

    // Public access AND previously issued authenticated /t/* & /sites/frame-info tickets immediately return 404 once unpublished!
    assert.equal((await inject("POST", "/workspace-api/sites/public-frame", { site: address })).status, 404);
    assert.equal((await fetchOnOrigin(authFrameUrl)).status, 404);
    assert.equal((await inject("POST", "/workspace-api/sites/frame-info", { site: site.id, ticket: authTicket }, ada)).status, 404);

    // Release history is still intact and restoring Release 1 brings the public Site back online!
    const releases = (await cap("sites.release.list", { site: site.id }, ada)).body as { id: string; number: number }[];
    assert.equal(releases.length, 1);
    assert.equal((await cap("sites.release.restore", { site: site.id, release: published.release.id }, ada)).status, 200);
    assert.equal((await inject("POST", "/workspace-api/sites/public-frame", { site: address })).status, 200);
  });
}
