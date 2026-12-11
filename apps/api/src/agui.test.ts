import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { after, before, beforeEach, type TestContext } from "node:test";
import { EventSchema } from "@ag-ui/core/schemas";
import { removeTestDirectory } from "@open-workspace/database/testing/directory";
import { readConfig } from "@open-workspace/server-core/config";
import { copilotScenario } from "./copilot-testing.ts";
import { compose } from "./server.ts";

/*
 * The AG-UI adapter on the server (C1, COP-11): an AG-UI 1.0 client runs Copilot, follows its events, answers its
 * question by resuming, and continues its thread; every event it gets is valid by AG-UI's own schemas. With the adapter
 * left out or turned off, Copilot's own ways in, the business API and MCP work as before (SAT-05).
 */

const KEY = "stub-key-for-tests";
const root = fileURLToPath(new URL("../../../", import.meta.url));
let stub: { port: number; url: string; stop(): void };
before(async () => {
  const child = spawn(process.execPath, [join(root, "tests/support/model-stub.mjs")], { stdio: ["ignore", "pipe", "inherit"] });
  const [line] = await new Promise<string[]>((resolve) => createInterface({ input: child.stdout! }).once("line", (text) => resolve([text])));
  const { port } = JSON.parse(line) as { port: number };
  stub = { port, url: `http://127.0.0.1:${port}/v1`, stop: () => child.kill() };
});
after(() => stub.stop());
beforeEach(() => fetch(`http://127.0.0.1:${stub.port}/stub/reset`, { method: "POST" }));
const script = (responses: object[]) =>
  fetch(`http://127.0.0.1:${stub.port}/stub/script`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ model: "gpt-4.1", responses }) });

async function localServer(context: TestContext, database: Record<string, string>, modules: string) {
  const data = mkdtempSync(join(tmpdir(), "workspace-agui-"));
  const server = await compose(readConfig({ ...database, WORKSPACE_DATA: data, WORKSPACE_TESTING: "1", WORKSPACE_WORKER_INTERVAL: "50", WORKSPACE_MODULES: modules }));
  context.after(async () => { await server.close(); removeTestDirectory(data); });
  const inject = (method: "GET" | "POST", url: string, payload?: object) =>
    server.app.inject({ method, url, payload, headers: { host: "127.0.0.1:3010", accept: "application/json, text/event-stream" } });
  const capability = async (id: string, input: object = {}) => {
    const response = await inject("POST", `/workspace-api/capabilities/${id}`, input);
    return { status: response.statusCode, body: response.json() };
  };
  const made = await capability("models.connection.create", { preset: "openai-compatible", name: "Stand-in", address: stub.url, key: KEY });
  await capability("models.connection.test", { id: made.body.id });
  await capability("models.default.set", { kind: "chat", model: { connection: made.body.id, model: "gpt-4.1" } });
  // Copilot and the fixture's summaries turned on with this connection's model: a second server on the same PostgreSQL
  // database finds them on already, with the model of a connection whose key it cannot open.
  const { features } = (await capability("models.feature.list")).body as { features: { id: string; version: number; uses: { id: string }[] }[] };
  for (const feature of features.filter((entry) => ["copilot.assistant", "modelsfixture.summaries"].includes(entry.id))) {
    const uses = feature.uses.map((use) => ({ use: use.id, model: { connection: made.body.id, model: "gpt-4.1" } }));
    assert.equal((await capability("models.feature.enable", { feature: feature.id, expectedVersion: feature.version, uses })).status, 200);
  }
  /** An AG-UI client's request, and the events it got back. */
  const agui = async (input: object) => {
    const response = await inject("POST", "/workspace-api/ag-ui", input);
    const body: string = response.body;
    const events = body.split("\n").filter((line) => line.startsWith("data: ")).map((line) => JSON.parse(line.slice(6)) as { type: string } & Record<string, unknown>);
    return { status: response.statusCode, events, body };
  };
  return { server, inject, capability, agui };
}

const MODULES = "files,drive,office,admin,organization,authorization,models,modelsfixture,copilot";
const user = (content: string) => ({ id: randomUUID(), role: "user", content });

