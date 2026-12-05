import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { memberCsvImportCapability, type MemberCsvImportResult } from "@open-workspace/core/csv-import";
import { departmentCapabilities, type Department } from "@open-workspace/core/departments";
import type { Group, GroupMember } from "@open-workspace/core/organization";
import { SCIM_CONTENT_TYPE, scimCapabilities, scimRoutes, scimSchemas, type ScimTokenCreated } from "@open-workspace/core/scim";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { accountsServer, type Headers } from "./testing.ts";

/*
 * Batch 40 cross-package integration regression suite (BP25 x BP31 x BP51 Step C):
 *  1. BP25 Groups for Business refuses direct mutations (`member.add`, `member.remove`, `member.role.set`,
 *     `join`, `leave`, rename & `joinPolicy: "open"`) on BP51 Step C automatic department groups (`kind === "department"`),
 *     even when called by an organization owner/administrator.
 *  2. BP31 SCIM `/Groups` (`PUT`, `PATCH` rename/members, `DELETE`) refuses mutating BP51 Step C automatic
 *     department groups (`403`, `scimType: "mutability"`), leaving the auto-group intact.
 *  3. BP31 SCIM `/Users` with Enterprise User `department` path (including Google-style `/Engineering/Platform`
 *     and backslash `Engineering\Core`) creates/assigns the BP51 Step C department tree, synchronizes automatic
 *     department groups immediately, and removes the member from auto-groups on SCIM deactivation (`active: false`).
 *  4. BP31 Bulk CSV import rejects referencing a department auto-group in `groups` and synchronizes department
 *     auto-groups when assigning a member's `department` path.
 */

const engines = ["sqlite", "postgres"] as const;
const needsPostgres = (engine: (typeof engines)[number]) =>
  engine === "postgres" && !process.env.WORKSPACE_TEST_DATABASE_URL ? "requires the PostgreSQL test service" : false;

async function setup(context: TestContext, engine: (typeof engines)[number]) {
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
    return { status: response.statusCode, body, text };
  };

  const cap = (id: string, input: object, headers: Headers) =>
    inject("POST", `/workspace-api/capabilities/${id}`, input, headers);

  const ada = await ws.person("ada", "owner", "default");
  const bob = await ws.person("bob", "member", "default");
  const carol = await ws.person("carol", "member", "default");

  return { ws, ada, bob, carol, inject, cap };
}

