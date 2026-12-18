import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { passwordPolicyKeys, signInRequirementKeys } from "@open-workspace/core/accounts";
import { memberCsvImportCapability, type MemberCsvImportResult } from "@open-workspace/core/csv-import";
import type { Department } from "@open-workspace/core/departments";
import type { Member } from "@open-workspace/core/organization";
import {
  SCIM_CONTENT_TYPE, scimAuditActions, scimCapabilities, scimRoutes, scimSchemas, scimSettingKeys,
  type ScimTokenCreated, type ScimTokenListView,
} from "@open-workspace/core/scim";
import { securityPostureCapability, type SecurityPostureReport } from "@open-workspace/core/security-posture";
import type { SharedAgents } from "@open-workspace/core/service-account";
import { sessionSettingKeys } from "@open-workspace/core/session-control";
import { trustedDomainSettingKeys } from "@open-workspace/core/trusted-domains";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { accountsServer, type Headers } from "./testing.ts";

/*
 * BP31 dual-database API & MCP verification suite (IDP-001 to IDP-006; IDP-AT-01 to IDP-AT-04):
 *  1. Inbound SCIM 2.0 server (RFC 7643 / RFC 7644 — Okta, Microsoft Entra ID, Google Cloud Identity):
 *     - Scoped bearer token lifecycle (one-time display, salted SHA-256 hash, instant revocation, non-admin refusal).
 *     - Discovery endpoints (/ServiceProviderConfig, /Schemas, /ResourceTypes) with application/scim+json.
 *     - Full Users CRUD + PATCH (including Enterprise User extension department/costCenter/employeeNumber/manager),
 *       filters (userName eq, externalId eq), pagination, cross-org isolation, last-owner/admin protection,
 *       and immediate live session + OAuth token revocation on `active: false` and `DELETE /Users/:id`.
 *     - Full Groups CRUD + PATCH (add/remove/replace members, filters) and SCIM audit trail.
 *  2. Bulk CSV user onboarding & updates (`organization.member.import.csv`):
 *     - dryRun preview with zero DB mutations, CSV formula-injection defense, last-owner protection,
 *       and batch apply creating users, departments, groups, titles, manager links, and revoking sessions on suspend.
 *  3. Security posture recommendations (`admin.security.posture.get`):
 *     - Live evaluation over HTTP and MCP, weighted score & grade, concrete `#/admin/...` remediation links,
 *       and dynamic score improvement when hardening controls.
 */

const engines = ["sqlite", "postgres"] as const;
const needsPostgres = (engine: (typeof engines)[number]) =>
  engine === "postgres" && !process.env.WORKSPACE_TEST_DATABASE_URL ? "requires the PostgreSQL test service" : false;

async function setupWorkspace(context: TestContext, engine: (typeof engines)[number]) {
  const postgres = engine === "postgres" ? await startTestPostgres() : undefined;
  if (postgres) context.after(() => postgres.stop());
  const ws = await accountsServer(context, postgres ? { WORKSPACE_DATABASE: "postgres", WORKSPACE_DATABASE_URL: await postgres.database() } : {});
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

  // Enable MCP administration in default org so administrative capabilities are tested over both HTTP and MCP.
  const openMcp = await cap("admin.setting.change", { key: "workspace.mcpAdministration", value: true, expectedVersion: 0 }, ada);
  assert.equal(openMcp.status, 200);
  const adaApp = (await ws.app("Ada Admin CLI", ada, "read write administer")).headers;
  const bobApp = (await ws.app("Bob CLI", bob, "read write")).headers;

  return { ws, ada, bob, carol, adaApp, bobApp, inject, cap, mcpCall };
}

async function assignMaintainer(cap: Awaited<ReturnType<typeof setupWorkspace>>["cap"], admin: Headers) {
  const created = await cap("identity.sharedagent.create", { name: "Helpdesk", purpose: "Support", responsible: "ada" }, admin);
  assert.equal(created.status, 200);
  const { id } = created.body as { id: string };
  const assigned = await cap("identity.sharedagent.update", { id, expectedVersion: 1, addMaintainer: "bob" }, admin);
  assert.equal(assigned.status, 200);
  return async () => {
    const result = await cap("identity.sharedagent.list", {}, admin);
    assert.equal(result.status, 200);
    return (result.body as SharedAgents).accounts.find(entry => entry.id === id)?.maintainers?.map(person => person.id);
  };
}

