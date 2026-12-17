import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { after, before, beforeEach, test } from "node:test";
import { OPUS_SILENCE } from "@open-workspace/core/call-voice-service";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import { readOggOpus, writeOggOpus } from "@open-workspace/core/ogg-opus";
import { memoryConfig } from "@open-workspace/server-core/config/memory";
import { sealedSecrets } from "@open-workspace/server-core/config/secrets";
import type { ModelUseDeclaration } from "@open-workspace/server-core/models";
import { createTasks } from "@open-workspace/server-core/tasks";
import { memoryTasks } from "@open-workspace/server-core/tasks/memory";
import { acceptWebSocket } from "@open-workspace/server-core/websocket";
import { createCalls, type CallsOptions, type DeclaredUse } from "./calls.ts";
import { entryOf } from "./catalog.ts";
import { providerFor } from "./providers/index.ts";
import { synthesisEngineFor } from "./engines/speak.ts";
import { memoryModels } from "./memory.ts";
import type { ModelConnection } from "./repository.ts";

/*
 * A call (calls.ts) against the stand-in provider of tests/support, started as a process of its own: the use resolved
 * to the model confirmed for it (never its kind's default, decision 0054), the connection's queue, fallbacks, Retry-After and usage (AI-02).
 */

const stubPath = fileURLToPath(new URL("../../../tests/support/model-stub.mjs", import.meta.url));
let stub: { port: number; url: string; stop(): void };
before(async () => {
  const child = spawn(process.execPath, [stubPath], { stdio: ["ignore", "pipe", "inherit"] });
  const [line] = await new Promise<string[]>((resolve) => createInterface({ input: child.stdout! }).once("line", (text) => resolve([text])));
  const { port } = JSON.parse(line) as { port: number };
  stub = { port, url: `http://127.0.0.1:${port}/v1`, stop: () => child.kill() };
});
after(() => stub.stop());
const control = async (path: string, body?: object) =>
  (await fetch(`http://127.0.0.1:${stub.port}/stub/${path}`, body ? { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) } : {})).json();
const asked = async (model: string) => (await control("requests") as { model?: string; at: number; keyed: boolean }[]).filter((entry) => entry.model === model);
beforeEach(() => control("reset", {}));

const context: ExecutionContext = { workspace: "default", role: "owner", actor: { id: "ada", name: "Ada", kind: "person" }, scopes: ["read", "write"], channel: "page", requestId: "r1" };
const declared = (declaration: ModelUseDeclaration): [string, DeclaredUse] => [declaration.id, { declaration, module: declaration.id.split(".")[0] }];
const uses = new Map([
  declared({ id: "minutes.summary", kind: "chat", label: "Summaries", description: "Summarizes a meeting." }),
  declared({ id: "knowledge.embedding", kind: "embedding", label: "Search", description: "Turns passages into vectors.", priority: "batch" }),
  declared({ id: "translation.document", kind: "translation", label: "Document translation", description: "Translates content." }),
  declared({ id: "transcription.speech", kind: "transcription", label: "Recording", description: "Transcribes a recorded meeting.", priority: "batch" }),
  declared({ id: "copilot.voice", kind: "transcription", label: "Voice", description: "Turns speech into text." }),
  declared({ id: "meet.liveInterpretation", kind: "speech", needs: ["live-interpretation"], label: "Interpret", description: "Translates a spoken turn." }),
  declared({ id: "meet.agentLive", kind: "speech", needs: ["live-voice"], label: "Live", description: "Answers a spoken question." }),
  declared({ id: "copilot.speech", kind: "speech", label: "Read aloud", description: "Reads an answer aloud." }),
  declared({ id: "office.illustration", kind: "image", label: "Illustrations", description: "Draws a picture for a slide." }),
]);

async function setUp(waitMs = { interactive: 4_000, batch: 4_000 }, now?: () => number, options: Partial<Pick<CallsOptions, "repository" | "speechFor" | "synthesisFor" | "reading" | "streamWaitMs" | "uses" | "policy" | "budgetLimits" | "providerFor" | "liveMaxSeconds" | "onMediaGenerated">> = {}) {
  const repository = options.repository ?? memoryModels();
  const secrets = sealedSecrets(memoryConfig(), randomBytes(32));
  const tasks = createTasks({ repository: memoryTasks() });
  const calls = createCalls({ repository, secrets, tasks, uses, runsQueues: true, waitMs, pollMs: 50, now, ...options });
  const connection: ModelConnection = {
    id: "c1", name: "Stand-in", preset: "openai-compatible", address: stub.url, keyRef: await secrets.write("stub-key-for-tests"), private: false,
    limits: { concurrency: 2, timeoutMs: 10_000 }, enabled: true, version: 1, createdAt: 1, changedAt: 1, changedBy: "ada",
  };
  await repository.putConnection(connection);
  for (const model of ["gpt-4.1", "gpt-4.1-mini"]) {
    await repository.putModel({ connection: "c1", model, name: model, capabilities: ["chat", "tools", "structured-output", "images-in"], corrected: false, enabled: true, price: { input: 2, output: 8 } });
  }
  await repository.putModel({ connection: "c1", model: "text-embedding-3-small", name: "Embeddings", capabilities: ["embedding"], corrected: false, enabled: true });
  calls.queue(connection);
  tasks.start(20);
  after(() => tasks.stop());
  const primary = { connection: "c1", model: "gpt-4.1" }, fallback = { connection: "c1", model: "gpt-4.1-mini" };
  await repository.putUse({ workspace: "default", use: "minutes.summary", enabled: true, model: primary, fallbacks: [fallback], version: 1, changedAt: 1, changedBy: "ada" });
  return { repository, calls, service: calls.service };
}
const ask = (text = "What did we decide?") => ({ use: "minutes.summary", messages: [{ role: "user" as const, content: text }] });

test("a checked fallback can answer an invalid structured reply; only exhausted invalid replies are final", async () => {
  const { service } = await setUp();
  const request = { ...ask(), output: { type: "object", required: ["id"], properties: { id: { type: "string", enum: ["source"] } } } };
  const primary = "gpt-4.1", fallback = "gpt-4.1-mini";
  const configure = (model: string, response: object) => control("script", { model, responses: [response] });
  const invalid = { text: '{"id":"unrelated"}' };
  await configure(primary, invalid);
  await configure(fallback, { text: '{"id":"source"}' });
  assert.deepEqual((await service.generate(request, context)).output, { id: "source" });
  await configure(primary, invalid);
  await configure(fallback, { text: "malformed JSON" });
  await assert.rejects(service.generate(request, context), { code: "invalid_input" });
  await configure(primary, { status: 503 });
  await configure(fallback, invalid);
  await assert.rejects(service.generate(request, context), { code: "unavailable" });
  assert.equal((await asked(primary)).length, 3);
  assert.equal((await asked(fallback)).length, 3);
});

test("a provider that hit its output limit did not deliver a complete structured answer", async () => {
  const { service } = await setUp();
  const request = { ...ask(), output: { type: "object", required: ["source"], properties: { source: { type: "string" } } } };
  await control("script", { model: "gpt-4.1", responses: [{ text: "{}" }] });
  await control("script", { model: "gpt-4.1-mini", responses: [{ text: "{}", finish: "length" }] });
  await assert.rejects(service.generate(request, context), { code: "unavailable" });
  assert.equal((await asked("gpt-4.1")).length, 1);
  assert.equal((await asked("gpt-4.1-mini")).length, 1);
});

test("a route change while authorizing a prompt stops dispatch to the old route", async () => {
  const { service, repository } = await setUp();
  const connection = (await repository.connection("c1"))!;
  const authorize = async () => {
    await repository.putConnection({ ...connection, limits: { ...connection.limits, route: "direct" } });
  };
  await assert.rejects(service.generate({ ...ask(), authorize }, context), /connection changed before dispatch/);
  assert.equal((await asked("gpt-4.1")).length, 0);
});

test("a failed provider deadline read inside the slot releases the waiting caller", { timeout: 3000 }, async t => {
  const { service, repository } = await setUp();
  const before = (await asked("gpt-4.1")).length;
  const check = t.mock.method(repository, "resting");
  check.mock.mockImplementationOnce(async () => undefined, 0);
  check.mock.mockImplementationOnce(async () => { throw new Error("The model deadline store is unavailable."); }, 1);
  await assert.rejects(service.generate(ask(), context), /deadline store is unavailable/);
  assert.equal((await asked("gpt-4.1")).length, before);
});

test("a use is answered by its model through the connection's queue, with the sealed key, and its usage is recorded", async () => {
  const { service, repository } = await setUp();
  const answer = await service.generate(ask(), context);
  assert.equal(answer.text, "Answer from gpt-4.1: What did we decide?");
  assert.equal(answer.finish, "stop");
  assert.ok(answer.usage.inputTokens && answer.usage.outputTokens);
  assert.deepEqual((await asked("gpt-4.1")).map((entry) => entry.keyed), [true]);
  const [record] = await repository.usage("default", { limit: 10 });
  assert.deepEqual([record.use, record.module, record.model, record.outcome, record.attempt, record.actor.id, record.requestId], ["minutes.summary", "minutes", "gpt-4.1", "done", 0, "ada", "r1"]);
  assert.equal(record.costMicros, Math.round(record.inputTokens! * 2 + record.outputTokens! * 8));
});

test("each call is metered as whose cost it is: an inside agent's line by its feature, the organization's agent, by the inside agent its actor names, or a workspace service (AGP-073)", async () => {
  const lines = new Map(uses);
  lines.set("copilot.chat", { declaration: { id: "copilot.chat", kind: "chat", label: "Copilot", description: "Answers a person." }, module: "copilot", meter: "conversation" });
  lines.set("copilot.autonomous", { declaration: { id: "copilot.autonomous", kind: "chat", label: "On its own", description: "Acts for a person.", priority: "batch" }, module: "copilot", meter: "onItsOwn" });
  const { service, repository } = await setUp(undefined, undefined, { uses: lines });
  const model = { connection: "c1", model: "gpt-4.1" };
  for (const use of ["copilot.chat", "copilot.autonomous"]) await repository.putUse({ workspace: "default", use, enabled: true, model, fallbacks: [], version: 1, changedAt: 1, changedBy: "ada" });
  const agent = { ...context.actor, agent: { id: "agent-ada", name: "Mochi" } };
  await service.generate({ use: "copilot.chat", messages: [{ role: "user", content: "Hello" }] }, { ...context, requestId: "talk" });
  await service.generate({ use: "copilot.autonomous", messages: [{ role: "user", content: "Look" }] }, { ...context, actor: { ...agent, agent: { ...agent.agent, onItsOwn: true } }, requestId: "own" });
  await service.generate({ use: "copilot.autonomous", messages: [{ role: "user", content: "Report" }] }, { ...context, actor: { id: "svc", name: "Reports", kind: "service" }, requestId: "organization" });
  // An app's call is the API test's (apps/api/src/model-meters.test.ts): its queued task is checked against a real grant.
  await service.generate(ask(), { ...context, requestId: "service" });
  // A workspace service a tool calls inside an agent's work is that work's: the module running the agent names it on the actor.
  await service.generate(ask(), { ...context, actor: { ...context.actor, agent: { id: "agent-ada", name: "Mochi", onItsOwn: true } }, requestId: "tool-own" });
  await service.generate(ask(), { ...context, actor: agent, requestId: "tool-talk" });
  const usage = await repository.usage("default", { limit: 10 });
  const byRequest = Object.fromEntries(usage.map((entry) => [entry.requestId, [entry.meter, entry.app]]));
  assert.deepEqual(byRequest, {
    talk: ["conversation", undefined], own: ["onItsOwn", undefined], organization: ["organizationAgent", undefined], service: ["service", undefined],
    "tool-own": ["onItsOwn", undefined], "tool-talk": ["conversation", undefined],
  });
  const spent = await repository.spentByMeter("default", 0);
  assert.equal(Object.values(spent).reduce((sum, micros) => sum + micros, 0), await repository.spent("default", 0), "every line counts against the organization's budget");
});

