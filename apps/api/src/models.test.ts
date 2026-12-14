import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { after, before, beforeEach, test, type TestContext } from "node:test";
import { removeTestDirectory } from "@open-workspace/database/testing/directory";
import { readConfig } from "@open-workspace/server-core/config";
import { compose } from "./server.ts";
import { accountsServer, type Headers } from "./testing.ts";

/*
 * The models module through the server's ways in (A1): Admin › Apps › AI models as capabilities over HTTP, and to MCP
 * clients where an organization opened administration; the fixture module that declares uses of models, loaded because
 * the server runs for the tests; and the stand-in provider of tests/support, started as a process of its own. No real
 * provider is called and no real key is used.
 */

const KEY = "stub-key-for-tests";
const stubPath = fileURLToPath(new URL("../../../tests/support/model-stub.mjs", import.meta.url));
let stub: { port: number; url: string; stop(): void };
before(async () => {
  const child = spawn(process.execPath, [stubPath], { stdio: ["ignore", "pipe", "inherit"] });
  const [line] = await new Promise<string[]>((resolve) => createInterface({ input: child.stdout! }).once("line", (text) => resolve([text])));
  const { port } = JSON.parse(line) as { port: number };
  stub = { port, url: `http://127.0.0.1:${port}/v1`, stop: () => child.kill() };
});
after(() => stub.stop());
beforeEach(() => fetch(`http://127.0.0.1:${stub.port}/stub/reset`, { method: "POST" }));
const script = (model: string, responses: object[]) =>
  fetch(`http://127.0.0.1:${stub.port}/stub/script`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ model, responses }) });

async function localServer(context: TestContext) {
  const data = mkdtempSync(join(tmpdir(), "workspace-models-"));
  const server = await compose(readConfig({
    WORKSPACE_DATA: data, WORKSPACE_TESTING: "1", WORKSPACE_WORKER_INTERVAL: "50", WORKSPACE_MODULES: "admin,models,modelsfixture",
  }));
  context.after(async () => { await server.close(); removeTestDirectory(data); });
  const seen: string[] = [];
  const call = async (method: "GET" | "POST", url: string, payload?: object, requestId?: string) => {
    const response = await server.app.inject({ method, url, payload, headers: requestId ? { "x-request-id": requestId } : {} });
    seen.push(response.body);
    return { status: response.statusCode, body: response.body ? response.json() : undefined };
  };
  const capability = (id: string, input: object = {}, requestId?: string) => call("POST", `/workspace-api/capabilities/${id}`, input, requestId);
  const mcp = async (method: string, params: object) => {
    const response = await server.app.inject({
      method: "POST", url: "/workspace-api/mcp?toolsets=all", payload: { jsonrpc: "2.0", id: 1, method, params }, headers: { host: "127.0.0.1:3010", accept: "application/json, text/event-stream" },
    });
    seen.push(response.body);
    return response.json().result as { tools: { name: string }[] };
  };
  return { data, call, capability, mcp, seen };
}

test("only explicitly self-hosted connections start private (AI-08)", async (context) => {
  const { capability } = await localServer(context);
  const presets = (await capability("models.preset.list")).body as { id: string; private?: boolean }[];
  assert.deepEqual(presets.filter(preset => preset.private).map(preset => preset.id), ["self-hosted"]);
  for (const [preset, expected] of [["self-hosted", true], ["openai-compatible", false]] as const) {
    const response = await capability("models.connection.create", { preset, address: stub.url });
    assert.equal(response.status, 200);
    assert.equal(response.body.private, expected);
  }
});

test("OpenRouter setup and refresh find voice endpoints and offer the chat features each model advertises", async (context) => {
  const { capability } = await localServer(context);
  const setup = await capability("models.setup.connect", { preset: "openrouter", address: stub.url, key: KEY });
  assert.equal(setup.status, 200);
  const connection = setup.body.connection.id;
  assert.equal(setup.body.connection.models, 5);
  const models = async () => (await capability("models.model.list", { connection })).body as { model: string; enabled: boolean; capabilities: string[]; contextLength?: number }[];
  assert.deepEqual(Object.fromEntries((await models()).map(({ model, capabilities }) => [model, capabilities])), {
    "gpt-4.1": ["chat", "tools", "structured-output", "images-in"],
    "deepseek/deepseek-v4.1-flash-1017": ["chat", "tools", "structured-output", "images-in", "reasoning"],
    "google/gemini-3.8-flash-tts": ["speech"], "google/chirp-3": ["transcription"],
    "elevenlabs/scribe-v2-realtime": ["transcription", "streaming-transcription"],
  });
  assert.equal((await models()).find(entry => entry.model === "elevenlabs/scribe-v2-realtime")!.enabled, false);
  assert.equal((await models()).find(entry => entry.model === "google/gemini-3.8-flash-tts")!.contextLength, undefined);
  assert.equal((await capability("models.model.update", { connection, model: "deepseek/deepseek-v4.1-flash-1017", capabilities: ["chat"] })).status, 200);
  const tested = (await capability("models.connection.test", { id: connection })).body;
  assert.deepEqual([tested.ok, tested.models], [true, 5]);
  assert.equal((await models()).find(entry => entry.model === "elevenlabs/scribe-v2-realtime")!.enabled, false);
  assert.deepEqual((await models()).find(entry => entry.model === "deepseek/deepseek-v4.1-flash-1017")!.capabilities, ["chat"]);
});

