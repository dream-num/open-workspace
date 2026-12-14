import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import type { AddressInfo } from "node:net";
import { setTimeout as wait } from "node:timers/promises";
import { test, type TestContext } from "node:test";
import type { JoinAnswer } from "../../platform/core/src/call.ts";
import { CALL_AGENT_BOUNDS, ownShareMs, type CallAgentStage } from "../../platform/core/src/call-agent.ts";
import { CALL_VOICE_SESSIONS } from "../../platform/server-core/src/call-agents.ts";
import { PLATFORM_API, type ServerModule } from "../../platform/server-core/src/module.ts";
import { callVoiceStandIn } from "../../apps/api/src/call-voice.testing.ts";
import { device, mediaStandIn, opus, signalingClient, track } from "../../apps/api/src/rtc-media.testing.ts";
import { accountsServer, turnOnWithDefaults, type Headers } from "../../apps/api/src/testing.ts";
import { installed } from "../../apps/api/src/server.ts";

/*
 * Latency proof for the hosting agent in a live call (MA3; AGH-300, AGH-301, HAT-36):
 * Measures the workspace's own share of a spoken turn (everything except fixed stand-in engine delays
 * and max(turnPause, recognition)) and barge-in stop latency across repeated turns, asserting both
 * stay within 300 ms at the 95th percentile.
 */

function percentile(values: number[], p: number): number {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return Math.round(sorted[Math.max(0, idx)] * 100) / 100;
}

for (const people of [2, 25]) {
  test(`HAT-36: ${people} people and one host agent meet the turn and interruption budgets (AGH-300, AGH-301)`, t => measure(t, people));
}

