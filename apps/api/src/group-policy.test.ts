import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ConfigDefinition } from "@open-workspace/core/configuration";
import { openWorkspaceDatabase } from "@open-workspace/database/open";
import { createConfiguration } from "@open-workspace/server-core/config/service";
import { sealedSecrets } from "@open-workspace/server-core/config/secrets";
import { loadDeployment } from "@open-workspace/server-core/config/loader";
import { test } from "node:test";
import { removeTestDirectory } from "@open-workspace/database/testing/directory";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { accountsServer } from "./testing.ts";

const key = "copilot.agentExternalActions";
interface PolicyRow { key: string; effective: { value?: unknown; source: string; sourceGroups?: string[]; locked?: { reason: string } } }

for (const engine of ["sqlite", "postgres"] as const) test(`${engine}: delegated group policy applies the organization's locks and the strictest membership (WAT-25)`, async (t) => {
  const postgres = engine === "postgres" ? await startTestPostgres() : undefined;
  const { capability, app, mcp, person, database } = await accountsServer(t, {
    WORKSPACE_MODULES: "organization,admin,authorization", WORKSPACE_DATABASE: engine,
    WORKSPACE_COPILOT_AGENT_EXTERNAL_ACTIONS: "allowed", ...(postgres ? { WORKSPACE_DATABASE_URL: await postgres.database() } : {}),
  });
  if (postgres) t.after(() => postgres.stop());
  const ada = await person("ada", "owner");
  const grace = await person("grace", "member");
  const lee = await person("lee", "member");
  const makeGroup = async (name: string) => (await capability("organization.group.save", { name }, ada)).body.id as string;
  const sales = await makeGroup("Sales");
  const regulated = await makeGroup("Regulated");
  const localTeam = await makeGroup("Local team");
  for (const [id, kind, member] of [[sales, "user", "lee"], [localTeam, "user", "lee"], [regulated, "group", localTeam]] as const)
    assert.equal((await capability("organization.group.add", { id, kind, member }, ada)).status, 200);
  await capability("organization.group.admin.add", { groupId: sales, userId: "grace" }, ada);
  const assistant = await app("Grace's assistant", grace, "read write");
  const tool = async (name: string, args: object, headers = assistant.headers) =>
    (await mcp("tools/call", { name, arguments: args }, headers)).body.result;
  const set = (groupId: string, value: string, expectedVersion: number) => ({ groupId, key, value, expectedVersion });
  assert.equal((await tool("admin_setting_list", { scope: "group", groupId: sales })).isError, true);
  await capability("admin.setting.change", { key: "workspace.mcpAdministration", expectedVersion: 0, value: true }, ada);
  // An owner's ordinary app is a member. A live membership lookup must not restore authority missing from its grant.
  const ordinaryOwnerApp = await app("Ada's ordinary client", ada, "read write");
  const ownerAdminApp = await app("Ada's administration client", ada, "read write administer");
  for (const [name, input] of [
    ["admin_setting_list", { scope: "group", groupId: regulated }],
    ["admin_setting_preview", set(regulated, "ask", 0)], ["admin_setting_history", { key, groupId: regulated }],
    ["admin_setting_change", set(regulated, "ask", 0)],
  ] as const) assert.equal((await tool(name, input, ordinaryOwnerApp.headers)).isError, true);
  assert.ok(JSON.parse((await tool("admin_setting_list", { scope: "group", groupId: regulated }, ownerAdminApp.headers)).content[0].text).length > 0);
  const available = await tool("admin_setting_list", { scope: "group", groupId: sales });
  assert.ok(JSON.parse(available.content[0].text).some((s: PolicyRow) => s.key === key));
  assert.equal((await tool("admin_setting_list", { scope: "group", groupId: regulated })).isError, true);
  assert.equal((await tool("admin_setting_change", set(regulated, "forbidden", 0))).isError, true);
  const initial = await tool("admin_setting_change", set(sales, "ask", 0));
  assert.equal(JSON.parse(initial.content[0].text).effective.value, "ask");
  assert.equal((await capability("admin.setting.change", set(regulated, "forbidden", 0), ada)).status, 200);
  const view = async () => ((await capability("admin.setting.list", { scope: "user" }, lee)).body as PolicyRow[]).find((row) => row.key === key)!.effective;
  assert.deepEqual(await view(), { key, value: "forbidden", source: "group", sourceGroups: [regulated] });
  assert.equal((await capability("admin.setting.change", set(sales, "allowed", 1), grace)).status, 200);
  assert.equal((await view()).value, "forbidden");
  const reader = await app("Grace's read-only app", grace, "read");
  assert.equal((await tool("admin_setting_change", set(sales, "ask", 2), reader.headers)).isError, true);
  assert.equal((await capability("admin.setting.change", { key, value: "ask", lock: "Organization rule", expectedVersion: 0 }, ada)).status, 200);
  assert.equal((await tool("admin_setting_change", { ...set(sales, "allowed", 2), lock: null })).isError, true);
  assert.equal((await capability("admin.setting.change", { key, value: "allowed", expectedVersion: 1, lock: null }, grace)).status, 403);
  assert.equal((await view()).locked?.reason, "Organization rule");
  assert.equal((await capability("admin.setting.history", { key, groupId: sales }, grace)).body.length, 2);
  assert.equal((await capability("admin.setting.history", { key: "identity.clientSecret", groupId: sales }, grace)).status >= 400, true);
  const events = await database.work.outbox.list({ workspace: "default", type: "admin.group.setting.changed", limit: 20 });
  const salesEvents = events.filter((event) => event.subject === sales).sort((a, b) => (a.data as {version: number}).version - (b.data as {version: number}).version);
  assert.deepEqual(salesEvents.map((event) => [event.actorid, event.data]), [
    ["grace", { groupId: sales, key, version: 1 }], ["grace", { groupId: sales, key, version: 2 }],
  ]);
  assert.ok((await database.work.audit.list({ workspace: "default", actor: "grace", capability: "admin.setting.change", limit: 20 })).some((e) => e.outcome === "forbidden"));
  await capability("organization.group.admin.remove", { groupId: sales, userId: "grace" }, ada);
  assert.equal((await tool("admin_setting_list", { scope: "group", groupId: sales })).isError, true);
});