test("one connection is added and tested, five defaults are chosen and proposed, and a use works once its feature is turned on; the key is never shown again (AI-01)", async (context) => {
  const { data, call, capability, seen } = await localServer(context);
  const presets = (await capability("models.preset.list")).body as { id: string; key: string }[];
  assert.deepEqual(presets.map((preset) => preset.id), ["openai", "anthropic", "google", "deepl", "openrouter", "deepseek", "qwen", "openai-compatible", "self-hosted"]);
  // Before anything is connected, the fixture's feature says why it cannot run.
  const before = ((await call("GET", "/workspace-api/capabilities")).body as { id: string; availability: { state: string; reason?: string } }[]).find((entry) => entry.id === "modelsfixture.text.summarize")!;
  assert.deepEqual(before.availability, { state: "not_enabled", reason: "Test summaries is turned off for your organization. An administrator can turn it on in Admin › Apps › AI models and policies › Features." });

  assert.equal((await capability("models.connection.create", { preset: "openai", key: "" })).status, 400);
  assert.equal((await capability("models.connection.create", { preset: "openai-compatible" })).status, 400, "a server of one's own needs its address");
  const made = await capability("models.connection.create", { preset: "openai-compatible", name: "Stand-in", address: stub.url, key: KEY, region: "eu-west" });
  assert.equal(made.status, 200, JSON.stringify(made.body));
  const connection = made.body as { id: string; keySet: boolean; version: number; models: number };
  assert.deepEqual([connection.keySet, connection.models, "keyRef" in connection], [true, 0, false]);

  const tested = (await capability("models.connection.test", { id: connection.id })).body;
  assert.deepEqual([tested.ok, tested.models, tested.connection.health.ok], [true, 6, true]);
  const models = (await capability("models.model.list")).body as { model: string; capabilities: string[] }[];
  assert.deepEqual(Object.fromEntries(models.map((model) => [model.model, model.capabilities])), {
    "gpt-4.1": ["chat", "tools", "structured-output", "images-in"], "gpt-4.1-mini": ["chat", "tools", "structured-output", "images-in"],
    "gpt-image-1": ["image"], "text-embedding-3-small": ["embedding"], "tts-1": ["speech"], "whisper-1": ["transcription"],
  });
  // An administrator corrects the catalog: the mini model reads no images here, and the next test keeps that.
  await capability("models.model.update", { connection: connection.id, model: "gpt-4.1-mini", capabilities: ["chat", "tools", "structured-output"], price: { input: 0.4, output: 1.6 } });
  await capability("models.connection.test", { id: connection.id });
  assert.deepEqual(((await capability("models.model.list")).body as { model: string; capabilities: string[]; corrected: boolean }[]).find((model) => model.model === "gpt-4.1-mini"),
    { connection: connection.id, connectionName: "Stand-in", model: "gpt-4.1-mini", name: "gpt-4.1-mini", capabilities: ["chat", "tools", "structured-output"], corrected: true, price: { input: 0.4, output: 1.6 }, enabled: true, private: false });

  // Five defaults; a model that cannot serve a kind is refused for it.
  assert.equal((await capability("models.default.set", { kind: "vision", model: { connection: connection.id, model: "gpt-4.1-mini" } })).status, 400);
  for (const [kind, model] of [["chat", "gpt-4.1"], ["fast", "gpt-4.1-mini"], ["vision", "gpt-4.1"], ["embedding", "text-embedding-3-small"], ["transcription", "whisper-1"]]) {
    const set = await capability("models.default.set", { kind, model: { connection: connection.id, model } });
    assert.equal(set.status, 200, `${kind}: ${JSON.stringify(set.body)}`);
  }
  const listed = (await capability("models.use.list")).body as { defaults: { kind: string; model?: { model: string } }[]; uses: { id: string; availability: { state: string }; serving: { model: string }[]; version: number }[] };
  assert.deepEqual(listed.defaults.map((entry) => `${entry.kind} ${entry.model?.model ?? "-"}`), ["chat gpt-4.1", "fast gpt-4.1-mini", "vision gpt-4.1", "embedding text-embedding-3-small", "speech -", "transcription whisper-1", "translation -", "image -"]);
  // A default is a proposal (decision 0054): no use is served, and none takes a model, until its feature is turned on.
  assert.deepEqual(listed.uses.map((use) => `${use.id} ${use.availability.state} ${use.serving.map((ref) => ref.model).join(",")} ${use.version}`),
    // The models module's own use comes first: the fast model that tidies what was said, where an organization turns that on (V5).
    ["models.voiceTidy not_enabled  0", "modelsfixture.document not_enabled  0", "modelsfixture.index not_enabled  0", "modelsfixture.picture not_enabled  0", "modelsfixture.summary not_enabled  0", "modelsfixture.voice not_enabled  0"]);
  for (const feature of ["modelsfixture.summaries", "modelsfixture.indexing"]) assert.equal((await capability("models.feature.enable", { feature, expectedVersion: 0 })).status, 200);
  const served = (await capability("models.use.list")).body.uses as { id: string; availability: { state: string }; serving: { model: string }[]; version: number }[];
  assert.deepEqual(served.map((use) => `${use.id} ${use.availability.state} ${use.serving.map((ref) => ref.model).join(",")} ${use.version}`),
    ["models.voiceTidy not_enabled  0", "modelsfixture.document not_enabled  0", "modelsfixture.index ready text-embedding-3-small 1", "modelsfixture.picture not_enabled  0", "modelsfixture.summary ready gpt-4.1 1", "modelsfixture.voice not_enabled  0"]);

  // Neither use was assigned: both work through the model their kind's default proposed, confirmed.
  const summary = await capability("modelsfixture.text.summarize", { text: "The team agreed to ship on Friday." });
  assert.deepEqual(summary, { status: 200, body: { summary: "Answer from gpt-4.1: The team agreed to ship on Friday." } });
  assert.deepEqual((await capability("modelsfixture.text.embed", { texts: ["agenda"] })).body, { vectors: [[6, 3, 1]] });
  const usage = (await capability("models.usage.list")).body as { use: string; model: string; outcome: string; connectionName: string; actor: { id: string } }[];
  assert.deepEqual(usage.map((entry) => `${entry.use} ${entry.model} ${entry.outcome} ${entry.connectionName}`).sort(),
    ["modelsfixture.index text-embedding-3-small done Stand-in", "modelsfixture.summary gpt-4.1 done Stand-in"]);

  // Each change was announced and audited.
  const events = (await capability("admin.event.list", { limit: 50 })).body as { type: string }[];
  assert.ok(events.some((event) => event.type === "models.connection.changed") && events.some((event) => event.type === "models.use.changed"));
  const audited = ((await capability("admin.audit.list", {})).body as { capability: string }[]).map((record) => record.capability);
  assert.ok(audited.includes("models.connection.create") && audited.includes("models.default.set"));

  // A new key is sealed under the same reference; a wrong one is refused by the provider, and the test says so.
  const current = ((await capability("models.connection.list")).body as { version: number }[])[0];
  assert.equal((await capability("models.connection.update", { id: connection.id, expectedVersion: current.version, key: "not-the-key" })).status, 200);
  assert.equal((await capability("models.connection.update", { id: connection.id, expectedVersion: current.version, name: "Stale" })).status, 409);
  // The kept key is not sent to another address: moving the connection asks for the key again.
  const moved = await capability("models.connection.update", { id: connection.id, expectedVersion: current.version + 1, address: "http://elsewhere.example/v1" });
  assert.deepEqual([moved.status, moved.body.code], [400, "invalid_input"]);
  const refused = (await capability("models.connection.test", { id: connection.id })).body;
  assert.deepEqual([refused.ok, refused.message, refused.connection.health.ok], [false, "The provider refused the key (401).", false]);

  // The key was never shown again: not in any answer, and not in the database as written.
  for (const body of seen) assert.ok(!body.includes(KEY) && !body.includes("not-the-key"), "an answer carries the key");
  for (const file of readdirSync(data).filter((name) => name.startsWith("workspace.sqlite"))) {
    assert.ok(!readFileSync(join(data, file)).includes(KEY), `${file} holds the key in the clear`);
  }
});

