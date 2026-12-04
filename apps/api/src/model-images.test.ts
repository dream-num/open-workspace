import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { after, before, beforeEach, type TestContext } from "node:test";
import { removeTestDirectory } from "@open-workspace/database/testing/directory";
import { readConfig } from "@open-workspace/server-core/config";
import { copilotScenario as onBothDatabases } from "./copilot-testing.ts";
import { compose } from "./server.ts";
import { turnOnWithDefaults } from "./testing.ts";

/*
 * Image generation as a kind of its own (BP19; GEN-010, GEN-AT-01), through the server's ways in: an administrator
 * chooses the image model of a use, a call over HTTP and over MCP answers one picture, and each is recorded as usage.
 * The models are the stand-in of tests/support: it answers the images API with a PNG of one colour and keeps the
 * description it was sent. No real provider is called. The scenario runs on SQLite and PostgreSQL.
 */

const KEY = "stub-key-for-tests";
const DRAW = "modelsfixture.picture.draw";
let stub: { port: number; url: string; stop(): void };
before(async () => {
  const child = spawn(process.execPath, [fileURLToPath(new URL("../../../tests/support/model-stub.mjs", import.meta.url))], { stdio: ["ignore", "pipe", "inherit"] });
  const [line] = await new Promise<string[]>((resolve) => createInterface({ input: child.stdout! }).once("line", (text) => resolve([text])));
  const { port } = JSON.parse(line) as { port: number };
  stub = { port, url: `http://127.0.0.1:${port}/v1`, stop: () => child.kill() };
});
after(() => stub.stop());
beforeEach(() => fetch(`http://127.0.0.1:${stub.port}/stub/reset`, { method: "POST" }));
interface Asked { path: string; model?: string; prompt?: string; size?: string; keyed: boolean }
const drawn = async () => ((await (await fetch(`http://127.0.0.1:${stub.port}/stub/requests`)).json()) as Asked[]).filter((request) => request.path === "/v1/images/generations");

async function localServer(context: TestContext, database: Record<string, string>) {
  const data = mkdtempSync(join(tmpdir(), "workspace-model-images-"));
  const server = await compose(readConfig({
    ...database, WORKSPACE_DATA: data, WORKSPACE_TESTING: "1", WORKSPACE_WORKER_INTERVAL: "50", WORKSPACE_MODULES: "admin,organization,authorization,models,modelsfixture",
  }));
  context.after(async () => { await server.close(); removeTestDirectory(data); });
  const call = async (method: "GET" | "POST", url: string, payload?: object) => {
    const response = await server.app.inject({ method, url, payload });
    return { status: response.statusCode, body: response.body.startsWith("{") || response.body.startsWith("[") ? response.json() : response.body };
  };
  const capability = (id: string, input: object = {}) => call("POST", `/workspace-api/capabilities/${id}`, input);
  const mcp = async (method: string, params: object) => (await server.app.inject({
    method: "POST", url: "/workspace-api/mcp?toolsets=all", payload: { jsonrpc: "2.0", id: 1, method, params }, headers: { host: "127.0.0.1:3010", accept: "application/json, text/event-stream" },
  })).json().result as { tools?: { name: string }[]; nextCursor?: string; content?: { text: string }[]; isError?: boolean };
  const tools = async () => {
    const names: string[] = [];
    let cursor: string | undefined;
    do {
      const page = await mcp("tools/list", cursor ? { cursor } : {});
      names.push(...page.tools!.map((tool) => tool.name));
      cursor = page.nextCursor;
    } while (cursor);
    return names;
  };
  const offered = async (id: string) => ((await call("GET", "/workspace-api/capabilities")).body as { id: string; availability: { state: string } }[]).find((entry) => entry.id === id)!.availability.state;
  return { capability, mcp, tools, offered };
}