test("concurrent agent calls cannot spend the same allowance; a settled call frees the unused estimate", async () => {
  let enter!: () => void, release!: () => void;
  const entered = new Promise<void>(resolve => { enter = resolve; });
  const finish = new Promise<void>(resolve => { release = resolve; });
  let called = 0;
  const options: Pick<CallsOptions, "providerFor" | "budgetLimits"> = {
    budgetLimits: async () => ({ line: 1_500 }),
    providerFor: () => ({
      async listModels() { return []; }, async embed() { return { embeddings: [] }; },
      async generate(_model, request) {
        assert.equal(request.maxOutputTokens, 64);
        called++;
        enter();
        await finish;
        return { text: "Ready", toolCalls: [], finish: "stop", usage: { inputTokens: 10, outputTokens: 5 } };
      },
    }),
  };
  const { service, repository } = await setUp(undefined, undefined, options);
  const second = await setUp(undefined, undefined, { ...options, repository });
  const actor = { ...context.actor, agent: { id: "secretary", name: "My secretary", onItsOwn: true as const } };
  const input = { ...ask("Check"), maxOutputTokens: 64 };
  const first = service.generate(input, { ...context, actor });
  try {
    await entered;
    await assert.rejects(second.service.generate(input, { ...context, actor, requestId: "second" }), (e: WorkspaceError) => {
      assert.deepEqual(e.toBody().detail, { state: "budget", providerContacted: false });
      return e.code === "rate_limited";
    });
    assert.equal(called, 1);
  } finally { release(); await first; }
  assert.equal(await repository.spent("default", 0, actor.id, "onItsOwn"), 60);
  await service.generate(input, { ...context, actor, requestId: "third" });
  assert.equal(called, 2);
});

test("a priced fallback fits an agent line when the first model is unpriced or too expensive", async () => {
  const { service, repository } = await setUp(undefined, undefined, { budgetLimits: async () => ({ line: 2000 }) });
  const [primary, fallback] = await repository.models("c1");
  const actor = { ...context.actor, agent: { id: "secretary", name: "My secretary" } };
  const input = { ...ask("Hi"), maxOutputTokens: 64 };
  for (const price of [undefined, { input: 100, output: 100 }]) {
    await repository.putModel({ ...primary, price });
    const answer = await service.generate(input, { ...context, actor });
    assert.match(answer.text, /gpt-4\.1-mini/);
  }
  assert.equal((await asked(primary.model)).length, 0);
  assert.equal((await asked(fallback.model)).length, 2);
});

test("a provider that generates invalid structured output is charged; an explicit rejection releases the estimate", async () => {
  const { service, repository } = await setUp(undefined, undefined, { budgetLimits: async () => ({ line: 5000 }) });
  await repository.putUse({ workspace: "default", use: "minutes.summary", enabled: true, model: { connection: "c1", model: "gpt-4.1" },
    fallbacks: [], changedAt: 1, changedBy: "ada", version: 2 });
  const actor = { ...context.actor, agent: { id: "secretary", name: "My secretary" } };
  const input = { ...ask(), output: { type: "object", required: ["answer"], properties: { answer: { type: "string" } } }, maxOutputTokens: 64 };
  await control("script", { model: "gpt-4.1", responses: [{ text: "not valid JSON" }, { status: 403 }, { status: 500 }] });
  for (const requestId of ["invalid", "refused", "unknown"]) await assert.rejects(service.generate(input, { ...context, actor, requestId }));
  const entries = Object.fromEntries((await repository.usage("default", { limit: 10 })).map(entry => [entry.requestId, entry]));
  assert.ok(entries.invalid.inputTokens! > 0 && entries.invalid.outputTokens! > 0);
  assert.equal(entries.invalid.costMicros, entries.invalid.inputTokens! * 2 + entries.invalid.outputTokens! * 8);
  assert.equal(entries.refused.costMicros ?? 0, 0);
  assert.ok(entries.unknown.costMicros! >= 64 * 8);
});

test("an attempted primary still counts when the fallback cannot reserve its cost", async () => {
  const { service } = await setUp(undefined, undefined, { budgetLimits: async () => ({ line: 1500 }) });
  await control("script", { model: "gpt-4.1", responses: [{ status: 500 }] });
  await assert.rejects(service.generate({ ...ask("Check"), maxOutputTokens: 64 }, context), (e: WorkspaceError) => {
    assert.deepEqual(e.toBody().detail, { state: "budget", providerContacted: true });
    return e.code === "rate_limited";
  });
  assert.equal((await asked("gpt-4.1")).length, 1);
  assert.equal((await asked("gpt-4.1-mini")).length, 0);
});

test("the model of a use fails, then rate-limits: the fallback answers, Retry-After is honored, and usage records both (AI-02)", async () => {
  let frozenAt: number | undefined;
  const { service, repository, calls } = await setUp(undefined, () => frozenAt ?? Date.now());
  const generate = (requestId: string) => service.generate(ask(), { ...context, requestId });
  // It fails: the fallback answers.
  await control("script", { model: "gpt-4.1", responses: [{ status: 500 }] });
  assert.equal((await generate("failure")).text, "Answer from gpt-4.1-mini: What did we decide?");
  // It rate-limits for a second, within what the use waits: the same model is asked again once that second is over.
  await control("script", { model: "gpt-4.1", responses: [{ status: 429, retryAfter: 1 }] });
  assert.equal((await generate("short-limit")).text, "Answer from gpt-4.1: What did we decide?");
  const [limited, again] = (await asked("gpt-4.1")).slice(-2);
  assert.ok(again.at - limited.at >= 1000, `asked again ${again.at - limited.at} ms after the 429`);
  // It rate-limits for two minutes, past what the use waits: the fallback answers at once, and the model is left alone.
  await control("script", { model: "gpt-4.1", responses: [{ status: 429, retryAfter: 120 }] });
  assert.equal((await generate("long-limit")).text, "Answer from gpt-4.1-mini: What did we decide?");
  assert.ok(calls.resting((await repository.models("c1")).find(entry => entry.model === "gpt-4.1")!)! > Date.now() + 100_000);
  const before = (await asked("gpt-4.1")).length;
  // This last request skips the resting primary and starts its fallback in the same millisecond.
  frozenAt = Date.now();
  assert.equal((await generate("resting")).text, "Answer from gpt-4.1-mini: What did we decide?");
  assert.equal((await asked("gpt-4.1")).length, before, "a model left alone is not asked");

  const usage = await repository.usage("default", { limit: 20 });
  assert.equal(usage.length, 8);
  assert.deepEqual(usage.filter((entry) => entry.requestId === "resting").map((entry) => entry.at), [frozenAt, frozenAt]);
  // The usage list breaks timestamp ties by record ID. The attempt number gives the candidate's place in this request.
  const attempts = (requestId: string) => usage.filter((entry) => entry.requestId === requestId)
    .sort((left, right) => left.attempt - right.attempt || left.at - right.at)
    .map(({ model, outcome, attempt }) => [model, outcome, attempt]);
  assert.deepEqual(attempts("failure"), [["gpt-4.1", "failed", 0], ["gpt-4.1-mini", "done", 1]]);
  assert.deepEqual(attempts("short-limit"), [["gpt-4.1", "rate_limited", 0], ["gpt-4.1", "done", 0]]);
  assert.deepEqual(attempts("long-limit"), [["gpt-4.1", "rate_limited", 0], ["gpt-4.1-mini", "done", 1]]);
  assert.deepEqual(attempts("resting"), [["gpt-4.1", "rate_limited", 0], ["gpt-4.1-mini", "done", 1]]);
  const failed = (await repository.usage("default", { limit: 20, outcome: "failed" }))[0];
  assert.match(failed.detail ?? "", /500/);
});

test("when every model of a use fails, the call says so, and each attempt is recorded", async () => {
  const { service, repository } = await setUp();
  await control("script", { model: "gpt-4.1", responses: [{ status: 500 }] });
  await control("script", { model: "gpt-4.1-mini", responses: [{ status: 503 }] });
  await assert.rejects(service.generate(ask(), context), (error: WorkspaceError) => error.code === "unavailable" && /None of the models of Summaries/.test(error.message));
  assert.deepEqual((await repository.usage("default", { limit: 10 })).map((entry) => entry.outcome), ["failed", "failed"]);
});

test("an answer streams, a schema gets JSON that fits it, and tools come back as calls", async () => {
  const { service } = await setUp();
  const pieces: string[] = [];
  const streamed = await service.generate({ ...ask("Stream it"), onText: (delta) => pieces.push(delta) }, context);
  assert.ok(pieces.length > 1);
  assert.equal(pieces.join(""), streamed.text);
  assert.equal(streamed.text, "Answer from gpt-4.1: Stream it");
  const structured = await service.generate({ ...ask(), output: { type: "object", required: ["title", "decisions"], properties: { title: { type: "string" }, decisions: { type: "array", items: { type: "string" } } } } }, context);
  assert.deepEqual(structured.output, { title: "stub", decisions: [] });
  const tooled = await service.generate({ ...ask(), tools: [{ name: "find_file", description: "Finds a file by name.", input: { type: "object", required: ["name"], properties: { name: { type: "string" } } } }] }, context);
  assert.deepEqual([tooled.finish, tooled.toolCalls.map((call) => [call.name, call.input])], ["tool-calls", [["find_file", { name: "stub" }]]]);
});

test("a use takes the model confirmed for it and never its kind's default; one turned off, without a model, or not built yet is unavailable with the reason", async () => {
  const { service, repository } = await setUp();
  const unconfigured = { state: "not_configured", reason: "No model that can serve Search is chosen for it. An administrator chooses one in Admin › Apps › AI models and policies › Features." };
  assert.deepEqual(await service.available("knowledge.embedding", context), unconfigured);
  // A default is what Admin proposes when a feature is turned on, not a reason for a use to work (decision 0054).
  await repository.putDefault({ kind: "embedding", model: { connection: "c1", model: "text-embedding-3-small" }, changedAt: 1, changedBy: "ada" });
  assert.deepEqual(await service.available("knowledge.embedding", context), unconfigured);
  await repository.putUse({ workspace: "default", use: "knowledge.embedding", enabled: true, model: { connection: "c1", model: "text-embedding-3-small" }, fallbacks: [], version: 1, changedAt: 1, changedBy: "ada" });
  assert.deepEqual(await service.available("knowledge.embedding", context), { state: "ready" });
  const vectors = await service.embed({ use: "knowledge.embedding", values: ["agenda", "minutes"] }, context);
  assert.deepEqual(vectors.embeddings, [[6, 3, 1], [7, 3, 1]]);
  let checks = 0;
  const paged = await service.embed({
    use: "knowledge.embedding", values: ["a".repeat(12000), "b".repeat(11000)], includeSource: true,
    authorize: async () => { checks++; },
  }, context);
  assert.deepEqual(paged.embeddings.map(row => row[0]), [12000, 11000]);
  assert.equal(paged.source?.model, "text-embedding-3-small");
  assert.equal(checks, 2);

  await repository.putUse({ workspace: "default", use: "minutes.summary", enabled: false, fallbacks: [], version: 2, changedAt: 2, changedBy: "ada" });
  const off = await service.available("minutes.summary", context);
  assert.deepEqual(off, { state: "not_enabled", reason: "Summaries is turned off for your organization. An administrator can turn it on in Admin › Apps › AI models and policies › Features." });
  await assert.rejects(service.generate(ask(), context), (error: WorkspaceError) => error.code === "not_enabled");
  // Another organization's choice is its own.
  assert.equal((await service.available("minutes.summary", { ...context, workspace: "other" })).state, "not_configured");
  // Speech recognition is a use like the others since voice input (V1): without a model it says so.
  assert.equal((await service.available("copilot.voice", context)).state, "not_configured");
  assert.equal((await service.available("nobody.declared", context)).state, "unsupported");
  await assert.rejects(service.transcribe({ use: "copilot.voice", audio: { bytes: new Uint8Array(64), mediaType: "audio/L16;rate=16000" } }, context), (error: WorkspaceError) => error.code === "not_configured");
  // A recording kept as a resource is read by the package that keeps recordings.
  await assert.rejects(service.transcribe({ use: "copilot.voice", audio: { workspace: "default", type: "drive.file", id: "f1" } }, context), (error: WorkspaceError) => error.code === "unsupported");
});