test("the model of a use fails, then rate-limits: the fallback answers, Retry-After is honored, and usage records both (AI-02)", async (context) => {
  const { capability } = await localServer(context);
  const { id } = (await capability("models.connection.create", { preset: "openai-compatible", name: "Stand-in", address: stub.url, key: KEY })).body as { id: string };
  await capability("models.connection.test", { id });
  const assigned = await capability("models.use.update", { use: "modelsfixture.summary", expectedVersion: 0, model: { connection: id, model: "gpt-4.1" }, fallbacks: [{ connection: id, model: "gpt-4.1-mini" }] });
  assert.deepEqual([assigned.status, assigned.body.serving.map((ref: { model: string }) => ref.model)], [200, ["gpt-4.1", "gpt-4.1-mini"]]);
  // A fallback that cannot serve the use is refused.
  assert.equal((await capability("models.use.update", { use: "modelsfixture.summary", expectedVersion: 1, fallbacks: [{ connection: id, model: "whisper-1" }] })).status, 400);
  // Turned on, the feature confirms the model the use holds.
  assert.equal((await capability("models.feature.enable", { feature: "modelsfixture.summaries", expectedVersion: 0 })).status, 200);

  await script("gpt-4.1", [{ status: 500 }]);
  assert.equal((await capability("modelsfixture.text.summarize", { text: "Minutes" }, "failure")).body.summary, "Answer from gpt-4.1-mini: Minutes");
  await script("gpt-4.1", [{ status: 429, retryAfter: 1 }]);
  const started = Date.now();
  assert.equal((await capability("modelsfixture.text.summarize", { text: "Minutes" }, "short-limit")).body.summary, "Answer from gpt-4.1: Minutes");
  assert.ok(Date.now() - started >= 1000, "it waited for the second the provider asked for");
  await script("gpt-4.1", [{ status: 429, retryAfter: 600 }]);
  assert.equal((await capability("modelsfixture.text.summarize", { text: "Minutes" }, "long-limit")).body.summary, "Answer from gpt-4.1-mini: Minutes");
  const resting = ((await capability("models.model.list")).body as { model: string; restingUntil?: number }[]).find((model) => model.model === "gpt-4.1")!;
  assert.ok(resting.restingUntil! > Date.now() + 500_000);
  // Streamed, the answer arrives in pieces.
  assert.ok((await capability("modelsfixture.text.summarize", { text: "Minutes", stream: true }, "resting")).body.pieces > 1);

  const usage = (await capability("models.usage.list", { use: "modelsfixture.summary" })).body as {
    requestId: string; at: number; model: string; outcome: string; attempt: number; detail?: string;
  }[];
  assert.equal(usage.length, 8);
  const attempts = (requestId: string) => usage.filter((entry) => entry.requestId === requestId)
    .sort((left, right) => left.attempt - right.attempt || left.at - right.at)
    .map(({ model, outcome, attempt }) => [model, outcome, attempt]);
  assert.deepEqual(attempts("failure"), [["gpt-4.1", "failed", 0], ["gpt-4.1-mini", "done", 1]]);
  assert.deepEqual(attempts("short-limit"), [["gpt-4.1", "rate_limited", 0], ["gpt-4.1", "done", 0]]);
  assert.deepEqual(attempts("long-limit"), [["gpt-4.1", "rate_limited", 0], ["gpt-4.1-mini", "done", 1]]);
  assert.deepEqual(attempts("resting"), [["gpt-4.1", "rate_limited", 0], ["gpt-4.1-mini", "done", 1]]);
  assert.match(usage.find((entry) => entry.requestId === "short-limit" && entry.outcome === "rate_limited")?.detail ?? "", /asked to wait 1 s/);
  assert.equal(((await capability("models.usage.list", { outcome: "failed" })).body as unknown[]).length, 1);
});