for (const engine of engines) {
  const label = engine === "sqlite" ? "SQLite" : "PostgreSQL";

  test(`BP31 SCIM 2.0 full lifecycle, session revocation, cross-org isolation & audit on ${label}`, { skip: needsPostgres(engine) }, async (context) => {
    const { ws, ada, bob, carol, adaApp, bobApp, inject, cap, mcpCall } = await setupWorkspace(context, engine);

    // 1. Non-admin cannot create or list SCIM tokens.
    assert.equal((await cap(scimCapabilities.create.id, { name: "Unauthorized" }, bob)).status, 403);
    assert.equal((await cap(scimCapabilities.list.id, {}, bob)).status, 403);

    // 2. Admin creates SCIM token over MCP; bearer token shown once, list hides raw token.
    const createdMcp = await mcpCall(scimCapabilities.create.id, { name: "Okta Production", expiresInDays: 90 }, adaApp);
    assert.equal(createdMcp.isError, false);
    const created = createdMcp.data as ScimTokenCreated;
    assert.match(created.bearerToken, /^owscim_[a-f0-9]{16}_/);
    assert.ok(created.baseUrl.endsWith(scimRoutes.base));
    assert.equal(created.token.state, "active");

    const listedRes = await cap(scimCapabilities.list.id, {}, ada);
    assert.equal(listedRes.status, 200);
    const listed = listedRes.body as ScimTokenListView;
    assert.equal(listed.tokens.length, 1);
    assert.equal(listed.tokens[0].id, created.token.id);
    assert.ok(!listedRes.text.includes(created.bearerToken), "Raw SCIM bearer token must never appear in list responses");

    // Create a second SCIM token strictly scoped to org-b.
    const orgBTokenRes = await cap(scimCapabilities.create.id, { name: "Org B Entra" }, carol);
    assert.equal(orgBTokenRes.status, 200);
    const orgBToken = (orgBTokenRes.body as ScimTokenCreated).bearerToken;

    const scimHeaders = (bearer: string) => ({
      authorization: `Bearer ${bearer}`,
      "content-type": SCIM_CONTENT_TYPE,
    });

    // 3. Invalid / missing / tampered SCIM tokens return RFC 7644 401.
    const noAuth = await inject("GET", scimRoutes.serviceProviderConfig);
    assert.equal(noAuth.status, 401);
    assert.ok(String(noAuth.headers["content-type"]).includes(SCIM_CONTENT_TYPE));
    assert.deepEqual((noAuth.body as { schemas: string[] }).schemas, [scimSchemas.error]);

    const badSecret = await inject("GET", scimRoutes.users, undefined, { authorization: `Bearer ${created.bearerToken}tampered` });
    assert.equal(badSecret.status, 401);

    // 4. Discovery endpoints return RFC 7643/7644 metadata.
    const spc = await inject("GET", scimRoutes.serviceProviderConfig, undefined, { authorization: `Bearer ${created.bearerToken}` });
    assert.equal(spc.status, 200);
    assert.ok(String(spc.headers["content-type"]).includes(SCIM_CONTENT_TYPE));
    assert.equal((spc.body as { patch: { supported: boolean } }).patch.supported, true);

    const schemasRes = await inject("GET", scimRoutes.schemas, undefined, { authorization: `Bearer ${created.bearerToken}` });
    assert.equal(schemasRes.status, 200);
    assert.equal((schemasRes.body as { totalResults: number }).totalResults, 3);

    const rtRes = await inject("GET", scimRoutes.resourceTypes, undefined, { authorization: `Bearer ${created.bearerToken}` });
    assert.equal(rtRes.status, 200);
    assert.equal((rtRes.body as { totalResults: number }).totalResults, 2);

    // 5. Provision a new user via POST /Users with Enterprise User extension (department, costCenter, employeeNumber, manager).
    const adaList = (await cap("organization.member.list", {}, ada)).body as Member[];
    const adaMember = adaList.find((m) => m.email?.includes("ada"))!;
    const bobMember = adaList.find((m) => m.email?.includes("bob"))!;

    const createUserRes = await inject("POST", scimRoutes.users, JSON.stringify({
      schemas: [scimSchemas.user, scimSchemas.enterpriseUser],
      externalId: "okta-u-dana-01",
      userName: "dana@acme.example",
      name: { givenName: "Dana", familyName: "Scully", formatted: "Dana Scully" },
      displayName: "Dana Scully",
      title: "Principal Engineer",
      active: true,
      emails: [{ value: "dana@acme.example", type: "work", primary: true }],
      [scimSchemas.enterpriseUser]: {
        employeeNumber: "EMP-9001",
        costCenter: "CC-ENG-01",
        department: "/Engineering/Platform",
        manager: { value: adaMember.userId },
      },
    }), scimHeaders(created.bearerToken));
    assert.equal(createUserRes.status, 201);
    const danaScim = createUserRes.body as Record<string, unknown>;
    const danaId = danaScim.id as string;
    assert.equal(danaScim.userName, "dana@acme.example");
    assert.equal(danaScim.externalId, "okta-u-dana-01");
    assert.equal(danaScim.title, "Principal Engineer");
    const danaEnt = danaScim[scimSchemas.enterpriseUser] as Record<string, unknown>;
    assert.equal(danaEnt.department, "/Engineering/Platform");
    assert.equal(danaEnt.costCenter, "CC-ENG-01");
    assert.equal(danaEnt.employeeNumber, "EMP-9001");
    assert.equal((danaEnt.manager as { value: string }).value, adaMember.userId);

    // Duplicate userName returns 409 uniqueness.
    const dupRes = await inject("POST", scimRoutes.users, JSON.stringify({
      schemas: [scimSchemas.user],
      userName: "dana@acme.example",
      displayName: "Dana Dup",
    }), scimHeaders(created.bearerToken));
    assert.equal(dupRes.status, 409);
    assert.equal((dupRes.body as { scimType: string }).scimType, "uniqueness");

    // 6. Filter by userName and externalId + pagination.
    const byUserName = await inject("GET", `${scimRoutes.users}?filter=${encodeURIComponent('userName eq "dana@acme.example"')}`, undefined, { authorization: `Bearer ${created.bearerToken}` });
    assert.equal(byUserName.status, 200);
    assert.equal((byUserName.body as { totalResults: number; Resources: { id: string }[] }).totalResults, 1);
    assert.equal((byUserName.body as { Resources: { id: string }[] }).Resources[0].id, danaId);

    const byExtId = await inject("GET", `${scimRoutes.users}?filter=${encodeURIComponent('externalId eq "okta-u-dana-01"')}`, undefined, { authorization: `Bearer ${created.bearerToken}` });
    assert.equal(byExtId.status, 200);
    assert.equal((byExtId.body as { totalResults: number }).totalResults, 1);

    const paged = await inject("GET", `${scimRoutes.users}?startIndex=1&count=1`, undefined, { authorization: `Bearer ${created.bearerToken}` });
    assert.equal(paged.status, 200);
    assert.equal((paged.body as { itemsPerPage: number; totalResults: number }).itemsPerPage, 1);
    assert.ok((paged.body as { totalResults: number }).totalResults >= 3);

    // 7. Cross-org isolation: Org B token cannot see or mutate Org A's Dana!
    const crossGet = await inject("GET", scimRoutes.user(danaId), undefined, { authorization: `Bearer ${orgBToken}` });
    assert.equal(crossGet.status, 404);
    const crossList = await inject("GET", `${scimRoutes.users}?filter=${encodeURIComponent('userName eq "dana@acme.example"')}`, undefined, { authorization: `Bearer ${orgBToken}` });
    assert.equal(crossList.status, 200);
    assert.equal((crossList.body as { totalResults: number }).totalResults, 0);

    // 8. PUT /Users/:id and PATCH /Users/:id (Entra PascalCase Replace + enterprise extension).
    const putRes = await inject("PUT", scimRoutes.user(danaId), JSON.stringify({
      schemas: [scimSchemas.user, scimSchemas.enterpriseUser],
      externalId: "okta-u-dana-01",
      userName: "dana@acme.example",
      displayName: "Dana K. Scully",
      title: "VP Engineering",
      active: true,
      [scimSchemas.enterpriseUser]: {
        department: "/Engineering/Core",
        costCenter: "CC-ENG-02",
        employeeNumber: "EMP-9001",
      },
    }), scimHeaders(created.bearerToken));
    assert.equal(putRes.status, 200);
    assert.equal((putRes.body as { displayName: string; title: string }).displayName, "Dana K. Scully");
    assert.equal(((putRes.body as Record<string, unknown>)[scimSchemas.enterpriseUser] as { department: string }).department, "/Engineering/Core");

    // 9. Protected org owner: SCIM MUST refuse modifying or deactivating an organization owner (403)!
    const deactivateOwner = await inject("PATCH", scimRoutes.user(adaMember.userId), JSON.stringify({
      schemas: [scimSchemas.patchOp],
      Operations: [{ op: "Replace", path: "active", value: false }],
    }), scimHeaders(created.bearerToken));
    assert.equal(deactivateOwner.status, 403);
    const deleteOwner = await inject("DELETE", scimRoutes.user(adaMember.userId), undefined, { authorization: `Bearer ${created.bearerToken}` });
    assert.equal(deleteOwner.status, 403);

    // 10. Deactivating Bob via SCIM PATCH active: false MUST immediately revoke Bob's live web session AND OAuth token!
    assert.equal((await inject("GET", "/workspace-api/session", undefined, bob)).status, 200);
    assert.equal(((await inject("GET", "/workspace-api/session", undefined, bob)).body as { principal: unknown }).principal !== null, true);
    assert.equal((await cap("organization.group.list", {}, bobApp)).status, 200);

    const maintainers = await assignMaintainer(cap, ada);
    assert.deepEqual(await maintainers(), ["bob"]);
    const deactivateBob = await inject("PATCH", scimRoutes.user(bobMember.userId), JSON.stringify({
      schemas: [scimSchemas.patchOp],
      Operations: [{ op: "Replace", path: "active", value: false }],
    }), scimHeaders(created.bearerToken));
    assert.equal(deactivateBob.status, 200);
    assert.equal((deactivateBob.body as { active: boolean }).active, false);
    assert.deepEqual(await maintainers(), []);

    // Bob's live web session is immediately invalid (principal === null) and Bob's OAuth app token is refused (401)!
    const bobSessionAfter = await inject("GET", "/workspace-api/session", undefined, bob);
    assert.equal((bobSessionAfter.body as { principal: unknown }).principal, null);
    const bobAppAfter = await cap("organization.group.list", {}, bobApp);
    assert.equal(bobAppAfter.status, 401);

    // 11. Groups CRUD + PATCH (add/remove members).
    const createGroupRes = await inject("POST", scimRoutes.groups, JSON.stringify({
      schemas: [scimSchemas.group],
      externalId: "okta-g-platform",
      displayName: "Platform Team",
      members: [{ value: danaId }],
    }), scimHeaders(created.bearerToken));
    assert.equal(createGroupRes.status, 201);
    const groupId = (createGroupRes.body as { id: string }).id;
    assert.equal((createGroupRes.body as { members: { value: string }[] }).members.length, 1);

    const patchGroupRes = await inject("PATCH", scimRoutes.group(groupId), JSON.stringify({
      schemas: [scimSchemas.patchOp],
      Operations: [
        { op: "add", path: "members", value: [{ value: adaMember.userId }] },
        { op: "remove", path: `members[value eq "${danaId}"]` },
      ],
    }), scimHeaders(created.bearerToken));
    assert.equal(patchGroupRes.status, 200);
    assert.deepEqual((patchGroupRes.body as { members: { value: string }[] }).members.map((m) => m.value), [adaMember.userId]);

    // Replacing a roster must preserve a retained owner's role. Neither SCIM
    // operation may leave an owned group without an active owner.
    assert.equal((await cap("organization.group.member.role.set", { id: groupId, userId: adaMember.userId, role: "owner" }, ada)).status, 200);
    const replace = (ids: string[]) => inject("PATCH", scimRoutes.group(groupId), JSON.stringify({
      schemas: [scimSchemas.patchOp],
      Operations: [{ op: "replace", path: "members", value: ids.map(value => ({ value })) }],
    }), scimHeaders(created.bearerToken));
    assert.equal((await replace([adaMember.userId, danaId])).status, 200);
    assert.equal((await replace([danaId])).status, 409);
    const replaceAll = await inject("PUT", scimRoutes.group(groupId), JSON.stringify({
      schemas: [scimSchemas.group], displayName: "Platform Team", members: [{ value: danaId }],
    }), scimHeaders(created.bearerToken));
    assert.equal(replaceAll.status, 409);
    const roster = (await cap("organization.group.members", { id: groupId }, ada)).body as { id: string; role: string }[];
    assert.equal(roster.find(entry => entry.id === adaMember.userId)?.role, "owner");
    const delGroupRes = await inject("DELETE", scimRoutes.group(groupId), undefined, { authorization: `Bearer ${created.bearerToken}` });
    assert.equal(delGroupRes.status, 204);

    // 12. DELETE /Users/:id deactivates Dana.
    const delDanaRes = await inject("DELETE", scimRoutes.user(danaId), undefined, { authorization: `Bearer ${created.bearerToken}` });
    assert.equal(delDanaRes.status, 204);
    const danaAfter = await inject("GET", scimRoutes.user(danaId), undefined, { authorization: `Bearer ${created.bearerToken}` });
    assert.equal((danaAfter.body as { active: boolean }).active, false);

    // 13. Audit log records SCIM user & group lifecycle without ever containing the bearer token.
    const auditRes = await cap("admin.audit.list", { kind: "identity.scim.", limit: 50 }, ada);
    assert.equal(auditRes.status, 200);
    const auditActions = (auditRes.body as { capability: string }[]).map((r) => r.capability);
    assert.ok(auditActions.includes(scimAuditActions.userCreated));
    assert.ok(auditActions.includes(scimAuditActions.userDeactivated));
    assert.ok(auditActions.includes(scimAuditActions.groupCreated));
    assert.ok(!auditRes.text.includes(created.bearerToken));

    // 14. Revoking the SCIM token immediately blocks subsequent SCIM requests (401).
    const revokeRes = await cap(scimCapabilities.revoke.id, { id: created.token.id }, ada);
    assert.equal(revokeRes.status, 200);
    assert.equal((revokeRes.body as { revoked: boolean }).revoked, true);
    const afterRevoke = await inject("GET", scimRoutes.serviceProviderConfig, undefined, { authorization: `Bearer ${created.bearerToken}` });
    assert.equal(afterRevoke.status, 401);
    void ws;
  });

  test(`BP31 Bulk CSV import dry-run, formula safety, apply & Security posture over HTTP/MCP on ${label}`, { skip: needsPostgres(engine) }, async (context) => {
    const { ws, ada, bob, adaApp, bobApp, inject, cap, mcpCall } = await setupWorkspace(context, engine);

    // 1. Non-admin is refused on CSV import and Security posture.
    assert.equal((await cap(memberCsvImportCapability.id, { csv: "email,name\na@b.com,A", dryRun: true }, bob)).status, 403);
    assert.equal((await cap(securityPostureCapability.id, {}, bob)).status, 403);

    const beforeMembers = (await cap("organization.member.list", {}, ada)).body as Member[];
    const bobEmail = beforeMembers.find((m) => m.email?.includes("bob"))!.email!;
    const adaEmail = beforeMembers.find((m) => m.email?.includes("ada"))!.email!;

    const csvPayload = [
      "email,name,role,status,title,department,groups,employee_id,cost_center,manager_email",
      `eve@acme.example,Eve Polastri,member,active,Security Lead,/Security/AppSec,Security;Response,E-201,CC-SEC,${adaEmail}`,
      `frank@acme.example,Frank Castle,member,active,Analyst,/Security/AppSec,Security,E-202,CC-SEC,eve@acme.example`,
      `${bobEmail},Bob Updated,member,suspended,Former Analyst,/Sales/East,Sales,E-203,CC-SLS,`,
      `${adaEmail},Ada Sole Owner,member,suspended,Owner,, , , ,`,
      "bad@acme.example,=CMD|' /C calc'!A0,member,active,Hacker,/Ops,,E-999,,",
    ].join("\n");

    // 2. Dry-run preview returns exact creates/updates/suspends/errors WITHOUT mutating DB.
    const maintainers = await assignMaintainer(cap, ada);
    const dryRes = await cap(memberCsvImportCapability.id, { csv: csvPayload, dryRun: true }, ada);
    assert.equal(dryRes.status, 200);
    const dry = dryRes.body as MemberCsvImportResult;
    assert.equal(dry.dryRun, true);
    assert.equal(dry.totalRows, 5);
    assert.equal(dry.created, 2);
    assert.equal(dry.suspended, 1);
    assert.equal(dry.errors, 2); // last-owner suspension refused + formula-injection refused
    assert.ok(dry.departmentsCreated.includes("/Security/AppSec"));
    assert.ok(dry.groupsCreated.includes("Security"));
    const formulaRow = dry.rows.find((r) => r.email === "bad@acme.example");
    assert.equal(formulaRow?.action, "error");
    assert.match(formulaRow?.error ?? "", /formula/i);
    const ownerRow = dry.rows.find((r) => r.email === adaEmail);
    assert.equal(ownerRow?.action, "error");
    assert.match(ownerRow?.error ?? "", /last active organization owner/i);

    // Verify DB was NOT modified by dryRun!
    const membersAfterDry = (await cap("organization.member.list", {}, ada)).body as Member[];
    assert.equal(membersAfterDry.length, beforeMembers.length);
    assert.deepEqual(await maintainers(), ["bob"]);

    // 3. Apply bulk CSV import over MCP.
    const applyMcp = await mcpCall(memberCsvImportCapability.id, { csv: csvPayload, dryRun: false }, adaApp);
    assert.equal(applyMcp.isError, false);
    const applied = applyMcp.data as MemberCsvImportResult;
    assert.equal(applied.dryRun, false);
    assert.equal(applied.created, 2);
    assert.equal(applied.suspended, 1);
    assert.equal(applied.errors, 2);

    const membersAfterApply = (await cap("organization.member.list", {}, ada)).body as Member[];
    const eve = membersAfterApply.find((m) => m.email === "eve@acme.example");
    const frank = membersAfterApply.find((m) => m.email === "frank@acme.example");
    const bobAfter = membersAfterApply.find((m) => m.email === bobEmail);
    assert.ok(eve && eve.title === "Security Lead" && eve.employeeId === "E-201" && eve.costCenter === "CC-SEC");
    assert.ok(frank && frank.managerId === eve.userId, "Second-pass manager_email resolution links Frank to Eve");
    assert.equal(bobAfter?.state, "suspended");
    assert.deepEqual(await maintainers(), []);
    // Suspending Bob via CSV also revoked Bob's active session & app token!
    assert.equal((await cap("organization.group.list", {}, bobApp)).status, 401);
    assert.equal(((await inject("GET", "/workspace-api/session", undefined, bob)).body as { principal: unknown }).principal, null);

    // Changing role alone must refresh the primary, secondary and ancestor group grants.
    const directory = await cap("organization.department.list", {}, ada);
    assert.equal(directory.status, 200);
    const { departments } = directory.body as { departments: Department[] };
    const primary = departments.find(dept => dept.name === "AppSec");
    const parent = departments.find(dept => dept.id === primary?.parentId);
    assert.ok(primary && parent);
    const created = await cap("organization.department.create", { name: "Compliance" }, ada);
    assert.equal(created.status, 200);
    const secondary = created.body as Department;
    assert.equal((await cap("organization.member.departments.set", {
      userId: frank.userId, primaryDepartmentId: primary.id, secondaryDepartmentIds: [secondary.id],
    }, ada)).status, 200);
    const checkRoster = async (expected: boolean) => {
      const groups = await ws.database.organization.groupsOf("default", frank.userId);
      for (const id of [primary.groupId, primary.directGroupId, parent.groupId, secondary.groupId, secondary.directGroupId]) {
        assert.ok(id);
        assert.equal(groups.includes(id), expected, id);
      }
    };
    await checkRoster(true);
    for (const role of ["guest", "member"]) {
      const changed = await cap(memberCsvImportCapability.id, { csv: `email,role\nfrank@acme.example,${role}`, dryRun: false }, ada);
      assert.equal(changed.status, 200);
      assert.equal((changed.body as MemberCsvImportResult).errors, 0);
      await checkRoster(role === "member");
    }

    // 4. Security posture evaluation over HTTP and MCP, and live score improvement after hardening!
    const basePostureRes = await cap(securityPostureCapability.id, {}, ada);
    assert.equal(basePostureRes.status, 200);
    const basePosture = basePostureRes.body as SecurityPostureReport;
    assert.ok(basePosture.score >= 0 && basePosture.score <= 100);
    assert.ok(basePosture.checks.length >= 8);
    assert.ok(basePosture.checks.every((c) => c.remediationHref.startsWith("#/admin/")));
    const mfaCheckBefore = basePosture.checks.find((c) => c.id === "auth.mfa");
    assert.equal(mfaCheckBefore?.status, "action_needed");

    // Harden MFA, password length, trusted domains, session lifetime, and add a SCIM token.
    assert.equal((await cap("admin.setting.change", { key: signInRequirementKeys.secondStep, value: "required", expectedVersion: 0 }, ada)).status, 200);
    assert.equal((await cap("admin.setting.change", { key: passwordPolicyKeys.minLength, value: 14, expectedVersion: 0 }, ada)).status, 200);
    assert.equal((await cap("admin.setting.change", { key: trustedDomainSettingKeys.only, value: true, expectedVersion: 0 }, ada)).status, 200);
    assert.equal((await cap("admin.setting.change", { key: sessionSettingKeys.web, value: 72, expectedVersion: 0 }, ada)).status, 200);
    assert.equal((await cap(scimCapabilities.create.id, { name: "Hardened SCIM" }, ada)).status, 200);

    const hardenedMcp = await mcpCall(securityPostureCapability.id, {}, adaApp);
    assert.equal(hardenedMcp.isError, false);
    const hardened = hardenedMcp.data as SecurityPostureReport;
    assert.ok(hardened.score > basePosture.score, `Expected hardened score (${hardened.score}) > baseline score (${basePosture.score})`);
    assert.equal(hardened.checks.find((c) => c.id === "auth.mfa")?.status, "pass");
    assert.equal(hardened.checks.find((c) => c.id === "auth.password_policy")?.status, "pass");
    assert.equal(hardened.checks.find((c) => c.id === "sharing.trusted_domains")?.status, "pass");
    assert.equal(hardened.checks.find((c) => c.id === "auth.session_lifetime")?.status, "pass");
    assert.equal(hardened.checks.find((c) => c.id === "directory.scim")?.status, "pass");
    assert.equal(hardened.checks.find((c) => c.id === "mail.security")?.remediationHref, "#/admin/p/mail.settings");
  });

  test(`BP31 Security hardening regression (cross-org takeover, IT-locked groups, atomic SCIM, CSV cycles, headers & posture isolation) on ${label}`, { skip: needsPostgres(engine) }, async (context) => {
    const { ws, ada, bob, carol, inject, cap } = await setupWorkspace(context, engine);
    const scimHeaders = (token: string): Headers => ({
      authorization: `Bearer ${token}`,
      "content-type": SCIM_CONTENT_TYPE,
    });

    const orgAToken = ((await cap(scimCapabilities.create.id, { name: "Hardening SCIM A" }, ada)).body as ScimTokenCreated).bearerToken;
    const now = Date.now();

    // 1. Security headers (Cache-Control: no-store, X-Content-Type-Options: nosniff) & foreign Origin 403.
    const spc = await inject("GET", scimRoutes.serviceProviderConfig, undefined, { authorization: `Bearer ${orgAToken}` });
    assert.equal(spc.status, 200);
    assert.match(String(spc.headers["cache-control"] ?? ""), /no-store/i);
    assert.equal(spc.headers["x-content-type-options"], "nosniff");

    const evilCap = await inject("POST", `/workspace-api/capabilities/${scimCapabilities.create.id}`, { name: "CSRF" }, {
      ...ada, origin: "https://evil.example",
    });
    assert.equal(evilCap.status, 403);
    const evilScim = await inject("POST", scimRoutes.users, JSON.stringify({
      schemas: [scimSchemas.user], userName: "evil@acme.example", displayName: "Evil",
    }), { ...scimHeaders(orgAToken), origin: "https://evil.example" });
    assert.equal(evilScim.status, 403);

    // 2. Finding 1: Cross-org account takeover & deployment-admin hijack refused via SCIM and CSV.
    await ws.database.accounts.putUser({ id: "carol", name: "Carol Original", email: "carol@example.com", picture: "https://cdn.example/carol.png" }, now, true);
    const takeoverCarol = await inject("POST", scimRoutes.users, JSON.stringify({
      schemas: [scimSchemas.user], userName: "carol@example.com", displayName: "Hijacked Carol",
    }), scimHeaders(orgAToken));
    assert.equal(takeoverCarol.status, 403);
    const carolAfter = await ws.database.accounts.scim?.userById("carol");
    assert.equal(carolAfter?.name, "Carol Original");
    assert.equal(carolAfter?.picture, "https://cdn.example/carol.png");
    assert.equal(await ws.database.organization.member("default", "carol"), undefined);

    // Deployment admin outside Org A (POST) and inside Org A (PUT/PATCH/DELETE) both refused with 403.
    await ws.database.accounts.putUser({ id: "sysadmin-ext", name: "Global Admin Ext", email: "sysadmin-ext@example.com" }, now, true);
    await ws.database.accounts.addAdministrator("sysadmin-ext@example.com", now);
    await ws.database.accounts.claimAdministrator("sysadmin-ext@example.com", "sysadmin-ext");
    const hijackExtAdmin = await inject("POST", scimRoutes.users, JSON.stringify({
      schemas: [scimSchemas.user], userName: "sysadmin-ext@example.com", displayName: "Hijacked Admin",
    }), scimHeaders(orgAToken));
    assert.equal(hijackExtAdmin.status, 403);

    await ws.person("sysadmin-in", "member", "default");
    await ws.database.accounts.addAdministrator("sysadmin-in@example.com", now);
    await ws.database.accounts.claimAdministrator("sysadmin-in@example.com", "sysadmin-in");
    assert.equal((await inject("PUT", scimRoutes.user("sysadmin-in"), JSON.stringify({
      schemas: [scimSchemas.user], userName: "sysadmin-in@example.com", displayName: "Hijacked", active: true,
    }), scimHeaders(orgAToken))).status, 403);
    assert.equal((await inject("PATCH", scimRoutes.user("sysadmin-in"), JSON.stringify({
      schemas: [scimSchemas.patchOp], Operations: [{ op: "replace", path: "active", value: false }],
    }), scimHeaders(orgAToken))).status, 403);
    assert.equal((await inject("DELETE", scimRoutes.user("sysadmin-in"), undefined, { authorization: `Bearer ${orgAToken}` })).status, 403);

    // Picture preservation & global email uniqueness on single-org user.
    const createSingle = await inject("POST", scimRoutes.users, JSON.stringify({
      schemas: [scimSchemas.user], externalId: "ext-u-1", userName: "single@acme.example", displayName: "Single User",
    }), scimHeaders(orgAToken));
    assert.equal(createSingle.status, 201);
    const singleId = (createSingle.body as { id: string }).id;
    await ws.database.accounts.putUser({ id: singleId, name: "Single User", email: "single@acme.example", picture: "https://cdn.example/single.png" }, now, true);

    const renameSingle = await inject("PATCH", scimRoutes.user(singleId), JSON.stringify({
      schemas: [scimSchemas.patchOp], Operations: [{ op: "replace", path: "displayName", value: "Single Renamed" }],
    }), scimHeaders(orgAToken));
    assert.equal(renameSingle.status, 200);
    assert.equal((await ws.database.accounts.scim?.userById(singleId))?.picture, "https://cdn.example/single.png");

    // Global email collision on PUT/PATCH returns 409 uniqueness and does not mutate account.
    const emailCollide = await inject("PATCH", scimRoutes.user(singleId), JSON.stringify({
      schemas: [scimSchemas.patchOp], Operations: [{ op: "replace", path: "userName", value: "carol@example.com" }],
    }), scimHeaders(orgAToken));
    assert.equal(emailCollide.status, 409);
    assert.equal((emailCollide.body as { scimType?: string }).scimType, "uniqueness");
    assert.equal((await ws.database.accounts.scim?.userById(singleId))?.email, "single@acme.example");

    // Multi-org user: Org A SCIM cannot overwrite global name/email (403), and deactivating in Org A preserves Org B session & OAuth token!
    const multiHeaders = await ws.person("multi", "member", "default");
    await ws.database.accounts.putUser({ id: "multi", name: "Multi User", email: "multi@example.com", picture: "https://cdn.example/multi.png" }, now, true);
    await ws.database.organization.putMember("org-b", "multi", "member", "active", "test", now);
    const multiOrgAApp = (await ws.app("Multi Org A", multiHeaders, "read write", "default")).headers;
    const multiOrgBApp = (await ws.app("Multi Org B", multiHeaders, "read write", "org-b")).headers;

    const multiRename = await inject("PATCH", scimRoutes.user("multi"), JSON.stringify({
      schemas: [scimSchemas.patchOp], Operations: [{ op: "replace", path: "displayName", value: "Overwritten Multi" }],
    }), scimHeaders(orgAToken));
    assert.equal(multiRename.status, 403);
    assert.equal((await ws.database.accounts.scim?.userById("multi"))?.name, "Multi User");

    const multiDeactivate = await inject("PATCH", scimRoutes.user("multi"), JSON.stringify({
      schemas: [scimSchemas.patchOp], Operations: [{ op: "replace", path: "active", value: false }],
    }), scimHeaders(orgAToken));
    assert.equal(multiDeactivate.status, 200);
    assert.equal((await cap("organization.group.list", {}, multiOrgAApp)).status, 401);
    assert.equal((await cap("organization.group.list", {}, multiOrgBApp)).status, 200);
    assert.equal(((await inject("GET", "/workspace-api/session", undefined, multiHeaders)).body as { principal: unknown }).principal !== null, true);

    // 3. Finding 3 + Polish: duplicate externalId (Users & Groups), duplicate case-insensitive group name, atomic ordering, parenthesized filter.
    const createSecond = await inject("POST", scimRoutes.users, JSON.stringify({
      schemas: [scimSchemas.user], externalId: "ext-u-2", userName: "second@acme.example", displayName: "Second User",
    }), scimHeaders(orgAToken));
    assert.equal(createSecond.status, 201);
    const secondId = (createSecond.body as { id: string }).id;

    const dupUserExtPut = await inject("PUT", scimRoutes.user(secondId), JSON.stringify({
      schemas: [scimSchemas.user], externalId: "ext-u-1", userName: "second@acme.example", displayName: "Should Not Change", active: true,
    }), scimHeaders(orgAToken));
    assert.equal(dupUserExtPut.status, 409);
    assert.equal((dupUserExtPut.body as { scimType?: string }).scimType, "uniqueness");
    assert.equal((await ws.database.accounts.scim?.userById(secondId))?.name, "Second User");

    const dupUserExtPatch = await inject("PATCH", scimRoutes.user(secondId), JSON.stringify({
      schemas: [scimSchemas.patchOp], Operations: [{ op: "replace", path: "externalId", value: "ext-u-1" }],
    }), scimHeaders(orgAToken));
    assert.equal(dupUserExtPatch.status, 409);
    assert.equal((dupUserExtPatch.body as { scimType?: string }).scimType, "uniqueness");

    // Atomic validation order: failing directory validation (self-manager) MUST NOT mutate users.name!
    const badPut = await inject("PUT", scimRoutes.user(secondId), JSON.stringify({
      schemas: [scimSchemas.user, scimSchemas.enterpriseUser],
      userName: "second@acme.example",
      displayName: "Mutated Despite Error",
      active: true,
      [scimSchemas.enterpriseUser]: { manager: { value: secondId } },
    }), scimHeaders(orgAToken));
    assert.equal(badPut.status, 400);
    assert.equal((await ws.database.accounts.scim?.userById(secondId))?.name, "Second User");

    // Parenthesized compound SCIM filter & invalid space-in-attribute filter.
    const parenFilter = await inject(
      "GET",
      `${scimRoutes.users}?filter=${encodeURIComponent('(userName eq "second@acme.example" and active eq true)')}`,
      undefined,
      { authorization: `Bearer ${orgAToken}` },
    );
    assert.equal(parenFilter.status, 200);
    assert.equal((parenFilter.body as { totalResults: number }).totalResults, 1);

    const invalidSpaceFilter = await inject(
      "GET",
      `${scimRoutes.users}?filter=${encodeURIComponent('user name eq "x"')}`,
      undefined,
      { authorization: `Bearer ${orgAToken}` },
    );
    assert.equal(invalidSpaceFilter.status, 400);
    assert.equal((invalidSpaceFilter.body as { scimType?: string }).scimType, "invalidFilter");

    // 4. Finding 2 & Finding 3 (Groups): IT-locked group (direct + transitive) refused 403 in RFC 7644 format; duplicate externalId & case-insensitive displayName return 409.
    const g1 = (await inject("POST", scimRoutes.groups, JSON.stringify({
      schemas: [scimSchemas.group], externalId: "ext-g-1", displayName: "Alpha Team", members: [{ value: singleId }],
    }), scimHeaders(orgAToken))).body as { id: string };
    const g2 = (await inject("POST", scimRoutes.groups, JSON.stringify({
      schemas: [scimSchemas.group], externalId: "ext-g-2", displayName: "Beta Team", members: [{ value: secondId }],
    }), scimHeaders(orgAToken))).body as { id: string };

    // Duplicate externalId and case-insensitive name collision on PUT/PATCH Group.
    const dupGroupExt = await inject("PATCH", scimRoutes.group(g2.id), JSON.stringify({
      schemas: [scimSchemas.patchOp], Operations: [{ op: "replace", path: "externalId", value: "ext-g-1" }],
    }), scimHeaders(orgAToken));
    assert.equal(dupGroupExt.status, 409);
    assert.equal((dupGroupExt.body as { scimType?: string }).scimType, "uniqueness");

    const dupGroupName = await inject("PUT", scimRoutes.group(g2.id), JSON.stringify({
      schemas: [scimSchemas.group], displayName: "alpha team", members: [{ value: secondId }],
    }), scimHeaders(orgAToken));
    assert.equal(dupGroupName.status, 409);
    assert.equal((dupGroupName.body as { scimType?: string }).scimType, "uniqueness");

    // Lock g1 with a policy exception AND nest g2 inside g1 to verify transitive IT lock (DEP-017).
    await ws.database.organization.addGroupMember("default", g1.id, "group", g2.id);
    const lockSetting = await cap("admin.setting.change", {
      key: "files.allowFileCreation", value: false, groupId: g1.id, expectedVersion: 0,
    }, ada);
    assert.equal(lockSetting.status, 200);

    const lockedPut = await inject("PUT", scimRoutes.group(g1.id), JSON.stringify({
      schemas: [scimSchemas.group], displayName: "Alpha Team", members: [],
    }), scimHeaders(orgAToken));
    assert.equal(lockedPut.status, 403);
    assert.match(String(lockedPut.headers["content-type"] ?? ""), /application\/scim\+json/i);

    const lockedPatch = await inject("PATCH", scimRoutes.group(g1.id), JSON.stringify({
      schemas: [scimSchemas.patchOp], Operations: [{ op: "add", path: "members", value: [{ value: secondId }] }],
    }), scimHeaders(orgAToken));
    assert.equal(lockedPatch.status, 403);

    const lockedDelete = await inject("DELETE", scimRoutes.group(g1.id), undefined, { authorization: `Bearer ${orgAToken}` });
    assert.equal(lockedDelete.status, 403);
    assert.match(String(lockedDelete.headers["content-type"] ?? ""), /application\/scim\+json/i);

    // Transitive lock: child group g2 inside locked g1 is also locked!
    const transitivePatch = await inject("PATCH", scimRoutes.group(g2.id), JSON.stringify({
      schemas: [scimSchemas.patchOp], Operations: [{ op: "remove", path: `members[value eq "${secondId}"]` }],
    }), scimHeaders(orgAToken));
    assert.equal(transitivePatch.status, 403);

    // 5. Finding 4 + Finding 1 (CSV): manager cycles, suspended/guest managers, unknown managers, foreign-org & deployment-admin emails rejected in BOTH dryRun and apply.
    const guestHeaders = await ws.person("guest-mgr", "guest", "default");
    void guestHeaders;
    const badCsv = [
      "email,name,role,status,manager_email",
      "cyc1@acme.example,Cycle One,member,active,cyc2@acme.example",
      "cyc2@acme.example,Cycle Two,member,active,cyc1@acme.example",
      "bad-susp@acme.example,Bad Suspended Mgr,member,active,multi@example.com",
      "bad-guest@acme.example,Bad Guest Mgr,member,active,guest-mgr@example.com",
      "bad-ghost@acme.example,Bad Missing Mgr,member,active,nobody@acme.example",
      "carol@example.com,Hijack Carol CSV,member,active,",
      "sysadmin-ext@example.com,Hijack Sysadmin CSV,member,active,",
      "good-user@acme.example,Good User,member,active,bob@example.com",
    ].join("\n");

    const badDry = (await cap(memberCsvImportCapability.id, { csv: badCsv, dryRun: true }, ada)).body as MemberCsvImportResult;
    assert.equal(badDry.created, 1);
    assert.equal(badDry.errors, 7);
    assert.match(badDry.rows.find((r) => r.email === "cyc1@acme.example")?.error ?? "", /cycle/i);
    assert.match(badDry.rows.find((r) => r.email === "bad-susp@acme.example")?.error ?? "", /active non-guest/i);
    assert.match(badDry.rows.find((r) => r.email === "bad-guest@acme.example")?.error ?? "", /active non-guest/i);
    assert.match(badDry.rows.find((r) => r.email === "bad-ghost@acme.example")?.error ?? "", /does not exist/i);
    assert.equal(badDry.rows.find((r) => r.email === "carol@example.com")?.action, "error");
    assert.equal(badDry.rows.find((r) => r.email === "sysadmin-ext@example.com")?.action, "error");

    const badApply = (await cap(memberCsvImportCapability.id, { csv: badCsv, dryRun: false }, ada)).body as MemberCsvImportResult;
    assert.equal(badApply.created, 1);
    assert.equal(badApply.errors, 7);
    assert.equal(await ws.database.organization.member("default", "carol"), undefined);
    assert.equal(await ws.database.organization.member("default", "sysadmin-ext"), undefined);

    // 6. Security posture cross-org isolation: hardening default org does NOT affect org-b's posture!
    assert.equal((await cap("admin.setting.change", { key: signInRequirementKeys.secondStep, value: "required", expectedVersion: 0 }, ada)).status, 200);
    const orgAPosture = (await cap(securityPostureCapability.id, {}, ada)).body as SecurityPostureReport;
    const orgBPosture = (await cap(securityPostureCapability.id, {}, carol)).body as SecurityPostureReport;
    assert.equal(orgAPosture.checks.find((c) => c.id === "auth.mfa")?.status, "pass");
    assert.equal(orgAPosture.checks.find((c) => c.id === "directory.scim")?.status, "pass");
    assert.equal(orgBPosture.checks.find((c) => c.id === "auth.mfa")?.status, "action_needed");
    assert.equal(orgBPosture.checks.find((c) => c.id === "directory.scim")?.status, "action_needed");
    assert.ok(orgAPosture.score > orgBPosture.score);

    // 7. BP51 §7.10: `identity.scim.ownsDepartmentTree` blocks manual admin edits (409 conflict)
    //    while allowing inbound SCIM provisioning sync to create/update departments freely.
    const manualDeptRes = await cap("organization.department.create", { name: "Manual Before Lock" }, ada);
    assert.equal(manualDeptRes.status, 200);
    const manualDept = manualDeptRes.body as { id: string; version: number };

    assert.equal((await cap("admin.setting.change", { key: scimSettingKeys.ownsDepartmentTree, value: true, expectedVersion: 0 }, ada)).status, 200);

    // While SCIM owns the tree AND an active SCIM token exists, all manual department mutations return 409 conflict.
    const blockedCreate = await cap("organization.department.create", { name: "Blocked Manual Dept" }, ada);
    assert.equal(blockedCreate.status, 409);
    assert.match(String((blockedCreate.body as { message?: string }).message ?? ""), /Department tree is managed by SCIM provisioning/i);

    const blockedUpdate = await cap("organization.department.update", { id: manualDept.id, name: "Blocked Rename", expectedVersion: manualDept.version }, ada);
    assert.equal(blockedUpdate.status, 409);
    assert.match(String((blockedUpdate.body as { message?: string }).message ?? ""), /Department tree is managed by SCIM provisioning/i);

    const blockedMove = await cap("organization.department.move", { id: manualDept.id, parentId: null, expectedVersion: manualDept.version }, ada);
    assert.equal(blockedMove.status, 409);
    assert.match(String((blockedMove.body as { message?: string }).message ?? ""), /Department tree is managed by SCIM provisioning/i);

    const blockedArchive = await cap("organization.department.archive", { id: manualDept.id, expectedVersion: manualDept.version }, ada);
    assert.equal(blockedArchive.status, 409);
    assert.match(String((blockedArchive.body as { message?: string }).message ?? ""), /Department tree is managed by SCIM provisioning/i);

    // Round 1 Finding 3: CSV department import and CSV member import MUST ALSO respect SCIM department tree ownership!
    const deptCsvPayload = "department_path\n/CSV Bypass Dept\n";
    const blockedDeptCsvDry = await cap("organization.department.import.csv", { csv: deptCsvPayload, dryRun: true }, ada);
    assert.equal(blockedDeptCsvDry.status, 200);
    assert.ok(
      ((blockedDeptCsvDry.body as { errors?: { code?: string; message?: string }[] }).errors ?? [])
        .some((e) => e.code === "scim_managed" && /SCIM provisioning/i.test(e.message ?? "")),
      "dryRun department CSV import must report scim_managed error",
    );
    const blockedDeptCsvApply = await cap("organization.department.import.csv", { csv: deptCsvPayload, dryRun: false }, ada);
    assert.equal(blockedDeptCsvApply.status, 409);
    assert.match(String((blockedDeptCsvApply.body as { message?: string }).message ?? ""), /Department tree is managed by SCIM provisioning/i);

    const memberCsvNewDept = "email,name,role,status,department\ncsv-bypass@acme.example,CSV Bypass,member,active,/CSV Member Bypass Dept\n";
    const blockedMemberCsvDry = await cap(memberCsvImportCapability.id, { csv: memberCsvNewDept, dryRun: true, createDepartments: true }, ada);
    assert.equal(blockedMemberCsvDry.status, 200);
    assert.equal((blockedMemberCsvDry.body as MemberCsvImportResult).errors, 1);
    assert.match((blockedMemberCsvDry.body as MemberCsvImportResult).rows[0]?.error ?? "", /SCIM provisioning/i);
    const blockedMemberCsvApply = await cap(memberCsvImportCapability.id, { csv: memberCsvNewDept, dryRun: false, createDepartments: true }, ada);
    assert.equal(blockedMemberCsvApply.status, 409);
    assert.match(String((blockedMemberCsvApply.body as { message?: string }).message ?? ""), /Department tree is managed by SCIM provisioning/i);

    // Inbound SCIM provisioning sync bypasses the manual-edit lock and creates new departments seamlessly!
    const scimUserWithDept = await inject("POST", scimRoutes.users, JSON.stringify({
      schemas: [scimSchemas.user, scimSchemas.enterpriseUser],
      userName: "scim-tree-owner@acme.example",
      name: { formatted: "SCIM Tree User" },
      active: true,
      [scimSchemas.enterpriseUser]: { department: "SCIM Root/SCIM Child" },
    }), scimHeaders(orgAToken));
    assert.equal(scimUserWithDept.status, 201, scimUserWithDept.text);
    const deptsAfterScim = (await cap("organization.department.list", {}, ada)).body as { departments: { name: string }[] };
    assert.ok(deptsAfterScim.departments.some((d) => d.name === "SCIM Root"));
    assert.ok(deptsAfterScim.departments.some((d) => d.name === "SCIM Child"));

    // Assigning a CSV-imported member to an ALREADY EXISTING department still succeeds while SCIM owns the tree!
    const memberCsvExistingDept = "email,name,role,status,department\ncsv-existing-dept@acme.example,CSV Existing Dept,member,active,/SCIM Root\n";
    const okMemberCsvApply = await cap(memberCsvImportCapability.id, { csv: memberCsvExistingDept, dryRun: false, createDepartments: true }, ada);
    assert.equal(okMemberCsvApply.status, 200, JSON.stringify(okMemberCsvApply.body));
    assert.equal((okMemberCsvApply.body as MemberCsvImportResult).errors, 0);

    // Turning `identity.scim.ownsDepartmentTree` off re-enables manual admin department edits immediately.
    assert.equal((await cap("admin.setting.change", { key: scimSettingKeys.ownsDepartmentTree, value: false, expectedVersion: 1 }, ada)).status, 200);
    const allowedRename = await cap("organization.department.update", { id: manualDept.id, name: "Manual Unlocked", expectedVersion: manualDept.version }, ada);
    assert.equal(allowedRename.status, 200);

    // Turning `identity.scim.ownsDepartmentTree` back on and revoking all SCIM tokens also releases the lock!
    assert.equal((await cap("admin.setting.change", { key: scimSettingKeys.ownsDepartmentTree, value: true, expectedVersion: 2 }, ada)).status, 200);
    const tokensNow = ((await cap(scimCapabilities.list.id, {}, ada)).body as ScimTokenListView).tokens;
    for (const token of tokensNow.filter((entry) => !entry.revokedAt)) {
      assert.equal((await cap(scimCapabilities.revoke.id, { id: token.id }, ada)).status, 200);
    }
    const allowedAfterRevoke = await cap("organization.department.archive", { id: manualDept.id }, ada);
    assert.equal(allowedAfterRevoke.status, 200);
    void bob;
  });
}
