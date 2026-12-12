import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { after, before, beforeEach, test, type TestContext } from "node:test";
import { openPostgres } from "@open-workspace/database/postgres/database";
import { openDatabase } from "@open-workspace/database/sqlite/database";
import { removeTestDirectory } from "@open-workspace/database/testing/directory";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { readConfig } from "@open-workspace/server-core/config";
import { compose } from "./server.ts";

/*
 * AI features an administrator turns on (A6; decision 0054; AI-01, AI-03, AI-10 of docs/design/models.md), through the
 * server's ways in: the capabilities over HTTP, and over MCP once the organization opened administration to programs.
 * The test fixture declares a feature the quick set-up proposes, one that runs by itself and one it does not propose.
 * The model is the stand-in of tests/support; no real provider is called and no real key is used. Every scenario runs
 * on SQLite and on PostgreSQL, since the features, the uses' models and the move that keeps what was used are kept there.
 */

const KEY = "stub-key-for-tests";
let stub: { port: number; url: string; stop(): void };
before(async () => {
  const child = spawn(process.execPath, [fileURLToPath(new URL("../../../tests/support/model-stub.mjs", import.meta.url))], { stdio: ["ignore", "pipe", "inherit"] });
  const [line] = await new Promise<string[]>((resolve) => createInterface({ input: child.stdout! }).once("line", (text) => resolve([text])));
  const { port } = JSON.parse(line) as { port: number };
  stub = { port, url: `http://127.0.0.1:${port}/v1`, stop: () => child.kill() };
});
after(() => stub.stop());
beforeEach(() => fetch(`http://127.0.0.1:${stub.port}/stub/reset`, { method: "POST" }));

interface Ref { connection: string; model: string }
interface Feature {
  id: string; module: string; name: string; sends: string[]; runs: string; proposed: boolean; enabled: boolean; version: number; new: boolean; withheld: boolean;
  changedBy?: string; availability: { state: string; reason?: string }; calls: number;
  uses: { id: string; enabled: boolean; model?: Ref; proposal?: Ref; version: number; availability: { state: string; reason?: string } }[];
}
type Kind = "sqlite" | "postgres";
type Server = Awaited<ReturnType<typeof serve>>;

function scenario(name: string, run: (context: TestContext, kind: Kind, database: Record<string, string>, data: string) => Promise<void>) {
  for (const kind of ["sqlite", "postgres"] as const) {
    test(`${kind}: ${name}`, async (context) => {
      const postgres = kind === "postgres" ? await startTestPostgres() : undefined;
      const data = mkdtempSync(join(tmpdir(), "workspace-features-"));
      try {
        const database: Record<string, string> = { WORKSPACE_DATABASE: kind, ...(postgres ? { WORKSPACE_DATABASE_URL: await postgres.database() } : {}) };
        await run(context, kind, database, data);
      } finally {
        // After the servers' own hooks, which close their pools: the database goes last.
        context.after(async () => { await postgres?.stop(); removeTestDirectory(data); });
      }
    });
  }
}

