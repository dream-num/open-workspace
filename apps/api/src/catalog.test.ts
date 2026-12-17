import assert from "node:assert/strict";
import { copilotScenario } from "./copilot-testing.ts";
import { toolName, type CatalogEntry, type Channel } from "@open-workspace/core/capability";
import { accountsServer, type Headers } from "./testing.ts";

/*
 * The catalog of an installation with every app (AGT-01, AGF-001, AGF-002, AGF-010): each capability is listed on
 * HTTP, MCP, the command line and flows, or names why it leaves one out, through HTTP and through MCP alike. That
 * `pnpm check` fails for one that does not is scripts/capabilities.test.mjs's.
 */

const channels: Channel[] = ["http", "mcp", "cli", "automation"];
type Tool = { name: string; annotations: Record<string, boolean>; _meta?: { "open-workspace/acts"?: CatalogEntry["acts"] } };
type Mcp = (method: string, params: object, headers: Headers) => Promise<{ body: { result: { tools: Tool[]; nextCursor?: string; isError?: boolean; content: { text: string }[] } } }>;

/** Every tool a client is offered, page by page, as a client lists them. */
async function toolsOf(mcp: Mcp, headers: Headers) {
  const found: Tool[] = [];
  let cursor: string | undefined;
  do {
    const { result } = (await mcp("tools/list", cursor ? { cursor } : {}, headers)).body;
    found.push(...result.tools);
    cursor = result.nextCursor;
  } while (cursor);
  return found;
}

/** Each channel a capability is listed on, or the reason it gives for leaving it out. */
const listing = (entry: CatalogEntry) => channels.map((channel) => entry.channels.includes(channel) ? `${channel}: served` : `${channel}: ${entry.leftOut?.[channel] ?? "NO REASON"}`);

copilotScenario("each app's capabilities are listed on HTTP, MCP, the command line and flows, or name why not (AGT-01)", async (context, db) => {
  const { call, capability, mcp, person, app } = await accountsServer(context, db);
  const ada = await person("ada", "admin");
  const adas = await app("Ada's assistant", ada, "read write administer");

  // Every app this server has is running, so its capabilities are all in the catalog.
  const modules = (await capability("workspace.module.list", {}, ada)).body as { id: string; state: string }[];
  assert.deepEqual(modules.filter((module) => module.state === "not_loaded"), []);
  const catalog = (await call("GET", "/workspace-api/capabilities", undefined, ada)).body as CatalogEntry[];
  assert.deepEqual([...new Set(catalog.map((entry) => entry.module))].sort(), ["admin", "approvals", "authorization", "automation", "calendar", "chat", "contacts", "copilot", "drive", "exchange", "forms", "identity", "knowledge", "localization", "mail", "media", "meet", "minutes", "models", "nextcloud", "notifications", "office", "organization", "outbound", "projects", "recording", "region", "rtc", "sites", "todos", "transcription", "translation", "workbench", "workspace"]);

  // Over HTTP: each capability says, for each channel, that it is served there or why it is not.
  for (const entry of catalog) {
    for (const line of listing(entry)) assert.ok(line.endsWith(": served") || /: [A-Z].{29,}$/.test(line), `${entry.id} ${line}`);
  }
  // A capability on HTTP has its route, described for programs; the command line is made from those routes.
  const paths = (await call("GET", "/workspace-api/openapi.json")).body.paths as Record<string, { post?: { description?: string } }>;
  for (const entry of catalog.filter((each) => each.channels.includes("http"))) {
    assert.equal(paths[`/workspace-api/capabilities/${entry.id}`]?.post?.description, entry.description, entry.id);
  }
  assert.deepEqual(catalog.filter((entry) => entry.channels.includes("cli") && !entry.channels.includes("http")), []);

  // Over MCP: an app is offered a tool for each capability served there that can run now, annotated from it.
  const theirs = (await call("GET", "/workspace-api/capabilities", undefined, adas.headers)).body as CatalogEntry[];
  const tools = await toolsOf(mcp, adas.headers);
  const expectedActs: Record<string, CatalogEntry["acts"]> = {
    "drive.file.read": [{ act: "read", resource: "drive.file", target: "id", reaches: ["outside"] }],
    "drive.file.update": [
      { act: "edit", resource: "drive.file", target: "id" },
      { act: "move", resource: "drive.file", target: "id", when: "folder" },
      { act: "share", resource: "drive.file", target: "id", reaches: ["people"], when: "folder" },
    ],
    "drive.folder.create": [
      { act: "create", resource: "drive.folder", target: "folder", undo: "drive.file.trash" },
      { act: "create", resource: "drive.drive", when: "project" },
    ],
  };
  for (const [id, acts] of Object.entries(expectedActs)) {
    assert.deepEqual(catalog.find(entry => entry.id === id)?.acts, acts, id);
    assert.deepEqual(tools.find(tool => tool.name === toolName(id))?._meta?.["open-workspace/acts"], acts, id);
  }
  assert.deepEqual(tools.map((tool) => tool.name), theirs.filter((entry) => entry.channels.includes("mcp") && entry.availability.state === "ready").map((entry) => toolName(entry.id)).sort());
  for (const tool of tools) {
    const entry = theirs.find((each) => toolName(each.id) === tool.name)!;
    assert.deepEqual(tool.annotations, {
      readOnlyHint: entry.effect === "none", destructiveHint: entry.effect === "destructive", idempotentHint: entry.idempotent, openWorldHint: entry.openWorld,
    }, tool.name);
  }
  // What is served on MCP and cannot run now says why in the catalog, and what is left out of MCP says why when called.
  for (const entry of theirs.filter((each) => each.channels.includes("mcp") && each.availability.state !== "ready")) assert.ok(entry.availability.reason, entry.id);
  for (const entry of theirs.filter((each) => !each.channels.includes("mcp"))) {
    const refused = (await mcp("tools/call", { name: toolName(entry.id), arguments: {} }, adas.headers)).body.result;
    assert.equal(refused.isError, true, entry.id);
    assert.equal(refused.content[0].text, `${toolName(entry.id)} is not offered to MCP clients here. ${entry.leftOut!.mcp}`);
  }
  assert.ok(theirs.some((entry) => entry.administrative && !entry.channels.includes("mcp")), "administration is left out of MCP until it is opened");

  // Once the organization opens administration to apps, it is listed on MCP and gives no reason for leaving it out.
  assert.equal((await capability("admin.setting.change", { key: "workspace.mcpAdministration", value: true, expectedVersion: 0 }, ada)).status, 200);
  const opened = (await call("GET", "/workspace-api/capabilities", undefined, adas.headers)).body as CatalogEntry[];
  for (const entry of opened.filter((each) => each.administrative)) {
    assert.ok(entry.channels.includes("mcp") && !entry.leftOut?.mcp, entry.id);
    for (const line of listing(entry)) assert.ok(!line.endsWith("NO REASON"), `${entry.id} ${line}`);
  }
  const names = (await toolsOf(mcp, adas.headers)).map((tool) => tool.name);
  assert.ok(opened.filter((entry) => entry.administrative && entry.availability.state === "ready").every((entry) => names.includes(toolName(entry.id))));
});
