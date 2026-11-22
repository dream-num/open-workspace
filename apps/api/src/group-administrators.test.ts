import assert from "node:assert/strict";
import { test } from "node:test";
import { toolName } from "@open-workspace/core/capability";
import { groupAdminCapabilities as roles, groupAdminEvents } from "@open-workspace/core/group-administration";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { accountsServer } from "./testing.ts";

for (const engine of ["sqlite", "postgres"] as const) test(`${engine}: assigning and withdrawing administration is confined to one group (WAT-25)`, async (t) => {
  const pg = engine === "postgres" ? await startTestPostgres() : undefined;
  const { capability, database, person, organization, app, mcp } = await accountsServer(t, {
    WORKSPACE_MODULES: "organization,admin,authorization", WORKSPACE_DATABASE: engine,
    ...(pg ? { WORKSPACE_DATABASE_URL: await pg.database() } : {}),
  });
  if (pg) t.after(() => pg.stop());
  const ada = await person("ada", "owner");
  const grace = await person("grace", "member");
  const guest = await person("visitor", "guest");
  await organization("other", "Another organization");
  await person("outside", "member", "other");
  const addGroup = async (name: string) => (await capability("organization.group.save", { name }, ada)).body.id as string;
  const sales = await addGroup("Sales");
  const support = await addGroup("Support");
  await database.organization.putGroup({ workspace: "other", id: "elsewhere", name: "Elsewhere", createdAt: 1 });
  const assign = { groupId: sales, userId: "grace" };
  assert.equal((await capability(roles.add.id, assign, grace)).status, 403);
  for (const userId of ["outside", "visitor"]) assert.equal((await capability(roles.add.id, { ...assign, userId }, ada)).status, 400);
  assert.equal((await capability(roles.add.id, { ...assign, groupId: "elsewhere" }, ada)).status, 404);
  const attempts = await Promise.all([capability(roles.add.id, assign, ada), capability(roles.add.id, assign, ada)]);
  assert.deepEqual(attempts.map((r) => r.status), [200, 200]);
  assert.deepEqual(attempts.map((r) => r.body.changed).sort(), [false, true]);
  assert.deepEqual((await capability(roles.groups.id, {}, grace)).body, [{ id: sales, name: "Sales" }]);
  assert.deepEqual((await capability(roles.groups.id, {}, guest)).body, []);
  const roster = (await capability(roles.list.id, { groupId: sales }, grace)).body;
  assert.deepEqual(roster, [{ userId: "grace", name: "grace", email: "grace@example.com" }]);
  assert.deepEqual(await database.organization.groupsOf("default", "grace"), []);
  assert.equal((await capability(roles.list.id, { groupId: support }, grace)).status, 403);
  assert.equal((await capability(roles.remove.id, assign, grace)).status, 403);

  // A program receives the same delegation as the person, limited by its OAuth scopes and the organization's MCP setting.
  assert.equal((await capability("admin.setting.change", { key: "workspace.mcpAdministration", value: true, expectedVersion: 0 }, ada)).status, 200);
  const assistant = await app("Grace's assistant", grace);
  const list = (groupId: string) => mcp("tools/call", { name: toolName(roles.list.id), arguments: { groupId } }, assistant.headers);
  assert.deepEqual(JSON.parse((await list(sales)).body.result.content[0].text), roster);
  assert.equal((await list(support)).body.result.isError, true);
  const observer = await app("Ada's reader", ada, "read");
  assert.equal((await mcp("tools/call", { name: toolName(roles.remove.id), arguments: assign }, observer.headers)).body.result.isError, true);
  const admin = await app("Ada's directory", ada, "read write administer");
  const removed = await mcp("tools/call", { name: toolName(roles.remove.id), arguments: assign }, admin.headers);
  assert.deepEqual(JSON.parse(removed.body.result.content[0].text), { changed: true });
  assert.deepEqual((await capability(roles.remove.id, assign, ada)).body, { changed: false });
  assert.equal((await list(sales)).body.result.isError, true);
  for (const event of Object.values(groupAdminEvents)) {
    const rows = await database.work.outbox.list({ workspace: "default", type: event.type, limit: 5 });
    assert.equal(rows.length, 1);
    assert.deepEqual([rows[0].subject, rows[0].actorid, rows[0].data], [sales, "ada", assign]);
    const records = await database.work.audit.list({ workspace: "default", capability: event.type, limit: 5 });
    assert.equal(records.length, 1);
    assert.deepEqual([records[0].actor.id, records[0].operation?.parent?.id, records[0].operation?.resource?.id], ["ada", sales, "grace"]);
  }
});
