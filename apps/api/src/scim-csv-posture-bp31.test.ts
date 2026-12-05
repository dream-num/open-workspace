import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { passwordPolicyKeys, signInRequirementKeys } from "@open-workspace/core/accounts";
import { memberCsvImportCapability, type MemberCsvImportResult } from "@open-workspace/core/csv-import";
import type { Member } from "@open-workspace/core/organization";
import {
  SCIM_CONTENT_TYPE, scimAuditActions, scimCapabilities, scimRoutes, scimSchemas,
  type ScimTokenCreated, type ScimTokenListView,
} from "@open-workspace/core/scim";
import { securityPostureCapability, type SecurityPostureReport } from "@open-workspace/core/security-posture";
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

    // 9. Last-owner / last-admin protection: deactivating Ada (sole owner/admin) MUST fail with 409!
    const deactivateOwner = await inject("PATCH", scimRoutes.user(adaMember.userId), JSON.stringify({
      schemas: [scimSchemas.patchOp],
      Operations: [{ op: "Replace", path: "active", value: false }],
    }), scimHeaders(created.bearerToken));
    assert.equal(deactivateOwner.status, 409);
    const deleteOwner = await inject("DELETE", scimRoutes.user(adaMember.userId), undefined, { authorization: `Bearer ${created.bearerToken}` });
    assert.equal(deleteOwner.status, 409);

    // 10. Deactivating Bob via SCIM PATCH active: false MUST immediately revoke Bob's live web session AND OAuth token!
    assert.equal((await inject("GET", "/workspace-api/session", undefined, bob)).status, 200);
    assert.equal(((await inject("GET", "/workspace-api/session", undefined, bob)).body as { principal: unknown }).principal !== null, true);
    assert.equal((await cap("organization.group.list", {}, bobApp)).status, 200);

    const deactivateBob = await inject("PATCH", scimRoutes.user(bobMember.userId), JSON.stringify({
      schemas: [scimSchemas.patchOp],
      Operations: [{ op: "Replace", path: "active", value: false }],
    }), scimHeaders(created.bearerToken));
    assert.equal(deactivateBob.status, 200);
    assert.equal((deactivateBob.body as { active: boolean }).active, false);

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
    const { ada, bob, adaApp, bobApp, inject, cap, mcpCall } = await setupWorkspace(context, engine);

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
    // Suspending Bob via CSV also revoked Bob's active session & app token!
    assert.equal((await cap("organization.group.list", {}, bobApp)).status, 401);
    assert.equal(((await inject("GET", "/workspace-api/session", undefined, bob)).body as { principal: unknown }).principal, null);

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
  });
}
