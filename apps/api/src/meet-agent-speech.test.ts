import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { setTimeout as wait } from "node:timers/promises";
import { after, before, beforeEach, test, type TestContext } from "node:test";
import type { JoinAnswer, ListeningState } from "@open-workspace/core/call";
import type { Caption, SignalingLive } from "@open-workspace/core/call-agent";
import type { CatalogEntry } from "@open-workspace/core/capability";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { CAPABILITIES, type CapabilityRegistry } from "@open-workspace/server-core/capabilities";
import { acceptWebSocket } from "@open-workspace/server-core/websocket";
import { CALL_EXITS, type CallExits } from "@open-workspace/server-core/call-exits";
import { CALL_AGENTS, CALL_VOICE_SESSIONS, type CallAgents, type CallVoiceSessions } from "@open-workspace/server-core/call-agents";
import { PLATFORM_API, type ServerModule } from "@open-workspace/server-core/module";
import { callVoiceStandIn } from "./call-voice.testing.ts";
import { device, mediaStandIn, opus, signalingClient, track } from "./rtc-media.testing.ts";
import { accountsServer, turnOnWithDefaults, type Headers } from "./testing.ts";
import { installed } from "./server.ts";

/*
 * Hosting agent speech, barge-in, turn-taking, voice/language, audience safety and metrics (MA3;
 * docs/requirements-agent-host.md: HAT-33 to HAT-37, AGH-010, AGH-011, AGH-013, AGH-105, AGH-120 to AGH-125,
 * AGH-300 to AGH-302), on both SQLite and PostgreSQL, over HTTP and MCP.
 */

let speech: { port: number; url: string; close(): Promise<void> };
let modelStub: { port: number; url: string; close(): Promise<void> };

before(async () => {
  const { startSpeechStub } = await import(new URL("../../../tests/support/speech-stub.mjs", import.meta.url).href);
  const { startModelStub } = await import(new URL("../../../tests/support/model-stub.mjs", import.meta.url).href);
  speech = await startSpeechStub();
  modelStub = await startModelStub();
});
after(async () => {
  await speech?.close();
  await modelStub?.close();
});
beforeEach(async () => {
  await fetch(`http://127.0.0.1:${speech.port}/stub/reset`, { method: "POST" });
  await fetch(`http://127.0.0.1:${modelStub.port}/stub/reset`, { method: "POST" });
});

const speechRequests = async () =>
  ((await (await fetch(`http://127.0.0.1:${speech.port}/stub/requests`)).json()) as {
    path: string; model?: string; input?: string; voice?: string; language?: string; response_format?: string;
  }[]).filter((entry) => entry.path !== "/v1/models");

const setSpeechSay = (text: string, language = "") =>
  fetch(`http://127.0.0.1:${speech.port}/stub/say`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text, language }) });

const setSpeechDelay = (options: { speechDelayMs?: number; fixedSpeechMs?: number }) =>
  fetch(`http://127.0.0.1:${speech.port}/stub/delay`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(options) });

const scriptChat = (model: string, responses: Record<string, unknown>[]) =>
  fetch(`http://127.0.0.1:${modelStub.port}/stub/script`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ model, responses }) });

