import assert from "node:assert/strict";
import { test } from "node:test";
import { accountsServer } from "./testing.ts";

/*
 * Group administrators (W16, decision 0042) through the ways in programs use: an organization's administrators make
 * a member an administrator of a group; the group's administrators set, for its members, the agents' rules the
 * organization leaves open, within its locks, and nothing of another group; a person in two groups gets the
 * strictest. Over HTTP as the page calls it, and over MCP as an app acting for the person does (WAT-25).
 */
const tool = async (mcp: Awaited<ReturnType<typeof accountsServer>>["mcp"], name: string, args: object, headers: Record<string, string>) => {
  const { result } = (await mcp("tools/call", { name, arguments: args }, headers)).body;
  return { error: Boolean(result.isError), text: result.content[0].text as string, value: result.isError ? undefined : JSON.parse(result.content[0].text) };
};

test("Grace administers Sales: she sets its members' agent rules within the organization's locks, and nothing of another group (WAT-25)", async (context) => {
  const { capability, mcp, person, app } = await accountsServer(context);
  const ada = await person("ada", "owner");
  const grace = await person("grace", "member");
  const bob = await person("bob", "member");
  await person("carol", "member");
  const call = async (id: string, input: object, who: Record<string, string>) => {
    const response = await capability(id, input, who);
    return { status: response.status, body: response.body };
  };
  const ok = async <T>(id: string, input: object, who: Record<string, string>) => {
    const response = await call(id, input, who);
    assert.equal(response.status, 200, `${id}: ${JSON.stringify(response.body)}`);
    return response.body as T;
  };

  // Ada makes Sales and Finance; Bob is in both, and Grace administers Sales without being in it.
  const sales = await ok<{ id: string }>("organization.group.save", { name: "Sales" }, ada);
  const finance = await ok<{ id: string }>("organization.group.save", { name: "Finance" }, ada);
  await ok("organization.group.add", { id: sales.id, kind: "user", member: "bob" }, ada);
  await ok("organization.group.add", { id: finance.id, kind: "user", member: "bob" }, ada);
  assert.equal((await call("organization.group.administrator.add", { id: sales.id, userId: "grace" }, grace)).status, 403);
  await ok("organization.group.administrator.add", { id: sales.id, userId: "grace" }, ada);
  const session = (await capability("organization.group.administrators", { id: sales.id }, bob)).body as { userId: string }[];
  assert.deepEqual(session.map((entry) => entry.userId), ["grace"]);

  // The organization asks before anything leaves the workspace, and fixes the budget with a lock.
  await ok("admin.setting.change", { key: "copilot.agent.acts.external", value: "ask", expectedVersion: 0 }, ada);
  await ok("admin.setting.change", { key: "copilot.agent.dailyBudget", value: 5, lock: "Set by the finance team", expectedVersion: 0 }, ada);
  // Finance forbids acts that cannot be undone.
  await ok("admin.setting.change", { key: "copilot.agent.acts.destructive", scope: "group", group: finance.id, value: "forbidden", expectedVersion: 0 }, ada);

  // Grace sees the rules groups may set, as they are for Sales, and the organization's lock.
  const listed = await ok<{ key: string; effective: { value?: unknown; source: string; locked?: { by: string } } }[]>("admin.setting.list", { scope: "group", group: sales.id }, grace);
  assert.ok(listed.every((setting) => setting.key.startsWith("copilot.agent.")));
  assert.deepEqual(listed.find((setting) => setting.key === "copilot.agent.dailyBudget")?.effective.locked?.by, "organization");
  assert.equal((await call("admin.setting.list", { scope: "organization" }, grace)).status, 403);

  // She forbids posting in Chat for Sales, and locks it for its members.
  const set = await ok<{ effective: { value: string; source: string; group: string } }>("admin.setting.change",
    { key: "copilot.agent.speaks.chat", scope: "group", group: sales.id, value: "forbidden", lock: "Sales posts through the team lead", expectedVersion: 0 }, grace);
  assert.deepEqual([set.effective.value, set.effective.source, set.effective.group], ["forbidden", "group", sales.id]);
  // She cannot unlock what the organization locked, loosen what it set, or touch another group or the organization.
  const locked = await call("admin.setting.change", { key: "copilot.agent.dailyBudget", scope: "group", group: sales.id, value: 2, expectedVersion: 0 }, grace);
  assert.equal(locked.status, 403);
  assert.match(locked.body.message, /locked by the organization: Set by the finance team/);
  const looser = await call("admin.setting.change", { key: "copilot.agent.acts.external", scope: "group", group: sales.id, value: "allowed", expectedVersion: 0 }, grace);
  assert.equal(looser.status, 403);
  assert.match(looser.body.message, /may only be made stricter/);
  assert.equal((await call("admin.setting.change", { key: "copilot.agent.acts.destructive", scope: "group", group: finance.id, value: "ask", expectedVersion: 1 }, grace)).status, 403);
  assert.equal((await call("admin.setting.change", { key: "copilot.agent.speaks.chat", value: "allowed", expectedVersion: 0 }, grace)).status, 403);
  // She cannot loosen a rule for Bob, who is in Sales and in the stricter Finance: allowing deletes for Sales leaves Bob's forbidden.
  await ok("admin.setting.change", { key: "copilot.agent.acts.destructive", scope: "group", group: sales.id, value: "ask", expectedVersion: 0 }, grace);
  const bobs = await ok<{ value: string; source: string; group: string; layers: { layer: string; group?: string; passed?: string }[] }>(
    "admin.setting.explain", { key: "copilot.agent.acts.destructive", userId: "bob" }, ada);
  assert.deepEqual([bobs.value, bobs.source, bobs.group], ["forbidden", "group", finance.id]);
  assert.deepEqual(bobs.layers.filter((entry) => entry.layer === "group").map((entry) => [entry.group, entry.passed ?? null]).sort(),
    [[finance.id, null], [sales.id, "looser"]].sort());
  const carols = await ok<{ value: string; source: string }>("admin.setting.explain", { key: "copilot.agent.speaks.chat", userId: "carol" }, ada);
  assert.deepEqual([carols.value, carols.source], ["ask", "default"]);

  // Over MCP, with administration opened to apps: Grace's app does what she may, and is refused what she may not.
  await ok("admin.setting.change", { key: "workspace.mcpAdministration", value: true, expectedVersion: 0 }, ada);
  const graces = await app("Grace's assistant", grace, "read write administer");
  const administrators = await tool(mcp, "organization_group_administrators", { id: sales.id }, graces.headers);
  assert.deepEqual(administrators.value.map((entry: { userId: string }) => entry.userId), ["grace"]);
  const overMcp = await tool(mcp, "admin_setting_change", { key: "copilot.agent.speaks.mail", scope: "group", group: sales.id, value: "forbidden", expectedVersion: 0 }, graces.headers);
  assert.ok(!overMcp.error, overMcp.text);
  assert.equal(overMcp.value.effective.value, "forbidden");
  const elsewhere = await tool(mcp, "admin_setting_change", { key: "copilot.agent.speaks.mail", scope: "group", group: finance.id, value: "forbidden", expectedVersion: 0 }, graces.headers);
  assert.equal(elsewhere.error, true);
  assert.match(elsewhere.text, /this group's own/);
  const adas = await app("Ada's admin tool", ada, "read write administer");
  const removed = await tool(mcp, "organization_group_administrator_remove", { id: sales.id, userId: "grace" }, adas.headers);
  assert.ok(!removed.error, removed.text);
  // From her next call she sets nothing of Sales; what she set stays.
  assert.equal((await call("admin.setting.list", { scope: "group", group: sales.id }, grace)).status, 403);
  const bobsChat = await ok<{ value: string }>("admin.setting.explain", { key: "copilot.agent.speaks.chat", userId: "bob" }, ada);
  assert.equal(bobsChat.value, "forbidden");
});