test("a use turned off within a feature that is on: what is built on it is not offered, says why, and is refused; MCP does not list it (AI-03)", async (context) => {
  const { call, capability, mcp } = await localServer(context);
  const { id } = (await capability("models.connection.create", { preset: "openai-compatible", name: "Stand-in", address: stub.url, key: KEY })).body as { id: string };
  await capability("models.connection.test", { id });
  await capability("models.default.set", { kind: "chat", model: { connection: id, model: "gpt-4.1" } });
  await capability("models.default.set", { kind: "embedding", model: { connection: id, model: "text-embedding-3-small" } });
  await capability("models.setup.confirm", { features: ["modelsfixture.summaries", "modelsfixture.indexing"] });
  const tools = async () => ((await mcp("tools/list", {})).tools as { name: string }[]).map((tool) => tool.name);
  assert.ok((await tools()).includes("modelsfixture_text_summarize"));

  const off = await capability("models.use.update", { use: "modelsfixture.summary", expectedVersion: 1, enabled: false });
  assert.deepEqual([off.status, off.body.enabled, off.body.availability.state], [200, false, "not_enabled"]);
  const reason = "Test summaries is turned off for your organization. An administrator can turn it on in Admin › Apps › AI models and policies › Features.";
  const entry = ((await call("GET", "/workspace-api/capabilities")).body as { id: string; availability: object }[]).find((each) => each.id === "modelsfixture.text.summarize")!;
  assert.deepEqual(entry.availability, { state: "not_enabled", reason });
  const refused = await capability("modelsfixture.text.summarize", { text: "Minutes" });
  assert.deepEqual([refused.status, refused.body.code, refused.body.message], [403, "not_enabled", reason]);
  assert.ok(!(await tools()).includes("modelsfixture_text_summarize"));
  // The other use of the same module is not touched.
  assert.ok((await tools()).includes("modelsfixture_text_embed"));
  // A stale change is refused; turned on again, it is offered again.
  assert.equal((await capability("models.use.update", { use: "modelsfixture.summary", expectedVersion: 1, enabled: true })).status, 409);
  assert.equal((await capability("models.use.update", { use: "modelsfixture.summary", expectedVersion: 2, enabled: true })).status, 200);
  assert.ok((await tools()).includes("modelsfixture_text_summarize"));
});