copilotScenario("an AG-UI client runs Copilot, answers its question by resuming, and continues the thread, with every event valid AG-UI 1.0", async (context, db) => {
  const { agui, capability } = await localServer(context, db, `${MODULES},agui`);
  const threadId = randomUUID();
  await script([
    { toolCalls: [{ name: "modelsfixture_text_summarize", arguments: { text: "Ship on Friday." } }] },
    { text: "Shipping Friday." },
    { text: "Summary: shipping Friday." },
  ]);
  const envelope = { schemaVersion: 1, contextId: randomUUID(), workspaceId: "default", moduleId: "admin", surfaceId: "#/admin", resources: [], capturedAt: Date.now(), providerId: "workspace.general" };
  const first = await agui({
    threadId, runId: "agui-1", messages: [user("Summarize: ship on Friday.")], tools: [], state: {},
    context: [{ description: "open-workspace.context", value: JSON.stringify(envelope) }],
  });
  assert.equal(first.status, 200, first.body);
  for (const event of first.events) assert.ok(EventSchema.safeParse(event).success, JSON.stringify(event));
  assert.deepEqual(first.events.map((event) => event.type), ["RUN_STARTED", "TOOL_CALL_START", "TOOL_CALL_ARGS", "TOOL_CALL_END", "RUN_FINISHED"]);
  assert.deepEqual([first.events[0].threadId, first.events[0].runId, first.events[1].toolCallName], [threadId, "agui-1", "modelsfixture_text_summarize"]);
  const outcome = first.events.at(-1)!.outcome as { type: string; interrupts: { id: string; reason: string }[] };
  assert.deepEqual([outcome.type, outcome.interrupts[0].reason], ["interrupt", "tool_approval"]);

  const resumed = await agui({ threadId, runId: "agui-2", messages: [], resume: [{ interruptId: outcome.interrupts[0].id, status: "resolved", payload: { allow: true } }] });
  assert.equal(resumed.status, 200, resumed.body);
  for (const event of resumed.events) assert.ok(EventSchema.safeParse(event).success, JSON.stringify(event));
  // The text streams in pieces: one content event per piece.
  assert.deepEqual(resumed.events.map((event) => event.type).filter((type, index, all) => type !== "TEXT_MESSAGE_CONTENT" || all[index - 1] !== type),
    ["RUN_STARTED", "TOOL_CALL_RESULT", "TEXT_MESSAGE_START", "TEXT_MESSAGE_CONTENT", "TEXT_MESSAGE_END", "RUN_FINISHED"]);
  assert.match(String(resumed.events[1].content), /"outcome":"done"/);
  assert.equal(resumed.events.filter((event) => event.type === "TEXT_MESSAGE_CONTENT").map((event) => event.delta).join(""), "Summary: shipping Friday.");

  // The thread is a Copilot conversation: the next prompt continues it, and the panel sees the same turns.
  await script([{ text: "You asked for a summary." }]);
  const next = await agui({ threadId, runId: "agui-3", messages: [user("What did I ask?")], tools: [] });
  assert.equal(next.events.at(-1)!.type, "RUN_FINISHED");
  const session = await capability("copilot.session.read", { id: threadId });
  assert.deepEqual(session.body.turns.map((turn: { prompt: string; state: string }) => [turn.prompt, turn.state]), [["Summarize: ship on Friday.", "done"], ["What did I ask?", "done"]]);

  // What is not AG-UI's input is refused, and so is an answer to a question nobody asked.
  assert.equal((await agui({ threadId, messages: [] })).status, 400);
  assert.equal((await agui({ threadId, runId: "agui-4", messages: [], resume: [{ interruptId: outcome.interrupts[0].id, status: "resolved", payload: { allow: true } }] })).status, 409);
});

copilotScenario("with the AG-UI adapter left out or turned off, Copilot's own stream, the business API and MCP are not dragged down by it (SAT-05)", async (context, db) => {
  for (const setup of ["left out", "turned off"] as const) {
    const { inject, capability, agui } = await localServer(context, db, setup === "left out" ? MODULES : `${MODULES},agui`);
    if (setup === "turned off") assert.equal((await capability("workspace.module.turn", { module: "agui", on: false })).status, 200);
    const refused = await agui({ threadId: randomUUID(), runId: "r", messages: [user("Hi")], tools: [] });
    assert.equal(refused.status, setup === "left out" ? 404 : 403, `${setup}: ${refused.body}`);

    await script([{ text: `Answered with AG-UI ${setup}.` }]);
    const started = await capability("copilot.run.start", { prompt: "Hello" });
    assert.equal(started.status, 200, JSON.stringify(started.body));
    // Copilot's own interaction adapter, the panel's stream, follows the run to its end.
    const stream = await inject("GET", `/workspace-api/copilot/runs/${started.body.id}/events?after=0`);
    assert.match(stream.body, /"type":"run\.finished","state":"done"|"state":"done"[^\n]*"type":"run\.finished"/);
    assert.equal((await capability("copilot.run.read", { id: started.body.id })).body.run.answer, `Answered with AG-UI ${setup}.`);
    // The business API and MCP serve as before.
    assert.equal((await capability("office.document.create", { kind: "doc", name: "Notes" })).status, 200);
    const names: string[] = [];
    let cursor: string | undefined;
    do {
      const page = (await inject("POST", "/workspace-api/mcp/copilot", { jsonrpc: "2.0", id: 1, method: "tools/list", params: cursor ? { cursor } : {} })).json() as { result: { tools: { name: string }[]; nextCursor?: string } };
      names.push(...page.result.tools.map((tool) => tool.name));
      cursor = page.result.nextCursor;
    } while (cursor);
    assert.ok(names.includes("copilot_run_start"));
  }
  // No business service imports the AG-UI SDK: only the adapter does.
  const sources = (directory: string): string[] => readdirSync(join(root, directory)).flatMap((name) => {
    if (name === "node_modules") return [];
    const path = directory + "/" + name;
    return statSync(join(root, path)).isDirectory() ? sources(path) : /\.(ts|tsx)$/.test(name) ? [path] : [];
  });
  const importers = ["modules", "platform", "protocols"].flatMap(sources).filter((path) => /from "@ag-ui\//.test(readFileSync(join(root, path), "utf8")));
  assert.deepEqual(importers.filter((path) => !path.startsWith("protocols/ag-ui/")), []);
});


copilotScenario("an enabled AG-UI adapter honors its organization's Copilot switch", async (context, db) => {
  const { capability, agui } = await localServer(context, db, `${MODULES},agui`);
  assert.equal((await capability("workspace.module.turn", { module: "copilot", on: false })).status, 200);
  const refused = await agui({ threadId: randomUUID(), runId: "r", messages: [user("Hello")], tools: [] });
  assert.equal(refused.status, 403, refused.body);
  assert.deepEqual(refused.events, []);
});
