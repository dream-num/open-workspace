import assert from "node:assert/strict";
import { test } from "node:test";
import type { CatalogEntry } from "@open-workspace/core/capability";
import { accountsServer } from "./testing.ts";

/*
 * What Admin's developer page reads (X5, AGF-010), over HTTP and MCP alike: the catalog of capabilities, the catalog
 * of events with their schemas and whether the organization has each one's module on (AGT-01), and an organization
 * that turns a service off (AGT-08). Mail is not built yet, so Flows and AI models stand in for it: the rule is the
 * same for every service that is not essential. That a turned-off service's events are not delivered is held by
 * platform/server-core/src/subscriptions/service.test.ts.
 */

type EventType = { type: string; module: string; version: number; description: string; data: { type: string; properties: object }; on: boolean };
type Result = { isError?: boolean; content: { text: string }[]; structuredContent?: { code: string; hint?: string; detail?: { state?: string } } };

test("the catalog of events is read over HTTP and MCP, each with its version, what happened and the schema of its data (AGT-01)", async (context) => {
  const { capability, mcp, person, app } = await accountsServer(context);
  const ada = await person("ada", "admin");
  const program = await app("A program", ada, "read");
  const overHttp = (await capability("workspace.eventtype.list", {}, ada)).body as EventType[];
  assert.ok(overHttp.length >= 10);
  const created = overHttp.find((event) => event.type === "files.file.created")!;
  assert.deepEqual([created.module, created.version, created.on, created.data.type], ["files", 1, true, "object"]);
  assert.ok(created.description.length > 20);
  for (const event of overHttp) assert.equal(event.module, event.type.split(".")[0]);
  const overMcp = (await mcp("tools/call", { name: "workspace_eventtype_list", arguments: {} }, program.headers)).body.result as Result;
  assert.deepEqual(JSON.parse(overMcp.content[0].text), overHttp);
  assert.deepEqual(((await capability("workspace.eventtype.list", { module: "drive" }, ada)).body as EventType[]).map((event) => event.type),
    overHttp.filter((event) => event.module === "drive").map((event) => event.type));
});

test("an organization that turns a service off sees it leave every way in, each refusal saying who turns it on (AGT-08)", async (context) => {
  const { capability, mcp, call, person, app } = await accountsServer(context);
  const ada = await person("ada", "admin");
  const bob = await person("bob", "member");
  const assistant = await app("Bob's assistant", bob, "read write");
  const toolNames = async () => {
    const names: string[] = [];
    let cursor: string | undefined;
    do {
      const { result } = (await mcp("tools/list", cursor ? { cursor } : {}, assistant.headers)).body;
      names.push(...(result.tools as { name: string }[]).map((tool) => tool.name));
      cursor = result.nextCursor;
    } while (cursor);
    return names;
  };
  assert.ok((await toolNames()).includes("automation_flow_list"));
  await capability("workspace.module.turn", { module: "automation", on: false }, ada);
  await capability("workspace.module.turn", { module: "models", on: false }, ada);

  // Its tools leave MCP; a client that kept one is told why and who can change it, in its own terms.
  assert.ok(!(await toolNames()).some((name) => name.startsWith("automation_")));
  const old = (await mcp("tools/call", { name: "automation_flow_list", arguments: {} }, assistant.headers)).body.result as Result;
  assert.equal(old.isError, true);
  assert.equal(old.structuredContent?.code, "not_enabled");
  // Its routes, and so its commands, which call them, refuse with the reason and the hint.
  const refused = await capability("automation.flow.list", {}, bob);
  assert.equal(refused.status, 403);
  assert.equal(refused.body.code, "not_enabled");
  assert.match(refused.body.message, /turned automation off/);
  assert.equal(refused.body.hint, "Ask an administrator of the organization to turn the service on (`workspace.module.turn`).");
  assert.deepEqual(refused.body.detail, { state: "not_enabled", resource: { type: "workspace.capability", id: "automation.flow.list" } });
  // The developer page reads the same: the capabilities turned off with the reason, the events of the service off.
  const catalog = (await call("GET", "/workspace-api/capabilities", undefined, ada)).body as CatalogEntry[];
  assert.ok(catalog.filter((entry) => entry.module === "automation").every((entry) => entry.availability.state === "not_enabled"));
  const events = (await capability("workspace.eventtype.list", {}, ada)).body as EventType[];
  assert.ok(events.filter((event) => event.module === "models").length > 0);
  assert.ok(events.filter((event) => event.module === "models").every((event) => !event.on));
  assert.ok(events.filter((event) => event.module === "files").every((event) => event.on));

  await capability("workspace.module.turn", { module: "automation", on: true }, ada);
  assert.equal((await capability("automation.flow.list", {}, bob)).status, 200);
});