test("a queued embedding rechecks the source and actual private connection before sending data", async () => {
  const id = "knowledge.embedding", model = "text-embedding-3-small";
  const { service, repository } = await setUp(undefined, undefined, {
    uses: new Map([declared({ ...uses.get(id)!.declaration, privateConnectionSetting: "knowledge.privateEmbeddings" })]),
    policy: { async refuses({ connection }) { return connection.private ? undefined : "Not private."; }, async spent() { return undefined; } },
  });
  const connection = (await repository.connection("c1"))!;
  await repository.putConnection({ ...connection, private: true });
  await repository.putUse({ workspace: "default", use: id, enabled: true, model: { connection: connection.id, model }, fallbacks: [], version: 1, changedAt: 1, changedBy: "ada" });
  const input = { use: id, values: ["Synthetic private passage"], includeSource: true as const };
  await assert.rejects(service.embed({ ...input, authorize: async () => { throw new WorkspaceError("forbidden", "The source was withdrawn."); } }, context),
    (error: WorkspaceError) => error.code === "unavailable");
  assert.equal((await asked(model)).length, 0);
  let reclassify!: () => void;
  let queued!: () => void;
  const entered = new Promise<void>(resolve => { queued = resolve; });
  const held = new Promise<void>(resolve => { reclassify = resolve; });
  const pending = service.embed({ ...input, authorize: async () => { queued(); await held; } }, context);
  await entered;
  await repository.putConnection({ ...connection, private: false });
  reclassify();
  await assert.rejects(pending, (error: WorkspaceError) => error.code === "unavailable");
  assert.equal((await asked(model)).length, 0);
  assert.equal((await repository.usage("default", { outcome: "cancelled", limit: 5 })).length, 2);
  await repository.putConnection({ ...connection, private: true });
  assert.deepEqual((await service.embed(input, context)).source, { model, connection: connection.id });
  assert.equal((await asked(model)).length, 1);
});

test("a call that waits its turn longer than its use may goes on to the next model, and says so in usage", async () => {
  const { service, repository, calls } = await setUp({ interactive: 300, batch: 300 });
  // A second connection to the stand-in that starts one call a minute.
  const slow: ModelConnection = { ...(await repository.connection("c1"))!, id: "c2", name: "Slow", limits: { concurrency: 1, requestsPerMinute: 1, timeoutMs: 10_000 } };
  await repository.putConnection(slow);
  await repository.putModel({ connection: "c2", model: "gpt-4.1", name: "gpt-4.1", capabilities: ["chat"], corrected: false, enabled: true });
  calls.queue(slow);
  await repository.putUse({ workspace: "default", use: "minutes.summary", enabled: true, model: { connection: "c2", model: "gpt-4.1" }, fallbacks: [{ connection: "c1", model: "gpt-4.1-mini" }], version: 2, changedAt: 2, changedBy: "ada" });
  assert.equal((await service.generate(ask(), context)).text, "Answer from gpt-4.1: What did we decide?");
  // The minute's call is used: the next waits its 300 ms, gives up its place and goes on to the fallback.
  assert.equal((await service.generate(ask(), context)).text, "Answer from gpt-4.1-mini: What did we decide?");
  assert.deepEqual((await repository.usage("default", { limit: 10 })).reverse().map((entry) => `${entry.connection} ${entry.model} ${entry.outcome}`),
    ["c2 gpt-4.1 done", "c2 gpt-4.1 waited", "c1 gpt-4.1-mini done"]);
});

test("a buffered speech session holds the connection slot, settles without a text reader, and releases it on input failure", async () => {
  let requests = 0;
  const { service, calls, repository } = await setUp(undefined, undefined, {
    streamWaitMs: 100,
    speechFor: () => ({
      streams: () => false,
      transcribe: async () => { requests++; return { text: "Can you hear me?" }; },
      stream: () => { throw new Error("Expected the whole-recording engine."); },
    }),
  });
  const connection = (await repository.connection("c1"))!;
  connection.limits.concurrency = 1;
  await repository.putConnection(connection);
  calls.queue(connection);
  await repository.putModel({ connection: connection.id, model: "whisper", name: "Whisper", capabilities: ["transcription"], corrected: false, enabled: true });
  await repository.putUse({ workspace: "default", use: "copilot.voice", enabled: true, model: { connection: connection.id, model: "whisper" }, fallbacks: [], version: 1, changedBy: "ada", changedAt: 1 });
  const input = { use: "copilot.voice", format: { mediaType: "audio/L16", sampleRate: 16000 }, signal: new AbortController().signal };
  let finish!: () => void;
  const gate = new Promise<void>(resolve => { finish = resolve; });
  const one = await service.streamTranscribe({ ...input, audio: (async function* () { yield Buffer.alloc(32000); await gate; })() }, context);
  await assert.rejects(service.streamTranscribe({ ...input, audio: (async function* () {})() }, context), /busy/);
  assert.equal(requests, 0);
  finish();
  assert.deepEqual(await one.done, { text: "Can you hear me?", seconds: 1, language: undefined });
  const received = [];
  for await (const piece of one.text) received.push([piece.final, piece.text]);
  assert.deepEqual(received, [[true, "Can you hear me?"]]);
  assert.equal(requests, 1);
  const sourceFailure = await service.streamTranscribe({ ...input, audio: (async function* () { throw new Error("Microphone disconnected."); })() }, context);
  await assert.rejects(sourceFailure.done, /Microphone disconnected/);
  const next = await service.streamTranscribe({ ...input, audio: (async function* () { yield Buffer.alloc(32000); })() }, context);
  assert.equal((await next.done).seconds, 1);
  assert.equal(requests, 2);
});

test("a speech request requires a transcription use, and unsupported raw channel counts never reach a provider or usage", async () => {
  let calls = 0;
  const { service, repository } = await setUp(undefined, undefined, { speechFor: () => { calls++; throw new Error("Unexpected speech provider"); } });
  const audio = Buffer.alloc(64000);
  const signal = new AbortController().signal;
  await assert.rejects(service.transcribe({ use: "minutes.summary", audio: { bytes: audio, mediaType: "audio/L16;rate=16000" } }, context), /not a transcription use/);
  await assert.rejects(service.streamTranscribe({ use: "minutes.summary", format: { mediaType: "audio/L16" }, audio: (async function* () { yield audio; })(), signal }, context), /not a transcription use/);
  await assert.rejects(service.transcribe({ use: "copilot.voice", audio: { bytes: audio, mediaType: "audio/L16;rate=16000;channels=2" } }, context), /complete 16-bit PCM/);
  assert.equal(calls, 0);
  assert.deepEqual(await repository.usage("default", { limit: 10 }), []);
});

test("translation validates its use and languages, runs the organization's language model then DeepL through the queue, and keeps private terms out of usage", async () => {
  const { service, repository } = await setUp();
  const use = "translation.document";
  const base = { workspace: "default", use, enabled: true, fallbacks: [], version: 1, changedBy: "ada", changedAt: 1 };
  const model = { connection: "c1", model: "gpt-4.1" };
  await repository.putUse({ ...base, model });
  const input = { use, to: "en-gb", from: "fr", terms: [{ source: "Rocket", target: "Fusée" }], texts: ["  Launch Rocket & <test>  ", "Watch Rockets", "  "] };
  await assert.rejects(service.translate({ ...input, use: "minutes.summary" }, context), { code: "invalid_input" });
  await assert.rejects(service.translate({ ...input, to: "not a tag" }, context), { code: "invalid_input" });
  await assert.rejects(service.translate(input, { ...context, workspace: "other" }), { code: "not_configured" });
  assert.deepEqual(await asked("gpt-4.1"), []);
  let validated = 0;
  await assert.rejects(service.translate({ ...input, authorize: async () => {
    validated++;
    throw new WorkspaceError("forbidden", "The permission was revoked while waiting.");
  } }, context), { code: "forbidden" });
  assert.equal(validated, 1);
  assert.deepEqual(await asked("gpt-4.1"), []);
  assert.deepEqual(await repository.usage("default", { use, limit: 10 }), []);
  assert.deepEqual(await service.translate(input, context), ["  en-GB: Launch Fusée & <test>  ", "en-GB: Watch Rockets", "  "]);
  const primary = (await repository.connection("c1"))!;
  await repository.putConnection({ ...primary, id: "c2", preset: "deepl", address: stub.url.replace("/v1", "/v2") });
  const second = { connection: "c2", model: "deepl-translation" };
  await repository.putModel({ ...second, name: "DeepL", enabled: true, capabilities: ["translation"], corrected: false });
  await repository.putUse({ ...base, model: second });
  assert.deepEqual(await service.translate(input, context), ["  EN-GB: Launch Fusée & <test>  ", "EN-GB: Watch Rockets", "  "]);
  assert.deepEqual((await asked("deepl-translation")).map(x => x.keyed), [true]);
  await repository.putUse({ ...base, model, fallbacks: [second] });
  await control("script", { model: model.model, responses: [{ status: 429, retryAfter: 90 }] });
  assert.match((await service.translate(input, context))[0], /EN-GB: Launch Fusée/);
  const usage = await repository.usage("default", { use, limit: 10 });
  assert.deepEqual(usage.map(x => x.outcome).sort(), ["done", "done", "done", "rate_limited"]);
  assert.ok(usage.every(x => x.operation === "translate"));
  assert.ok(!JSON.stringify(usage).match(/Rocket|Fusée|Launch|stub-key/));
  await repository.putUse({ ...base, model, enabled: false });
  await assert.rejects(service.translate(input, context), { code: "not_enabled" });
});

/** Long enough for a turn on the queue when the machine runs many tests at once: these two are not about waiting. */
const patient = { interactive: 20_000, batch: 20_000 };

