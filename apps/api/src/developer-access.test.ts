import assert from "node:assert/strict";
import { test } from "node:test";
import { developerCapabilities, organizationGrantRevoked, type OrganizationGrantPage } from "@open-workspace/core/developer";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { accountsServer } from "./testing.ts";

for (const engine of ["sqlite", "postgres"] as const) test(`${engine}: developers discover event schemas and administrators revoke only their organization's grants (X5, AGT-01, AGT-08)`, async t => {
  const pg = engine === "postgres" ? await startTestPostgres() : undefined;
  const api = await accountsServer(t, { WORKSPACE_TESTING: "1", WORKSPACE_DATABASE: engine, ...(pg ? { WORKSPACE_DATABASE_URL: await pg.database() } : {}) });
  if (pg) t.after(() => pg.stop());
  const { person, app, capability, database, mcp, organization, call } = api;
  const owner = await person("owner", "owner"), member = await person("member", "member");
  await organization("neighbor", "Neighbor");
  const neighbor = await person("neighbor-admin", "owner", "neighbor");
  const worker = await app("Calendar companion", member, "read write");
  const authorizer = await app("Administration", owner, "read write administer");
  const grant = (await database.apps.grantsOf("member"))[0].grant;
  const second = { ...grant, id: "g-additional", userId: "owner" };
  const foreign = { ...grant, id: "g-neighbor", workspace: "neighbor", userId: "neighbor-admin" };
  await database.apps.putGrant(second);
  await database.apps.putGrant(foreign);

  const { grants, revoke, events } = developerCapabilities;
  const read = (after?: string) => capability(grants.id, { app: worker.client, limit: 1, after }, owner);
  assert.equal((await capability(grants.id, { app: worker.client }, member)).status, 403);
  const a = (await read()).body as OrganizationGrantPage, b = (await read(a.nextCursor)).body as OrganizationGrantPage;
  assert.equal(a.grants.length, 1); assert.ok(a.nextCursor); assert.equal(b.nextCursor, undefined);
  assert.deepEqual([a.grants[0].id, b.grants[0].id].sort(), [grant.id, second.id].sort());
  const abroad = await capability(grants.id, { app: worker.client }, neighbor);
  assert.deepEqual(abroad.body.grants.map((row: {id:string}) => row.id), [foreign.id]);

  const schemas = await capability(events.id, {}, member);
  assert.equal(schemas.status, 200);
  const declared = schemas.body.find((row: {type:string}) => row.type === organizationGrantRevoked.type);
  assert.deepEqual(declared, { ...organizationGrantRevoked, module: "identity", on: true });
  const automation = await capability("workspace.module.turn", { module: "automation", on: false }, owner);
  assert.equal(automation.status, 200);
  const catalog = await mcp("tools/call", { name: "workspace_eventtype_list", arguments: { module: "automation" } }, worker.headers);
  const off = JSON.parse(catalog.body.result.content[0].text) as {type:string;on:boolean}[];
  assert.ok(off.length > 0 && off.every(row => !row.on));
  const on = (await capability(events.id, { module: "automation" }, neighbor)).body;
  assert.ok(on.length === off.length && on.every((row:{on:boolean}) => row.on));
  const locked = await mcp("tools/call", { name: "identity_grant_list", arguments: { app: worker.client } }, authorizer.headers);
  assert.equal(locked.body.result.isError, true);
  await capability("admin.setting.change", { key: "workspace.mcpAdministration", value: true, expectedVersion: 0 }, owner);
  const allowed = await mcp("tools/call", { name: "identity_grant_list", arguments: { app: worker.client } }, authorizer.headers);
  assert.equal(JSON.parse(allowed.body.result.content[0].text).grants.length, 2);

  const input = { grant: grant.id, expectedWorkspace: "default", expectedGrantedAt: grant.createdAt };
  assert.equal((await capability(revoke.id, input, member)).status, 403);
  assert.equal((await capability(revoke.id, { ...input, grant: foreign.id }, owner)).status, 404);
  assert.equal((await capability(revoke.id, { ...input, expectedWorkspace: "neighbor" }, owner)).status, 409);
  assert.equal((await capability(revoke.id, { ...input, expectedGrantedAt: 0 }, owner)).status, 409);
  const results = await Promise.all([1,2].map(() => mcp("tools/call", { name: "identity_grant_revoke", arguments: input }, authorizer.headers)));
  assert.deepEqual(results.map(result => JSON.parse(result.body.result.content[0].text).revoked).sort(), [false, true]);
  assert.equal((await call("GET", "/workspace-api/files", undefined, worker.headers)).status, 401);
  const refresh = await api.token({ grant_type: "refresh_token", refresh_token: worker.tokens.refresh_token, client_id: worker.client });
  assert.equal(refresh.body.error, "invalid_grant");
  assert.equal((await database.apps.grant(foreign.id))?.revokedAt, undefined);
  assert.equal((await database.apps.grant(second.id))?.revokedAt, undefined);
  // A grant is a property of its organization even after its original member leaves the directory.
  await database.accounts.putUser({ id: "former", name: "Former member" }, 1, true);
  await database.apps.putGrant({ ...grant, id: "g-former", userId: "former" });
  const former = (await capability(grants.id, { app: worker.client }, owner)).body.grants.find((row: {id:string}) => row.id === "g-former");
  assert.deepEqual(former.user, { id: "former", name: "Former member" });
  const notices = await capability("admin.event.list", { type: organizationGrantRevoked.type }, owner);
  assert.deepEqual(notices.body.map((event:{data:unknown}) => event.data), [{ grant:grant.id, app: worker.client, user: "member" }]);
  assert.deepEqual((await capability("admin.event.list", { type: organizationGrantRevoked.type }, neighbor)).body, []);
});