async function serve(context: TestContext, database: Record<string, string>, data: string, modules: string, extra: Record<string, string> = {}) {
  const server = await compose(readConfig({ ...database, ...extra, WORKSPACE_DATA: data, WORKSPACE_TESTING: "1", WORKSPACE_WORKER_INTERVAL: "50", WORKSPACE_MODULES: modules }));
  let closed = false;
  const close = async () => { if (!closed) { closed = true; await server.close(); } };
  context.after(close);
  const seen: string[] = [];
  const call = async (method: "GET" | "POST", url: string, payload?: object) => {
    const response = await server.app.inject({ method, url, payload });
    seen.push(response.body);
    return { status: response.statusCode, body: response.body ? response.json() : undefined };
  };
  const capability = (id: string, input: object = {}) => call("POST", `/workspace-api/capabilities/${id}`, input);
  const ok = async (id: string, input: object = {}) => {
    const answer = await capability(id, input);
    assert.equal(answer.status, 200, `${id}: ${JSON.stringify(answer.body)}`);
    return answer.body;
  };
  const mcp = async (method: string, params: object) => {
    const response = await server.app.inject({
      method: "POST", url: "/workspace-api/mcp?toolsets=all", payload: { jsonrpc: "2.0", id: 1, method, params }, headers: { host: "127.0.0.1:3010", accept: "application/json, text/event-stream" },
    });
    seen.push(response.body);
    return response.json().result as { tools?: { name: string }[]; nextCursor?: string; content?: { text: string }[]; isError?: boolean };
  };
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
  /** A tool's answer, which must not be an error. */
  const tool = async (name: string, input: object = {}) => {
    const answer = await mcp("tools/call", { name, arguments: input });
    assert.ok(!answer.isError, answer.content?.[0]?.text);
    return JSON.parse(answer.content![0].text);
  };
  const offered = async (id: string) => ((await call("GET", "/workspace-api/capabilities")).body as { id: string; availability: { state: string; reason?: string } }[]).find((entry) => entry.id === id)?.availability;
  const features = async () => (await ok("models.feature.list")).features as Feature[];
  const feature = async (id: string) => (await features()).find((entry) => entry.id === id)!;
  const openAdministration = async () => {
    const own = ((await ok("admin.setting.list", { scope: "organization" })) as { key: string; own?: { version: number } }[]).find((entry) => entry.key === "workspace.mcpAdministration");
    await ok("admin.setting.change", { key: "workspace.mcpAdministration", value: true, expectedVersion: own?.own?.version ?? 0 });
  };
  /** The stand-in as a connection with its models, tested as an administrator adds one. */
  const connect = async () => {
    const made = await ok("models.connection.create", { preset: "openai-compatible", name: "Stand-in", address: stub.url, key: KEY });
    assert.equal((await ok("models.connection.test", { id: made.id })).ok, true);
    return made.id as string;
  };
  return { call, capability, ok, mcp, tools, tool, offered, features, feature, openAdministration, connect, seen, close };
}

const on = (list: Feature[]) => list.filter((entry) => entry.enabled).map((entry) => entry.id);

