import assert from "node:assert/strict";
import { test } from "node:test";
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