for (const engine of ["sqlite", "postgres"] as const) test(`${engine}: opting an existing personal limit into groups preserves earlier values, versions and history`, async () => {
  const directory = await mkdtemp(join(tmpdir(), "w16-upgrade-"));
  const postgres = engine === "postgres" ? await startTestPostgres() : undefined;
  const options = { directory, url: await postgres?.database() };
  let database = await openWorkspaceDatabase(engine, options);
  const original: ConfigDefinition = { key: "example.budget", version: 1, type: "integer", narrows: true,
    scopes: ["organization", "user"], default: 100, effect: "live", label: "Budget", description: "A personal budget." };
  const north = { organization: "north", user: "lee" }, south = { organization: "south", user: "lee" };
  const setting = (definition: ConfigDefinition) => createConfiguration({ definitions: [definition], deployment: loadDeployment([definition], {}),
    repository: database.config, secrets: sealedSecrets(database.config, Buffer.alloc(32)), groupsOf: async () => ["sales"] });
  const change = (value: number | undefined, expectedVersion: number) => ({ actor: "lee", value, expectedVersion });
  try {
    const old = setting(original);
    await old.change(original.key, "user", north, change(60, 0));
    await old.change(original.key, "user", north, change(40, 1));
    await database.close();
    database = await openWorkspaceDatabase(engine, options);
    const config = setting({ ...original, version: 2, scopes: ["organization", "group", "user"] });
    const history = (at: typeof north) => config.history(original.key, "user", at).then((rows) => rows.map((row) => [row.value, row.version]));
    assert.equal(await config.value(original.key, north), 40);
    assert.equal((await config.stored(original.key, "user", north)).version, 2);
    assert.deepEqual(await history(north), [[40, 2], [60, 1]]);
    assert.equal((await (await config.snapshot(north)).resolve(original.key, north)).value, 40);
    assert.equal(await config.value(original.key, { ...north, user: "unrelated" }), 100);
    await config.change(original.key, "group", { organization: "north", group: "sales" }, change(25, 0));
    assert.equal(await config.value(original.key, north), 25);
    assert.equal(await config.value(original.key, south), 40);
    await assert.rejects(config.change(original.key, "user", north, change(10, 0)), { code: "conflict" });
    await config.change(original.key, "user", north, change(10, 2));
    assert.equal(await config.value(original.key, north), 10);
    assert.equal(await config.value(original.key, south), 40);
    assert.deepEqual(await history(north), [[10, 3], [40, 2], [60, 1]]);
    assert.deepEqual(await history(south), [[40, 2], [60, 1]]);
    await config.change(original.key, "user", north, change(undefined, 3));
    assert.equal((await config.stored(original.key, "user", north)).version, 4);
    assert.equal(await config.value(original.key, north), 25);
    await config.change(original.key, "organization", { organization: "south" }, { ...change(15, 0), lock: "Fixed budget" });
    assert.equal(await config.value(original.key, south), 15);
    await assert.rejects(config.change(original.key, "user", south, change(10, 2)), { code: "forbidden" });
  } finally {
    await database.close();
    await postgres?.stop();
    removeTestDirectory(directory);
  }
});