scenario("AI-01: a connection and the defaults turn nothing on; the quick set-up turns on what it proposes, with the models shown, audited, and the key is never shown again", async (context, _kind, database, data) => {
  const server = await serve(context, database, data, "admin,models,modelsfixture");
  const { ok, capability, tools, tool, offered, features, feature, openAdministration, connect, seen } = server;
  const connection = await connect();
  for (const [kind, model] of [["chat", "gpt-4.1"], ["fast", "gpt-4.1-mini"], ["embedding", "text-embedding-3-small"], ["transcription", "whisper-1"]]) {
    await ok("models.default.set", { kind, model: { connection, model } });
  }

  // After the connection and the defaults, no feature is on and none is offered, to people or to programs.
  const listed = await features();
  assert.deepEqual(on(listed), []);
  // What each feature sends is what its uses declare they send, in the kinds of the policy on where data may go (A2).
  assert.deepEqual(listed.map((entry) => `${entry.id} ${entry.runs} ${entry.proposed} ${entry.sends.join("+")}`), [
    "models.tidying asked false typed",
    "modelsfixture.summaries asked true typed", "modelsfixture.dictation asked false recordings", "modelsfixture.documents asked false documents", "modelsfixture.pictures asked false typed", "modelsfixture.indexing itself false files",
  ]);
  const summaries = listed.find((entry) => entry.id === "modelsfixture.summaries")!;
  assert.deepEqual([summaries.new, summaries.uses[0].proposal, summaries.uses[0].model], [false, { connection, model: "gpt-4.1" }, undefined]);
  assert.deepEqual(await offered("modelsfixture.text.summarize"), {
    state: "not_enabled", reason: "Test summaries is turned off for your organization. An administrator can turn it on in Admin › Apps › AI models and policies › Features.",
  });
  const refused = await capability("modelsfixture.text.summarize", { text: "Minutes" });
  assert.deepEqual([refused.status, refused.body.code], [403, "not_enabled"]);
  await openAdministration();
  assert.ok(!(await tools()).includes("modelsfixture_text_summarize"));
  assert.ok((await tools()).includes("models_setup_confirm"));

  // The quick set-up, confirmed as proposed by a program over MCP: what its module proposes, never what runs by itself.
  const proposed = listed.filter((entry) => entry.proposed && !entry.enabled).map((entry) => entry.id);
  assert.deepEqual(proposed, ["modelsfixture.summaries"]);
  assert.deepEqual(await tool("models_setup_confirm", { features: proposed }), { enabled: ["modelsfixture.summaries"] });
  // Confirmed again, nothing changes: a feature on is left as it is.
  assert.deepEqual(await tool("models_setup_confirm", { features: proposed }), { enabled: [] });

  const after = await features();
  assert.deepEqual(on(after), ["modelsfixture.summaries"]);
  assert.deepEqual((await feature("modelsfixture.summaries")).uses.map((use) => [use.id, use.model?.model, use.availability.state]), [["modelsfixture.summary", "gpt-4.1", "ready"]]);
  // It works with the model shown, over HTTP and MCP; the one that runs by itself is still off, and so is the one not proposed.
  assert.deepEqual(await ok("modelsfixture.text.summarize", { text: "Ship on Friday." }), { summary: "Answer from gpt-4.1: Ship on Friday." });
  assert.deepEqual(await tool("modelsfixture_text_summarize", { text: "Ship on Friday." }), { summary: "Answer from gpt-4.1: Ship on Friday." });
  assert.equal((await offered("modelsfixture.text.embed"))?.state, "not_enabled");
  assert.ok(!(await tools()).includes("modelsfixture_text_embed"));
  assert.equal((await feature("modelsfixture.summaries")).calls, 2);

  // Recorded as from the list: the set-up's own record, and one record of turning the feature on; the event too.
  const audited = (await ok("admin.audit.list", { limit: 50 })) as { capability: string; operation?: { resource?: { id: string }; model?: string } }[];
  assert.ok(audited.some((record) => record.capability === "models.setup.confirm"));
  const enabled = audited.filter((record) => record.capability === "models.feature.enable");
  assert.deepEqual(enabled.map((record) => [record.operation?.resource?.id, record.operation?.model]), [["modelsfixture.summaries", "gpt-4.1"]]);
  const changed = ((await ok("admin.event.list", { type: "models.feature.changed", limit: 10 })) as { data: { feature: string; change: string; via: string } }[]).map((event) => event.data);
  assert.deepEqual(changed.map((event) => `${event.feature} ${event.change} ${event.via}`), ["modelsfixture.summaries enabled setup"]);

  // The key was never shown again: not in any answer, and not in the database as written.
  for (const body of seen) assert.ok(!body.includes(KEY), "an answer carries the key");
  for (const file of readdirSync(data).filter((name) => name.startsWith("workspace.sqlite"))) assert.ok(!readFileSync(join(data, file)).includes(KEY), `${file} holds the key`);
});