async function workspace(
  t: TestContext,
  engine: "sqlite" | "postgres",
  options: { voice?: boolean; enableSpeech?: boolean; enableHosting?: boolean; metrics?: boolean; paceMs?: number } = {},
) {
  const pg = engine === "postgres" ? await startTestPostgres() : undefined;
  const secret = randomBytes(32).toString("hex");
  const voiceSecret = randomBytes(32).toString("hex");
  const media = await mediaStandIn(t, secret, { addresses: ["203.0.113.10"], protocols: ["udp"], ports: { first: 44000, last: 44010 }, webRtcServer: true });
  const voice = await callVoiceStandIn(t, voiceSecret, { sendsTo: (target) => media.sendsTo(target), ...(options.paceMs !== undefined ? { paceMs: options.paceMs } : {}) });
  let exits!: CallExits;
  let agents!: CallAgents;
  let voiceSessions!: CallVoiceSessions;
  let registry!: CapabilityRegistry;
  const stages: { call: string; utterance: string; stage: string; ms: number }[] = [];
  const observer: ServerModule = {
    manifest: { id: "speechtestobserver", platform: PLATFORM_API, version: "1.0.0", testing: true, requires: [CALL_EXITS, CALL_AGENTS, CALL_VOICE_SESSIONS, CAPABILITIES] },
    start(_ctx, services) {
      exits = services.get(CALL_EXITS);
      agents = services.get(CALL_AGENTS);
      voiceSessions = services.get(CALL_VOICE_SESSIONS);
      registry = services.get(CAPABILITIES);
      const stop = voiceSessions.onStage?.((event) => stages.push(event));
      return { close() { stop?.(); } };
    },
  };

  const app = await accountsServer(t, {
    WORKSPACE_TESTING: "1",
    WORKSPACE_RTC_GRANT_KEY: "synthetic-grant-key-used-only-in-meet-agent-speech-tests",
    WORKSPACE_MODULES: "organization,authorization,admin,files,drive,office,rtc,meet,recording,models,transcription,copilot,speechtestobserver",
    WORKSPACE_WORKER: "embedded",
    WORKSPACE_WORKER_INTERVAL: "50",
    WORKSPACE_RTC_MEDIA_TIMEOUT_SECONDS: "1",
    WORKSPACE_RTC_MEDIA_URL: media.url,
    WORKSPACE_RTC_MEDIA_SECRET: secret,
    ...(options.voice !== false && { WORKSPACE_RTC_CALL_VOICE_URL: voice.url, WORKSPACE_RTC_CALL_VOICE_SECRET: voiceSecret }),
    ...(options.metrics && { WORKSPACE_METRICS: "127.0.0.1:0" }),
    ...(pg && { WORKSPACE_DATABASE: "postgres", WORKSPACE_DATABASE_URL: await pg.database() }),
  }, [...installed, observer]).finally(() => { if (pg) t.after(() => pg.stop()); });

  await app.server.app.listen({ port: 0, host: "127.0.0.1" });
  const { port } = app.server.app.server.address() as AddressInfo;

  const who: Record<string, Headers> = {};
  who.ada = await app.person("ada", "owner");
  who.bob = await app.person("bob", "member");
  who.carol = await app.person("carol", "member");
  await app.database.accounts.addAdministrator("ada@example.com", Date.now());
  await app.database.accounts.claimAdministrator("ada@example.com", "ada");

  const as = (id: string) => (capability: string, input: object) => app.capability(capability, input, who[id]);

  // Ensure Ada has her Workspace Agent ("Mochi") ready.
  const ensureAgent = await as("ada")("copilot.agent.get", {});
  assert.equal(ensureAgent.status, 200, JSON.stringify(ensureAgent.body));
  const renamed = await as("ada")("copilot.agent.update", { name: "Mochi", expectedVersion: ensureAgent.body.version });
  assert.equal(renamed.status, 200, JSON.stringify(renamed.body));

  // Connect speech stub (transcription + speech synthesis) and model stub (chat + fast).
  const speechConn = await as("ada")("models.connection.create", {
    preset: "openai", name: "Speech", address: speech.url, key: "stub-speech-key-for-tests",
    limits: { concurrency: 16, timeoutMs: 30_000 },
  });
  assert.equal(speechConn.status, 200, JSON.stringify(speechConn.body));
  assert.equal((await as("ada")("models.connection.test", { id: speechConn.body.id })).body.ok, true);
  assert.equal((await as("ada")("models.default.set", { kind: "transcription", model: { connection: speechConn.body.id, model: "gpt-realtime-whisper" } })).status, 200);
  assert.equal((await as("ada")("models.default.set", { kind: "speech", model: { connection: speechConn.body.id, model: "tts-1" } })).status, 200);

  const chatConn = await as("ada")("models.connection.create", {
    preset: "openai", name: "Chat", address: modelStub.url, key: "stub-key-for-tests",
    limits: { concurrency: 16, timeoutMs: 30_000 },
  });
  assert.equal(chatConn.status, 200, JSON.stringify(chatConn.body));
  assert.equal((await as("ada")("models.connection.test", { id: chatConn.body.id })).body.ok, true);
  assert.equal((await as("ada")("models.default.set", { kind: "chat", model: { connection: chatConn.body.id, model: "gpt-4.1" } })).status, 200);
  assert.equal((await as("ada")("models.default.set", { kind: "fast", model: { connection: chatConn.body.id, model: "gpt-4.1-mini" } })).status, 200);

  const featuresToEnable = ["transcription.live"];
  if (options.enableSpeech !== false) featuresToEnable.push("meet.agentSpeech");
  if (options.enableHosting !== false) featuresToEnable.push("copilot.callHosting");
  await turnOnWithDefaults(as("ada"), featuresToEnable);

  async function meeting(host: string, extra: Record<string, unknown> = {}) {
    const made = await as(host)("meet.meeting.create", { title: "Weekly Sync", invitees: ["bob", "carol"], ...extra });
    assert.equal(made.status, 200, JSON.stringify(made.body));
    return (made.body as { meeting: { id: string; code: string } }).meeting;
  }

  async function join(id: string, code: string) {
    const res = await as(id)("meet.session.join", { code, clientKind: "page" });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    const joined = (res.body as { join: JoinAnswer }).join;
    assert.equal(joined.media.state, "ready", JSON.stringify(joined));
    const client = await signalingClient(t, port, who[id], { callId: joined.call.id, endpointId: joined.endpoint!, mediaEpoch: joined.call.mediaEpoch });
    await client.ok("session.open", { grant: joined.grant! });
    const transports = await client.transports(device(opus));
    const microphone = (await client.ok("producer.create", { transport: transports.send, source: "microphone", rtpParameters: track(opus) })).producer;
    const live = () => (client.received as unknown as SignalingLive[]).filter((m) => m.event === "live").flatMap((m) => m.messages);
    const captions = () => live().filter((m): m is { type: "caption"; caption: Caption } => m.type === "caption").map((m) => m.caption);
    const listeningUpdates = () => live().filter((m): m is { type: "listening"; listening: ListeningState[] } => m.type === "listening").map((m) => m.listening);
    return { call: joined.call.id, participant: joined.participant, client, microphone: microphone as string, captions, listeningUpdates, live };
  }

  async function eventually<T>(read: () => Promise<T> | T, holds: (value: T) => boolean, what: string, ms = 15_000): Promise<T> {
    const end = Date.now() + ms;
    for (;;) {
      const value = await read();
      if (holds(value)) return value;
      assert.ok(Date.now() < end, `${what}: ${JSON.stringify(value)}`);
      await wait(40);
    }
  }

  const catalogEntry = async (id: string, capability: string) => {
    const response = await app.call("GET", "/workspace-api/capabilities", undefined, who[id]);
    assert.equal(response.status, 200, JSON.stringify(response.body));
    return (response.body as CatalogEntry[]).find((entry) => entry.id === capability);
  };

  async function metricsUrl(): Promise<string | undefined> {
    const notes = await app.server.notes();
    const line = notes.find((note) => note.includes("/metrics"));
    return line ? /http:\/\/[^\s]+?\/metrics/.exec(line)?.[0] : undefined;
  }

  return { app, media, voice, exits, agents, registry: () => registry, stages, who, as, meeting, join, eventually, catalogEntry, metricsUrl };
}