test("a text is read aloud through a use of the kind speech: what a voice reads at once goes to the model with the organization's voice, and usage keeps the attempt and no word (V5-06)", async () => {
  const { service, repository } = await setUp(patient, undefined, { reading: async () => ({ voice: "verse", maxCharacters: 60 }) });
  // No speech model yet: the use says so, and nothing is called.
  assert.equal((await service.available("copilot.speech", context)).state, "not_configured");
  await assert.rejects(service.speak({ use: "copilot.speech", text: "Hello." }, context), (error: WorkspaceError) => error.code === "not_configured");
  await repository.putModel({ connection: "c1", model: "tts-1", name: "Speech", capabilities: ["speech"], corrected: false, enabled: true });
  await repository.putUse({ workspace: "default", use: "copilot.speech", enabled: true, model: { connection: "c1", model: "tts-1" }, fallbacks: [], version: 1, changedBy: "ada", changedAt: 1 });
  assert.equal((await service.available("copilot.speech", context)).state, "ready");

  const text = "The costs add up to 1300. Rent is the largest of them. Food comes second, far behind it, at 300.";
  const spoken = await service.speak({ use: "copilot.speech", text }, context);
  // The stand-in answers with a WAV file; the audio is whatever the provider made, with its type.
  assert.deepEqual([spoken.mediaType, spoken.characters, spoken.complete, Buffer.from(spoken.bytes.subarray(0, 4)).toString("latin1")], ["audio/wav", 54, false, "RIFF"]);
  const whole = await service.speak({ use: "copilot.speech", text: "  Done.  ", voice: "ash" }, context);
  assert.deepEqual([whole.characters, whole.complete], [5, true]);
  const sent = (await control("requests") as { path: string; model?: string; input?: string; voice?: string; keyed: boolean; messages: unknown[] }[]).filter((entry) => entry.path === "/v1/audio/speech");
  assert.deepEqual(sent.map((entry) => [entry.model, entry.input, entry.voice, entry.keyed, entry.messages]), [
    ["tts-1", "The costs add up to 1300. Rent is the largest of them.", "verse", true, []],
    ["tts-1", "Done.", "ash", true, []],
  ]);
  const usage = await repository.usage("default", { limit: 10 });
  assert.deepEqual(usage.map((record) => [record.use, record.module, record.operation, record.model, record.outcome, record.audioSeconds]).reverse(), [
    ["copilot.speech", "copilot", "speak", "tts-1", "done", undefined], ["copilot.speech", "copilot", "speak", "tts-1", "done", undefined],
  ]);
  assert.doesNotMatch(JSON.stringify(usage), /costs|Rent|Done/);
  // Reading aloud is not held to the budget of seconds heard.
  assert.equal(await repository.audioSeconds("default", 0), 0);

  await assert.rejects(service.speak({ use: "minutes.summary", text: "Hello." }, context), /not a use that reads text aloud/);
  await assert.rejects(service.speak({ use: "nobody.declared", text: "Hello." }, context), (error: WorkspaceError) => error.code === "not_found");
  await assert.rejects(service.speak({ use: "copilot.speech", text: "   " }, context), /nothing to read aloud/);
});

test("OpenRouter Gemini reads with a playable WAV and its own default voice, honoring an explicit voice", async () => {
  const { service, repository } = await setUp(patient);
  const connection = (await repository.connection("c1"))!;
  await repository.putConnection({ ...connection, preset: "openrouter" });
  const model = { connection: connection.id, model: "google/gemini-3.8-flash-tts" };
  await repository.putModel({ ...model, name: "Gemini speech", capabilities: ["speech"], corrected: false, enabled: true });
  const use = "copilot.speech";
  await repository.putUse({ workspace: "default", use, model, enabled: true, fallbacks: [], version: 1, changedBy: "ada", changedAt: 1 });

  const audio = await service.speak({ use, text: "Hello." }, context);
  assert.deepEqual([audio.mediaType, Buffer.from(audio.bytes.subarray(0, 4)).toString()], ["audio/wav", "RIFF"]);
  await service.speak({ use, text: "Hello.", voice: "Kore" }, context);
  const requests = await control("requests") as { path: string; format?: string; voice?: string }[];
  assert.deepEqual(requests.filter(row => row.path === "/v1/audio/speech").map(row => [row.format, row.voice]),
    [["wav", "Zephyr"], ["wav", "Kore"]]);
});

test("a speech model that fails is not answered for: the next model of the use reads, and a provider that answers without audio has failed (V5-06)", async () => {
  let asked = 0;
  const { service, repository } = await setUp(patient, undefined, {
    synthesisFor: () => ({ speak: async ({ model }) => { asked += 1; return { bytes: model === "tts-1" ? new Uint8Array() : new Uint8Array([1, 2, 3]), mediaType: "audio/mpeg" }; } }),
  });
  for (const model of ["tts-1", "tts-1-hd"]) await repository.putModel({ connection: "c1", model, name: model, capabilities: ["speech"], corrected: false, enabled: true });
  await repository.putUse({ workspace: "default", use: "copilot.speech", enabled: true, model: { connection: "c1", model: "tts-1" }, fallbacks: [{ connection: "c1", model: "tts-1-hd" }], version: 1, changedAt: 1, changedBy: "ada" });
  const spoken = await service.speak({ use: "copilot.speech", text: "Hello there." }, context);
  assert.deepEqual([[...spoken.bytes], spoken.mediaType, spoken.characters, spoken.complete, asked], [[1, 2, 3], "audio/mpeg", 12, true, 2]);
  // By which of the use's models each attempt was, since two attempts may be recorded within one millisecond.
  assert.deepEqual((await repository.usage("default", { limit: 10 })).sort((left, right) => left.attempt - right.attempt).map((record) => [record.attempt, record.model, record.outcome]),
    [[0, "tts-1", "failed"], [1, "tts-1-hd", "done"]]);
});


test("a changed source stops a queued text prompt before either provider receives it", async () => {
  const { service } = await setUp();
  const before = [await asked("gpt-4.1"), await asked("gpt-4.1-mini")];
  await assert.rejects(service.generate({ use: "minutes.summary", messages: [{ role: "user", content: "A private opening." }],
    authorize: async () => { throw new WorkspaceError("forbidden", "The shared source changed."); } }, context), { code: "forbidden" });
  assert.deepEqual([await asked("gpt-4.1"), await asked("gpt-4.1-mini")], before);
});

test("a recording job sends its Opus file to the selected speech queue and retains measured usage and provider anchors", async () => {
  const { service, calls, repository } = await setUp();
  const model = "whisper-1", use = "transcription.speech";
  await repository.putModel({ connection: "c1", model, name: "Recording speech", capabilities: ["transcription"], corrected: false, enabled: true });
  await repository.putUse({ workspace: "default", use, model: { connection: "c1", model }, enabled: true, fallbacks: [], version: 1, changedBy: "ada", changedAt: 1 });
  // 120 ms of mono silence encoded with the same Ogg/Opus muxer used by the recorder.
  const bytes = Buffer.from("T2dnUwACAAAAAAAAAADoUpjmAAAAADbUWz8BE09wdXNIZWFkAQE4AYC7AAAAAABPZ2dTAAAAAAAAAAAAAOhSmOYBAAAArdm46gE9T3B1c1RhZ3MMAAAATGF2ZjYxLjcuMTAwAQAAAB0AAABlbmNvZGVyPUxhdmM2MS4xOS4xMDEgbGlib3B1c09nZ1MABLgXAAAAAAAA6FKY5gIAAADNDswsBwMDAwMDAwP4//74//74//74//74//74//74//4=", "base64");
  const audio = { bytes, mediaType: "audio/ogg" as const, durationMs: 120, authorize: async () => {} };
  const job = { ...context, taskId: "recording-speech" };
  // The same silent original, losslessly compressed. Only the recorded task may send it and its measured sample count must agree.
  const window = { ...audio, mediaType: "audio/flac" as const, bytes: Buffer.from("ZkxhQwAAACISABIAAAAMAAAMC7gBcAAAFoAfZSle2i9+UeGrKwg6qDGohAAADgYAAABmZm1wZWcAAAAA//haDADVAAAAAJTa//g6DAEXAAAAAM9+", "base64") };
  await assert.rejects(service.transcribe({ use, audio: window }, context), /PCM/);
  await assert.rejects(service.transcribe({ use, audio: { ...window, durationMs: 119 } }, job), { code: "invalid_input" });
  await assert.rejects(service.transcribe({ use, audio: { ...window, bytes: window.bytes.subarray(0, 42) } }, job), { code: "invalid_input" });
  await assert.rejects(service.transcribe({ use, audio: { ...window, authorize: async () => {
    throw new WorkspaceError("forbidden", "Window source withdrawn.");
  } } }, job), { code: "forbidden" });

  await assert.rejects(service.transcribe({ use, audio }, context), /PCM/);
  await assert.rejects(calls.recording({ use, audio }, job, 10, () => {}), /PCM/);
  await assert.rejects(service.transcribe({ use, audio: { ...audio, bytes: bytes.subarray(8) } }, job), /Opus/);
  assert.deepEqual(await asked(model), []);
  let entered!: () => void, release!: () => void;
  const reviewing = new Promise<void>(resolve => { entered = resolve; });
  const changed = new Promise<void>(resolve => { release = resolve; });
  const revoked = service.transcribe({ use, audio: { ...audio, authorize: async () => {
    entered();
    await changed;
    throw new WorkspaceError("forbidden", "Recording access was removed.");
  } } }, job);
  await reviewing;
  assert.deepEqual(await asked(model), []);
  release();
  await assert.rejects(revoked, /Recording access was removed/);
  assert.deepEqual(await asked(model), []);
  const answer = await service.transcribe({ use, audio }, job);
  assert.deepEqual(answer, { text: "A short meeting.", language: "en", seconds: 0.12, segments: [{ start: 0.01, end: 0.08, text: "A short meeting.",
    evidence: { model: "whisper-1", whisper: { avg_logprob: -0.3, no_speech_prob: 0 } } }] });
  const requests = await control("requests") as { model: string; file: string; digest: string; granularity: string[] }[];
  assert.equal(requests.length, 1);
  const [usage] = await repository.usage("default", { limit: 1 });
  assert.deepEqual([usage.use, usage.module, usage.outcome, usage.audioSeconds], [use, "transcription", "done", 0.12]);
  assert.equal(requests[0].digest, createHash("sha256").update(bytes).digest("hex"));
  assert.deepEqual(requests[0].granularity, ["segment"]);
  assert.match(requests[0].file, /\.ogg$/);
});

test("a live utterance goes to the speech model as the Ogg Opus it is, at once and outside any task, and is not sent once its call stopped being heard (AGH-111, AGH-112)", async () => {
  const { service, calls, repository } = await setUp();
  const model = "whisper-1", use = "transcription.speech";
  await repository.putModel({ connection: "c1", model, name: "Live speech", capabilities: ["transcription"], corrected: false, enabled: true });
  await repository.putUse({ workspace: "default", use, model: { connection: "c1", model }, enabled: true, fallbacks: [], version: 1, changedBy: "ada", changedAt: 1 });
  // 1.5 seconds as a call carries them: packets of 20 ms, written into pages without an encoder.
  const { bytes, durationMs } = writeOggOpus(Array.from({ length: 75 }, () => new Uint8Array(OPUS_SILENCE)));
  let authorized = 0;
  const audio = { bytes, mediaType: "audio/ogg" as const, live: true as const, durationMs, authorize: async () => { authorized++; } };

  // What is not one whole stream of the duration said is refused before anything is asked: the duration is what is metered.
  for (const wrong of [
    { ...audio, durationMs: durationMs - 20 }, { ...audio, bytes: bytes.subarray(0, bytes.byteLength - 1) }, { ...audio, bytes: Buffer.concat([bytes, bytes]) },
    { ...audio, mediaType: "audio/flac" as never }, { ...audio, live: false as never }, { ...audio, authorize: undefined as never },
  ]) await assert.rejects(service.transcribe({ use, audio: wrong }, context), { code: "invalid_input" });
  await assert.rejects(calls.recording({ use, audio }, context, 10, () => {}), { code: "invalid_input" }, "a person's upload is never a live utterance");
  // Longer than the deployment takes: refused before it is read to its end.
  const { calls: bounded } = await setUp(undefined, undefined, { liveMaxSeconds: async () => 1 });
  await assert.rejects(bounded.service.transcribe({ use, audio }, context), (error: WorkspaceError) => error.code === "invalid_input" && /longer than 1 second\./.test(error.message));
  assert.equal(authorized, 0);
  assert.deepEqual(await asked(model), []);

  // Hearing was turned off while the utterance waited: its words reach no model, and nothing is metered as heard.
  await assert.rejects(service.transcribe({ use, audio: { ...audio, authorize: async () => { throw new WorkspaceError("forbidden", "The call is no longer heard."); } } }, context), { code: "forbidden" });
  assert.deepEqual(await asked(model), []);

  const answer = await service.transcribe({ use, audio, language: "en" }, context);
  assert.equal(answer.text, "A short meeting.");
  assert.equal(answer.seconds, 1.5);
  assert.equal(authorized, 1);
  const requests = await control("requests") as { model: string; file: string; digest: string }[];
  assert.equal(requests.length, 1);
  assert.equal(requests[0].digest, createHash("sha256").update(bytes).digest("hex"), "the engine got the bytes as they were");
  assert.match(requests[0].file, /\.ogg$/);
  const [usage] = await repository.usage("default", { limit: 1 });
  assert.deepEqual([usage.use, usage.outcome, usage.audioSeconds], [use, "done", 1.5]);
  const pcm = { ...audio, mediaType: "audio/L16" as const, bytes: Buffer.alloc(48000) };
  await assert.rejects(service.transcribe({ use, audio: { ...pcm, durationMs: 20 } }, context), { code: "invalid_input" });
  await assert.rejects(calls.recording({ use, audio: pcm }, context, 10, () => {}), { code: "invalid_input" });
  assert.equal((await service.transcribe({ use, audio: pcm }, context)).seconds, 1.5);
  assert.equal(authorized, 2);
  assert.doesNotMatch(JSON.stringify(usage), /short meeting/, "usage keeps no word of what was said");
});

