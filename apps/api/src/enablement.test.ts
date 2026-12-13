import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import type { TaskView } from "@open-workspace/core/task";
import { accountsServer, type Headers } from "./testing.ts";

/*
 * What each organization has, and what an app may do there (W9): an organization's administrators turn the
 * deployment's services on and off for their people (EXT-11, AT-28, AT-29), administration reaches apps over MCP only
 * once the organization opens it (ADM-06, AT-50), and work an app asked for runs only while its grant stands (AG-04,
 * AT-13).
 */

type Entry = { id: string; availability: { state: string; reason?: string } };
type Mcp = (method: string, params: object, headers: Headers) => Promise<{ body: { result: { tools: { name: string }[]; nextCursor?: string } } }>;

/** Every tool a client is offered, page by page, as a client lists them. */
async function toolNames(mcp: Mcp, headers: Headers) {
  const found: string[] = [];
  let cursor: string | undefined;
  do {
    const { result } = (await mcp("tools/list", cursor ? { cursor } : {}, headers)).body;
    found.push(...result.tools.map((tool) => tool.name));
    cursor = result.nextCursor;
  } while (cursor);
  return found;
}

test("two organizations have different services: each discovers and may call only what it has on (AT-28, AT-29)", async (context) => {
  const { capability, mcp, call, person, organization, app } = await accountsServer(context);
  await organization("other", "Other organization");
  const ada = await person("ada", "admin");
  const bob = await person("bob", "member");
  const cy = await person("cy", "admin", "other");
  const bobs = await app("Bob's assistant", bob);

  // Before: Automation is on for both, and Bob's assistant lists its tools.
  assert.ok((await toolNames(mcp, bobs.headers)).includes("automation_flow_list"));

  // Only an administrator turns a service off, and never one every other stands on.
  assert.equal((await capability("workspace.module.turn", { module: "automation", on: false }, bob)).status, 403);
  const essential = await capability("workspace.module.turn", { module: "files", on: false }, ada);
  assert.deepEqual([essential.status, essential.body.code], [403, "forbidden"]);
  assert.equal((await capability("workspace.module.turn", { module: "nothing", on: false }, ada)).status, 404);
  assert.deepEqual((await capability("workspace.module.turn", { module: "automation", on: false }, ada)).body, { module: "automation", on: false });

  // The default organization no longer has it: the catalog says why, MCP leaves its tools out, the page leaves its app out.
  const catalog = (await call("GET", "/workspace-api/capabilities", undefined, bob)).body as Entry[];
  const flows = catalog.find((entry) => entry.id === "automation.flow.list")!;
  assert.equal(flows.availability.state, "not_enabled");
  assert.match(flows.availability.reason!, /turned automation off/);
  assert.equal(catalog.find((entry) => entry.id === "drive.file.list")!.availability.state, "ready");
  const listed = (await toolNames(mcp, bobs.headers));
  assert.ok(!listed.some((name) => name.startsWith("automation_")));
  assert.ok(listed.includes("drive_file_list"));
  assert.deepEqual((await call("GET", "/workspace-api/session", undefined, bob)).body.servicesOff, ["automation"]);
  const modules = (await capability("workspace.module.list", {}, ada)).body as { id: string; on: boolean; essential: boolean }[];
  assert.deepEqual(modules.find((module) => module.id === "automation"), { ...modules.find((module) => module.id === "automation"), on: false, essential: false });
  assert.equal(modules.find((module) => module.id === "files")!.essential, true);

  // A client that kept the old list is refused, with the reason, over MCP and over HTTP alike.
  const old = (await mcp("tools/call", { name: "automation_flow_list", arguments: {} }, bobs.headers)).body.result;
  assert.equal(old.isError, true);
  assert.match(old.content[0].text, /turned automation off/);
  const refused = await capability("automation.flow.list", {}, bob);
  assert.deepEqual([refused.status, refused.body.code], [403, "not_enabled"]);

  // The other organization still has it.
  const other = (await call("GET", "/workspace-api/capabilities", undefined, cy)).body as Entry[];
  assert.equal(other.find((entry) => entry.id === "automation.flow.list")!.availability.state, "ready");
  assert.equal((await capability("automation.flow.list", {}, cy)).status, 200);
  assert.equal((await call("GET", "/workspace-api/session", undefined, cy)).body.servicesOff, undefined);

  // Turned on again, it is back at once.
  await capability("workspace.module.turn", { module: "automation", on: true }, ada);
  assert.equal((await capability("automation.flow.list", {}, bob)).status, 200);
  assert.ok((await toolNames(mcp, bobs.headers)).includes("automation_flow_list"));
});