for (const engine of ["sqlite", "postgres"] as const) {
  test(`${engine}: HAT-33: agent speaks via meet.agent.say and call-loop with media entry, recordable track, AI caption and introduction`, async (t) => {
    const ws = await workspace(t, engine);
    const { code } = await ws.meeting("ada");
    const ada = await ws.join("ada", code);
    const bob = await ws.join("bob", code);
    const call = ada.call;

    // Appoint Mochi and turn listening on via meet.listening.set (also check MCP tool visibility across all pages).
    const appointed = await ws.as("ada")("meet.agent.appoint", { call });
    assert.equal(appointed.status, 200, JSON.stringify(appointed.body));
    const mcpTools: string[] = [];
    let cursor: string | undefined;
    do {
      const page = await ws.app.mcp("tools/list", cursor ? { cursor } : {}, ws.who.ada);
      mcpTools.push(...page.body.result.tools.map((tool: { name: string }) => tool.name));
      cursor = page.body.result.nextCursor;
    } while (cursor);
    assert.ok(!mcpTools.includes("meet_agent_say"), "meet.agent.say is not offered over MCP (AGH-045)");
    assert.ok(mcpTools.includes("meet_listening_set"), "meet.listening.set is offered over MCP");

    // Turn listening on over MCP as Ada (host).
    const mcpListen = await ws.app.mcp("tools/call", { name: "meet_listening_set", arguments: { call, on: true } }, ws.who.ada);
    assert.equal(mcpListen.status, 200, JSON.stringify(mcpListen.body));
    const listenPayload = JSON.parse(mcpListen.body.result.content[0].text) as { listening: ListeningState[] };
    assert.equal(listenPayload.listening.length, 1);

    // Bob turns captions on so he sees the agent's spoken captions marked as AI.
    assert.equal((await ws.as("bob")("meet.captions.set", { call, on: true })).status, 200);
    await ws.eventually(() => ws.voice.hears(bob.participant), Boolean, "Bob's microphone is heard");
    await ws.eventually(() => bob.listeningUpdates().some((list) => list.length === 1), Boolean, "Bob receives listening live update");

    // The appointer need not subscribe to captions. The request is only a private picker hint.
    await ws.eventually(() => ws.voice.hears(ada.participant), Boolean, "Ada is heard");
    await setSpeechSay("Mochi, present Q4 Brief");
    ws.voice.speak(ada.participant, 600);
    await ws.eventually(() => ada.live().some(m => m.type === "lecture.pick" && m.title === "Q4 Brief"), Boolean, "private file picker");
    assert.equal(ada.captions().length, 0);
    assert.equal(bob.live().some(m => m.type === "lecture.pick"), false);

    // Full call-loop turn FIRST: Bob addresses Mochi -> transcription -> Copilot call-loop -> meet.agent.say with introduction!
    await ws.as("ada")("admin.setting.change", { key: "copilot.callTurnPauseMs", value: 150, expectedVersion: 0 });
    await setSpeechSay("Mochi, what is our agenda today?");
    await scriptChat("gpt-4.1", [{ text: "We are reviewing Q3 targets." }]);
    assert.equal(ws.voice.speak(bob.participant, 600), 1);

    const loopCaption = await ws.eventually(
      () => bob.captions().find((c) => c.byAgent && c.text.includes("reviewing Q3 targets")),
      Boolean,
      "call-loop speaks answer to Bob's question",
    );
    assert.equal(loopCaption!.byAgent, true);
    assert.equal(loopCaption!.final, true);
    assert.equal(loopCaption!.text.match(/\bAI\b/gi)?.length, 1, "the call loop and Meet share one introduction");
    assert.match(loopCaption!.text, /Mochi/i, "first call-loop speech names the agent");
    assert.match(loopCaption!.text, /AI/, "first call-loop speech states it is an AI");
    assert.match(loopCaption!.text, /ada/i, "first call-loop speech names its owner");
    assert.ok(ws.voice.spoken().length >= 1, "call-voice received spoken utterance");
    assert.ok(ws.media.objects(call, "entry").length >= 1, "media entry opened for agent audio");
    const tracks = await ws.exits.tracks("default", call);
    assert.ok(tracks?.tracks.some((tr) => tr.source === "microphone" && tr.participant !== ada.participant && tr.participant !== bob.participant), "agent producer is visible to recorders via CALL_EXITS");

    // Wait for the call-loop utterance to finish playing before starting the direct meet.agent.say.
    await ws.eventually(() => ws.voice.spoken().every((u) => u.done), Boolean, "call-loop utterance finished playing");

    // Direct meet.agent.say also succeeds and publishes AI caption.
    const direct = await ws.as("ada")("meet.agent.say", { call, text: "Hello everyone from Mochi." });
    assert.equal(direct.status, 200, JSON.stringify(direct.body));
    assert.ok(typeof direct.body.utterance === "string");
    const directCaption = await ws.eventually(
      () => bob.captions().find((c) => c.byAgent && c.text === "Hello everyone from Mochi."),
      Boolean,
      "Bob sees direct meet.agent.say AI caption",
    );
    assert.equal(directCaption!.byAgent, true);
  });

  test(`${engine}: a public answer plays before generation ends and barge-in drops later sentences`, async t => {
    const ws = await workspace(t, engine);
    const { code } = await ws.meeting("ada");
    const { call } = await ws.join("ada", code);
    const bob = await ws.join("bob", code);
    const admin = ws.as("ada");
    await admin("admin.setting.change", { key: "copilot.callTurnPauseMs", value: 150, expectedVersion: 0 });
    assert.equal((await admin("meet.agent.appoint", { call, hear: true })).status, 200);
    await ws.as("bob")("meet.captions.set", { call, on: true });
    await ws.eventually(() => ws.voice.hears(bob.participant), Boolean, "microphone enabled");
    await setSpeechSay("Mochi, give two short examples.");
    await setSpeechDelay({ fixedSpeechMs: 100 });
    const text = "One is red. The second example is a blue balloon.";
    await scriptChat("gpt-4.1", [{ text, delayMs: 250 }]);
    ws.voice.speak(bob.participant, 600);
    await ws.eventually(() => ws.voice.spoken()[0]?.done, Boolean, "first phrase");
    assert.equal(ws.stages.some(event => event.stage === "think"), false, "speech before model completion");
    const answers = async () => (await admin("meet.sources.list", { call })).body.answers as { answer: string }[];
    const first = await ws.eventually(answers, rows => rows.length === 1, "one public answer");
    assert.equal(first[0].answer, text);
    const requests = (await speechRequests()).filter(entry => entry.input);
    assert.equal(requests.length, 2);
    assert.match(requests[0].input!, /AI.*One is red\.$/);
    assert.equal(requests[1].input, "The second example is a blue balloon.");

    await scriptChat("gpt-4.1", [{ text: "Next is red. This second sentence must never be sent to synthesis.", delayMs: 300 }]);
    ws.voice.speak(bob.participant, 600);
    await ws.eventually(() => ws.voice.spoken()[2]?.done, Boolean, "next phrase");
    ws.voice.voiceStart(bob.participant);
    await wait(350);
    ws.voice.voiceStop(bob.participant);
    await wait(1900);
    assert.equal((await speechRequests()).filter(entry => entry.input).length, 3);
    assert.equal((await answers()).length, 1);

    // The next phrase may already have reached synthesis when the person interrupts.
    await setSpeechDelay({ fixedSpeechMs: 1800 });
    await scriptChat("gpt-4.1", [{ text: "Fresh fruit. Pick one today.", delayMs: 30 }]);
    ws.voice.speak(bob.participant, 600);
    await ws.eventually(speechRequests, items => items.filter(item => item.input).length === 5, "prefetched second phrase");
    await ws.eventually(() => ws.voice.spoken()[3]?.frames, Boolean, "first phrase playing");
    assert.equal(ws.voice.spoken()[3].done, false);
    ws.voice.voiceStart(bob.participant);
    await ws.eventually(() => ws.voice.spoken()[3]?.cleared, Boolean, "first phrase cancelled");
    ws.voice.voiceStop(bob.participant);
    await wait(350);
    assert.equal(ws.voice.spoken().length, 4);
    assert.equal((await answers()).length, 1);
  });

  for (const preset of ["google", "openrouter"] as const) test(`${engine}: ${preset} live captions wake the host only on a final address and play streamed PCM`, async (t) => {
    const ws = await workspace(t, engine);
    const relay = preset === "openrouter";
    const recognition = relay ? "elevenlabs/scribe-v2-realtime" : "gemini-transcribe-live-1";
    const speech = relay ? "fish-audio/s2.1-pro" : "gemini-3.8-flash-lite-tts";
    const answers: string[] = [];
    const liveModel = relay ? "qwen3.8-omni-flash-realtime" : "gemini-4-live";
    let liveTurns = 0;
    let received = 0;
    const provider = createServer(async (req, res) => {
      if (req.url === "/compatible-mode/v1/models") {
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ data: [{ id: "qwen-plus" }] }));
        return;
      }
      if (req.url === "/api/v1/models?output_modalities=text,speech,transcription") {
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ data: [{ id: speech, architecture: { output_modalities: ["speech"] } }] }));
        return;
      }
      if (req.url === "/v1beta/models") {
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ models: [recognition, speech].map(id => ({ name: "models/" + id })), nextPageToken: "next" }));
        return;
      }
      if (req.url === "/v1beta/models?pageToken=next") {
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ models: [{ name: "models/" + liveModel }] }));
        return;
      }
      assert.equal(req.url, relay ? "/api/v1/audio/speech" : "/v1beta/interactions");
      let body = "";
      for await (const chunk of req) body += chunk;
      if (relay) {
        answers.push(JSON.parse(body).input);
        res.writeHead(200, { "Content-Type": "audio/pcm;rate=24000;channels=1" });
        res.end(Buffer.alloc(4800));
        return;
      }
      answers.push(JSON.parse(body).input[0].content[0].text);
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      const delta = { type: "audio", data: Buffer.alloc(4800).toString("base64") };
      res.write("data: " + JSON.stringify({ event_type: "step.delta", delta }) + "\n\n");
      res.end('data: {"event_type":"interaction.completed"}\n\n');
    });
    let said = "I sent the agenda to Mochi yesterday.";
    provider.on("upgrade", (req, socket, head) => {
      const peer = acceptWebSocket(req, socket, head)!;
      let started = false;
      let native = false;
      if (req.url === "/api-ws/v1/realtime?model=" + liveModel) {
        const send = (type: string, fields: object = {}) => peer.send(JSON.stringify({ type, ...fields }));
        peer.on("message", message => {
          const event = JSON.parse(message);
          if (event.type === "session.update") send("session.updated");
          if (event.type === "input_audio_buffer.append") received += Buffer.from(event.audio, "base64").length;
          if (event.type === "response.create") {
            if (++liveTurns > 1) return send("error");
            send("response.audio_transcript.delta", { delta: "Native audio reply." });
            send("response.audio.delta", { delta: Buffer.alloc(4800).toString("base64") });
            send("response.done", { response: { status: "completed" } });
          }
        });
        send("session.created");
        return;
      }
      const scribe = req.url?.includes("/alpha/realtime");
      if (scribe) peer.send(JSON.stringify({ message_type: "session_started" }));
      peer.on("message", message => {
        if (scribe) {
          const { commit } = JSON.parse(message);
          if (!started) peer.send(JSON.stringify({ message_type: "partial_transcript", text: "Mochi, what is our agenda?" }));
          started = true;
          if (commit) peer.send(JSON.stringify({ message_type: "committed_transcript", text: said }));
          return;
        }
        const { setup, realtimeInput } = JSON.parse(message);
        if (setup) {
          native = setup.model === "models/" + liveModel;
          peer.send(JSON.stringify({ setupComplete: {} }));
        }
        if (native) {
          if (realtimeInput?.audio) received += Buffer.from(realtimeInput.audio.data, "base64").length;
          if (realtimeInput?.activityEnd) {
            liveTurns++;
            if (liveTurns > 1) return peer.send(JSON.stringify({ error: { code: 503 } }));
            peer.send(JSON.stringify({ serverContent: {
              modelTurn: { parts: [{ inlineData: { mimeType: "audio/pcm;rate=24000", data: Buffer.alloc(4800).toString("base64") } }] },
              outputTranscription: { text: "Native audio reply." }, turnComplete: true,
            } }));
          }
          return;
        }
        if (realtimeInput?.audio && !started) {
          started = true;
          peer.send(JSON.stringify({ serverContent: { interimInputTranscription: { text: "Mochi, what is our agenda?" } } }));
        }
        if (realtimeInput?.activityEnd) {
          peer.send(JSON.stringify({ serverContent: { inputTranscription: { text: said }, turnComplete: true } }));
        }
      });
    });
    await new Promise<void>(resolve => provider.listen(0, "127.0.0.1", resolve));
    t.after(() => { provider.close(); });
    const { port } = provider.address() as AddressInfo;
    const admin = ws.as("ada");
    const conn = await admin("models.connection.create", {
      preset, name: "Live fixture", address: `http://127.0.0.1:${port}/${relay ? "api/v1" : "v1beta"}`, key: "fixture",
      limits: { concurrency: 16, timeoutMs: 30000 },
    });
    assert.equal(conn.status, 200);
    assert.equal((await admin("models.connection.test", { id: conn.body.id })).body.ok, true);
    if (relay) {
      const enable = await admin("models.model.update", { connection: conn.body.id, model: recognition, enabled: true });
      assert.equal(enable.status, 200);
    }
    // Ordinary recognition and synthesis stay on OpenRouter while Bailian handles native answers.
    const native = relay ? await admin("models.connection.create", {
      preset: "qwen", name: "Live voice", address: `http://127.0.0.1:${port}/compatible-mode/v1`, key: "fixture",
      limits: { concurrency: 16, timeoutMs: 30000 },
    }) : conn;
    if (relay) assert.equal((await admin("models.connection.test", { id: native.body.id })).body.ok, true);
    const enable = await admin("models.model.update", { connection: native.body.id, model: liveModel, enabled: true });
    assert.equal(enable.status, 200, JSON.stringify(enable.body));
    const listed = await admin("models.feature.list", {});
    if (relay) {
      const feature = "meet.liveInterpretation";
      const translation = "qwen3.8-livetranslate-flash-realtime";
      const connection = native.body.id;
      const current = listed.body.features.find((entry: { id: string }) => entry.id === feature);
      const bind = (model: string) => admin("models.feature.enable", {
        feature, expectedVersion: current.version, uses: [{ use: feature, model: { connection, model } }],
      });
      assert.notEqual((await bind(liveModel)).status, 200, "an assistant cannot serve as a speech translator");
      assert.notEqual((await bind(translation)).status, 200, "direct audio must be enabled explicitly");
      assert.equal((await admin("models.model.update", { connection, model: translation, enabled: true })).status, 200);
      const enabled = await bind(translation);
      assert.equal(enabled.status, 200, JSON.stringify(enabled.body));
    }
    for (const [feature, model, connection] of [
      ["transcription.live", recognition, conn.body.id],
      ["meet.agentSpeech", speech, conn.body.id],
      ["meet.agentLive", liveModel, native.body.id],
    ]) {
      const current = listed.body.features.find((entry: { id: string }) => entry.id === feature);
      const enabled = await admin("models.feature.enable", {
        feature, expectedVersion: current.version, uses: [{ use: feature, model: { connection, model } }],
      });
      assert.equal(enabled.status, 200, JSON.stringify(enabled.body));
    }
    const { code } = await ws.meeting("ada");
    const { call } = await ws.join("ada", code);
    const bob = await ws.join("bob", code);
    assert.equal((await admin("meet.agent.appoint", { call, hear: true })).status, 200);
    assert.equal((await ws.as("bob")("meet.captions.set", { call, on: true })).status, 200);
    await ws.eventually(() => ws.voice.hears(bob.participant), Boolean, "Bob is heard");
    await scriptChat("gpt-4.1", [{ text: "We are reviewing Q3 targets." }]);
    ws.voice.speak(bob.participant, 600);
    await ws.eventually(() => bob.captions().some(c => c.final && c.text === said), Boolean, "corrected caption");
    assert.deepEqual(answers, []);
    said = "Mochi, what is our agenda?";
    ws.voice.speak(bob.participant, 600);
    await ws.eventually(() => ws.voice.spoken()[0]?.done, Boolean, "Agent speech played");
    assert.equal(ws.voice.spoken()[0].format, "pcm16");
    assert.equal(answers.length, 1);
    assert.match(answers[0], /AI/);
    assert.match(answers[0], /reviewing Q3 targets/);
    assert.equal(liveTurns, 0, "no microphone released for a mention or before AI disclosure");

    const reportTurn = (label: string) => {
      const turns = ws.stages.filter(event => event.stage === "turn");
      const last = turns.at(-1);
      assert.ok(last && last.ms >= 0, "voice end to first frame recorded");
      t.diagnostic(`${label} on loopback, voice end to first frame ${Math.round(last.ms)} ms`);
      return turns.length;
    };
    const initialTurns = reportTurn("first disclosure");
    said = "Mochi, what is the capital of Italy?";
    ws.voice.speak(bob.participant, 600);
    await ws.eventually(() => bob.captions().some(c => c.final && c.text === "Native audio reply."), Boolean, "native answer caption");
    assert.ok(received > 0);
    assert.equal(liveTurns, 1);
    assert.equal(answers.length, 1, "native audio bypasses ordinary TTS");
    await ws.eventually(() => ws.voice.spoken()[1]?.done, Boolean, "native audio played");
    assert.equal(reportTurn("native"), initialTurns + 1);
    await scriptChat("gpt-4.1", [{ text: "Fallback answer." }]);
    said = "Mochi, what is the capital of France?";
    ws.voice.speak(bob.participant, 600);
    await ws.eventually(() => ws.voice.spoken()[2]?.done, Boolean, "ordinary speech after live failure");
    assert.equal(liveTurns, 2);
    assert.match(answers[1], /Fallback answer/);
    assert.equal(reportTurn("fallback"), initialTurns + 2);
  });

  test(`${engine}: HAT-34: barge-in stops speech within AGH-301 (300 ms); 100 ms short noise does not stop it`, async (t) => {
    const ws = await workspace(t, engine);
    const { code } = await ws.meeting("ada");
    const ada = await ws.join("ada", code);
    const bob = await ws.join("bob", code);
    const call = ada.call;

    await ws.as("ada")("meet.agent.appoint", { call, hear: true });
    await ws.as("ada")("admin.setting.change", { key: "copilot.callBargeInMs", value: 200, expectedVersion: 0 });
    await ws.eventually(() => ws.voice.hears(bob.participant), Boolean, "Bob's mic is heard");

    // Configure 1600 ms synthetic audio so we have ample time to test 100 ms noise vs real barge-in.
    await setSpeechDelay({ fixedSpeechMs: 1600 });

    // Case A: 100 ms noise does NOT interrupt the agent's speech.
    const noiseSay = ws.as("ada")("meet.agent.say", { call, text: "This sentence should survive a brief noise." });
    await ws.eventually(() => ws.voice.spoken().length === 1, Boolean, "first utterance started");
    ws.voice.voiceStart(bob.participant);
    await wait(90);
    ws.voice.voiceStop(bob.participant);
    const noiseRes = await noiseSay;
    assert.equal(noiseRes.status, 200, JSON.stringify(noiseRes.body));
    assert.equal(ws.voice.spoken()[0].cleared, false, "100 ms noise did not clear speech");
    assert.equal(ws.voice.spoken()[0].done, true, "speech played to completion after brief noise");

    // Case B: Sustained human voice (> 200 ms bargeInMs) interrupts speech promptly within AGH-301 (300 ms).
    const bargeSay = ws.as("ada")("meet.agent.say", { call, text: "This sentence will be interrupted by Bob speaking." });
    await ws.eventually(() => ws.voice.spoken().length === 2, Boolean, "second utterance started");
    ws.voice.voiceStart(bob.participant);
    const bargeRes = await bargeSay;
    ws.voice.voiceStop(bob.participant);
    assert.equal(bargeRes.status, 200, JSON.stringify(bargeRes.body));
    const second = ws.voice.spoken()[1];
    assert.equal(second.cleared, true, "sustained human speech cleared the agent's utterance");
    assert.ok(second.playedMs < second.totalMs, `speech stopped early (${second.playedMs} < ${second.totalMs})`);

    const bargeStage = ws.stages.find((s) => s.stage === "barge");
    assert.ok(bargeStage, "barge stage latency was recorded");
    assert.ok(bargeStage.ms >= 190, "barge-in latency includes the 200 ms noise filter, allowing for timer precision");
    assert.ok(bargeStage.ms <= 300, `barge-in latency ${bargeStage.ms} ms must be within AGH-301 (300 ms)`);
  });

  test(`${engine}: HAT-34: a stalled or failed voice stream releases the floor for the next answer`, { timeout: 30000 }, async (t) => {
    const ws = await workspace(t, engine);
    const { code } = await ws.meeting("ada");
    const { call } = await ws.join("ada", code);
    const bob = await ws.join("bob", code);
    const appointed = await ws.as("ada")("meet.agent.appoint", { call, hear: true });
    assert.equal(appointed.status, 200);
    await ws.eventually(() => ws.voice.hears(bob.participant), Boolean, "listening");
    const delegation = appointed.body.delegation.id as string;
    let unblock!: () => void;
    const cancelled = new Promise<void>((resolve) => { unblock = resolve; });
    async function* stalled() {
      yield Buffer.alloc(960);
      await cancelled;
    }
    const first = ws.agents.say("default", call, delegation, {
      id: randomUUID(), format: "pcm16", sampleRate: 24000, audio: stalled(), cancelAudio: unblock,
    });
    await ws.eventually(() => ws.voice.spoken()[0]?.frames, Boolean, "audio before the blocked read");
    ws.voice.voiceStart(bob.participant);
    assert.equal((await first).interrupted, "voice");
    ws.voice.voiceStop(bob.participant);
    assert.equal(ws.voice.spoken()[0].cleared, true);

    async function* failed() {
      yield Buffer.alloc(960);
      throw new Error("Synthetic speech stream failed");
    }
    const second = await ws.agents.say("default", call, delegation, {
      id: randomUUID(), format: "pcm16", sampleRate: 24000, audio: failed(),
    });
    assert.equal(second.interrupted, "stopped");
    assert.equal(ws.voice.spoken()[1].cleared, true);
    const recovered = await ws.as("ada")("meet.agent.say", { call, text: "The next reply can play." });
    assert.equal(recovered.status, 200);
    assert.equal(ws.voice.spoken()[2].done, true);

    async function* partial() {
      yield Buffer.alloc(960);
      await stopped;
    }
    let resolve!: () => void;
    const stopped = new Promise<void>(done => { resolve = done; });
    const interrupted = ws.agents.say("default", call, delegation, {
      id: randomUUID(), format: "pcm16", sampleRate: 24000, audio: partial(), cancelAudio: resolve,
    });
    await ws.eventually(() => ws.voice.spoken()[3]?.playedMs, Boolean, "part of a sentence played");
    ws.voice.drop();
    assert.equal((await interrupted).interrupted, "stopped");
  });

  test(`${engine}: HAT-35 & AGH-302: waits for Carol's pause; hold and stop cut speech at once and refuse further speech`, async (t) => {
    const ws = await workspace(t, engine);
    const { code } = await ws.meeting("ada");
    const ada = await ws.join("ada", code);
    const carol = await ws.join("carol", code);
    const call = ada.call;

    await ws.as("ada")("meet.agent.appoint", { call, hear: true });
    await ws.as("ada")("admin.setting.change", { key: "copilot.callTurnPauseMs", value: 200, expectedVersion: 0 });
    await ws.eventually(() => ws.voice.hears(carol.participant), Boolean, "Carol's mic is heard");

    // Part 0 (HAT-35): Carol speaks and keeps talking; agent waits for her pause before answering.
    await setSpeechSay("Mochi, can you summarize our next steps?");
    await scriptChat("gpt-4.1", [{ text: "Next steps are finalizing MA3." }]);
    assert.equal((await ws.as("carol")("meet.captions.set", { call, on: true })).status, 200);
    // Carol sends speech and immediately keeps her voice active (speaking: true).
    ws.voice.speak(carol.participant, 600);
    ws.voice.voiceStart(carol.participant);
    await wait(500);
    assert.equal(ws.voice.spoken().length, 0, "agent waits while Carol is still speaking");
    ws.voice.voiceStop(carol.participant);
    const afterPause = await ws.eventually(
      () => carol.captions().find((c) => c.byAgent && c.text.includes("finalizing MA3")),
      Boolean,
      "agent speaks after Carol pauses",
    );
    assert.equal(afterPause!.byAgent, true);
    await ws.eventually(() => ws.voice.spoken().every((u) => u.done), Boolean, "after-pause utterance finished playing");
    const spokenBeforeHold = ws.voice.spoken().length;

    // Part 1: Hold cuts active speech immediately and refuses subsequent meet.agent.say.
    await setSpeechDelay({ fixedSpeechMs: 2000 });
    const heldSay = ws.as("ada")("meet.agent.say", { call, text: "Speaking when Ada clicks hold." });
    await ws.eventually(() => ws.voice.spoken().length === spokenBeforeHold + 1, Boolean, "utterance started before hold");
    const holdRes = await ws.as("ada")("meet.agent.hold", { call });
    assert.equal(holdRes.status, 200, JSON.stringify(holdRes.body));
    assert.equal(holdRes.body.state, "held");
    await heldSay;
    assert.equal(ws.voice.spoken()[spokenBeforeHold].cleared, true, "hold immediately cleared active speech");

    const refusedWhileHeld = await ws.as("ada")("meet.agent.say", { call, text: "Should be refused while held." });
    assert.equal(refusedWhileHeld.status, 409, "meet.agent.say refused while agent is held");

    // Resume and verify stop also cuts active speech immediately and refuses subsequent speech.
    assert.equal((await ws.as("ada")("meet.agent.resume", { call })).status, 200);
    const stoppedSay = ws.as("ada")("meet.agent.say", { call, text: "Speaking when Ada stops the agent." });
    await ws.eventually(() => ws.voice.spoken().length === spokenBeforeHold + 2, Boolean, "utterance started before stop");
    const stopRes = await ws.as("ada")("meet.agent.stop", { call });
    assert.equal(stopRes.status, 200, JSON.stringify(stopRes.body));
    await stoppedSay;
    assert.equal(ws.voice.spoken()[spokenBeforeHold + 1].cleared, true, "stop immediately cleared active speech");

    const refusedAfterStop = await ws.as("ada")("meet.agent.say", { call, text: "Should be refused after stop." });
    assert.equal(refusedAfterStop.status, 404, "meet.agent.say refused after appointment stopped");
  });

  test(`${engine}: HAT-37: Ada chooses voice and Chinese language; member names refused as voice`, async (t) => {
    const ws = await workspace(t, engine);
    const { code } = await ws.meeting("ada", { languages: { caption: "zh-CN" } });
    const ada = await ws.join("ada", code);
    await ws.join("bob", code);
    const call = ada.call;

    const appointed = await ws.as("ada")("meet.agent.appoint", { call });
    assert.equal(appointed.status, 200, JSON.stringify(appointed.body));
    const rev = appointed.body.delegation.revision as number;

    // A member's name is refused as a voice (AGH-124, HAT-37).
    const badVoice = await ws.as("ada")("meet.agent.update", { call, revision: rev, voice: "bob" });
    assert.equal(badVoice.status, 400, JSON.stringify(badVoice.body));

    // Choosing a model voice and Chinese language succeeds and reaches TTS.
    const updated = await ws.as("ada")("meet.agent.update", { call, revision: rev, voice: "nova", language: "zh-CN" });
    assert.equal(updated.status, 200, JSON.stringify(updated.body));
    assert.equal(updated.body.settings.voice, "nova");
    assert.equal(updated.body.settings.language, "zh-CN");

    const spoken = await ws.as("ada")("meet.agent.say", { call, text: "\u5927\u5bb6\u597d\uff0c\u73b0\u5728\u5f00\u59cb\u4f1a\u8bae\u3002" });
    assert.equal(spoken.status, 200, JSON.stringify(spoken.body));

    const ttsCalls = (await speechRequests()).filter((req) => req.path === "/v1/audio/speech");
    assert.equal(ttsCalls.length, 1);
    assert.equal(ttsCalls[0].voice, "nova");
    assert.equal(ttsCalls[0].input, "\u4f60\u597d\uff0c\u6211\u662f\u672c\u6b21\u4f1a\u8bae\u7684 AI \u52a9\u624b Mochi \u00b7 ada's agent\u3002 \u5927\u5bb6\u597d\uff0c\u73b0\u5728\u5f00\u59cb\u4f1a\u8bae\u3002");
  });

  test(`${engine}: AX2 audience safety blocks private sources in meet.agent.say, and /metrics exports stage histogram`, async (t) => {
    const ws = await workspace(t, engine, { metrics: true });
    const { code } = await ws.meeting("ada");
    const ada = await ws.join("ada", code);
    await ws.join("bob", code);
    const call = ada.call;

    await ws.as("ada")("meet.agent.appoint", { call });

    // Create a private document owned by Ada that Bob cannot read.
    const created = await ws.as("ada")("office.document.create", { name: "Secret Salary Sheet", kind: "doc" });
    assert.equal(created.status, 200, JSON.stringify(created.body));
    const privateRef = { workspace: "default", type: "drive.file", id: created.body.id as string };

    // AX2: speaking with a source Bob cannot read is refused 403 BEFORE any TTS request is made!
    const refused = await ws.as("ada")("meet.agent.say", { call, text: "Confidential numbers.", sources: [privateRef] });
    assert.equal(refused.status, 403, JSON.stringify(refused.body));
    assert.equal((await speechRequests()).filter((req) => req.path === "/v1/audio/speech").length, 0, "TTS was never called for unreadable source");

    // Speaking with no private sources succeeds and records Prometheus stage metrics.
    const ok = await ws.as("ada")("meet.agent.say", { call, text: "Public update for everyone." });
    assert.equal(ok.status, 200, JSON.stringify(ok.body));

    const url = await ws.metricsUrl();
    assert.ok(url, "metrics endpoint started");
    const text = await (await fetch(url)).text();
    assert.match(text, /workspace_call_agent_stage_seconds_count\{stage="synthesize"\}/, "synthesize stage histogram exported");
    assert.match(text, /workspace_call_agent_stage_seconds_count\{stage="play"\}/, "play stage histogram exported");
  });

  test(`${engine}: AGH-105: meet.agent.say reports not_configured without call voice service and not_enabled when speech feature is off`, async (t) => {
    const noVoice = await workspace(t, engine, { voice: false });
    const entryNoVoice = await noVoice.catalogEntry("ada", "meet.agent.say");
    assert.equal(entryNoVoice?.availability.state, "not_configured");

    const speechOff = await workspace(t, engine, { enableSpeech: false });
    const entryOff = await speechOff.catalogEntry("ada", "meet.agent.say");
    assert.equal(entryOff?.availability.state, "not_enabled");
  });

  test(`${engine}: meet.agent.say refuses another user, an OAuth app acting for Ada, and an unappointed agent (AGH-002, AGH-013)`, async (t) => {
    const ws = await workspace(t, engine);
    const { code } = await ws.meeting("ada");
    const ada = await ws.join("ada", code);
    await ws.join("bob", code);
    const call = ada.call;

    const appointed = await ws.as("ada")("meet.agent.appoint", { call });
    assert.equal(appointed.status, 200, JSON.stringify(appointed.body));
    const appointedAgent = appointed.body.delegation.agent as { id: string; name: string };

    // (a) Another user (Bob, non-appointer) is refused 403.
    const byBob = await ws.as("bob")("meet.agent.say", { call, text: "Bob should not speak for Mochi." });
    assert.equal(byBob.status, 403, JSON.stringify(byBob.body));

    // (b) An OAuth app acting for Ada (with context.delegation) is refused 403.
    const helper = await ws.app.app("Helper", ws.who.ada, "read write");
    const byApp = await ws.app.capability("meet.agent.say", { call, text: "OAuth app should not speak for Mochi." }, helper.headers);
    assert.equal(byApp.status, 403, JSON.stringify(byApp.body));

    // (c) An unappointed agent (same agent without appointmentMark, or another agent) is refused forbidden (403).
    const unmarkedOwnAgent: ExecutionContext = {
      workspace: "default",
      actor: { id: "ada", name: "ada", kind: "person", agent: { id: appointedAgent.id, name: appointedAgent.name } },
      scopes: ["read", "write"],
      channel: "page",
      requestId: randomUUID(),
    };
    await assert.rejects(
      ws.registry().execute("meet.agent.say", { call, text: "Unmarked agent call." }, unmarkedOwnAgent),
      (err: unknown) => err instanceof WorkspaceError && err.code === "forbidden",
    );

    const otherAgent: ExecutionContext = {
      workspace: "default",
      actor: { id: "bob", name: "bob", kind: "person", agent: { id: "agent-bob-unappointed", name: "OtherBot" } },
      scopes: ["read", "write"],
      channel: "page",
      requestId: randomUUID(),
    };
    await assert.rejects(
      ws.registry().execute("meet.agent.say", { call, text: "Unappointed agent call." }, otherAgent),
      (err: unknown) => err instanceof WorkspaceError && err.code === "forbidden",
    );

    // None of the refused callers triggered any TTS synthesis.
    assert.equal((await speechRequests()).filter((req) => req.path === "/v1/audio/speech").length, 0);
  });
}