test("a picture is changed through a use of the kind image: it and its mask go to the model, the answer is marked unless the caller marks what it keeps, and usage keeps no word (P1.4)", async () => {
  const marked: string[] = [];
  const { service, repository } = await setUp(patient, undefined, { onMediaGenerated: async ({ useId, bytes, mediaType }) => { marked.push(useId); return { bytes: Buffer.concat([bytes, Buffer.from("marked")]), mediaType }; } });
  for (const model of ["dall-e-2", "gpt-image-1"]) await repository.putModel({ connection: "c1", model, name: model, capabilities: ["image"], corrected: false, enabled: true });
  await repository.putUse({ workspace: "default", use: "office.illustration", enabled: true, model: { connection: "c1", model: "gpt-image-1" }, fallbacks: [], version: 1, changedBy: "ada", changedAt: 1 });
  const source = Buffer.from("the picture"), mask = new Uint8Array(Buffer.from("the mask"));
  const change = { use: "office.illustration", prompt: "Make the sky darker.", shape: "landscape" as const, sourceImage: { bytes: new Uint8Array(source), mediaType: "image/png" } };
  const plain = await service.draw({ ...change, mask, markedByCaller: true }, context);
  assert.equal(Buffer.from(plain.bytes.subarray(1, 4)).toString("latin1"), "PNG");
  assert.deepEqual(marked, []);
  assert.match(Buffer.from((await service.draw(change, context)).bytes).toString("latin1"), /marked$/);
  assert.deepEqual(marked, ["office.illustration"]);
  const sent = (await control("requests") as { path: string; prompt?: string; size?: string; image?: string; mask?: string }[]).filter((entry) => entry.path === "/v1/images/edits");
  const read = (text?: string) => text && Buffer.from(text, "base64").toString();
  assert.deepEqual(sent.map((entry) => [entry.prompt, entry.size, read(entry.image), read(entry.mask)]), [
    ["Make the sky darker.", "1536x1024", "the picture", "the mask"], ["Make the sky darker.", "1536x1024", "the picture", undefined],
  ]);
  assert.doesNotMatch(JSON.stringify(await repository.usage("default", { limit: 5 })), /darker|the picture/);
  await assert.rejects(service.draw({ use: "office.illustration", prompt: "Make the sky darker.", mask }, context), /needs that picture/);
});

test("a picture is drawn through a use of the kind image: the description and the shape go to the model, a failing model gives way to the next, and usage keeps each attempt and no word (GEN-AT-01)", async () => {
  const { service, repository } = await setUp(patient);
  const picture = { use: "office.illustration", prompt: "  A lighthouse at dawn, in flat colours.  " };
  // No image model yet: the use says so, and nothing is called.
  assert.equal((await service.available("office.illustration", context)).state, "not_configured");
  await assert.rejects(service.draw(picture, context), (error: WorkspaceError) => error.code === "not_configured");
  // A chat model is not offered to the use, whatever an administrator stored for it.
  await repository.putUse({ workspace: "default", use: "office.illustration", enabled: true, model: { connection: "c1", model: "gpt-4.1" }, fallbacks: [], version: 1, changedBy: "ada", changedAt: 1 });
  assert.equal((await service.available("office.illustration", context)).state, "not_configured");
  for (const model of ["dall-e-3", "gpt-image-1"]) await repository.putModel({ connection: "c1", model, name: model, capabilities: ["image"], corrected: false, enabled: true });
  await repository.putUse({ workspace: "default", use: "office.illustration", enabled: true, model: { connection: "c1", model: "dall-e-3" }, fallbacks: [{ connection: "c1", model: "gpt-image-1" }], version: 2, changedBy: "ada", changedAt: 2 });
  assert.equal((await service.available("office.illustration", context)).state, "ready");

  // The stand-in draws with gpt-image-1 alone: the first model fails and the use's next one answers.
  const square = await service.draw(picture, context);
  assert.deepEqual([square.mediaType, Buffer.from(square.bytes.subarray(1, 4)).toString("latin1"), Buffer.from(square.bytes).readUInt32BE(16), Buffer.from(square.bytes).readUInt32BE(20)], ["image/png", "PNG", 16, 16]);
  await repository.putUse({ workspace: "default", use: "office.illustration", enabled: true, model: { connection: "c1", model: "gpt-image-1" }, fallbacks: [], version: 3, changedBy: "ada", changedAt: 3 });
  const wide = await service.draw({ ...picture, shape: "landscape" }, context);
  assert.deepEqual([Buffer.from(wide.bytes).readUInt32BE(16), Buffer.from(wide.bytes).readUInt32BE(20)], [24, 16]);
  const sent = (await control("requests") as { path: string; model?: string; prompt?: string; size?: string; n?: number; keyed: boolean }[]).filter((entry) => entry.path === "/v1/images/generations");
  assert.deepEqual(sent.map((entry) => [entry.model, entry.prompt, entry.size, entry.n, entry.keyed]), [
    ["dall-e-3", "A lighthouse at dawn, in flat colours.", "1024x1024", 1, true],
    ["gpt-image-1", "A lighthouse at dawn, in flat colours.", "1024x1024", 1, true],
    ["gpt-image-1", "A lighthouse at dawn, in flat colours.", "1536x1024", 1, true],
  ]);
  const usage = await repository.usage("default", { use: "office.illustration", limit: 10 });
  assert.deepEqual(usage.map((record) => [record.module, record.operation, record.model, record.outcome, record.attempt]).reverse(), [
    ["office", "draw", "dall-e-3", "failed", 0], ["office", "draw", "gpt-image-1", "done", 1], ["office", "draw", "gpt-image-1", "done", 0],
  ]);
  assert.doesNotMatch(JSON.stringify(usage), /lighthouse|dawn/);
  assert.deepEqual(await repository.calls("default", 0), { "office.illustration": 3 });

  // The source is asked again when the call's turn comes; a refusal there reaches no provider.
  await assert.rejects(service.draw({ ...picture, authorize: async () => { throw new WorkspaceError("forbidden", "The slide is no longer yours to read."); } }, context), /no longer yours/);
  assert.equal(((await control("requests")) as { path: string }[]).filter((entry) => entry.path === "/v1/images/generations").length, 3);

  await assert.rejects(service.draw({ use: "minutes.summary", prompt: "A lighthouse." }, context), /not a use that draws pictures/);
  await assert.rejects(service.generate({ use: "office.illustration", messages: [{ role: "user", content: "A lighthouse." }] }, context), /must be called through draw/);
  await assert.rejects(service.draw({ use: "nobody.declared", prompt: "A lighthouse." }, context), (error: WorkspaceError) => error.code === "not_found");
  await assert.rejects(service.draw({ use: "office.illustration", prompt: "   " }, context), /nothing to draw/);
  await assert.rejects(service.draw({ use: "office.illustration", prompt: "a".repeat(4001) }, context), /at most 4000 characters/);
});

test("a speech use says how it takes speech before any is sent: as a stream where its model gives words while audio arrives, whole otherwise, and how many streams its connection takes for one organization", async () => {
  const { service, repository } = await setUp();
  const use = "transcription.speech";
  await repository.putModel({ connection: "c1", model: "whisper-1", name: "Speech", capabilities: ["transcription"], corrected: false, enabled: true });
  await repository.putUse({ workspace: "default", use, model: { connection: "c1", model: "whisper-1" }, enabled: true, fallbacks: [], version: 1, changedBy: "ada", changedAt: 1 });
  assert.deepEqual(await service.hearing!(use, context), { streams: false, concurrency: 1 }, "one organization takes half of a connection's places");
  // A streaming model on OpenAI's own interface gives words while audio arrives.
  const connection = (await repository.connection("c1"))!;
  await repository.putConnection({ ...connection, preset: "openai", limits: { ...connection.limits, concurrency: 6 } });
  await repository.putModel({ connection: "c1", model: "gpt-realtime-whisper", name: "Live speech", capabilities: ["transcription", "streaming-transcription"], corrected: false, enabled: true });
  await repository.putUse({ workspace: "default", use, model: { connection: "c1", model: "gpt-realtime-whisper" }, enabled: true, fallbacks: [], version: 2, changedBy: "ada", changedAt: 2 });
  assert.deepEqual(await service.hearing!(use, context), { streams: true, concurrency: 3 });
  await assert.rejects(service.hearing!("minutes.summary", context), { code: "invalid_input" }, "a use that is no speech use is not asked how it hears");
  assert.deepEqual(await asked("gpt-realtime-whisper"), [], "asking how a use hears asks its model nothing");
});