scenario("AI-03: a feature turned off is not offered and says why; turned on again with a model chosen; the deployment may withhold one", async (context, _kind, database, data) => {
  const server = await serve(context, database, data, "admin,models,modelsfixture", { WORKSPACE_MODELS_FEATURES_WITHHELD: "modelsfixture.indexing" });
  const { ok, capability, tools, tool, offered, feature, openAdministration, connect } = server;
  const connection = await connect();
  await ok("models.default.set", { kind: "chat", model: { connection, model: "gpt-4.1" } });
  // Turned on from the list over HTTP, against the version read: the default proposed, and confirmed.
  assert.equal((await capability("models.feature.enable", { feature: "modelsfixture.summaries", expectedVersion: 3 })).status, 409);
  const turned = await ok("models.feature.enable", { feature: "modelsfixture.summaries", expectedVersion: 0 }) as Feature;
  assert.deepEqual([turned.enabled, turned.version, turned.uses[0].model?.model, turned.availability.state], [true, 1, "gpt-4.1", "ready"]);
  await openAdministration();
  assert.ok((await tools()).includes("modelsfixture_text_summarize"));

  // Turned off by a program over MCP: not offered, refused with the reason, and its tool is gone.
  const off = await tool("models_feature_disable", { feature: "modelsfixture.summaries", expectedVersion: 1 });
  assert.deepEqual([off.enabled, off.version, off.availability.state], [false, 2, "not_enabled"]);
  const reason = "Test summaries is turned off for your organization. An administrator can turn it on in Admin › Apps › AI models and policies › Features.";
  assert.deepEqual(await offered("modelsfixture.text.summarize"), { state: "not_enabled", reason });
  const refused = await capability("modelsfixture.text.summarize", { text: "Minutes" });
  assert.deepEqual([refused.status, refused.body.code, refused.body.message], [403, "not_enabled", reason]);
  assert.ok(!(await tools()).includes("modelsfixture_text_summarize"));
  const calledOff = await server.mcp("tools/call", { name: "modelsfixture_text_summarize", arguments: { text: "Minutes" } });
  assert.equal(calledOff.isError, true);
  // The model it held is kept, and proposed when it is turned on again.
  assert.deepEqual((await feature("modelsfixture.summaries")).uses[0].proposal, { connection, model: "gpt-4.1" });

  // Turned on again with another model, chosen; a model that cannot serve the use is refused.
  const wrong = await capability("models.feature.enable", { feature: "modelsfixture.summaries", expectedVersion: 2, uses: [{ use: "modelsfixture.summary", model: { connection, model: "whisper-1" } }] });
  assert.deepEqual([wrong.status, wrong.body.code], [400, "invalid_input"]);
  const again = await tool("models_feature_enable", { feature: "modelsfixture.summaries", expectedVersion: 2, uses: [{ use: "modelsfixture.summary", model: { connection, model: "gpt-4.1-mini" } }] });
  assert.deepEqual([again.enabled, again.uses[0].model.model], [true, "gpt-4.1-mini"]);
  assert.deepEqual(await ok("modelsfixture.text.summarize", { text: "Minutes" }), { summary: "Answer from gpt-4.1-mini: Minutes" });

  // A feature with no model proposed cannot be turned on: nothing would serve it.
  const dictation = await capability("models.feature.enable", { feature: "modelsfixture.dictation", expectedVersion: 0 });
  assert.deepEqual([dictation.status, dictation.body.code], [400, "invalid_input"]);
  assert.match(dictation.body.message, /needs a model for Test voice input/);
  // One the deployment withholds is not turned on by any organization, and says so; neither does the quick set-up.
  const indexing = await feature("modelsfixture.indexing");
  assert.equal(indexing.withheld, true);
  await ok("models.default.set", { kind: "embedding", model: { connection, model: "text-embedding-3-small" } });
  const held = await capability("models.feature.enable", { feature: "modelsfixture.indexing", expectedVersion: 0 });
  assert.deepEqual([held.status, held.body.code], [403, "forbidden"]);
  const heldSetUp = await capability("models.setup.confirm", { features: ["modelsfixture.indexing", "models.tidying"] });
  assert.deepEqual([heldSetUp.status, (await feature("models.tidying")).enabled], [403, false], "all or nothing");
  assert.equal((await capability("models.feature.enable", { feature: "nobody.declared", expectedVersion: 0 })).status, 404);
});

