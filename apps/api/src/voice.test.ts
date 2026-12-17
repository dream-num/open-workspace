import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { request as httpRequest } from "node:http";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { mkdtempSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, beforeEach, test, type TestContext } from "node:test";
import { VOICE_PROTOCOL, VOICE_ROUTE, VOICE_SESSIONS_ROUTE, VOICE_TRANSCRIPTIONS_ROUTE, voiceSessionEndRoute, type VoiceServerMessage, type VoiceSessionStart } from "@open-workspace/core/voice";
import { removeTestDirectory } from "@open-workspace/database/testing/directory";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { readConfig } from "@open-workspace/server-core/config";
import { compose } from "./server.ts";
import { accountsServer, PAGE, type Headers, turnOnWithDefaults } from "./testing.ts";

/*
 * Voice input through the server's ways in (V1, V4): the session's start over HTTP, the audio over the WebSocket, a
 * whole recording, the device's sessions, the settings as capabilities over HTTP and MCP, usage and the audit. The
 * speech service is the stand-in of tests/support: no real provider is called, no real key is used, and the audio is
 * silence the stand-in is told the words of.
 */

const USE = "modelsfixture.voice";
const SPEECH_KEY = "stub-speech-key-for-tests";
let stub: { port: number; url: string; close(): Promise<void> };
before(async () => {
  const path = fileURLToPath(new URL("../../../tests/support/speech-stub.mjs", import.meta.url));
  const child = spawn(process.execPath, [path], { stdio: ["ignore", "pipe", "inherit"], env: { ...process.env, PORT: "0" } });
  const closed = once(child, "close");
  const lines = createInterface({ input: child.stdout });
  const [line] = await once(lines, "line");
  const { port } = JSON.parse(line) as { port: number };
  stub = { port, url: `http://127.0.0.1:${port}/v1`, async close() { child.kill(); await closed; } };
});
after(() => stub?.close());
beforeEach(() => fetch(`http://127.0.0.1:${stub.port}/stub/reset`, { method: "POST" }));
const post = (path: string, body: object) => fetch(`http://127.0.0.1:${stub.port}${path}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
const asked = async () => await (await fetch(`http://127.0.0.1:${stub.port}/stub/requests`)).json() as { path: string; model?: string; language?: string; seconds?: number; committed?: boolean; rate?: number; turnDetection?: unknown; prompt?: string }[];

/** Seconds of 16-bit PCM at 16 kHz: silence, which the stand-in takes for speech. */
const audio = (seconds: number) => Buffer.alloc(Math.round(seconds * 32_000));

async function localServer(context: TestContext, kind: "sqlite" | "postgres" = "sqlite", variables: Record<string, string> = {}) {
  const postgres = kind === "postgres" ? await startTestPostgres() : undefined;
  const url = await postgres?.database();
  const data = mkdtempSync(join(tmpdir(), "workspace-voice-"));
  const server = await compose(readConfig({ WORKSPACE_DATABASE: kind, WORKSPACE_DATABASE_URL: url, WORKSPACE_DATA: data, WORKSPACE_TESTING: "1", WORKSPACE_WORKER_INTERVAL: "50", WORKSPACE_MODULES: "admin,models,modelsfixture", ...variables }));
  await server.app.listen({ port: 0, host: "127.0.0.1" });
  const port = (server.app.server.address() as AddressInfo).port;
  context.after(async () => { await server.close(); await postgres?.stop(); removeTestDirectory(data); });
  const seen: string[] = [];
  const call = async (method: "GET" | "POST", url: string, payload?: object | Buffer, headers: Record<string, string> = {}) => {
    const response = await server.app.inject({ method, url, payload, headers });
    seen.push(response.body);
    return { status: response.statusCode, body: response.body ? response.json() : undefined };
  };
  const capability = (id: string, input: object = {}) => call("POST", `/workspace-api/capabilities/${id}`, input);
  const mcp = async (method: string, params: object) => {
    const response = await server.app.inject({
      method: "POST", url: "/workspace-api/mcp?toolsets=all", payload: { jsonrpc: "2.0", id: 1, method, params }, headers: { host: "127.0.0.1:3010", accept: "application/json, text/event-stream" },
    });
    seen.push(response.body);
    return response.json().result as { tools: { name: string }[]; nextCursor?: string; content: { text: string }[]; isError?: boolean };
  };
  /** A connection to the stand-in, tested, whose model becomes the default for speech recognition. */
  async function connect(preset: "openai" | "openai-compatible", model: string, extra: object = {}) {
    const made = await capability("models.connection.create", { preset, name: preset === "openai" ? "Cloud speech" : "Own speech server", address: stub.url, key: SPEECH_KEY, ...extra });
    assert.equal(made.status, 200, JSON.stringify(made.body));
    assert.equal((await capability("models.connection.test", { id: made.body.id })).body.ok, true);
    assert.equal((await capability("models.default.set", { kind: "transcription", model: { connection: made.body.id, model } })).status, 200);
    // A default is only proposed (decision 0054): the voice input it can serve is turned on with it.
    await turnOnWithDefaults(capability);
    return made.body.id as string;
  }
  const setting = async (key: string, value: unknown) => {
    const own = ((await capability("admin.setting.list", { scope: "organization" })).body as { key: string; own?: { version: number } }[]).find((entry) => entry.key === key);
    const changed = await capability("admin.setting.change", { key, value, expectedVersion: own?.own?.version ?? 0 });
    assert.equal(changed.status, 200, JSON.stringify(changed.body));
  };
  const start = (body: object = {}) => call("POST", VOICE_SESSIONS_ROUTE, { use: USE, ...body });
  const audit = async () => ((await capability("admin.audit.list", { capability: "models.voice.session" })).body as { outcome: string; actor: { id: string }; operation: Record<string, unknown> }[]);
  const usage = async () => (await capability("models.usage.list", { use: USE })).body as { operation: string; connection: string; model: string; audioSeconds?: number; outcome: string }[];

  /** One session on the WebSocket: what the server sent, and the ways to speak into it. */
  async function listen(session: VoiceSessionStart, protocolVersion = 1) {
    assert.equal(session.engine, "server");
    const socket = new WebSocket(`ws://127.0.0.1:${port}${VOICE_ROUTE}`, [VOICE_PROTOCOL]);
    socket.binaryType = "arraybuffer";
    const messages: VoiceServerMessage[] = [];
    let wake = () => {};
    let closed = false;
    socket.onmessage = (event) => { messages.push(JSON.parse(String(event.data)) as VoiceServerMessage); seen.push(String(event.data)); wake(); };
    const ended = new Promise<void>((resolve) => { socket.onclose = () => { closed = true; wake(); resolve(); }; });
    await new Promise<void>((resolve, reject) => { socket.onopen = () => resolve(); socket.onerror = () => reject(new Error("The WebSocket did not open.")); });
    socket.send(JSON.stringify({ type: "start", ticket: (session as { ticket: string }).ticket, format: "pcm16", version: protocolVersion }));
    const until = async <T extends VoiceServerMessage["type"]>(type: T) => {
      for (;;) {
        const found = messages.find((message) => message.type === type || message.type === "error");
        if (found) return found as Extract<VoiceServerMessage, { type: T }>;
        if (closed) throw new Error(`The socket closed before ${type} came: ${JSON.stringify(messages)}`);
        await new Promise<void>((resolve) => { wake = resolve; });
      }
    };
    /** Audio in frames of 100 ms, as a client sends it. */
    const say = (seconds: number) => { const pcm = audio(seconds); for (let at = 0; at < pcm.length; at += 3200) socket.send(pcm.subarray(at, at + 3200)); };
    return { socket, messages, until, say, ended, send: (message: object) => socket.send(JSON.stringify(message)) };
  }
  return { server, port, call, capability, mcp, connect, setting, start, audit, usage, listen, seen };
}

test("until voice input is turned on with a speech model the microphone says why; an administrator does that and the next try works, with no restart (VAT-05)", async (context) => {
  const { capability, start, connect, listen } = await localServer(context);
  const before = (await capability("models.voice.get", { use: USE })).body;
  assert.deepEqual([before.state, before.refusal], ["unavailable", "off"]);
  assert.match(before.reason, /Test voice input is turned off for your organization.*An administrator can turn it on in Admin › Apps › AI models and policies › Features/);
  assert.deepEqual([before.engines, before.ending, before.silenceSeconds, before.maxSeconds], [["server", "device"], "send", 0, 120]);
  const refused = await start();
  assert.deepEqual([refused.status, refused.body.code, refused.body.detail], [403, "not_enabled", { voice: "off", resolution: "not_enabled" }]);

  await connect("openai-compatible", "whisper-1");
  assert.deepEqual([(await capability("models.voice.get", { use: USE })).body.state, (await capability("models.voice.get", { use: USE })).body.engine], ["ready", "server"]);
  const started = await start();
  assert.equal(started.status, 200, JSON.stringify(started.body));
  // A model that answers at the end: no words while speaking.
  assert.deepEqual([started.body.engine, started.body.partials, started.body.maxSeconds, started.body.ending, started.body.silenceSeconds], ["server", false, 120, "send", 0]);
  const session = await listen(started.body);
  await session.until("ready");
  session.say(1);
  session.send({ type: "stop" });
  assert.equal((await session.until("done")).text, "Remind the team about the review on Friday.");
  await session.ended;
  assert.equal((await start({ use: "modelsfixture.summary" })).status, 400, "a use of another kind is not a microphone's");
  assert.equal((await start({ use: "chat.voice" })).status, 404);
});

test("a streaming session gives words while audio arrives and the text at the end; usage counts seconds and the audit names no word (VAT-16)", async (context) => {
  const { start, connect, listen, usage, audit, seen } = await localServer(context);
  const connection = await connect("openai", "gpt-realtime-whisper");
  await post("/stub/say", { text: "Budget numbers for Hedy Lamarr are ready." });
  const started = await start({ language: "en-GB", hints: ["Hedy Lamarr"] });
  assert.deepEqual([started.status, started.body.partials, started.body.language], [200, true, "en-GB"]);
  const session = await listen(started.body);
  assert.equal((await session.until("ready")).session, started.body.session);
  session.say(2);
  const partial = await session.until("partial");
  assert.ok("Budget numbers for Hedy Lamarr are ready.".startsWith(partial.text), partial.text);
  session.send({ type: "stop", ending: "review" });
  const done = await session.until("done");
  assert.deepEqual([done.text, done.seconds, done.limit], ["Budget numbers for Hedy Lamarr are ready.", 2, undefined]);
  assert.deepEqual(session.messages.filter((message) => message.type === "final").map((message) => message.text), ["Budget numbers for Hedy Lamarr are ready."]);
  await session.ended;

  // The engine was asked for the language, at its rate, with its own turn detection off: the page decides the end.
  const [realtime] = (await asked()).filter((entry) => entry.path === "/v1/realtime");
  assert.deepEqual([realtime.model, realtime.language, realtime.rate, realtime.turnDetection, realtime.committed], ["gpt-realtime-whisper", "en", 24_000, null, true]);
  assert.ok(Math.abs(realtime.seconds! - 2) < 0.01, String(realtime.seconds));

  const [used] = await usage();
  assert.deepEqual([used.operation, used.connection, used.model, used.audioSeconds, used.outcome], ["transcribe", connection, "gpt-realtime-whisper", 2, "done"]);
  const [record] = await audit();
  assert.deepEqual([record.outcome, record.actor.id], ["done", "local-user"]);
  assert.deepEqual(record.operation, { resource: { workspace: "default", type: "models.voice.session", id: started.body.session }, use: USE, engine: "server", ending: "reviewed", seconds: 2, connection, model: "gpt-realtime-whisper" });
  // Neither the audit nor the usage holds what was said, and the key reached no answer.
  const kept = JSON.stringify([await audit(), await usage()]);
  assert.ok(!kept.includes("Budget") && !kept.includes("Hedy"));
  assert.ok(!seen.join("\n").includes(SPEECH_KEY));
});

test("cancel sends nothing more; a ticket opens one session, once, in time; a third session is refused (VOI-005, VOI-052)", async (context) => {
  const { start, connect, listen, audit, usage } = await localServer(context);
  await connect("openai", "gpt-realtime-whisper");
  const begun = await start();
  assert.equal(begun.status, 200, JSON.stringify(begun.body));
  const first = begun.body as VoiceSessionStart;
  const session = await listen(first);
  await session.until("ready");
  session.say(1);
  await session.until("partial");
  session.send({ type: "cancel" });
  await session.ended;
  assert.ok(!session.messages.some((message) => message.type === "final" || message.type === "done"));
  assert.deepEqual([(await audit())[0].operation.ending, (await audit())[0].operation.seconds, (await usage())[0].outcome], ["cancelled", 1, "cancelled"]);

  // The ticket was used: a second socket with it is told so.
  const again = await listen(first);
  const refused = await again.until("ready");
  assert.deepEqual([refused.type, (refused as { code?: string }).code], ["error", "forbidden"]);
  await again.ended;
  // Another version of the protocol is said to be another.
  const next = await start();
  assert.equal(next.status, 200, JSON.stringify(next.body));
  const other = await listen(next.body, 2);
  assert.match((await other.until("ready") as unknown as { message: string }).message, /version 1/);
  await other.ended;

  const one = await listen((await start()).body);
  const two = await listen((await start()).body);
  await Promise.all([one.until("ready"), two.until("ready")]);
  const third = await start();
  assert.deepEqual([third.status, third.body.code, third.body.detail.voice], [429, "rate_limited", "too_many"]);
  one.send({ type: "cancel" });
  await one.ended;
  assert.equal((await start()).status, 200, "a place came free");
  two.send({ type: "cancel" });
  await two.ended;
});

test("speech kept in the company never reaches a cloud model, and a private server serves it (VAT-10, VAT-06)", async (context) => {
  const { capability, start, connect, listen, setting, usage } = await localServer(context);
  const cloud = await connect("openai", "gpt-realtime-whisper");
  await setting("models.voice.companyOnly", true);
  const state = (await capability("models.voice.get", { use: USE })).body;
  assert.deepEqual([state.state, state.refusal], ["unavailable", "policy"]);
  assert.match(state.reason, /keeps speech in the company, and Cloud speech is not one of its own servers/);
  const refused = await start();
  assert.deepEqual([refused.status, refused.body.code, refused.body.detail.voice], [403, "forbidden", "policy"]);
  assert.deepEqual((await asked()).filter((entry) => entry.path !== "/v1/models"), [], "the cloud engine was never called");

  // The use moves to the company's own server: the same call works, and usage shows the new connection.
  const own = await connect("openai-compatible", "whisper-1", { private: true });
  const use = ((await capability("models.use.list")).body.uses as { id: string; version: number }[]).find((entry) => entry.id === USE)!;
  assert.equal((await capability("models.use.update", { use: USE, expectedVersion: use.version, model: { connection: own, model: "whisper-1" }, fallbacks: [{ connection: cloud, model: "gpt-realtime-whisper" }] })).status, 200);
  const session = await listen((await start()).body);
  await session.until("ready");
  session.say(1.5);
  session.send({ type: "stop" });
  await session.until("done");
  await session.ended;
  assert.deepEqual((await usage()).map((entry) => [entry.connection, entry.model, entry.audioSeconds]), [[own, "whisper-1", 1.5]]);
  assert.deepEqual((await asked()).filter((entry) => entry.path === "/v1/realtime"), []);
});

test("a speech budget that is used up refuses voice input with the reason (VAT-12)", async (context) => {
  const { capability, start, connect, listen, setting } = await localServer(context);
  await connect("openai", "gpt-realtime-whisper");
  await setting("models.voice.monthlySeconds", 2);
  const session = await listen((await start()).body);
  await session.until("ready");
  session.say(2);
  session.send({ type: "stop" });
  await session.until("done");
  await session.ended;
  const refused = await start();
  assert.deepEqual([refused.status, refused.body.code, refused.body.detail.voice], [429, "rate_limited", "budget"]);
  assert.match(refused.body.message, /speech budget for this month is used up \(2 of 2 seconds\)\. Typing still works/);
  assert.equal((await capability("models.voice.get", { use: USE })).body.refusal, "budget");
  // The budget is of speech alone: another kind of use is not held to it.
  assert.notEqual((await capability("modelsfixture.text.summarize", { text: "x" })).status, 429);
});

test("the longest duration ends the session with what was said; Chinese is joined without spaces; a use turned off refuses (VOI-004, VAT-13)", async (context) => {
  const { capability, start, connect, listen, setting, audit } = await localServer(context);
  await connect("openai", "gpt-realtime-whisper");
  await setting("models.voice.maxSeconds", 5);
  await post("/stub/say", { language: "zh", text: "我们明天用 React 写页面，然后开会。" });
  const started = (await start({ language: "zh-CN" })).body;
  assert.equal(started.maxSeconds, 5);
  const session = await listen(started);
  await session.until("ready");
  session.say(7);
  const done = await session.until("done");
  assert.deepEqual([done.text, done.seconds, done.limit], ["我们明天用 React 写页面，然后开会。", 5, true]);
  await session.ended;
  assert.equal((await asked()).find((entry) => entry.path === "/v1/realtime")!.language, "zh");
  assert.deepEqual([(await audit())[0].operation.ending, (await audit())[0].operation.seconds], ["limit", 5]);

  const use = ((await capability("models.use.list")).body.uses as { id: string; version: number }[]).find((entry) => entry.id === USE)!;
  await capability("models.use.update", { use: USE, expectedVersion: use.version, enabled: false });
  const off = await start();
  assert.deepEqual([off.status, off.body.code, off.body.detail.voice], [403, "not_enabled", "off"]);
  assert.equal((await capability("models.voice.get", { use: USE })).body.refusal, "off");
});

test("an engine that fails in the middle ends the session with the reason, and what it heard is usage", async (context) => {
  const { start, connect, listen, audit, usage } = await localServer(context);
  await connect("openai", "gpt-realtime-whisper");
  await post("/stub/script", { responses: [{ realtime: "error", afterSeconds: 1 }] });
  const session = await listen((await start()).body);
  await session.until("ready");
  session.say(0.6);
  await session.until("partial");
  session.say(1.4);
  const failed = await session.until("done");
  assert.deepEqual([failed.type, (failed as unknown as { code: string }).code], ["error", "unavailable"]);
  await session.ended;
  assert.ok(session.messages.some((message) => message.type === "partial"), "what was recognized before reached the client");
  assert.deepEqual([(await audit())[0].outcome, (await audit())[0].operation.ending, (await usage())[0].outcome], ["unavailable", "failed", "failed"]);
});

test("a whole recording is turned into text under the same checks, by the route for clients without a WebSocket", async (context) => {
  const { call, connect, usage, audit } = await localServer(context);
  const route = `${VOICE_TRANSCRIPTIONS_ROUTE}?use=${USE}&language=en-US&hints=Ada,Grace`;
  // Not turned on yet: refused as a feature that is off.
  assert.equal((await call("POST", route, audio(1), { "content-type": "audio/L16;rate=16000" })).status, 403);
  await connect("openai-compatible", "whisper-1");
  const answer = await call("POST", route, audio(3), { "content-type": "audio/L16;rate=16000" });
  assert.deepEqual([answer.status, answer.body], [200, { text: "Remind the team about the review on Friday.", seconds: 3, language: "en-US" }]);
  const [request] = (await asked()).filter((entry) => entry.path === "/v1/audio/transcriptions");
  assert.deepEqual([request.model, request.language, request.prompt, request.seconds], ["whisper-1", "en", "Ada, Grace", 3]);
  assert.deepEqual([(await usage())[0].audioSeconds, (await audit())[0].operation.ending, (await audit())[0].operation.seconds], [3, "sent", 3]);
  // A provider that fails is the answer's reason, and the audit's.
  await post("/stub/script", { responses: [{ status: 500 }] });
  assert.equal((await call("POST", route, audio(1), { "content-type": "audio/L16;rate=16000" })).status, 503);
  const failed = (await audit())[0].operation;
  assert.deepEqual([failed.ending, failed.model], ["failed", "whisper-1"]);
});

for (const kind of ["sqlite", "postgres"] as const) test(`${kind}: an encrypted conversation is heard on the device only, behind the organization's switch, and the device's session is audited without audio or text (VAT-11, V4)`, async (context) => {
  const { port, call, capability, mcp, start, connect, setting, audit, usage } = await localServer(context, kind);
  await connect("openai", "gpt-realtime-whisper");
  // Only the server's engines are allowed: the microphone of an encrypted conversation says why it is disabled.
  await setting("models.voice.onDevice", false);
  const none = await start({ encrypted: true, recognizers: ["device"] });
  assert.deepEqual([none.status, none.body.code, none.body.detail.voice], [403, "forbidden", "device_only"]);
  assert.match(none.body.message, /end-to-end encrypted.*does not allow recognition on the device.*Admin › Apps › Models/);
  const off = (await capability("models.voice.get", { use: USE, encrypted: true, recognizers: ["device"] })).body;
  assert.deepEqual([off.state, off.refusal, off.engines], ["unavailable", "device_only", ["server"]]);
  // A conversation that is not encrypted still has the server's engine.
  assert.equal((await capability("models.voice.get", { use: USE, recognizers: ["device"] })).body.engine, "server");
  // The limit says the same as the switch: the device taken out of the engines allowed.
  await setting("models.voice.onDevice", true);
  await setting("models.voice.engines", ["server"]);
  assert.equal((await start({ encrypted: true, recognizers: ["device"] })).body.detail.voice, "device_only");
  await setting("models.voice.engines", ["server", "device"]);

  // With engines on the device allowed: a browser without such a recognizer has none to offer, one with it listens itself.
  const without = await start({ encrypted: true });
  assert.equal(without.body.detail.voice, "device_only");
  assert.match(without.body.message, /this browser has no recognizer that works on the device/);
  await setting("models.voice.maxSeconds", 30);
  const started = await start({ encrypted: true, recognizers: ["device", "vendor"], language: "en-GB" });
  assert.deepEqual(started.body, { engine: "device", session: started.body.session, language: "en-GB", maxSeconds: 30, silenceSeconds: 0, ending: "send" }, "no ticket: there is no socket to open");
  // The same is said to a program that asks, over HTTP and over MCP.
  assert.equal((await capability("models.voice.get", { use: USE, encrypted: true, recognizers: ["device"] })).body.engine, "device");
  const asProgram = await mcp("tools/call", { name: "models_voice_get", arguments: { use: USE, encrypted: true, recognizers: ["device"] } });
  assert.deepEqual([JSON.parse(asProgram.content[0].text).state, JSON.parse(asProgram.content[0].text).engine], ["ready", "device"]);

  // The device's session has no way to bring audio or words: no ticket opens the socket, and its end takes neither.
  const socket = new WebSocket(`ws://127.0.0.1:${port}${VOICE_ROUTE}`, [VOICE_PROTOCOL]);
  const refusedSocket = new Promise<VoiceServerMessage>((resolve, reject) => { socket.onmessage = (event) => resolve(JSON.parse(String(event.data)) as VoiceServerMessage); socket.onerror = () => reject(new Error("The WebSocket did not open.")); });
  await new Promise<void>((resolve) => { socket.onopen = () => resolve(); });
  socket.send(JSON.stringify({ type: "start", ticket: started.body.session, format: "pcm16", version: 1 }));
  assert.deepEqual([(await refusedSocket).type, ((await refusedSocket) as { code: string }).code], ["error", "forbidden"]);
  const route = voiceSessionEndRoute(started.body.session);
  assert.equal((await call("POST", route, { outcome: "heard", seconds: 0.2 })).status, 400);
  // A report is a few words about the session: a body that could hold a recording is refused unread.
  assert.equal((await call("POST", route, { outcome: "sent", seconds: 0.2, audio: Buffer.alloc(3000).toString("base64") })).status, 413);
  await new Promise((resolve) => setTimeout(resolve, 300));
  // What a client adds beyond the outcome is dropped where the request is read, before anything keeps it.
  assert.deepEqual((await call("POST", route, { outcome: "sent", seconds: 0.2, text: "the words that were said" })).body, { ended: started.body.session });
  assert.equal((await call("POST", route, { outcome: "sent", seconds: 1 })).status, 404, "a session ends once");
  const [record] = await audit();
  assert.deepEqual([record.outcome, record.operation], ["done", { resource: { workspace: "default", type: "models.voice.session", id: started.body.session }, use: USE, engine: "device", ending: "sent", seconds: 0.2 }]);
  assert.deepEqual(await asked(), (await asked()).filter((entry) => entry.path === "/v1/models"), "no audio reached the server's engine");
  assert.deepEqual(await usage(), [], "recognition on the device is not usage of a model");

  // The audit holds no longer a duration than the session was open, whatever the device says, and why it failed
  // only as one of the public codes: a recognizer's own message could repeat what was said.
  const long = (await start({ encrypted: true, recognizers: ["device"] })).body;
  assert.equal((await call("POST", voiceSessionEndRoute(long.session), { outcome: "limit", seconds: 3000 })).status, 200);
  const failing = (await start({ encrypted: true, recognizers: ["device"] })).body;
  assert.equal((await call("POST", voiceSessionEndRoute(failing.session), { outcome: "failed", seconds: 0, error: "unsupported" })).status, 200);
  const unnamed = (await start({ encrypted: true, recognizers: ["device"] })).body;
  assert.equal((await call("POST", voiceSessionEndRoute(unnamed.session), { outcome: "failed", seconds: 0, error: "the words that were said" })).status, 200);
  const records = await audit();
  const of = (id: string) => records.find((entry) => entry.operation.resource && (entry.operation.resource as { id: string }).id === id)!;
  assert.deepEqual([of(long.session).operation.ending, (of(long.session).operation.seconds as number) < 5], ["limit", true]);
  assert.deepEqual([of(failing.session).outcome, of(failing.session).operation.ending], ["unsupported", "failed"]);
  assert.equal(of(unnamed.session).outcome, "unavailable");
  assert.ok(!JSON.stringify(records).includes("words that were said"));

  // A person may prefer the device where both are allowed, and a client without a recognizer still gets the server's.
  assert.equal((await capability("models.voice.set", { use: USE, engine: "device" })).status, 200);
  assert.equal((await capability("models.voice.get", { use: USE, recognizers: ["device"] })).body.engine, "device");
  const preferred = await start({ recognizers: ["device"] });
  assert.equal(preferred.body.engine, "device");
  await call("POST", voiceSessionEndRoute(preferred.body.session), { outcome: "cancelled", seconds: 0 });
  assert.equal((await start({})).body.engine, "server", "a client without a recognizer falls back to the server's");
});

for (const kind of ["sqlite", "postgres"] as const) test(`${kind}: the vendor's service is offered only where the deployment lists it and the organization turned its switch on, and never for an encrypted conversation (VOI-007, V4)`, async (context) => {
  // A deployment that lists nothing of its own does not offer the vendor's service, whatever an organization switches.
  const plain = await localServer(context, kind);
  await plain.connect("openai", "gpt-realtime-whisper");
  await plain.setting("models.voice.vendorService", true);
  assert.equal((await plain.capability("models.voice.set", { use: USE, engine: "vendor" })).status, 200);
  assert.deepEqual((await plain.capability("models.voice.get", { use: USE, recognizers: ["vendor"] })).body.engines, ["server", "device"]);
  assert.equal((await plain.start({ recognizers: ["vendor"] })).body.engine, "server");
  const refusedLimit = await plain.capability("admin.setting.change", { key: "models.voice.engines", value: ["server", "device", "vendor"], expectedVersion: 0 });
  assert.deepEqual([refusedLimit.status, refusedLimit.body.code], [403, "forbidden"], "an organization only shortens the deployment's list");

  const { call, capability, mcp, start, connect, setting, audit } = await localServer(context, kind, { WORKSPACE_MODELS_VOICE_ENGINES: "server,device,vendor" });
  await connect("openai", "gpt-realtime-whisper");
  const listed = ((await capability("admin.setting.list", { scope: "organization" })).body as { key: string; type: string; narrows?: boolean; effective: { value: unknown; source: string } }[]);
  const entry = (key: string) => { const { type, narrows, effective } = listed.find((setting) => setting.key === key)!; return { type, narrows: Boolean(narrows), value: effective.value, source: effective.source }; };
  assert.deepEqual(entry("models.voice.onDevice"), { type: "boolean", narrows: true, value: true, source: "default" });
  assert.deepEqual(entry("models.voice.vendorService"), { type: "boolean", narrows: false, value: false, source: "default" });
  assert.deepEqual(entry("models.voice.engines"), { type: "list", narrows: true, value: ["server", "device", "vendor"], source: "environment" });

  // Off unless an administrator turns it on: the person's preference for it changes nothing.
  assert.equal((await capability("models.voice.set", { use: USE, engine: "vendor" })).status, 200);
  assert.deepEqual((await capability("models.voice.get", { use: USE, recognizers: ["vendor"] })).body.engines, ["server", "device"]);
  assert.equal((await start({ recognizers: ["vendor"] })).body.engine, "server");

  // The switch is a setting like every other: changed by a program over MCP as by Admin over HTTP, once the
  // organization has opened administration to programs.
  await setting("workspace.mcpAdministration", true);
  const tools: string[] = [];
  let cursor: string | undefined;
  do {
    const page = await mcp("tools/list", cursor ? { cursor } : {});
    tools.push(...page.tools.map((tool) => tool.name));
    cursor = page.nextCursor;
  } while (cursor);
  assert.ok(tools.includes("admin_setting_change"), "the switch is a tool");
  const changed = await mcp("tools/call", { name: "admin_setting_change", arguments: { key: "models.voice.vendorService", value: true, expectedVersion: 0 } });
  assert.ok(!changed.isError, changed.content[0].text);
  const on = await mcp("tools/call", { name: "models_voice_get", arguments: { use: USE, recognizers: ["vendor"] } });
  assert.deepEqual([JSON.parse(on.content[0].text).engines, JSON.parse(on.content[0].text).engine], [["vendor", "server", "device"], "vendor"]);
  const vendor = await start({ recognizers: ["vendor"] });
  assert.deepEqual([vendor.status, vendor.body.engine, vendor.body.ticket], [200, "vendor", undefined]);
  assert.equal((await call("POST", voiceSessionEndRoute(vendor.body.session), { outcome: "reviewed", seconds: 0 })).status, 200);
  const [record] = await audit();
  assert.deepEqual([record.operation.engine, record.operation.ending, record.operation.connection], ["vendor", "reviewed", undefined]);

  // The vendor hears, so it is no engine for an encrypted conversation, nor where speech stays in the company.
  const encrypted = await start({ encrypted: true, recognizers: ["vendor"] });
  assert.deepEqual([encrypted.status, encrypted.body.detail.voice], [403, "device_only"]);
  const both = await start({ encrypted: true, recognizers: ["vendor", "device"] });
  assert.equal(both.body.engine, "device");
  await call("POST", voiceSessionEndRoute(both.body.session), { outcome: "cancelled", seconds: 0 });
  await setting("models.voice.companyOnly", true);
  const kept = await start({ recognizers: ["vendor"] });
  assert.notEqual(kept.body.engine, "vendor");
  await setting("models.voice.companyOnly", false);

  // Turned off again, the next session does not get it.
  await setting("models.voice.vendorService", false);
  assert.equal((await start({ recognizers: ["vendor"] })).body.engine, "server");
});

test("a person's choices are capabilities over HTTP and MCP, and nothing offered to programs starts a session (VOI-040, VOI-042)", async (context) => {
  const { capability, mcp, connect, setting, start } = await localServer(context);
  await connect("openai", "gpt-realtime-whisper");
  const set = await capability("models.voice.set", { use: USE, ending: "review", silenceSeconds: 2, language: "zh-CN" });
  assert.deepEqual([set.status, set.body.ending, set.body.silenceSeconds, set.body.language, set.body.may], [200, "review", 2, "zh-CN", { ending: true, silence: true }]);
  const started = (await start()).body;
  assert.deepEqual([started.ending, started.silenceSeconds, started.language], ["review", 2, "zh-CN"]);
  assert.equal((await capability("models.voice.set", { use: USE, language: "not a language" })).status, 400);
  // null takes the organization's again.
  assert.deepEqual((await capability("models.voice.set", { use: USE, ending: null, silenceSeconds: null })).body.ending, "send");

  const tools: string[] = [];
  let cursor: string | undefined;
  do {
    const page = await mcp("tools/list", cursor ? { cursor } : {});
    tools.push(...page.tools.map((tool) => tool.name));
    cursor = page.nextCursor;
  } while (cursor);
  assert.ok(tools.includes("models_voice_get") && tools.includes("models_voice_set"), tools.filter((name) => name.includes("voice")).join());
  assert.deepEqual(tools.filter((name) => /voice.*(session|start|listen|transcri)/.test(name)), []);
  const over = await mcp("tools/call", { name: "models_voice_get", arguments: { use: USE } });
  assert.ok(!over.isError, over.content[0].text);
  assert.deepEqual([JSON.parse(over.content[0].text).state, JSON.parse(over.content[0].text).silenceSeconds], ["ready", 0]);
  const changed = await mcp("tools/call", { name: "models_voice_set", arguments: { use: USE, silenceSeconds: 3 } });
  assert.equal(JSON.parse(changed.content[0].text).silenceSeconds, 3);

  // The settings are the organization's like every setting, with where each value comes from.
  const listed = ((await capability("admin.setting.list", { scope: "organization" })).body as { key: string; effective: { value: unknown; source: string } }[]).filter((entry) => entry.key.startsWith("models.voice."));
  assert.deepEqual(listed.map((entry) => entry.key).sort(), ["models.voice.companyOnly", "models.voice.ending", "models.voice.engine", "models.voice.engines", "models.voice.language", "models.voice.maxSeconds", "models.voice.messageMaxSeconds", "models.voice.monthlySeconds", "models.voice.onDevice", "models.voice.shortcut", "models.voice.silence", "models.voice.tidy", "models.voice.vendorService"]);
  await setting("models.voice.silence", 2);
  assert.deepEqual(listed.find((entry) => entry.key === "models.voice.engines")!.effective, { key: "models.voice.engines", value: ["server", "device"], source: "default" });
});

test("voice sessions require a person with write access and bind tickets to the workspace, caller, grant and page origin", { timeout: 60_000 }, async context => {
  const { server, database, capability, person, app, call, organization } = await accountsServer(context, {
    WORKSPACE_MODULES: "admin,models,modelsfixture", WORKSPACE_WORKER: "embedded", WORKSPACE_WORKER_INTERVAL: "50", WORKSPACE_TESTING: "1",
  });
  const ada = await person("ada", "owner");
  await database.accounts.addAdministrator("ada@example.com", Date.now());
  await database.accounts.claimAdministrator("ada@example.com", "ada");
  const grace = await person("grace", "member");
  await organization("other", "Other");
  const remote = await person("outside", "owner", "other");
  const readOnly = await app("reader", ada, "read");
  const writer = await app("writer", ada, "read write");
  const start = (headers: Headers, extra = {}) => call("POST", VOICE_SESSIONS_ROUTE, { use: USE, ...extra }, headers);
  const payload = { outcome: "sent", seconds: 0 };
  // Voice input is the page's: an app acting for Ada, with write or not, cannot start a session (AGP-070).
  for (const program of [writer.headers, readOnly.headers]) {
    const refused = await start(program, { encrypted: true, recognizers: ["device"] });
    assert.equal(refused.status, 403, JSON.stringify(refused.body));
  }
  const device = await start(ada, { encrypted: true, recognizers: ["device"] });
  assert.equal(device.status, 200, JSON.stringify(device.body));
  assert.equal((await call("POST", voiceSessionEndRoute(device.body.session), payload, grace)).status, 404);
  assert.equal((await call("POST", voiceSessionEndRoute(device.body.session), payload, ada)).status, 200);
  assert.equal((await start({})).status, 401);
  const raw = await server.app.inject({ method: "POST", url: `${VOICE_TRANSCRIPTIONS_ROUTE}?use=${USE}`, headers: { "content-type": "audio/L16" }, payload: Buffer.alloc(1_100_000) });
  assert.equal(raw.statusCode, 401);

  const created = await capability("models.connection.create", { preset: "openai-compatible", name: "Local recognizer", address: stub.url, key: SPEECH_KEY }, ada);
  assert.equal(created.status, 200, JSON.stringify(created.body));
  await capability("models.connection.test", { id: created.body.id }, ada);
  await capability("models.default.set", { kind: "transcription", model: { connection: created.body.id, model: "whisper-1" } }, ada);
  await turnOnWithDefaults((id, input) => capability(id, input, ada));
  const begun = await start(ada);
  assert.equal(begun.status, 200, JSON.stringify(begun.body));
  await server.app.listen({ port: 0, host: "127.0.0.1" });
  const { port } = server.app.server.address() as AddressInfo;
  async function open(headers: Headers) {
    const socket = new WebSocket(`ws://127.0.0.1:${port}${VOICE_ROUTE}`, { protocols: [VOICE_PROTOCOL], headers });
    const first = new Promise<VoiceServerMessage>((resolve, reject) => {
      const timer = setTimeout(() => { socket.close(); reject(new Error("The voice socket did not respond.")); }, 5000);
      socket.onclose = () => { clearTimeout(timer); reject(new Error("The voice socket closed before its reply.")); };
      socket.onmessage = event => { clearTimeout(timer); resolve(JSON.parse(String(event.data))); };
      socket.onerror = () => reject(new Error("Test voice socket failed."));
      socket.onopen = () => socket.send(JSON.stringify({ type: "start", version: 1, ticket: begun.body.ticket, format: "pcm16" }));
    });
    const answer = await first;
    socket.close();
    return answer.type === "error" ? answer.code : answer.type;
  }
  for (const headers of [grace, remote, { ...ada, origin: PAGE.replace("http:", "https:") },
    { ...ada, origin: "http://127.0.0.1:4998", "x-forwarded-host": "127.0.0.1:4998" }]) {
    assert.equal(await open(headers), "forbidden");
  }
  assert.equal(await open(ada), "ready", "refusals never consume the ticket of its authorized owner");
});

for (const kind of ["sqlite", "postgres"] as const) test(`${kind}: whole recordings accept more than 1 MiB within the configured duration and reject excess before calling the provider`, async context => {
  const { connect, call, setting, audit } = await localServer(context, kind);
  const connection = await connect("openai-compatible", "whisper-1");
  const route = `${VOICE_TRANSCRIPTIONS_ROUTE}?use=${USE}`;
  const headers = { "content-type": "audio/L16;rate=16000" };
  const within = await call("POST", route, audio(34), headers);
  assert.equal(within.status, 200, JSON.stringify(within.body));
  assert.equal(within.body.seconds, 34);
  assert.equal((await audit())[0].operation.connection, connection);
  const encrypted = await call("POST", `${route}&encrypted=true`, audio(1), headers);
  assert.deepEqual([encrypted.status, encrypted.body.detail.voice], [403, "device_only"]);
  await setting("models.voice.maxSeconds", 5);
  assert.equal((await call("POST", route, audio(5.1), headers)).status, 400);
  assert.equal((await asked()).filter(row => row.path === "/v1/audio/transcriptions").length, 1);
});

test("redeeming a ticket honors a later organization decision to disable the server engine", async context => {
  const { start, setting, connect, listen, audit } = await localServer(context);
  await connect("openai", "gpt-realtime-whisper");
  const made = await start();
  await setting("models.voice.engines", ["device"]);
  const socket = await listen(made.body);
  assert.equal((await socket.until("error")).voice, "policy");
  await socket.ended;
  assert.equal((await audit())[0].operation.ending, "failed");
  assert.equal((await asked()).filter(row => row.path === "/v1/realtime").length, 0);
});

test("concurrent recordings and a previously issued microphone ticket share one person's two listening places", async context => {
  const { call, connect, listen, start } = await localServer(context);
  await connect("openai-compatible", "whisper-1");
  const ticket = (await start()).body;
  const route = `${VOICE_TRANSCRIPTIONS_ROUTE}?use=${USE}`;
  const record = () => call("POST", route, audio(1), { "content-type": "audio/L16" });
  await post("/stub/hold", {});
  const requests = Array.from({ length: 5 }, record);
  try {
    const refused = await Promise.race(requests);
    assert.deepEqual([refused.status, refused.body.detail.voice], [429, "too_many"]);
    const socket = await listen(ticket);
    assert.equal((await socket.until("error")).voice, "too_many");
    await socket.ended;
  } finally {
    await post("/stub/release", {});
  }
  assert.deepEqual((await Promise.all(requests)).map(result => result.status).sort(), [200, 200, 429, 429, 429]);
  assert.equal((await asked()).filter(entry => entry.path === "/v1/audio/transcriptions").length, 2);
  const allowed = await listen(ticket);
  await allowed.until("ready");
  allowed.send({ type: "cancel" });
  await allowed.ended;
});

test("an encrypted whole recording is refused upon headers alone, before the client sends a single audio byte", async context => {
  const { port } = await localServer(context);
  const answer = await new Promise<{ status?: number; voice: string }>((resolve, reject) => {
    const request = httpRequest({
      hostname: "127.0.0.1", port, method: "POST", path: `${VOICE_TRANSCRIPTIONS_ROUTE}?use=${USE}&encrypted=true`,
      headers: { "content-type": "audio/L16", "content-length": "1000000" },
    }, response => {
      const parts: Buffer[] = [];
      response.on("data", data => parts.push(data));
      response.on("end", () => { request.destroy(); resolve({ status: response.statusCode, voice: JSON.parse(Buffer.concat(parts).toString()).detail.voice }); });
    });
    request.on("error", reject);
    request.setTimeout(5000, () => request.destroy(new Error("The server waited for encrypted audio.")));
    request.flushHeaders();
  });
  assert.deepEqual(answer, { status: 403, voice: "device_only" });
  assert.equal((await asked()).filter(entry => entry.path === "/v1/audio/transcriptions").length, 0);
});

test("the two listening places belong to the same person across organizations, with each audit and device end scoped to its own tenant", async context => {
  const { person, organization, database, call } = await accountsServer(context, { WORKSPACE_TESTING: "1", WORKSPACE_MODULES: "admin,organization,models,modelsfixture" });
  const ada = await person("ada", "owner");
  await organization("second", "Second");
  await database.organization.putMember("second", "ada", "owner", "active", "test", Date.now());
  const start = () => call("POST", VOICE_SESSIONS_ROUTE, { use: USE, encrypted: true, recognizers: ["device"] }, ada);
  const select = async (workspace: string) => assert.equal((await call("PUT", "/workspace-api/session/workspace", { workspace }, ada)).status, 200);
  await select("default");
  const first = (await start()).body;
  await select("second");
  const second = (await start()).body;
  assert.deepEqual((await start()).body.detail, { voice: "too_many" });
  const end = (id: string) => call("POST", voiceSessionEndRoute(id), { outcome: "sent", seconds: 1 }, ada);
  assert.equal((await end(first.session)).status, 404);
  assert.equal((await end(second.session)).status, 200);
  await select("default");
  assert.equal((await end(first.session)).status, 200);
  for (const [workspace, session] of [["default", first.session], ["second", second.session]]) {
    const rows = await database.work.audit.list({ workspace, capability: "models.voice.session", limit: 5 });
    assert.deepEqual(rows.map(row => row.id), [session]);
  }
});

test("a queued microphone accepts five seconds while opening; a further PCM frame is refused before the engine hears it", async context => {
  const { start, connect, listen, usage } = await localServer(context);
  await connect("openai-compatible", "whisper-1", { limits: { concurrency: 1, timeoutMs: 120000 } });
  const held = await listen((await start()).body);
  await held.until("ready");
  const excess = await listen((await start()).body);
  excess.say(5.1);
  assert.match((await excess.until("error")).message, /before the speech engine was ready/);
  await excess.ended;
  const exact = await listen((await start()).body);
  exact.say(5);
  held.send({ type: "cancel" });
  await held.ended;
  await exact.until("ready");
  exact.send({ type: "stop" });
  assert.equal((await exact.until("done")).seconds, 5);
  await exact.ended;
  assert.equal((await usage()).filter(row => row.audioSeconds === 5).length, 1);
  assert.deepEqual((await asked()).filter(row => row.path === "/v1/audio/transcriptions").map(row => row.seconds), [5]);
});

test("a person's push-to-talk shortcut defaults to AltRight, can be customized or disabled over HTTP and MCP, and refuses bare typing keys", async context => {
  const { capability, mcp } = await localServer(context);
  const initial = (await capability("models.voice.get", { use: USE })).body;
  assert.equal(initial.shortcut, "AltRight");

  // Customize via HTTP (order of combo modifiers is canonicalized).
  const updated = await capability("models.voice.set", { use: USE, shortcut: "Shift+Control+Period" });
  assert.equal(updated.status, 200);
  assert.equal(updated.body.shortcut, "Control+Shift+Period");
  assert.equal((await capability("models.voice.get", { use: USE })).body.shortcut, "Control+Shift+Period");

  // Reject bare typing keys.
  const invalid = await capability("models.voice.set", { use: USE, shortcut: "Space" });
  assert.deepEqual([invalid.status, invalid.body.code], [400, "invalid_input"]);

  // Update and disable via MCP.
  const viaMcp = await mcp("tools/call", { name: "models_voice_set", arguments: { use: USE, shortcut: "off" } });
  assert.ok(!viaMcp.isError, viaMcp.content[0].text);
  const readViaMcp = await mcp("tools/call", { name: "models_voice_get", arguments: { use: USE } });
  assert.ok(!readViaMcp.isError, readViaMcp.content[0].text);
  assert.equal(JSON.parse(readViaMcp.content[0].text).shortcut, "off");

  // Reset back to default with null.
  const reset = await capability("models.voice.set", { use: USE, shortcut: null });
  assert.equal(reset.status, 200);
  assert.equal(reset.body.shortcut, "AltRight");
});
