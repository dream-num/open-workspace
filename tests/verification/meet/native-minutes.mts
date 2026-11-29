import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { test } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { accountsServer, turnOnWithDefaults } from "../../../apps/api/src/testing.ts";
import { configureSpeech, finishedRecording } from "../../../apps/api/src/transcription.testing.ts";
import { toolName } from "../../../platform/core/src/capability.ts";
import { startTestPostgres } from "../../../platform/database/src/testing/postgres.ts";
import { localModels } from "../../../services/llm/runtime.ts";
import { serveModels } from "../../../services/llm/server.ts";
import { startModelStub } from "../../support/model-stub.mjs";

// Install services/llm's pinned native dependency and set WORKSPACE_LLM_DIRECTORY to the checked Qwen weights.
// The speech adapter supplies the same known passage on each run; actual speech recognition has its own native drill.
const directory = process.env.WORKSPACE_LLM_DIRECTORY;
if (!directory) throw new Error("Set WORKSPACE_LLM_DIRECTORY to the installed chat model directory.");
for (const engine of ["sqlite", "postgres"] as const) test(engine + ": private Qwen drafts cited minutes and saves a private native Doc (RAT-25)", { timeout: 120_000 }, async t => {
  const models = await localModels(directory);
  t.after(() => models.close());
  const secret = randomBytes(32).toString("base64url");
  const server = serveModels(secret, models);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise<void>(resolve => server.close(() => resolve())));
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const speech = await startModelStub();
  t.after(() => speech.close());
  const pg = engine === "postgres" ? await startTestPostgres() : undefined;
  const app = await accountsServer(t, { WORKSPACE_TESTING: "1", WORKSPACE_WORKER: "embedded", WORKSPACE_WORKER_INTERVAL: "50",
    WORKSPACE_MODULES: "organization,authorization,admin,region,files,drive,office,rtc,recording,models,transcription,minutes",
    ...(pg ? { WORKSPACE_DATABASE: engine, WORKSPACE_DATABASE_URL: await pg.database() } : {}) }).finally(() => { if (pg) t.after(() => pg.stop()); });
  const owner = await app.person("ada", "owner"), other = await app.person("bob", "member");
  await app.database.accounts.addAdministrator("ada@example.com", Date.now());
  await app.database.accounts.claimAdministrator("ada@example.com", "ada");
  const call = (name: string, args: object) => app.capability(name, args, owner);
  const ok = async (name: string, args: object) => {
    const response = await call(name, args);
    assert.equal(response.status, 200, name + ": " + response.body.message);
    return response.body;
  };
  const terminal = async (name: string, args: object) => {
    const until = Date.now() + 60_000;
    do {
      const result = await ok(name, args);
      if (result.state !== "running" && result.state !== "queued") return result;
      await wait(100);
    } while (Date.now() < until);
    throw new Error("The " + name + " worker did not finish.");
  };

  await configureSpeech(call, speech);
  const { id } = await ok("models.connection.create", { preset: "self-hosted", name: "Private meeting model", address: `http://127.0.0.1:${address.port}/v1`, key: secret, private: true });
  assert.ok((await ok("models.connection.test", { id })).ok);
  assert.equal((await ok("models.connection.list", {})).find((c: { id: string }) => c.id === id)?.private, true);
  await ok("models.default.set", { kind: "chat", model: { connection: id, model: "qwen2.5-0.5b-instruct" } });
  assert.ok((await turnOnWithDefaults(call, ["minutes.meetings"])).length);
  const text = "The team decided to paint the bridge blue.";
  const script = await fetch(`http://127.0.0.1:${speech.port}/stub/script`, { method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ model: "whisper-1", responses: [{ transcript: { task: "transcribe", language: "en", text, duration: 0.12,
      segments: [{ id: 0, seek: 0, start: 0.01, end: 0.08, text, tokens: [1], temperature: 0, avg_logprob: -0.3, compression_ratio: 1, no_speech_prob: 0 }] } }] }) });
  assert.ok(script.ok);
  const { id: recording } = await finishedRecording(app.database, app.data, "ada", "default");
  const { transcript } = await ok("transcription.transcript.create", { recording });
  const source = await terminal("transcription.transcript.get", { transcript });
  assert.equal(source.state, "ready");
  const { summary } = await ok("minutes.summary.generate", { transcript, expectedRevision: source.revision });
  const result = await terminal("minutes.summary.get", { summary });
  assert.equal(result.state, "ready", JSON.stringify((await app.database.work.tasks.get(summary))?.error));
  const cites = [{ segmentId: "mic-1:0", transcriptRevision: source.revision, startMs: 1010, endMs: 1080 }];
  const decision = result.structuredResult.find((item: { text: string }) => /blue/i.test(item.text) && /bridge/i.test(item.text));
  assert.ok(decision, "The private draft must retain the actual decision about the blue bridge.");
  assert.deepEqual(decision.evidence, cites);
  const program = await app.app("Meeting minutes reader", owner, "read");
  const read = await app.mcp("tools/call", { name: toolName("minutes.summary.get"), arguments: { summary } }, program.headers);
  assert.deepEqual(JSON.parse(read.body.result.content[0].text).structuredResult, result.structuredResult);
  assert.ok([403, 404].includes((await app.capability("minutes.summary.get", { summary }, other)).status));
  const { file } = await ok("office.minutes.create", { summary, expectedRevision: result.revision });
  assert.match(String(await ok("office.doc.read", { id: file })), /bridge.*blue|blue.*bridge/i);
  assert.ok([403, 404].includes((await app.capability("office.doc.read", { id: file }, other)).status));
});