scenario("AI-10: an upgraded deployment keeps on what it used, with those models; a module installed later brings a feature that is off and told once; a default changed changes no feature that is on", async (context, kind, database, data) => {
  const modules = "admin,models,copilot,translation";
  // The deployment as A1 left it: a connection, a default for chat, Copilot through that default, translation of
  // messages assigned a model of its own, Copilot's voice input assigned and turned off.
  const old = await serve(context, database, data, modules);
  const connection = await old.connect();
  await old.ok("models.default.set", { kind: "chat", model: { connection, model: "gpt-4.1" } });
  await old.ok("models.use.update", { use: "translation.message", expectedVersion: 0, model: { connection, model: "gpt-4.1-mini" } });
  await old.ok("models.use.update", { use: "copilot.voice", expectedVersion: 0, model: { connection, model: "whisper-1" }, enabled: false });
  await old.close();
  // Before the step that brings features, there were none: its tables and its record go, as on the release before it.
  const undo = `DROP TABLE models_features; DROP TABLE models_feature_arrivals; DROP TABLE models_feature_moves; DELETE FROM schema_migrations WHERE id = 178;`;
  if (kind === "postgres") {
    const before = await openPostgres(database.WORKSPACE_DATABASE_URL, []);
    try { await before.pool.query(undo); } finally { await before.close(); }
  } else {
    const before = openDatabase(data, []);
    try { before.exec(undo); } finally { before.close(); }
  }

  // The upgrade: Copilot and translation in Chat are on with the models they used, and nothing else started.
  const upgraded = await serve(context, database, data, modules);
  const listed = await upgraded.features();
  // The Workspace Agent's work on its own (WA2) would resolve through the chat default as Copilot does, but it runs by
  // itself and never ran before: the upgrade does not start it.
  assert.deepEqual(on(listed), ["copilot.assistant", "translation.chat"]);
  const copilot = listed.find((entry) => entry.id === "copilot.assistant")!;
  assert.deepEqual([copilot.changedBy, copilot.new, copilot.uses.map((use) => [use.id, use.model?.model, use.availability.state])], ["upgrade", false, [["copilot.chat", "gpt-4.1", "ready"]]]);
  assert.deepEqual(listed.find((entry) => entry.id === "translation.chat")!.uses.map((use) => [use.id, use.model?.model]), [["translation.message", "gpt-4.1-mini"]]);
  // Voice input in Copilot was turned off, and document translation had no model: both stay off, as before, and so do
  // the agent's work on its own and call hosting.
  assert.deepEqual(listed.filter((entry) => !entry.enabled).map((entry) => entry.id), ["copilot.answersAloud", "copilot.dictation", "copilot.images", "copilot.agentWork", "copilot.callHosting", "translation.documents", "models.tidying"]);
  assert.equal(listed.find((entry) => entry.id === "copilot.dictation")!.uses[0].enabled, false);
  assert.ok(listed.every((entry) => !entry.new), "what the deployment had when features came is not news");
  await upgraded.close();

  // A module with AI features is installed: they are off, and the administrators are told, once.
  const later = await serve(context, database, data, `${modules},modelsfixture`);
  await later.openAdministration();
  const arrived = await later.tool("models_feature_list");
  assert.deepEqual((arrived.features as Feature[]).filter((entry) => entry.new).map((entry) => `${entry.id} ${entry.enabled}`),
    ["modelsfixture.summaries false", "modelsfixture.dictation false", "modelsfixture.documents false", "modelsfixture.pictures false", "modelsfixture.indexing false"]);
  assert.deepEqual(on(arrived.features), ["copilot.assistant", "translation.chat"]);
  assert.equal((await later.offered("modelsfixture.text.summarize"))?.state, "not_enabled");
  assert.deepEqual(await later.tool("models_feature_acknowledge"), { acknowledged: ["modelsfixture.summaries", "modelsfixture.dictation", "modelsfixture.documents", "modelsfixture.pictures", "modelsfixture.indexing"] });
  assert.ok((await later.features()).every((entry) => !entry.new));
  assert.deepEqual(await later.ok("models.feature.acknowledge"), { acknowledged: [] });

  // A default changed is a new proposal, and no feature that is on changes its model.
  await later.ok("models.default.set", { kind: "chat", model: { connection, model: "gpt-4.1-mini" } });
  const after = await later.feature("copilot.assistant");
  assert.deepEqual([after.uses[0].model?.model, after.uses[0].proposal?.model], ["gpt-4.1", "gpt-4.1"]);
  assert.deepEqual((await later.feature("modelsfixture.summaries")).uses[0].proposal, { connection, model: "gpt-4.1-mini" });
  const serving = ((await later.ok("models.use.list")).uses as { id: string; feature: string; serving: Ref[] }[]).find((use) => use.id === "copilot.chat")!;
  assert.deepEqual([serving.feature, serving.serving.map((ref) => ref.model)], ["copilot.assistant", ["gpt-4.1"]]);
});