onBothDatabases("GEN-AT-01: an administrator chooses an image model for a use, a call answers one picture over HTTP and MCP, and each picture is recorded as usage (GEN-010)", async (context, db) => {
  const { capability, mcp, tools, offered } = await localServer(context, db);
  const picture = { prompt: "A lighthouse at dawn, in flat colours." };

  // Off until an administrator turns the feature on: not offered, not listed for programs, refused with the reason.
  assert.equal(await offered(DRAW), "not_enabled");
  assert.ok(!(await tools()).includes("modelsfixture_picture_draw"));
  const refused = await capability(DRAW, picture);
  assert.equal(refused.status, 403, JSON.stringify(refused.body));
  assert.match(JSON.stringify(refused.body), /Test pictures is turned off for your organization/);

  const made = await capability("models.connection.create", { preset: "openai-compatible", name: "Stand-in", address: stub.url, key: KEY });
  assert.equal(made.status, 200, JSON.stringify(made.body));
  const connection = made.body.id as string;
  assert.equal((await capability("models.connection.test", { id: connection })).body.ok, true);
  // The catalog knows which of the connection's models draws.
  const listed = (await capability("models.model.list", { connection })).body as { model: string; capabilities: string[] }[];
  assert.deepEqual(listed.filter((entry) => entry.capabilities.includes("image")).map((entry) => entry.model), ["gpt-image-1"]);

  // A model that holds conversations is not one that draws: it is refused as the kind's default.
  const chat = await capability("models.default.set", { kind: "image", model: { connection, model: "gpt-4.1" } });
  assert.equal(chat.status, 400, JSON.stringify(chat.body));
  assert.match(JSON.stringify(chat.body), /gpt-4\.1 cannot serve image uses/);
  assert.equal((await capability("models.default.set", { kind: "image", model: { connection, model: "gpt-image-1" } })).status, 200);
  assert.equal(await offered(DRAW), "not_enabled", "a default turns nothing on (decision 0054)");
  assert.deepEqual(await turnOnWithDefaults(capability, ["modelsfixture.pictures"]), ["modelsfixture.pictures"]);
  assert.equal(await offered(DRAW), "ready");
  assert.ok((await tools()).includes("modelsfixture_picture_draw"));

  // Over HTTP a square, over MCP the shape of a slide: the same call, the same record.
  const square = await capability(DRAW, picture);
  assert.deepEqual([square.status, square.body], [200, { mediaType: "image/png", bytes: square.body.bytes, width: 16, height: 16 }]);
  assert.ok(square.body.bytes > 50);
  const wide = await mcp("tools/call", { name: "modelsfixture_picture_draw", arguments: { ...picture, shape: "landscape" } });
  assert.equal(wide.isError, undefined, JSON.stringify(wide));
  const answered = JSON.parse(wide.content![0].text) as { mediaType: string; width: number; height: number };
  assert.deepEqual([answered.mediaType, answered.width, answered.height], ["image/png", 24, 16]);
  assert.deepEqual((await drawn()).map((request) => [request.model, request.prompt, request.size, request.keyed]), [
    ["gpt-image-1", picture.prompt, "1024x1024", true], ["gpt-image-1", picture.prompt, "1536x1024", true],
  ]);

  const usage = (await capability("models.usage.list", { use: "modelsfixture.picture" })).body as { operation: string; model: string; outcome: string; connectionName: string; meter: string }[];
  assert.deepEqual(usage.map((entry) => [entry.operation, entry.model, entry.outcome, entry.connectionName, entry.meter]), [
    ["draw", "gpt-image-1", "done", "Stand-in", "service"], ["draw", "gpt-image-1", "done", "Stand-in", "service"],
  ]);
  assert.doesNotMatch(JSON.stringify(usage), /lighthouse/);

  // An empty description is refused before any provider is asked.
  const empty = await capability(DRAW, { prompt: "  " });
  assert.equal(empty.status, 400, JSON.stringify(empty.body));
  assert.equal((await drawn()).length, 2);

  // Turned off again, the use is refused and no longer offered to programs.
  const feature = ((await capability("models.feature.list", {})).body.features as { id: string; version: number }[]).find((entry) => entry.id === "modelsfixture.pictures")!;
  assert.equal((await capability("models.feature.disable", { feature: feature.id, expectedVersion: feature.version })).status, 200);
  assert.equal(await offered(DRAW), "not_enabled");
  assert.ok(!(await tools()).includes("modelsfixture_picture_draw"));
});