test("administration is not offered to apps over MCP until the organization opens it, and is then checked call by call (AT-50)", async (context) => {
  const { capability, mcp, person, app } = await accountsServer(context);
  const ada = await person("ada", "admin");
  const bob = await person("bob", "member");
  const adas = await app("Ada's admin tool", ada, "read write administer");
  const bobs = await app("Bob's assistant", bob);

  // By default an administering app does not even see administration over MCP, and cannot call it there.
  // What Admin offers everyone, apps included, is not administration: reading the organization's brand (U4),
  // a member's own effective admin standing (SR-I.2), a member's own personal Takeout (BP37), member
  // self-service file-based export imports (BP53), and member product feedback (BP82).
  const forEveryone = [
    "admin_appearance_get", "admin_appearance_update",
    "admin_brand_get", "admin_brand_color_check", "admin_interface_get", "admin_me",
    "admin_export_personal_sources", "admin_export_personal_create", "admin_export_personal_list", "admin_export_personal_get", "admin_export_personal_cancel",
    "admin_feedback_get", "admin_feedback_list", "admin_feedback_submit",
    "admin_import_cancel", "admin_import_get", "admin_import_list", "admin_import_preview", "admin_import_start",
  ];
  const before = (await toolNames(mcp, adas.headers));
  assert.ok(forEveryone.every((name) => before.includes(name)));
  assert.ok(!before.some((name) => (name.startsWith("admin_") && !forEveryone.includes(name)) || name === "organization_member_update" || name === "identity_client_policy"));
  const hidden = (await mcp("tools/call", { name: "admin_setting_list", arguments: { scope: "organization" } }, adas.headers)).body.result;
  assert.equal(hidden.isError, true);
  assert.match(hidden.content[0].text, /not offered to MCP clients/);

  // An administrator opens it for the organization.
  assert.equal((await capability("admin.setting.change", { key: "workspace.mcpAdministration", value: true, expectedVersion: 0 }, ada)).status, 200);
  const after = (await toolNames(mcp, adas.headers));
  // More than one page of them now, each listed once, in the order of their names (AT-38).
  assert.ok((await mcp("tools/list", {}, adas.headers)).body.result.nextCursor);
  assert.deepEqual(after, [...new Set(after)].sort());
  assert.ok(after.includes("admin_setting_list") && after.includes("organization_member_update") && after.includes("workspace_module_turn"));
  const read = (await mcp("tools/call", { name: "admin_setting_list", arguments: { scope: "organization" } }, adas.headers)).body.result;
  assert.ok(!read.isError, read.content[0].text);
  // The list is longer than one answer: read it to its end.
  let settings = read.content[0].text as string;
  for (let cursor = read.structuredContent?.cursor; cursor;) {
    const page = (await mcp("tools/call", { name: "workspace_result_continue", arguments: { cursor } }, adas.headers)).body.result;
    assert.ok(!page.isError, page.content[0].text);
    settings += page.content[0].text;
    cursor = page.structuredContent?.cursor;
  }
  assert.ok(JSON.parse(settings).some((setting: { key: string }) => setting.key === "workspace.mcpAdministration"));

  // Seeing the tool is not being allowed to use it: a member's app is refused each call.
  assert.ok((await toolNames(mcp, bobs.headers)).includes("admin_setting_list"));
  const member = (await mcp("tools/call", { name: "workspace_module_turn", arguments: { module: "automation", on: false } }, bobs.headers)).body.result;
  assert.equal(member.isError, true);
  assert.match(member.content[0].text, /Only the organization's administrators/);
});

test("work an app asked for runs only while its grant stands, and stops at its next step once taken back (AT-13, AG-04)", async (context) => {
  const { capability, database, person, app } = await accountsServer(context, { WORKSPACE_WORKER: "embedded", WORKSPACE_WORKER_INTERVAL: "50" });
  const ada = await person("ada", "admin");
  const adas = await app("Ada's sync", ada);
  const grant = ((await capability("identity.app.list", {}, ada)).body as { grant: string }[])[0].grant;

  // A task as the app left it in the queue: the worker runs it as Ada, through the app.
  async function asked(run: { capability: string; input: object }, grantId = grant, delay = 0) {
    const now = Date.now();
    const id = randomUUID();
    await database.work.tasks.add({
      id, workspace: "default", kind: "workspace.capability.run", queue: "capabilities", priority: "interactive", state: "queued", input: { ...run, channel: "mcp" },
      attempts: 0, maxAttempts: 3, runAfter: now + delay, actor: { id: "ada", name: "ada", kind: "person" }, scopes: ["read", "write"],
      requestId: randomUUID(), correlationId: randomUUID(), cancelRequested: false, createdAt: now, grantId,
    });
    return id;
  }
  async function ended(id: string, who: Headers = ada): Promise<TaskView> {
    for (let tries = 0; tries < 100; tries++) {
      const task = (await capability("workspace.task.get", { id }, who)).body as TaskView;
      if (["done", "failed", "cancelled"].includes(task.state)) return task;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    throw new Error(`Task ${id} did not end.`);
  }

  const first = await ended(await asked({ capability: "drive.folder.create", input: { name: "Made by a task" } }));
  assert.equal(first.state, "done", JSON.stringify(first));
  // The audit names the app the work was done through.
  const audit = (await capability("admin.audit.list", { capability: "drive.folder.create" }, ada)).body as { delegation?: { name: string }; taskId?: string }[];
  assert.equal(audit[0].delegation?.name, "Ada's sync");
  assert.equal(audit[0].taskId, first.id);

  // Ada takes the access back: what the app asked for and has not run yet stops, and does nothing.
  const waiting = await asked({ capability: "drive.folder.create", input: { name: "Never made" } }, grant, 500);
  assert.equal((await capability("identity.app.revoke", { grant }, ada)).status, 200);
  const stopped = await ended(waiting);
  assert.equal(stopped.state, "failed");
  assert.equal(stopped.error?.code, "forbidden");
  assert.match(stopped.error!.message, /taken back/);
  const names = ((await capability("drive.file.list", {}, ada)).body as { name: string }[]).map((file) => file.name);
  assert.ok(names.includes("Made by a task") && !names.includes("Never made"));
  assert.equal(adas.tokens.token_type, "Bearer");

  // A task of a service the organization turned off stops too, whoever asked.
  await capability("workspace.module.turn", { module: "automation", on: false }, ada);
  const other = await app("Ada's flows", ada);
  const otherGrant = ((await capability("identity.app.list", {}, ada)).body as { grant: string; name: string }[]).find((entry) => entry.name === "Ada's flows")!.grant;
  const off = await ended(await asked({ capability: "automation.flow.list", input: {} }, otherGrant));
  assert.deepEqual([off.state, off.error?.code], ["failed", "not_enabled"]);
  assert.ok(other.client);
});

test("suspended in one organization, a person's apps lapse there and nowhere else (AT-04)", async (context) => {
  const { call, database, person, organization, app } = await accountsServer(context);
  await organization("other", "Other organization");
  const ada = await person("ada", "member");
  const there = await app("Ada's sync", ada);
  // Ada belongs to the other organization too, and has an app there.
  await database.organization.putMember("other", "ada", "member", "active", "test", Date.now());
  assert.equal((await call("PUT", "/workspace-api/session/workspace", { workspace: "other" }, ada)).status, 200);
  const elsewhere = await app("Ada's other sync", ada);
  assert.equal((await call("GET", "/workspace-api/files", undefined, there.headers)).status, 200);

  await database.organization.putMember("default", "ada", "member", "suspended", "test", Date.now());
  assert.equal((await call("GET", "/workspace-api/files", undefined, there.headers)).status, 401);
  assert.equal((await call("GET", "/workspace-api/files", undefined, elsewhere.headers)).status, 200);
});