for (const engine of engines) {
  test(`Batch 40 integration: BP25 + BP31 SCIM/CSV + BP51 Step C department auto-groups (${engine})`, { skip: needsPostgres(engine) }, async (t) => {
    const { ada, bob, carol, inject, cap } = await setup(t, engine);

    // 1. Create a BP51 Step C department and assign Bob -> triggers automatic department groups.
    const engRes = await cap(departmentCapabilities.create.id, { name: "Engineering", code: "ENG" }, ada);
    assert.equal(engRes.status, 200);
    const eng = engRes.body as Department;

    const assignRes = await cap(departmentCapabilities.setMemberDepartments.id, {
      userId: "bob",
      primaryDepartmentId: eng.id,
    }, ada);
    assert.equal(assignRes.status, 200);

    const groupsRes = await cap("organization.group.list", {}, ada);
    assert.equal(groupsRes.status, 200);
    const groups = groupsRes.body as Group[];
    const subtreeGroup = groups.find((g) => g.kind === "department" && g.departmentId === eng.id && g.includeDescendants === true);
    const directGroup = groups.find((g) => g.kind === "department" && g.departmentId === eng.id && g.includeDescendants === false);
    assert.ok(subtreeGroup, "expected automatic subtree department group");
    assert.ok(directGroup, "expected automatic direct department group");

    // 2. BP25 Groups for Business MUST refuse mutating a department auto-group (even by an org owner!).
    const bp25Add = await cap("organization.group.member.add", { id: subtreeGroup.id, kind: "user", member: "carol", role: "member" }, ada);
    assert.equal(bp25Add.status, 403, "BP25 member.add must refuse department auto-group");

    const bp25Remove = await cap("organization.group.member.remove", { id: subtreeGroup.id, kind: "user", member: "bob" }, ada);
    assert.equal(bp25Remove.status, 403, "BP25 member.remove must refuse department auto-group");

    const bp25Role = await cap("organization.group.member.role.set", { id: subtreeGroup.id, userId: "bob", role: "owner" }, ada);
    assert.equal(bp25Role.status, 403, "BP25 member.role.set must refuse department auto-group");

    const bp25Join = await cap("organization.group.join", { id: subtreeGroup.id }, carol);
    assert.equal(bp25Join.status, 403, "BP25 join must refuse department auto-group");

    const bp25Leave = await cap("organization.group.leave", { id: subtreeGroup.id }, bob);
    assert.equal(bp25Leave.status, 403, "BP25 leave must refuse department auto-group");

    const bp25Rename = await cap("organization.group.settings.update", { id: subtreeGroup.id, name: "Hijacked Engineering" }, ada);
    assert.equal(bp25Rename.status, 403, "BP25 settings.update rename must refuse department auto-group");

    const bp25OpenJoin = await cap("organization.group.settings.update", { id: subtreeGroup.id, settings: { joinPolicy: "open" } }, ada);
    assert.equal(bp25OpenJoin.status, 403, "BP25 settings.update joinPolicy=open must refuse department auto-group");

    // 3. Provision a SCIM bearer token and verify BP31 SCIM `/Groups` refuses mutating the department auto-group.
    const tokenRes = await cap(scimCapabilities.create.id, { name: "Okta Integration" }, ada);
    assert.equal(tokenRes.status, 200);
    const scimToken = (tokenRes.body as ScimTokenCreated).bearerToken;
    const scimHeaders: Headers = { authorization: `Bearer ${scimToken}`, "content-type": SCIM_CONTENT_TYPE };

    const scimPut = await inject("PUT", `${scimRoutes.groups}/${encodeURIComponent(subtreeGroup.id)}`, {
      schemas: [scimSchemas.group],
      displayName: "SCIM Renamed Engineering",
      members: [{ value: "carol" }],
    }, scimHeaders);
    assert.equal(scimPut.status, 403, "SCIM PUT /Groups/:id must refuse department auto-group");
    assert.equal((scimPut.body as { scimType?: string }).scimType, "mutability");

    const scimPatchMembers = await inject("PATCH", `${scimRoutes.groups}/${encodeURIComponent(subtreeGroup.id)}`, {
      schemas: [scimSchemas.patchOp],
      Operations: [{ op: "add", path: "members", value: [{ value: "carol" }] }],
    }, scimHeaders);
    assert.equal(scimPatchMembers.status, 403, "SCIM PATCH /Groups/:id members must refuse department auto-group");

    const scimPatchName = await inject("PATCH", `${scimRoutes.groups}/${encodeURIComponent(subtreeGroup.id)}`, {
      schemas: [scimSchemas.patchOp],
      Operations: [{ op: "replace", path: "displayName", value: "SCIM Renamed" }],
    }, scimHeaders);
    assert.equal(scimPatchName.status, 403, "SCIM PATCH /Groups/:id displayName must refuse department auto-group");

    const scimDelete = await inject("DELETE", `${scimRoutes.groups}/${encodeURIComponent(subtreeGroup.id)}`, undefined, scimHeaders);
    assert.equal(scimDelete.status, 403, "SCIM DELETE /Groups/:id must refuse department auto-group");

    // Verify auto-group membership and metadata are still untouched (only Bob).
    const untouchedMembers = (await cap("organization.group.members", { id: subtreeGroup.id }, ada)).body as GroupMember[];
    assert.deepEqual(untouchedMembers.map((m) => m.id), ["bob"]);

    // 4. BP31 SCIM `/Users` with Enterprise User `department` path assigns BP51 Step C department & syncs auto-groups.
    const scimUserCreate = await inject("POST", scimRoutes.users, {
      schemas: [scimSchemas.user, scimSchemas.enterpriseUser],
      userName: "dana@example.com",
      displayName: "Dana Dev",
      title: "Staff Engineer",
      active: true,
      [scimSchemas.enterpriseUser]: {
        department: "Engineering/Platform",
        employeeNumber: "EMP-900",
        costCenter: "CC-ENG",
      },
    }, scimHeaders);
    assert.equal(scimUserCreate.status, 201, `SCIM POST /Users failed: ${scimUserCreate.text}`);
    const danaId = (scimUserCreate.body as { id: string }).id;
    assert.equal(
      (scimUserCreate.body as Record<string, Record<string, unknown>>)[scimSchemas.enterpriseUser]?.department,
      "/Engineering/Platform",
    );

    // BP51 Step C department tree must contain Platform under Engineering and both subtree & leaf auto-groups must include Dana!
    const deptList = ((await cap(departmentCapabilities.list.id, {}, ada)).body as { departments: Department[] }).departments;
    const platformDept = deptList.find((d) => d.name === "Platform" && d.parentId === eng.id);
    assert.ok(platformDept, "SCIM Enterprise User must create/resolve child department under Engineering");

    const engSubtreeMembers = (await cap("organization.group.members", { id: subtreeGroup.id }, ada)).body as GroupMember[];
    assert.ok(engSubtreeMembers.some((m) => m.id === danaId), "Engineering subtree auto-group must include SCIM-provisioned Dana");
    const platformSubtreeMembers = (await cap("organization.group.members", { id: `dept-group:${platformDept.id}:subtree` }, ada)).body as GroupMember[];
    assert.deepEqual(platformSubtreeMembers.map((m) => m.id), [danaId]);

    // Backslash SCIM path via PATCH moves Dana to /Engineering/Core and syncs auto-groups cleanly.
    const scimPatchDept = await inject("PATCH", `${scimRoutes.users}/${encodeURIComponent(danaId)}`, {
      schemas: [scimSchemas.patchOp],
      Operations: [{ op: "replace", path: `${scimSchemas.enterpriseUser}:department`, value: "Engineering\\Core" }],
    }, scimHeaders);
    assert.equal(scimPatchDept.status, 200, `SCIM PATCH /Users department failed: ${scimPatchDept.text}`);
    assert.equal(
      (scimPatchDept.body as Record<string, Record<string, unknown>>)[scimSchemas.enterpriseUser]?.department,
      "/Engineering/Core",
    );
    const platformAfterMove = (await cap("organization.group.members", { id: `dept-group:${platformDept.id}:subtree` }, ada)).body as GroupMember[];
    assert.deepEqual(platformAfterMove, [], "Dana must leave Platform auto-group after SCIM department move");

    // SCIM deactivation (`active: false`) must remove Dana from Engineering subtree auto-group immediately.
    const scimDeactivate = await inject("PATCH", `${scimRoutes.users}/${encodeURIComponent(danaId)}`, {
      schemas: [scimSchemas.patchOp],
      Operations: [{ op: "replace", path: "active", value: false }],
    }, scimHeaders);
    assert.equal(scimDeactivate.status, 200);
    const engAfterDeactivate = (await cap("organization.group.members", { id: subtreeGroup.id }, ada)).body as GroupMember[];
    assert.deepEqual(engAfterDeactivate.map((m) => m.id), ["bob"], "SCIM deactivation must remove user from department auto-groups");

    // 5. BP31 Bulk CSV import refuses targeting a department auto-group in `groups` and syncs department auto-groups on assign.
    const csvRefuse = await cap(memberCsvImportCapability.id, {
      dryRun: true,
      csv: `email,name,groups\neve@example.com,Eve,${subtreeGroup.name}\n`,
    }, ada);
    assert.equal(csvRefuse.status, 200);
    const csvRefuseBody = csvRefuse.body as MemberCsvImportResult;
    assert.equal(csvRefuseBody.errors, 1);
    assert.match(csvRefuseBody.rows[0]?.error ?? "", /managed automatically/i);

    const csvApply = await cap(memberCsvImportCapability.id, {
      dryRun: false,
      csv: "email,name,department\neve@example.com,Eve,/Engineering/Platform\n",
    }, ada);
    assert.equal(csvApply.status, 200);
    const csvApplyBody = csvApply.body as MemberCsvImportResult;
    assert.equal(csvApplyBody.errors, 0);
    const eveId = csvApplyBody.rows[0]?.userId;
    assert.ok(eveId);
    const platformAfterCsv = (await cap("organization.group.members", { id: `dept-group:${platformDept.id}:subtree` }, ada)).body as GroupMember[];
    assert.deepEqual(platformAfterCsv.map((m) => m.id), [eveId], "Bulk CSV import must sync BP51 Step C department auto-groups");
  });
}