test("OpenRouter sorts spoken replies by latency without changing other uses or other connections", async t => {
  const routes: unknown[] = [];
  const server = createServer(async (request, response) => {
    let raw = "";
    for await (const chunk of request) raw += chunk;
    const body = JSON.parse(raw);
    assert.equal(body.model, "gpt-4.1");
    routes.push(body.provider);
    response.setHeader("Content-Type", "application/json");
    response.end(JSON.stringify({ choices: [{ index: 0, message: { role: "assistant", content: "Five." }, finish_reason: "stop" }] }));
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => { server.close(); });
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const use = "copilot.callHost";
  const declarations = new Map(uses);
  const [, host] = declared({ id: use, kind: "chat", label: "Host", description: "Answer a spoken question." });
  declarations.set(use, host);
  const { service, repository } = await setUp(patient, undefined, { uses: declarations });
  const base = (await repository.connection("c1"))!;
  const relay = { ...base, preset: "openrouter", address: `http://127.0.0.1:${address.port}/api/v1` };
  await repository.putConnection(relay);
  await repository.putUse({ workspace: "default", use, enabled: true, model: { connection: base.id, model: "gpt-4.1" }, fallbacks: [], version: 1, changedAt: 1, changedBy: "ada" });
  await service.generate({ ...ask(), use }, context);
  await service.generate(ask(), context);
  await repository.putConnection({ ...relay, preset: base.preset });
  await service.generate({ ...ask(), use }, context);
  assert.deepEqual(routes, [{ sort: "latency" }, undefined, undefined]);
});

test("OpenRouter Scribe commits the last PCM chunk once and can only fall back before speech", { timeout: 12000 }, async (t) => {
  const id = "elevenlabs/scribe-v2-realtime";
  const server = createServer((request, response) => {
    assert.equal(request.url, "/api/v1/models?output_modalities=text,speech,transcription");
    response.end(JSON.stringify({ data: [{ id: "whisper-1" }] }));
  });
  let scenario: "answer" | "deny" | "drop" = "answer";
  const packets: [number, boolean][] = [];
  server.on("upgrade", (request, socket, head) => {
    assert.equal(request.url, "/api/alpha/realtime?model=elevenlabs%2Fscribe-v2-realtime");
    assert.equal(request.headers.authorization, "Bearer stub-key-for-tests");
    if (scenario === "deny") {
      socket.end("HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n");
      return;
    }
    const peer = acceptWebSocket(request, socket, head)!;
    peer.on("message", data => {
      const part = JSON.parse(data);
      assert.equal(part.message_type, "input_audio_chunk");
      assert.equal(part.sample_rate, 16000);
      const audio = Buffer.from(part.audio_base_64, "base64");
      assert.equal(audio.length, 640);
      packets.push([audio[0], part.commit]);
      if (scenario === "drop") peer.send(JSON.stringify({ message_type: "error", error: "Private provider detail" }));
      else if (part.commit) peer.send(JSON.stringify({ message_type: "committed_transcript", text: "I emailed Robin." }));
      else peer.send(JSON.stringify({ message_type: "partial_transcript", text: "Robin, please" }));
    });
    peer.send(JSON.stringify({ message_type: "session_started" }));
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => { server.close(); });
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const { service, repository } = await setUp(patient, undefined, { streamWaitMs: 1000 });
  const base = (await repository.connection("c1"))!;
  const endpoint = { preset: "openrouter", address: `http://127.0.0.1:${address.port}/api/v1` };
  const provider = providerFor({ ...endpoint, family: "openai-compatible" });
  const found = (await provider.listModels(t.signal)).find(entry => entry.id === id)!;
  const entry = entryOf("relay", found);
  assert.equal(entry.enabled, false);
  assert.deepEqual(entry.capabilities, ["transcription", "streaming-transcription"]);
  const model = { connection: entry.connection, model: id };
  const fallback = { connection: base.id, model: "whisper-1" };
  await repository.putConnection({ ...base, id: entry.connection, ...endpoint });
  await repository.putModel({ ...entry, enabled: true });
  await repository.putModel({ ...fallback, name: "Whisper", capabilities: ["transcription"], corrected: false, enabled: true });
  const use = "copilot.voice";
  await repository.putUse({ workspace: "default", use, model, enabled: true, fallbacks: [fallback], version: 1, changedBy: "ada", changedAt: 1 });
  const input = { use, format: { mediaType: "audio/L16", sampleRate: 16000 }, signal: t.signal };
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const first = await service.streamTranscribe({ ...input, audio: (async function* () {
    yield Buffer.alloc(640, 1);
    yield Buffer.alloc(640, 2);
    await gate;
  })() }, context);
  const seen = [];
  for await (const piece of first.text) {
    seen.push([piece.final, piece.text]);
    if (!piece.final) release();
  }
  assert.deepEqual(seen, [[false, "Robin, please"], [true, "I emailed Robin."]]);
  assert.equal((await first.done).seconds, 0.04);
  assert.deepEqual(packets, [[1, false], [2, true]]);

  scenario = "drop";
  const failed = await service.streamTranscribe({ ...input, audio: (async function* () { yield Buffer.alloc(640, 3); })() }, context);
  await assert.rejects(failed.done, /ended before completing/);
  const usage = await repository.usage("default", { use, limit: 10 });
  assert.equal(usage.length, 2);
  assert.doesNotMatch(JSON.stringify(usage), /Private provider detail|Robin/);

  scenario = "deny";
  const next = await service.streamTranscribe({ ...input, audio: (async function* () { yield Buffer.alloc(640, 4); })() }, context);
  assert.equal(next.partials, false);
  assert.equal((await next.done).seconds, 0.02);
  assert.deepEqual(packets, [[1, false], [2, true], [3, true]]);
});

test("Gemini voice reconnects before playback, streams PCM and never replays interrupted audio", { timeout: 10000 }, async t => {
  const server = createServer();
  let connections = 0;
  let received = 0;
  let scenario: "answer" | "interrupt" | "refuse" | "drop" = "answer";
  let finish!: () => void;
  server.on("upgrade", (req, socket, head) => {
    assert.equal(req.url, "/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent");
    assert.equal(req.headers["x-goog-api-key"], "stub-key-for-tests");
    const peer = acceptWebSocket(req, socket, head)!;
    connections++;
    peer.on("message", data => {
      const { setup, realtimeInput } = JSON.parse(data);
      if (setup) {
        assert.equal(setup.model, "models/gemini-4-live");
        assert.deepEqual(setup.generationConfig.responseModalities, ["AUDIO"]);
        assert.equal(setup.realtimeInputConfig.automaticActivityDetection.disabled, true);
        assert.doesNotMatch(data, /Private question/);
        if (connections === 1) return peer.close();
        if (scenario === "refuse") return peer.send(JSON.stringify({ error: { message: "provider secret" } }));
        peer.send(JSON.stringify({ setupComplete: {} }));
      } else if (realtimeInput.audio) {
        assert.equal(realtimeInput.audio.mimeType, "audio/pcm;rate=16000");
        received += Buffer.from(realtimeInput.audio.data, "base64").length;
      } else if (realtimeInput.activityEnd) {
        peer.send(JSON.stringify({ serverContent: { modelTurn: { parts: [
          { inlineData: { mimeType: "audio/pcm;rate=24000", data: Buffer.alloc(960).toString("base64") } },
        ] } } }));
        finish = () => scenario === "drop" ? peer.close() : peer.send(JSON.stringify({
          serverContent: { outputTranscription: { text: "Spoken answer" }, turnComplete: true },
        }));
      } else assert.ok(realtimeInput.activityStart);
    });
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => { server.close(); });
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const { service, repository } = await setUp(patient);
  const base = (await repository.connection("c1"))!;
  const model = { connection: "google", model: "gemini-4-live" };
  const use = "meet.agentLive";
  await repository.putConnection({ ...base, id: model.connection, preset: "google", address: `http://127.0.0.1:${address.port}/v1beta` });
  await repository.putModel({ ...model, name: "Live", capabilities: ["live-voice"], corrected: false, enabled: true });
  await repository.putUse({ workspace: "default", use, model, enabled: true, fallbacks: [], version: 1, changedBy: "ada", changedAt: 1 });
  assert.equal(await service.supports!(use, "live-voice", context), true);
  let checks = 0;
  const start = (signal = t.signal, deny = false) => service.speakStream!({
    use, text: "Private question", liveQuestion: Buffer.alloc(6400), signal, formats: ["pcm"],
    async authorize() { if (++checks === 2 && deny) throw new Error("revoked"); },
  }, context);
  const answer = await start();
  assert.equal(connections, 2);
  assert.equal(received, 6400);
  assert.equal(answer.sampleRate, 24000);
  for await (const chunk of answer.audio) {
    assert.equal(chunk.length, 960);
    finish();
  }
  await answer.done;
  assert.equal(answer.transcript?.(), "Spoken answer");
  checks = 0;
  await assert.rejects(start(t.signal, true), /hearing has ended/);
  assert.equal(received, 6400);
  for (scenario of ["interrupt", "drop"] as const) {
    const before: number = connections;
    const abort = new AbortController();
    const stream = await start(abort.signal);
    await assert.rejects(async () => {
      for await (const _ of stream.audio) {
        if (scenario === "interrupt") abort.abort();
        else finish();
      }
    });
    assert.equal(connections, before + 1);
  }
  scenario = "refuse";
  await assert.rejects(start(), /None of the models/);
  assert.doesNotMatch(JSON.stringify(await repository.usage("default", { use, limit: 10 })), /Private question|Spoken answer|provider secret/);
});

test("Bailian binds question and interpretation to separate uses and rechecks access before sending PCM", { timeout: 12000 }, async t => {
  const server = createServer();
  const models = ["qwen3.8-omni-flash-realtime", "qwen3.8-livetranslate-flash-realtime"];
  let received = 0;
  server.on("upgrade", (req, socket, head) => {
    const translation = req.url?.includes("livetranslate");
    assert.equal(req.url, "/api-ws/v1/realtime?model=" + models[translation ? 1 : 0]);
    assert.equal(req.headers.authorization, "Bearer stub-key-for-tests");
    const peer = acceptWebSocket(req, socket, head)!;
    const send = (type: string, fields: object = {}) => peer.send(JSON.stringify({ type, ...fields }));
    peer.on("message", data => {
      const event = JSON.parse(data);
      if (event.type === "session.update") {
        if (translation) assert.equal(event.session.translation.language, "en");
        else assert.equal(event.session.turn_detection, null);
        send("session.updated");
      } else if (event.type === "input_audio_buffer.append") {
        received += Buffer.from(event.audio, "base64").length;
      } else if (event.type === (translation ? "session.finish" : "response.create")) {
        send("response.audio_transcript.delta", { delta: "Answer" });
        send("response.audio.delta", { delta: Buffer.alloc(960).toString("base64") });
        send("response.done", { response: { status: "completed" } });
        if (translation) send("session.finished");
      } else assert.equal(event.type, "input_audio_buffer.commit");
    });
    send("session.created");
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => { server.close(); });
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const { service, repository } = await setUp(patient);
  const connection = "qwen";
  await repository.putConnection({ ...(await repository.connection("c1"))!, id: connection, preset: connection,
    address: `http://127.0.0.1:${address.port}/compatible-mode/v1` });
  for (const [i, use] of ["meet.agentLive", "meet.liveInterpretation"].entries()) {
    const model = models[i];
    await repository.putModel({ ...entryOf(connection, { id: model }), enabled: true });
    await repository.putUse({ workspace: "default", use, model: { connection, model }, enabled: true, fallbacks: [], version: 1, changedBy: "ada", changedAt: 1 });
  }
  const common = { text: "Private", language: "en-US", signal: t.signal, async authorize() {} };
  const pcm = Buffer.alloc(6400);
  const request = { ...common, use: "meet.agentLive", liveQuestion: pcm, formats: ["pcm"] as const };
  const stream = await service.speakStream!(request, context);
  for await (const chunk of stream.audio) assert.equal(chunk.length, 960);
  await stream.done;
  assert.equal(stream.transcript?.(), "Answer");
  const translated = await service.speak({ ...common, use: "meet.liveInterpretation", liveInterpretation: pcm }, context);
  assert.equal(translated.mediaType, "audio/wav");
  assert.equal(translated.bytes.length, 1004);
  assert.equal(translated.transcript, "Answer");
  let checks = 0;
  await assert.rejects(service.speakStream!({ ...request, async authorize() { if (++checks === 2) throw new Error("revoked"); } }, context), /hearing has ended/);
  await assert.rejects(service.speakStream!({ ...request, use: "meet.liveInterpretation" }, context), /authorized/);
  assert.equal(received, pcm.length * 2);
});

test("Gemini Live streams interim captions, commits one turn and falls back only before audio", { timeout: 12000 }, async (t) => {
  const server = createServer();
  let scenario: "answer" | "refuse" | "drop" | "stall" = "answer";
  const packets: string[] = [];
  server.on("upgrade", (req, socket, head) => {
    assert.equal(req.url, "/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent");
    assert.equal(req.headers["x-goog-api-key"], "stub-key-for-tests");
    const peer = acceptWebSocket(req, socket, head)!;
    peer.on("message", data => {
      const { setup, realtimeInput } = JSON.parse(data);
      if (setup) {
        assert.equal(setup.model, "models/gemini-transcribe-live-1");
        assert.equal(setup.realtimeInputConfig.automaticActivityDetection.disabled, true);
        assert.deepEqual(setup.generationConfig.responseModalities, ["TEXT"]);
        if (scenario === "stall") return;
        if (scenario === "refuse") peer.send(JSON.stringify({ error: { message: "Private provider detail" } }));
        else peer.send(JSON.stringify({ setupComplete: {} }));
      } else if (realtimeInput.activityStart) {
        packets.push("start");
      } else if (realtimeInput.audio) {
        assert.equal(realtimeInput.audio.mimeType, "audio/pcm;rate=16000");
        packets.push(String(Buffer.from(realtimeInput.audio.data, "base64").length));
        peer.send(JSON.stringify({ serverContent: { interimInputTranscription: { text: "Robin, please" } } }));
        if (scenario === "drop") peer.close();
      } else if (realtimeInput.activityEnd) {
        packets.push("end");
        peer.send(JSON.stringify({ serverContent: { inputTranscription: { text: "I emailed " } } }));
        peer.send(JSON.stringify({ serverContent: { inputTranscription: { text: "Robin." }, turnComplete: true } }));
      }
    });
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => { server.close(); });
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const { service, repository } = await setUp(patient, undefined, { streamWaitMs: 1000 });
  const base = (await repository.connection("c1"))!;
  const model = { connection: "google", model: "gemini-transcribe-live-1" };
  const fallback = { connection: "c1", model: "whisper-1" };
  await repository.putConnection({ ...base, id: model.connection, preset: "google", address: `http://127.0.0.1:${address.port}/v1beta` });
  await repository.putModel({ ...model, name: "Gemini", capabilities: ["transcription", "streaming-transcription"], corrected: false, enabled: true });
  await repository.putModel({ ...fallback, name: "Whisper", capabilities: ["transcription"], corrected: false, enabled: true });
  const use = "copilot.voice";
  await repository.putUse({ workspace: "default", use, model, enabled: true, fallbacks: [fallback], version: 1, changedBy: "ada", changedAt: 1 });
  assert.equal((await service.hearing!(use, context)).streams, true);
  const input = { use, format: { mediaType: "audio/L16", sampleRate: 16000 }, signal: t.signal };
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const first = await service.streamTranscribe({ ...input, audio: (async function* () { yield Buffer.alloc(640); await gate; })() }, context);
  const seen = [];
  for await (const piece of first.text) {
    seen.push([piece.final, piece.text]);
    if (!piece.final) release();
  }
  assert.deepEqual(seen[0], [false, "Robin, please"]);
  assert.deepEqual(seen.filter(([final]) => final), [[true, "I emailed Robin."]]);
  assert.equal((await first.done).seconds, 0.02);
  assert.deepEqual(packets, ["start", "640", "end"]);

  scenario = "drop";
  const dropped = await service.streamTranscribe({ ...input, audio: (async function* () { yield Buffer.alloc(640); })() }, context);
  await assert.rejects(dropped.done, /ended before completing/);
  assert.equal((await repository.usage("default", { use, limit: 10 })).length, 2, "no audio replay after a partial");

  for (scenario of ["refuse", "stall"] as const) {
    const before = packets.length;
    const next = await service.streamTranscribe({ ...input, audio: (async function* () { yield Buffer.alloc(640); })() }, context);
    assert.equal(next.partials, false);
    assert.equal((await next.done).seconds, 0.02);
    assert.equal(packets.length, before);
  }
  assert.doesNotMatch(JSON.stringify(await repository.usage("default", { use, limit: 10 })), /Private provider detail|Robin/);
});

test("OpenRouter recording transcripts keep sparse provider timestamps and only reported speakers", async () => {
  const { service, repository } = await setUp(patient);
  const connection = (await repository.connection("c1"))!;
  await repository.putConnection({ ...connection, preset: "openrouter" });
  const model = { connection: connection.id, model: "google/gemini-3.5-transcribe" };
  const use = "transcription.speech";
  await repository.putModel({ ...model, name: "Meeting speech", capabilities: ["transcription"], corrected: false, enabled: true });
  await repository.putUse({ workspace: "default", use, model, enabled: true, fallbacks: [], version: 1, changedBy: "ada", changedAt: 1 });
  await control("script", { model: model.model, responses: [{ transcript: { text: "Ready. Yes.", segments: [
    { id: 0, start: 0.01, end: 0.05, text: "Ready." }, { id: 1, start: 0.06, end: 0.08, text: "Yes.", speaker: 0, speaker_label: "first", seek: 0, avg_logprob: -0.4 },
    { id: 2, start: 0.08, end: 0.09, text: "And", speaker: 1 }, { id: 3, start: 0.09, end: 0.10, text: "me.", speaker: 0 },
    { id: 4, start: 0.10, end: 0.11, text: "Okay.", speaker: " Unknown " }, { id: 5, start: 0.11, end: 0.12, text: "Thanks.", speaker_label: "Guest" },
  ] } }] });
  const bytes = await readFile(new URL("../../../tests/support/silent-microphone.ogg", import.meta.url));
  const result = await service.transcribe({ use, audio: { bytes, mediaType: "audio/ogg", durationMs: 120, authorize: async () => {} } }, { ...context, taskId: "recording-speech" });
  assert.deepEqual(result.segments, [{ start: 0.01, end: 0.05, text: "Ready." }, { start: 0.06, end: 0.08, text: "Yes.", speaker: 1, evidence: { model: model.model, whisper: { avg_logprob: -0.4 } } },
    { start: 0.08, end: 0.09, text: "And", speaker: 2 }, { start: 0.09, end: 0.10, text: "me.", speaker: 1 }, { start: 0.10, end: 0.11, text: "Okay." }, { start: 0.11, end: 0.12, text: "Thanks.", speaker: 3 }]);
  const requests = await control("requests") as { model: string; responseFormat: string; granularity: string[] }[];
  const recording = requests.find(request => request.model === model.model);
  assert.deepEqual([recording?.responseFormat, recording?.granularity], ["verbose_json", ["segment"]]);

  const audio = writeOggOpus(Array.from({ length: 6 }, () => Uint8Array.from(OPUS_SILENCE)));
  const caption = await service.transcribe({ use, audio: { ...audio, mediaType: "audio/ogg", live: true, authorize: async () => {} } }, context);
  assert.equal(caption.text, "A short meeting.");
  assert.equal(caption.segments, undefined);
  const live = (await control("requests") as typeof requests).at(-1);
  assert.deepEqual([live?.responseFormat, live?.granularity], ["json", []]);
});

test("a text model cannot receive a private transcript after its source was withdrawn", async () => {
  const { service } = await setUp();
  const model = "gpt-4.1";
  const before = await asked(model);
  await assert.rejects(service.generate({ use: "minutes.summary", messages: [{ role: "user", content: "Private meeting contents." }],
    authorize: async () => { throw new WorkspaceError("forbidden", "Transcript access was withdrawn."); } }, context), { code: "forbidden" });
  assert.deepEqual(await asked(model), before);
});

test("speakStream streams speech synthesis chunks in the preferred format, respects authorize and abort, and records usage (MA3)", async () => {
  const { startSpeechStub } = await import(new URL("../../../tests/support/speech-stub.mjs", import.meta.url).href);
  const speechStub = await startSpeechStub();
  try {
    const setup = await setUp(patient, undefined, {
      synthesisFor: (endpoint) => synthesisEngineFor({ ...endpoint, address: speechStub.url, key: speechStub.key }),
    });
    await setup.repository.putModel({ connection: "c1", model: "tts-1", name: "TTS", capabilities: ["speech"], corrected: false, enabled: true });
    await setup.repository.putUse({ workspace: "default", use: "copilot.speech", enabled: true, model: { connection: "c1", model: "tts-1" }, fallbacks: [], version: 1, changedBy: "ada", changedAt: 1 });

    // Refuses authorize failure before reaching the provider.
    await assert.rejects(setup.service.speakStream!({
      use: "copilot.speech", text: "Hello everyone.", formats: ["opus", "pcm"],
      authorize: async () => { throw new WorkspaceError("forbidden", "Audience changed."); },
    }, context), { code: "forbidden" });
    assert.deepEqual(await (await fetch(`http://127.0.0.1:${speechStub.port}/stub/requests`)).json(), []);

    // Streams Ogg Opus when requested first.
    const opusStream = await setup.service.speakStream!({ use: "copilot.speech", text: "Hello everyone.", voice: "nova", language: "zh-CN", formats: ["opus", "pcm"] }, context);
    assert.equal(opusStream.format, "opus");
    assert.equal(opusStream.sampleRate, undefined);
    const opusChunks: Uint8Array[] = [];
    for await (const chunk of opusStream.audio) opusChunks.push(chunk);
    const opusDone = await opusStream.done;
    assert.deepEqual(opusDone, { characters: "Hello everyone.".length, complete: true });
    const parsed = readOggOpus(Buffer.concat(opusChunks));
    assert.ok(!("problem" in parsed), "streamed opus is a valid Ogg Opus stream");
    assert.ok(parsed.packets.length >= 5);

    // Streams 24 kHz PCM when requested alone.
    const pcmStream = await setup.service.speakStream!({ use: "copilot.speech", text: "Short.", formats: ["pcm"] }, context);
    assert.equal(pcmStream.format, "pcm");
    assert.equal(pcmStream.sampleRate, 24_000);
    let pcmBytes = 0;
    for await (const chunk of pcmStream.audio) pcmBytes += chunk.byteLength;
    await pcmStream.done;
    assert.ok(pcmBytes >= 960 && pcmBytes % 2 === 0);

    const requests = (await (await fetch(`http://127.0.0.1:${speechStub.port}/stub/requests`)).json()) as { path: string; voice?: string; language?: string; response_format?: string }[];
    assert.deepEqual(requests.map((r) => [r.path, r.voice, r.language, r.response_format]), [
      ["/v1/audio/speech", "nova", "zh-CN", "opus"],
      ["/v1/audio/speech", "alloy", undefined, "pcm"],
    ]);
    const usage = await setup.repository.usage("default", { use: "copilot.speech", limit: 10 });
    assert.equal(usage.length, 2);
    assert.ok(usage.every((u) => u.operation === "speak" && u.outcome === "done"));
    assert.doesNotMatch(JSON.stringify(usage), /Hello everyone/);
  } finally {
    await speechStub.close();
  }
});

test("an unread speech stream releases its only slot and a long reply uses one request", { timeout: 5000 }, async () => {
  const requests: string[] = [];
  const { service, repository } = await setUp(patient, undefined, {
    synthesisFor: endpoint => synthesisEngineFor(endpoint, async (_, init) => {
      const request = JSON.parse(String(init?.body));
      assert.equal(request.response_format, "pcm");
      requests.push(request.input);
      return fetch("data:audio/pcm;rate=24000;base64,AQA=");
    }),
  });
  const connection = (await repository.connection("c1"))!;
  await repository.putConnection({ ...connection, preset: "openrouter", limits: { ...connection.limits, concurrency: 1 } });
  const use = "copilot.speech";
  const model = { connection: connection.id, model: "fish-audio/s2.1-pro" };
  await repository.putModel({ ...model, name: "Speech", capabilities: ["speech"], corrected: false, enabled: true });
  await repository.putUse({ workspace: "default", use, model, enabled: true, fallbacks: [], version: 1, changedBy: "ada", changedAt: 1 });
  const text = "I'm Robin. The price is 2.75. The full invoice is in the folder you shared this morning.";
  const start = (signal?: AbortSignal) => service.speakStream!({ use, text, signal, formats: ["opus", "pcm"] }, context);
  const unread = await start(AbortSignal.timeout(200));
  assert.deepEqual(await unread.done, { characters: 0, complete: false });
  assert.equal((await repository.usage("default", { use, limit: 1 }))[0].outcome, "cancelled");
  const reply = await start();
  const audio: Uint8Array[] = [];
  for await (const piece of reply.audio) audio.push(piece);
  assert.deepEqual([...Buffer.concat(audio)], [1, 0]);
  assert.deepEqual(await reply.done, { characters: text.length, complete: true });
  assert.deepEqual(requests, [text, text]);
});

test("speakStream fails closed when an external TTS stream exceeds the maximum byte limit (MA3)", async () => {
  const setup = await setUp(patient, undefined, {
    synthesisFor: () => ({
      async speak() { throw new Error("unused"); },
      async speakStream({ signal }) {
        async function* oversized() {
          const oneMiB = new Uint8Array(1024 * 1024);
          for (let i = 0; i < 25; i++) {
            if (signal?.aborted) break;
            yield oneMiB;
          }
        }
        return { format: "opus" as const, audio: oversized() };
      },
    }),
  });
  await setup.repository.putModel({ connection: "c1", model: "tts-1", name: "TTS", capabilities: ["speech"], corrected: false, enabled: true });
  await setup.repository.putUse({ workspace: "default", use: "copilot.speech", enabled: true, model: { connection: "c1", model: "tts-1" }, fallbacks: [], version: 1, changedBy: "ada", changedAt: 1 });

  const stream = await setup.service.speakStream!({ use: "copilot.speech", text: "Oversized test.", formats: ["opus"] }, context);
  await assert.rejects(async () => {
    for await (const _chunk of stream.audio) { /* drain until limit */ }
  }, /limit/);
  await assert.rejects(stream.done, /limit/);

  const usage = await setup.repository.usage("default", { use: "copilot.speech", limit: 10 });
  assert.equal(usage.length, 1);
  assert.equal(usage[0].outcome, "failed");
});

test("queued model call polling stops cleanly when an in-flight tasks.get resolves after settlement", async () => {
  const repository = memoryModels();
  const secrets = sealedSecrets(memoryConfig(), randomBytes(32));
  const rawTasks = createTasks({ repository: memoryTasks() });
  let releaseGet!: () => void;
  let getStarted!: () => void;
  const firstGet = new Promise<void>((resolve) => { getStarted = resolve; });
  const holdGet = new Promise<void>((resolve) => { releaseGet = resolve; });
  let getCalls = 0;
  const tasks = {
    ...rawTasks,
    async get(id: string) {
      getCalls++;
      if (getCalls === 1) {
        getStarted();
        await holdGet;
      }
      return rawTasks.get(id);
    },
  };
  let releaseModel!: () => void;
  const holdModel = new Promise<void>((resolve) => { releaseModel = resolve; });
  const calls = createCalls({
    repository,
    secrets,
    tasks,
    uses,
    runsQueues: true,
    pollMs: 10,
    providerFor: () => ({
      async listModels() { return []; },
      async embed() { return { embeddings: [] }; },
      async generate() {
        await holdModel;
        return { text: "ok", toolCalls: [], finish: "stop" as const, usage: { inputTokens: 1, outputTokens: 1 } };
      },
    }),
  });
  const connection: ModelConnection = {
    id: "c1", name: "Slow poll", preset: "openai-compatible", address: stub.url, keyRef: await secrets.write("stub-key-for-tests"), private: false,
    limits: { concurrency: 2, timeoutMs: 10_000 }, enabled: true, version: 1, createdAt: 1, changedAt: 1, changedBy: "ada",
  };
  await repository.putConnection(connection);
  await repository.putModel({ connection: "c1", model: "gpt-4.1", name: "gpt-4.1", capabilities: ["chat"], corrected: false, enabled: true });
  await repository.putUse({ workspace: "default", use: "minutes.summary", enabled: true, model: { connection: "c1", model: "gpt-4.1" }, fallbacks: [], version: 1, changedAt: 1, changedBy: "ada" });
  calls.queue(connection);
  rawTasks.start(10);
  try {
    const answerPromise = calls.service.generate(ask("Hello"), context);
    await firstGet;
    releaseModel();
    const answer = await answerPromise;
    assert.equal(answer.text, "ok");
    // Now resolve the in-flight tasks.get after the call has settled; no further polling timers may be scheduled.
    releaseGet();
    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.equal(getCalls, 1, "polling must stop once the call settles instead of rescheduling forever");
  } finally {
    await rawTasks.stop();
  }
});

test("Part M.7 live calls evaluate minConfidence specialist fallback, forward taskId/processId/stepName traces, and enforce constraint refusals", async () => {
  const repository = memoryModels();
  const secrets = sealedSecrets(memoryConfig(), randomBytes(32));
  const rawTasks = createTasks({ repository: memoryTasks() });
  const traces: Array<{ taskId?: string; processId?: string; stepName?: string; modelId: string; status: string; fallbackUsed: boolean }> = [];
  const fallbacks: Array<{ taskId?: string; primaryModel: { model: string }; fallbackModel: { model: string }; reason: string }> = [];
  let constraintBlock = false;
  const calls = createCalls({
    repository,
    secrets,
    tasks: rawTasks,
    uses,
    runsQueues: true,
    pollMs: 10,
    resolveBinding: async (_workspace, _useId, _caller, hints) => {
      if (constraintBlock) {
        return { source: "none", roleKind: "chat", followsRole: false, fallbacks: [], constraintReason: "violates privateOnly constraint" };
      }
      if (hints?.flowStepModel) {
        return {
          source: "flow_step", roleKind: "chat", followsRole: false,
          primary: hints.flowStepModel, fallbacks: [{ connection: "c1", model: "main-v1" }],
          ...(hints.taskId ? { taskId: hints.taskId } : {}),
        };
      }
      if (hints?.taskId === "task-specialist") {
        return {
          source: "task_override", roleKind: "chat", followsRole: false,
          primary: { connection: "c1", model: "specialist-v1" },
          fallbacks: [{ connection: "c1", model: "main-v1" }],
          taskId: "task-specialist",
          minConfidence: 0.8,
        };
      }
      return { source: "role", roleKind: "chat", followsRole: true, primary: { connection: "c1", model: "main-v1" }, fallbacks: [] };
    },
    onCallTrace: async (tr) => {
      traces.push({
        ...(tr.taskId ? { taskId: tr.taskId } : {}),
        ...(tr.processId ? { processId: tr.processId } : {}),
        ...(tr.stepName ? { stepName: tr.stepName } : {}),
        modelId: tr.modelId,
        status: tr.status,
        fallbackUsed: tr.fallbackUsed,
      });
    },
    onFallbackSucceeded: async (fb) => {
      fallbacks.push({
        ...(fb.taskId ? { taskId: fb.taskId } : {}),
        primaryModel: fb.primaryModel,
        fallbackModel: fb.fallbackModel,
        reason: fb.reason,
      });
    },
    providerFor: () => ({
      async listModels() { return []; },
      async embed() { return { embeddings: [] }; },
      async generate(model) {
        if (model === "specialist-v1") {
          const payload = { route: "unknown", confidence: 0.35 };
          return { text: JSON.stringify(payload), output: payload, toolCalls: [], finish: "stop" as const, usage: { inputTokens: 10, outputTokens: 10 } };
        }
        return { text: `answered-by:${model}`, toolCalls: [], finish: "stop" as const, usage: { inputTokens: 12, outputTokens: 8 } };
      },
    }),
  });
  const connection: ModelConnection = {
    id: "c1", name: "Local", preset: "openai-compatible", address: stub.url, keyRef: await secrets.write("stub-key-for-tests"), private: true,
    limits: { concurrency: 2, timeoutMs: 10_000 }, enabled: true, version: 1, createdAt: 1, changedAt: 1, changedBy: "ada",
  };
  await repository.putConnection(connection);
  for (const model of ["main-v1", "specialist-v1", "step-v1"]) {
    await repository.putModel({ connection: "c1", model, name: model, capabilities: ["chat", "structured-output"], corrected: false, enabled: true });
  }
  await repository.putUse({ workspace: "default", use: "minutes.summary", enabled: true, model: { connection: "c1", model: "main-v1" }, fallbacks: [], version: 1, changedAt: 1, changedBy: "ada" });
  calls.queue(connection);
  rawTasks.start(10);
  try {
    // 1. Specialist returns confidence 0.35 < 0.8 -> falls back to main-v1 and notifies onFallbackSucceeded + traces carry taskId/processId/stepName!
    const fallbackAns = await calls.service.generate({
      ...ask("Route this invoice"),
      taskId: "task-specialist",
      processId: "proc-expense",
      stepName: "classify_expense",
    }, context);
    assert.equal(fallbackAns.text, "answered-by:main-v1");
    assert.equal(fallbacks.length, 1);
    assert.equal(fallbacks[0]!.taskId, "task-specialist");
    assert.equal(fallbacks[0]!.primaryModel.model, "specialist-v1");
    assert.equal(fallbacks[0]!.fallbackModel.model, "main-v1");
    assert.match(fallbacks[0]!.reason, /minConfidence/);
    const fbTrace = traces.find((tr) => tr.modelId === "main-v1" && tr.fallbackUsed);
    assert.ok(fbTrace, "Fallback trace must be recorded");
    assert.equal(fbTrace!.taskId, "task-specialist");
    assert.equal(fbTrace!.processId, "proc-expense");
    assert.equal(fbTrace!.stepName, "classify_expense");

    // 2. Explicit flowStepModel takes top precedence
    const stepAns = await calls.service.generate({
      ...ask("Step override"),
      flowStepModel: { connection: "c1", model: "step-v1" },
      processId: "proc-expense",
      stepName: "step_override",
    }, context);
    assert.equal(stepAns.text, "answered-by:step-v1");
    assert.ok(traces.some((tr) => tr.modelId === "step-v1" && tr.stepName === "step_override"));

    // 3. Constraint violation fails closed with forbidden (`detail.state === "policy"`)
    constraintBlock = true;
    await assert.rejects(
      () => calls.service.generate({ ...ask("Blocked by privateOnly"), taskId: "task-specialist" }, context),
      (err: unknown) => err instanceof WorkspaceError && err.code === "forbidden" && /privateOnly/.test(err.message),
    );
  } finally {
    await rawTasks.stop();
  }
});

test("reasoningEffort threads from role binding, per-use setting, and per-call GenerateInput into provider.generate", async () => {
  const seenEfforts: Array<string | undefined> = [];
  const { repository, service } = await setUp(undefined, undefined, {
    providerFor: () => ({
      listModels: async () => [],
      embed: async () => ({ embeddings: [] }),
      generate: async (_model, request) => {
        seenEfforts.push(request.reasoningEffort);
        return { text: "ok", toolCalls: [], finish: "stop" as const, usage: { inputTokens: 5, outputTokens: 3 } };
      },
    }),
  });
  await repository.putRole({
    workspace: "default", role: "chat", model: { connection: "c1", model: "gpt-4.1" },
    reasoningEffort: "medium", version: 1, updatedBy: "ada", updatedAt: 1,
  });

  // 1. Falls back to role reasoningEffort ("medium").
  await service.generate(ask("From role"), context);
  // 2. Per-use reasoningEffort ("low") overrides role.
  await repository.putUse({
    workspace: "default", use: "minutes.summary", enabled: true,
    model: { connection: "c1", model: "gpt-4.1" }, reasoningEffort: "low",
    fallbacks: [], version: 2, changedAt: 2, changedBy: "ada",
  });
  await service.generate(ask("From use"), context);
  // 3. Explicit per-call GenerateInput.reasoningEffort ("high") overrides both.
  await service.generate({ ...ask("From caller"), reasoningEffort: "high" }, context);

  assert.deepEqual(seenEfforts, ["medium", "low", "high"]);
});

test("context admission counts schemas and reserved output before dispatch and tries a fitting fallback", async () => {
  const { service, repository } = await setUp();
  const [primary] = await repository.models("c1");
  await repository.putModel({ ...primary, contextLength: 1024 });
  const request = { ...ask(), output: { type: "object", description: "schema ".repeat(300) }, maxOutputTokens: 512 };
  await control("script", { model: "gpt-4.1-mini", responses: [{ text: "{}" }] });
  assert.deepEqual((await service.generate(request, context)).output, {});
  await assert.rejects(service.generate(ask("\u6587".repeat(10000)), context), { code: "invalid_input" });
  assert.equal((await asked("gpt-4.1")).length, 0);
  assert.equal((await asked("gpt-4.1-mini")).length, 1);
});
