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
import { copilotScenario } from "./copilot-testing.ts";
import { compose } from "./server.ts";
import { turnOnWithDefaults } from "./testing.ts";

/*
 * Copilot's answers read aloud, through the server's ways in (V5; VOI-022, VOI-007, VOI-040): what would read for a
 * person, the answer read by the organization's speech model over HTTP and MCP, and the person's choice. The models
 * are the stand-in of tests/support: it answers the speech API with silence and keeps the text it was sent, so a
 * test sees exactly what reached the voice. No real provider is called. Each scenario runs on SQLite and PostgreSQL.
 */

const KEY = "stub-key-for-tests";
const SPEECH = "copilot.speech";
let stub: { port: number; url: string; stop(): void };
before(async () => {
  const child = spawn(process.execPath, [fileURLToPath(new URL("../../../tests/support/model-stub.mjs", import.meta.url))], { stdio: ["ignore", "pipe", "inherit"] });
  const [line] = await new Promise<string[]>((resolve) => createInterface({ input: child.stdout! }).once("line", (text) => resolve([text])));
  const { port } = JSON.parse(line) as { port: number };
  stub = { port, url: `http://127.0.0.1:${port}/v1`, stop: () => child.kill() };
});
after(() => stub.stop());
beforeEach(() => fetch(`http://127.0.0.1:${stub.port}/stub/reset`, { method: "POST" }));
const script = (responses: object[], model = "gpt-4.1") =>
  fetch(`http://127.0.0.1:${stub.port}/stub/script`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ model, responses }) });
interface Asked { path: string; model?: string; input?: string; voice?: string; messages?: { role: string; content: unknown }[] }
const requests = async () => (await (await fetch(`http://127.0.0.1:${stub.port}/stub/requests`)).json()) as Asked[];
const voiced = async () => (await requests()).filter((request) => request.path === "/v1/audio/speech");