async function measure(t: TestContext, people: number) {
  const { startSpeechStub } = await import(new URL("../support/speech-stub.mjs", import.meta.url).href);
  const { startModelStub } = await import(new URL("../support/model-stub.mjs", import.meta.url).href);
  const speech = await startSpeechStub();
  const modelStub = await startModelStub();
  t.after(async () => {
    await speech.close();
    await modelStub.close();
  });

  const TURNS = 8;
  const BARGES = 8;
  const TURN_PAUSE_MS = 200;
  const BARGE_IN_MS = 150;
  const THINK_DELAY_MS = 120;
  const SYNTH_DELAY_MS = 80;

  const secret = randomBytes(32).toString("hex");
  const voiceSecret = randomBytes(32).toString("hex");
  const media = await mediaStandIn(t, secret, { addresses: ["203.0.113.10"], protocols: ["udp"], ports: { first: 44000, last: 44010 }, webRtcServer: true });
  const voice = await callVoiceStandIn(t, voiceSecret, { sendsTo: (target) => media.sendsTo(target) });

  const stagesByName = new Map<CallAgentStage, number[]>();
  const observer: ServerModule = {
    manifest: { id: "latencyobserver", platform: PLATFORM_API, version: "1.0.0", testing: true, requires: [CALL_VOICE_SESSIONS] },
    start(_ctx, services) {
      const stop = services.get(CALL_VOICE_SESSIONS).onStage?.((event) => {
        const list = stagesByName.get(event.stage) ?? [];
        list.push(event.ms);
        stagesByName.set(event.stage, list);
      });
      return { close() { stop?.(); } };
    },
  };

  const app = await accountsServer(t, {
    WORKSPACE_TESTING: "1",
    WORKSPACE_RTC_MEETING_PARTICIPANTS: String(people + 1),
    WORKSPACE_RTC_GRANT_KEY: "synthetic-grant-key-used-only-in-call-agent-latency-perf",
    WORKSPACE_MODULES: "organization,authorization,admin,files,drive,office,rtc,meet,recording,models,transcription,copilot,latencyobserver",
    WORKSPACE_WORKER: "embedded",
    WORKSPACE_WORKER_INTERVAL: "50",
    WORKSPACE_RTC_MEDIA_TIMEOUT_SECONDS: "1",
    WORKSPACE_RTC_MEDIA_URL: media.url,
    WORKSPACE_RTC_MEDIA_SECRET: secret,
    WORKSPACE_RTC_CALL_VOICE_URL: voice.url,
    WORKSPACE_RTC_CALL_VOICE_SECRET: voiceSecret,
  }, [...installed, observer]);

  await app.server.app.listen({ port: 0, host: "127.0.0.1" });
  const { port } = app.server.app.server.address() as AddressInfo;

  const who: Record<string, Headers> = {
    ada: await app.person("ada", "owner"),
    bob: await app.person("bob", "member"),
  };
  await app.database.accounts.addAdministrator("ada@example.com", Date.now());
  await app.database.accounts.claimAdministrator("ada@example.com", "ada");
  const as = (id: string) => (capability: string, input: object) => app.capability(capability, input, who[id]);

  const agent = await as("ada")("copilot.agent.get", {});
  assert.equal(agent.status, 200);
  assert.equal((await as("ada")("copilot.agent.update", { name: "Mochi", expectedVersion: agent.body.version })).status, 200);

  // Streaming recognition reserves half the connection for one organization. Leave room for synthesis too.
  const speechConcurrency = Math.max(16, 2 * (people + 1));
  const speechConn = await as("ada")("models.connection.create", { preset: "openai", name: "Speech", address: speech.url, key: "stub-speech-key-for-tests", limits: { concurrency: speechConcurrency, timeoutMs: 30_000 } });
  assert.equal((await as("ada")("models.connection.test", { id: speechConn.body.id })).body.ok, true);
  assert.equal((await as("ada")("models.default.set", { kind: "transcription", model: { connection: speechConn.body.id, model: "gpt-realtime-whisper" } })).status, 200);
  assert.equal((await as("ada")("models.default.set", { kind: "speech", model: { connection: speechConn.body.id, model: "tts-1" } })).status, 200);

  const chatConn = await as("ada")("models.connection.create", { preset: "openai", name: "Chat", address: modelStub.url, key: "stub-key-for-tests", limits: { concurrency: 16, timeoutMs: 30_000 } });
  assert.equal((await as("ada")("models.connection.test", { id: chatConn.body.id })).body.ok, true);
  assert.equal((await as("ada")("models.default.set", { kind: "chat", model: { connection: chatConn.body.id, model: "gpt-4.1" } })).status, 200);
  assert.equal((await as("ada")("models.default.set", { kind: "fast", model: { connection: chatConn.body.id, model: "gpt-4.1-mini" } })).status, 200);
  await turnOnWithDefaults(as("ada"), ["transcription.live", "meet.agentSpeech", "copilot.callHosting"]);

  await as("ada")("admin.setting.change", { key: "copilot.callTurnPauseMs", value: TURN_PAUSE_MS, expectedVersion: 0 });
  await as("ada")("admin.setting.change", { key: "copilot.callBargeInMs", value: BARGE_IN_MS, expectedVersion: 0 });

  const others = Array.from({ length: people - 2 }, (_, i) => `listener${i}`);
  for (const id of others) who[id] = await app.person(id, "member");
  const made = await as("ada")("meet.meeting.create", { title: "Latency Bench", invitees: ["bob", ...others] });
  const { code } = (made.body as { meeting: { code: string } }).meeting;
  const join = async (id: string) => {
    const joined = ((await as(id)("meet.session.join", { code, clientKind: "page" })).body as { join: JoinAnswer }).join;
    const client = await signalingClient(t, port, who[id], { callId: joined.call.id, endpointId: joined.endpoint!, mediaEpoch: joined.call.mediaEpoch });
    await client.ok("session.open", { grant: joined.grant! });
    const transports = await client.transports(device(opus));
    await client.ok("producer.create", { transport: transports.send, source: "microphone", rtpParameters: track(opus) });
    return { call: joined.call.id, participant: joined.participant };
  };

  const ada = await join("ada");
  const bob = await join("bob");
  const members = [ada, bob];
  for (const id of others) members.push(await join(id));
  const call = ada.call;

  const appointment = await as("ada")("meet.agent.appoint", { call, hear: true });
  assert.equal(appointment.status, 200, JSON.stringify(appointment.body));

  async function eventually(cond: () => boolean, what: string, ms = 10_000) {
    const end = Date.now() + ms;
    while (!cond()) {
      assert.ok(Date.now() < end, `timed out waiting for: ${what}`);
      await wait(25);
    }
  }
  await eventually(() => members.every(m => voice.hears(m.participant)), "all microphone tracks heard", 25_000);

  // Warm-up turn (opens media entry & voice output once, matching an active call).
  await fetch(`http://127.0.0.1:${speech.port}/stub/say`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text: "Mochi, warm up." }) });
  await fetch(`http://127.0.0.1:${modelStub.port}/stub/script`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ model: "gpt-4.1", responses: [{ text: "Ready." }] }) });
  voice.speak(bob.participant, 400);
  await eventually(() => voice.spoken().length >= 1 && voice.spoken().every((u) => u.done), "warm-up turn");
  stagesByName.clear();

  // Measure N turns with fixed stand-in engine delays (AGH-300).
  await fetch(`http://127.0.0.1:${speech.port}/stub/delay`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ speechDelayMs: SYNTH_DELAY_MS, fixedSpeechMs: 120 }) });
  for (let i = 0; i < TURNS; i++) {
    const beforeCount = voice.spoken().length;
    await fetch(`http://127.0.0.1:${speech.port}/stub/say`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text: `Mochi, status check ${i + 1}.` }) });
    await fetch(`http://127.0.0.1:${modelStub.port}/stub/script`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ model: "gpt-4.1", responses: [{ text: `Status ${i + 1} is green.`, delayMs: THINK_DELAY_MS }] }) });
    const speaker = members[1 + i % (members.length - 1)];
    assert.equal(voice.speak(speaker.participant, 400), 1);
    await eventually(() => voice.spoken().length > beforeCount && voice.spoken().every((u) => u.done), `turn ${i + 1}`);
  }

  // Keep the extra synthesis calls for interruptions out of the turn percentiles.
  const synths = [...(stagesByName.get("synthesize") ?? [])];
  const plays = [...(stagesByName.get("play") ?? [])];
  assert.equal(synths.length, TURNS);
  assert.equal(plays.length, TURNS);

  // Measure M barge-in interruptions (AGH-301).
  await fetch(`http://127.0.0.1:${speech.port}/stub/delay`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ speechDelayMs: 0, fixedSpeechMs: 2000 }) });
  for (let i = 0; i < BARGES; i++) {
    const beforeCount = voice.spoken().length;
    const saying = as("ada")("meet.agent.say", { call, text: `Long barge-in sample number ${i + 1}.` });
    await eventually(() => voice.spoken().length > beforeCount, `barge-in ${i + 1} started`);
    const speaker = members[1 + i % (members.length - 1)];
    voice.voiceStart(speaker.participant);
    const result = await saying;
    voice.voiceStop(speaker.participant);
    assert.equal(result.status, 200);
    assert.equal(voice.spoken()[beforeCount].cleared, true);
  }

  const turns = stagesByName.get("turn") ?? [];
  const thinks = stagesByName.get("think") ?? [];
  const barges = stagesByName.get("barge") ?? [];

  assert.equal(turns.length, TURNS, `expected ${TURNS} turn timings, got ${turns.length}`);
  assert.equal(barges.length, BARGES, `expected ${BARGES} barge timings, got ${barges.length}`);

  const ownShares = turns.map((turnMs, idx) =>
    ownShareMs(
      { stages: { turn: turnMs } },
      { recognizeMs: 0, thinkMs: thinks[idx] ?? THINK_DELAY_MS, synthesizeMs: synths[idx] ?? SYNTH_DELAY_MS },
      TURN_PAUSE_MS,
    )!,
  );

  const report = {
    people,
    turns: TURNS,
    barges: BARGES,
    turnPauseMs: TURN_PAUSE_MS,
    bargeInMs: BARGE_IN_MS,
    turnMs: { p50: percentile(turns, 50), p95: percentile(turns, 95) },
    ownShareMs: { p50: percentile(ownShares, 50), p95: percentile(ownShares, 95), limitP95: CALL_AGENT_BOUNDS.ownShareP95Ms },
    thinkMs: { p50: percentile(thinks, 50), p95: percentile(thinks, 95) },
    synthesizeMs: { p50: percentile(synths, 50), p95: percentile(synths, 95) },
    playMs: { p50: percentile(plays, 50), p95: percentile(plays, 95) },
    bargeMs: { p50: percentile(barges, 50), p95: percentile(barges, 95), limitP95: CALL_AGENT_BOUNDS.bargeP95Ms },
  };
  console.log("CALL_AGENT_LATENCY_REPORT " + JSON.stringify(report));

  assert.ok(
    report.ownShareMs.p95 <= CALL_AGENT_BOUNDS.ownShareP95Ms,
    `AGH-300 violated: ownShareMs p95=${report.ownShareMs.p95}ms > ${CALL_AGENT_BOUNDS.ownShareP95Ms}ms`,
  );
  assert.ok(
    report.bargeMs.p95 <= CALL_AGENT_BOUNDS.bargeP95Ms,
    `AGH-301 violated: bargeMs p95=${report.bargeMs.p95}ms > ${CALL_AGENT_BOUNDS.bargeP95Ms}ms`,
  );
}