test("the deployment's administrators connect providers; an organization's choose its uses, also from an app over MCP once opened; members do neither", async (context) => {
  const { capability, mcp, person, app } = await accountsServer(context, {
    WORKSPACE_TESTING: "1", WORKSPACE_WORKER: "embedded", WORKSPACE_WORKER_INTERVAL: "50", WORKSPACE_MODULES: "organization,admin,models,modelsfixture",
  });
  const ada = await person("ada", "admin");
  const bob = await person("bob", "member");
  // Ada administers her organization, not the deployment.
  const refusedConnection = await capability("models.connection.create", { preset: "openai-compatible", address: stub.url }, ada);
  assert.deepEqual([refusedConnection.status, refusedConnection.body.message], [403, "Only the deployment's administrators connect model providers and choose the deployment's models."]);
  assert.equal((await capability("models.use.list", {}, bob)).status, 403);
  assert.equal((await capability("models.connection.list", {}, ada)).status, 200);
  const turned = await capability("models.use.update", { use: "modelsfixture.summary", expectedVersion: 0, enabled: false }, ada);
  assert.equal(turned.status, 200, JSON.stringify(turned.body));

  // Over MCP, administration is not offered until the organization opens it; then Ada's app reads and changes uses.
  // Her app may administer for her, as she granted it.
  const adas = await app("Ada's assistant", ada, "read write administer");
  const names = async (headers: Headers) => {
    const found: string[] = [];
    let cursor: string | undefined;
    do {
      const { result } = (await mcp("tools/list", cursor ? { cursor } : {}, headers)).body;
      found.push(...(result.tools as { name: string }[]).map((tool) => tool.name));
      cursor = result.nextCursor;
    } while (cursor);
    return found;
  };
  assert.ok(!(await names(adas.headers)).includes("models_use_list"));
  assert.equal((await capability("admin.setting.change", { key: "workspace.mcpAdministration", value: true, expectedVersion: 0 }, ada)).status, 200);
  assert.ok((await names(adas.headers)).includes("models_use_update"));
  const listed = (await mcp("tools/call", { name: "models_use_list", arguments: {} }, adas.headers)).body.result;
  assert.ok(!listed.isError, listed.content[0].text);
  assert.equal(JSON.parse(listed.content[0].text).uses.find((use: { id: string }) => use.id === "modelsfixture.summary").enabled, false);
  const on = (await mcp("tools/call", { name: "models_use_update", arguments: { use: "modelsfixture.summary", expectedVersion: 1, enabled: true } }, adas.headers)).body.result;
  assert.ok(!on.isError, on.content[0].text);
  // An app never holds the deployment's administration: connecting a provider stays with the people who do.
  const viaApp = (await mcp("tools/call", { name: "models_connection_create", arguments: { preset: "openai-compatible", address: stub.url } }, adas.headers)).body.result;
  assert.equal(viaApp.isError, true);
});