async function localServer(context: TestContext, database: Record<string, string>, variables: Record<string, string> = {}) {
  const data = mkdtempSync(join(tmpdir(), "workspace-read-aloud-"));
  const server = await compose(readConfig({
    ...database, WORKSPACE_DATA: data, WORKSPACE_TESTING: "1", WORKSPACE_WORKER_INTERVAL: "50",
    WORKSPACE_MODULES: "files,drive,office,admin,organization,authorization,models,modelsfixture,copilot", ...variables,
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
  const setting = async (key: string, value: unknown, lock?: string) => {
    const own = ((await capability("admin.setting.list", { scope: "organization" })).body as { key: string; own?: { version: number } }[]).find((entry) => entry.key === key);
    const changed = await capability("admin.setting.change", { key, value, ...(lock ? { lock } : {}), expectedVersion: own?.own?.version ?? 0 });
    assert.equal(changed.status, 200, JSON.stringify(changed.body));
  };
  /** The stand-in as the organization's models, as an administrator connects them in Admin › Apps › AI models. */
  const connect = async (kinds: [string, string][], extra: object = {}) => {
    const made = await capability("models.connection.create", { preset: "openai-compatible", name: "Stand-in", address: stub.url, key: KEY, ...extra });
    assert.equal(made.status, 200, JSON.stringify(made.body));
    assert.equal((await capability("models.connection.test", { id: made.body.id })).body.ok, true);
    for (const [kind, model] of kinds) assert.equal((await capability("models.default.set", { kind, model: { connection: made.body.id, model } })).status, 200);
    // Defaults are proposals (decision 0054): the features they can serve are turned on with them.
    await turnOnWithDefaults(capability);
    return made.body.id as string;
  };
  const state = async (input: object = {}) => (await capability("models.speech.get", { use: SPEECH, ...input })).body as { state: string; engine?: string; engines: string[]; reason?: string; maxCharacters: number };
  const offered = async (id: string) => ((await call("GET", "/workspace-api/capabilities")).body as { id: string; availability: { state: string } }[]).find((entry) => entry.id === id)!.availability.state;
  /** Asks Copilot and waits for the run to end. */
  const ask = async (prompt: string) => {
    const started = await capability("copilot.run.start", { prompt });
    assert.equal(started.status, 200, JSON.stringify(started.body));
    for (let tries = 0; tries < 400; tries++) {
      const { run } = (await capability("copilot.run.read", { id: started.body.id })).body as { run: { id: string; state: string; answer: string; steps: { capability: string; outcome: string }[] } };
      if (["done", "failed", "cancelled"].includes(run.state)) return run;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    return assert.fail(`run ${started.body.id} did not end`);
  };
  return { call, capability, mcp, tools, setting, connect, state, offered, ask };
}

copilotScenario("V5-05: a speech model reads where one is configured, else the device's own voice where the organization allows engines on the device; nothing reads otherwise, with the reason (VOI-022, VOI-040)", async (context, db) => {
  const { capability, mcp, tools, setting, connect, state, offered } = await localServer(context, db);
  // Nothing is configured: no model reads, and a device without a voice of its own has nothing to read with.
  const nothing = await state();
  assert.deepEqual([nothing.state, nothing.engine, nothing.engines, nothing.maxCharacters], ["unavailable", undefined, ["server", "device"], 4096]);
  assert.match(nothing.reason!, /Copilot answers read aloud is turned off for your organization\. An administrator can turn it on in Admin › Apps › AI models and policies › Features\. This device has no voice of its own/);
  assert.equal(await offered("copilot.run.speak"), "not_enabled");
  assert.ok(!(await tools()).includes("copilot_run_speak"));
  // The device's own voice reads without any model, since the organization allows engines on the device unless it turns them off.
  assert.deepEqual([(await state({ voices: ["device"] })).state, (await state({ voices: ["device"] })).engine], ["ready", "device"]);
  const viaMcp = await mcp("tools/call", { name: "models_speech_get", arguments: { use: SPEECH, voices: ["device"] } });
  assert.deepEqual([JSON.parse(viaMcp.content![0].text).engine, viaMcp.isError], ["device", undefined]);
  // A voice of the device maker's service is not one the organization allowed.
  assert.equal((await state({ voices: ["vendor"] })).state, "unavailable");
  await setting("models.voice.onDevice", false);
  const forbidden = await state({ voices: ["device", "vendor"] });
  assert.deepEqual([forbidden.state, forbidden.engines], ["unavailable", ["server"]]);
  assert.match(forbidden.reason!, /does not allow the device's own voice; an administrator allows it in Admin › Apps › Models/);
  await setting("models.voice.onDevice", true);

  // An administrator chooses a speech model: it reads, before the device does, and the answer can be asked for.
  await connect([["speech", "tts-1"], ["transcription", "whisper-1"]]);
  assert.deepEqual([(await state({ voices: ["device"] })).engine, (await state()).engine], ["server", "server"]);
  assert.equal(await offered("copilot.run.speak"), "ready");
  assert.ok((await tools()).includes("copilot_run_speak"));
  // A person who prefers their device for voice is read to by it, where it has a voice.
  assert.equal((await capability("models.voice.set", { use: "copilot.voice", engine: "device" })).status, 200);
  assert.deepEqual([(await state({ voices: ["device"] })).engine, (await state()).engine], ["device", "server"]);
  assert.equal((await capability("models.voice.set", { use: "copilot.voice", engine: null })).status, 200);
  // Speech kept in the company: a cloud model reads nothing aloud either, and the device still may.
  await setting("models.voice.companyOnly", true);
  const kept = await state();
  assert.equal(kept.state, "unavailable");
  assert.match(kept.reason!, /keeps speech in the company, and Stand-in is not one of its own servers.*allows the device's own voice/);
  assert.equal((await state({ voices: ["device"] })).engine, "device");
  assert.equal(await offered("copilot.run.speak"), "unavailable");
  await setting("models.voice.companyOnly", false);
  // The use has its own switch, like every use.
  const use = ((await capability("models.use.list")).body.uses as { id: string; version: number; label: string; kind: string }[]).find((entry) => entry.id === SPEECH)!;
  assert.deepEqual([use.label, use.kind], ["Copilot answers read aloud", "speech"]);
  assert.equal((await capability("models.use.update", { use: SPEECH, expectedVersion: use.version, enabled: false })).status, 200);
  assert.deepEqual([(await state()).state, await offered("copilot.run.speak")], ["unavailable", "not_enabled"]);
  // Only a use that reads aloud is asked about.
  assert.equal((await capability("models.speech.get", { use: "copilot.voice" })).status, 400);
  assert.equal((await capability("models.speech.get", { use: "copilot.nothing" })).status, 404);
});

copilotScenario("V5-05: a voice of the device maker's service reads only where the deployment lists it and the organization turned its switch on, and never where speech stays in the company (VOI-007)", async (context, db) => {
  const { setting, state } = await localServer(context, db, { WORKSPACE_MODELS_VOICE_ENGINES: "server,device,vendor" });
  // Listed by the deployment and still off: the organization has not turned the maker's service on.
  assert.deepEqual([(await state({ voices: ["vendor"] })).state, (await state({ voices: ["vendor"] })).engines], ["unavailable", ["server", "device"]]);
  await setting("models.voice.vendorService", true);
  assert.deepEqual([(await state({ voices: ["vendor"] })).engine, (await state({ voices: ["vendor"] })).engines], ["vendor", ["server", "device", "vendor"]]);
  // A voice that stays on the device is taken first.
  assert.equal((await state({ voices: ["vendor", "device"] })).engine, "device");
  await setting("models.voice.companyOnly", true);
  assert.equal((await state({ voices: ["vendor"] })).state, "unavailable");
});

copilotScenario("V5-06, V5-07: the speech model is sent the answer's text alone, over HTTP and MCP: no call Copilot made, nothing a call gave back, no prompt; usage keeps the attempt and no word (VOI-022, VOI-011)", async (context, db) => {
  const { capability, mcp, setting, connect, ask } = await localServer(context, db);
  await connect([["chat", "gpt-4.1"], ["speech", "tts-1"]]);
  // A file whose name a call of Copilot's reads: it is in the tool's answer, never in what is read aloud.
  assert.equal((await capability("office.document.create", { kind: "sheet", name: "CONFIDENTIAL-PLAN", rows: [["Item"], ["Rent"]] })).status, 200);
  await script([{ toolCalls: [{ name: "drive_file_list", arguments: {} }] }, { text: "You have **one** file. It is a [sheet](https://example.test/s).\n\n```\nid: 1\n```" }]);
  const run = await ask("Which files do I have? Keep this between us.");
  assert.deepEqual([run.state, run.steps.map((step) => [step.capability, step.outcome])], ["done", [["drive.file.list", "done"]]]);
  // The model that answered did read the file's name, from the call.
  assert.match(JSON.stringify((await requests()).filter((request) => request.path === "/v1/chat/completions").at(-1)!.messages), /CONFIDENTIAL-PLAN/);

  const spoken = await capability("copilot.run.speak", { id: run.id });
  assert.equal(spoken.status, 200, JSON.stringify(spoken.body));
  const audio = Buffer.from(spoken.body.audio, "base64");
  assert.deepEqual([spoken.body.run, spoken.body.mediaType, spoken.body.size, spoken.body.characters, spoken.body.complete, audio.subarray(0, 4).toString("latin1")], [run.id, "audio/wav", audio.length, 33, true, "RIFF"]);
  const viaMcp = await mcp("tools/call", { name: "copilot_run_speak", arguments: { id: run.id } });
  assert.ok(!viaMcp.isError, JSON.stringify(viaMcp));
  assert.deepEqual([JSON.parse(viaMcp.content![0].text).mediaType, JSON.parse(viaMcp.content![0].text).characters], ["audio/wav", 33]);
  // Exactly the answer's words, with the organization's voice, twice: once for each way in.
  assert.deepEqual((await voiced()).map((request) => [request.model, request.input, request.voice]), [["tts-1", "You have one file. It is a sheet.", "alloy"], ["tts-1", "You have one file. It is a sheet.", "alloy"]]);
  assert.doesNotMatch(JSON.stringify(await voiced()), /CONFIDENTIAL|between us|drive|example\.test|id: 1/);

  // An organization's voice and its limit on what is read at once.
  await setting("models.speech.voice", "verse");
  await setting("models.speech.maxCharacters", 200);
  const long = Array.from({ length: 12 }, (_, index) => `Sentence number ${index + 1} of the long answer ends here.`).join(" ");
  await script([{ text: long }]);
  const second = await ask("Say a lot.");
  const part = (await capability("copilot.run.speak", { id: second.id })).body;
  const sent = (await voiced()).at(-1)!;
  assert.deepEqual([part.complete, part.characters, sent.voice, long.startsWith(sent.input!), /ends here\.$/.test(sent.input!)], [false, sent.input!.length, "verse", true, true]);
  assert.ok(sent.input!.length <= 200 && sent.input!.length >= 160, String(sent.input!.length));

  // A run still working is not read, and a run that is not the caller's is not found.
  await script([{ text: "A slow answer, written piece by piece, for as long as it takes.", delayMs: 200 }]);
  const working = await capability("copilot.run.start", { prompt: "Take your time." });
  const early = await capability("copilot.run.speak", { id: working.body.id });
  assert.deepEqual([early.status, early.body.code], [409, "conflict"]);
  assert.equal((await capability("copilot.run.cancel", { id: working.body.id })).status, 200);
  assert.equal((await capability("copilot.run.speak", { id: "no-such-run" })).status, 404);
  assert.equal((await voiced()).length, 3);

  const usage = (await capability("models.usage.list", { use: SPEECH })).body as { use: string; module: string; operation: string; model: string; outcome: string }[];
  assert.deepEqual(usage.map((entry) => [entry.use, entry.module, entry.operation, entry.model, entry.outcome]), Array.from({ length: 3 }, () => [SPEECH, "copilot", "speak", "tts-1", "done"]));
  assert.doesNotMatch(JSON.stringify(usage), /one file|Sentence number/);
});

copilotScenario("V5-08: reading each new answer aloud is off until a person turns it on for themselves, over HTTP and MCP, and an organization's lock holds (VOI-022, VOI-040)", async (context, db) => {
  const { capability, mcp, setting } = await localServer(context, db);
  assert.deepEqual((await capability("copilot.speech.get")).body, { readAloud: false, may: { readAloud: true } });
  assert.deepEqual((await capability("copilot.speech.set", { readAloud: true })).body, { readAloud: true, may: { readAloud: true } });
  assert.deepEqual((await capability("copilot.speech.get")).body, { readAloud: true, may: { readAloud: true } });
  const viaMcp = await mcp("tools/call", { name: "copilot_speech_set", arguments: { readAloud: null } });
  assert.deepEqual(JSON.parse(viaMcp.content![0].text), { readAloud: false, may: { readAloud: true } });
  assert.deepEqual(JSON.parse((await mcp("tools/call", { name: "copilot_speech_get", arguments: {} })).content![0].text), { readAloud: false, may: { readAloud: true } });
  assert.equal((await capability("copilot.speech.set", { readAloud: "yes" })).status, 400);
  // An organization that wants no answers read by themselves locks the choice.
  assert.equal((await capability("copilot.speech.set", { readAloud: true })).status, 200);
  await setting("copilot.readAloud", false, "Shared offices.");
  assert.deepEqual((await capability("copilot.speech.get")).body, { readAloud: false, may: { readAloud: false } });
  const refused = await capability("copilot.speech.set", { readAloud: true });
  assert.deepEqual([refused.status, refused.body.code], [403, "forbidden"]);
});
