import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import type { AddressInfo } from "node:net";
import { setTimeout as wait } from "node:timers/promises";
import type { TestContext } from "node:test";
import type { JoinAnswer } from "../../platform/core/src/call.ts";
import type { CallAgentStage } from "../../platform/core/src/call-agent.ts";
import { CALL_VOICE_SESSIONS } from "../../platform/server-core/src/call-agents.ts";
import { PLATFORM_API, type ServerModule } from "../../platform/server-core/src/module.ts";
import { callVoiceStandIn } from "../../apps/api/src/call-voice.testing.ts";
import { device, mediaStandIn, opus, signalingClient, track } from "../../apps/api/src/rtc-media.testing.ts";
import { accountsServer, turnOnWithDefaults, type Headers } from "../../apps/api/src/testing.ts";
import { installed } from "../../apps/api/src/server.ts";

export function percentile(values: number[], p: number): number {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return Math.round(sorted[Math.max(0, idx)] * 100) / 100;
}

export async function scriptedProviders(t: TestContext) {
  const { startSpeechStub } = await import(new URL("../support/speech-stub.mjs", import.meta.url).href);
  const { startModelStub } = await import(new URL("../support/model-stub.mjs", import.meta.url).href);
  const speech = await startSpeechStub();
  const modelStub = await startModelStub();
  t.after(async () => {
    await speech.close();
    await modelStub.close();
  });

  async function configure(admin: Parameters<typeof turnOnWithDefaults>[0], people: number, notes: boolean, translation = false) {
    // Streaming recognition reserves half the connection for one organization. Leave room for synthesis too.
    const speechConcurrency = Math.max(16, 2 * (people + 1));
    const speechConn = await admin("models.connection.create", { preset: "openai", name: "Speech", address: speech.url, key: "stub-speech-key-for-tests", limits: { concurrency: speechConcurrency, timeoutMs: 30_000 } });
    assert.equal((await admin("models.connection.test", { id: speechConn.body.id })).body.ok, true);
    assert.equal((await admin("models.default.set", { kind: "transcription", model: { connection: speechConn.body.id, model: "gpt-realtime-whisper" } })).status, 200);
    assert.equal((await admin("models.default.set", { kind: "speech", model: { connection: speechConn.body.id, model: "tts-1" } })).status, 200);

    const chatConn = await admin("models.connection.create", { preset: "openai", name: "Chat", address: modelStub.url, key: "stub-key-for-tests", limits: { concurrency: 16, timeoutMs: 30_000 } });
    assert.equal((await admin("models.connection.test", { id: chatConn.body.id })).body.ok, true);
    assert.equal((await admin("models.default.set", { kind: "chat", model: { connection: chatConn.body.id, model: "gpt-4.1" } })).status, 200);
    assert.equal((await admin("models.default.set", { kind: "fast", model: { connection: chatConn.body.id, model: "gpt-4.1-mini" } })).status, 200);
    if (translation) {
      assert.equal((await admin("models.default.set", { kind: "translation", model: { connection: chatConn.body.id, model: "gpt-4.1-mini" } })).status, 200);
    }
    await turnOnWithDefaults(admin, ["transcription.live", "meet.agentSpeech", "copilot.callHosting", ...(translation ? ["meet.captionTranslation", "meet.interpretation"] : []), ...(notes ? ["minutes.meetings"] : [])]);
    return chatConn.body.id as string;
  }
  return { speech, modelStub, configure };
}

export async function callAgentRoom(t: TestContext, people: number, notes = false) {
  const { speech, modelStub, configure } = await scriptedProviders(t);
  const TURN_PAUSE_MS = 200;
  const BARGE_IN_MS = 150;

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
    WORKSPACE_MODULES: "organization,authorization,admin,files,drive,office,rtc,meet,recording,models,transcription,copilot,latencyobserver" + (notes ? ",minutes" : ""),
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
    ada: await app.person("ada", "owner", "default", 10_800_000),
    bob: await app.person("bob", "member", "default", 10_800_000),
  };
  await app.database.accounts.addAdministrator("ada@example.com", Date.now());
  await app.database.accounts.claimAdministrator("ada@example.com", "ada");
  const as = (id: string) => (capability: string, input: object) => app.capability(capability, input, who[id]);

  const agent = await as("ada")("copilot.agent.get", {});
  assert.equal(agent.status, 200);
  assert.equal((await as("ada")("copilot.agent.update", { name: "Mochi", expectedVersion: agent.body.version })).status, 200);

  const chat = await configure(as("ada"), people, notes);

  await as("ada")("admin.setting.change", { key: "copilot.callTurnPauseMs", value: TURN_PAUSE_MS, expectedVersion: 0 });
  await as("ada")("admin.setting.change", { key: "copilot.callBargeInMs", value: BARGE_IN_MS, expectedVersion: 0 });

  const others = Array.from({ length: people - 2 }, (_, i) => `listener${i}`);
  for (const id of others) who[id] = await app.person(id, "member", "default", 10_800_000);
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

  const appointment = await as("ada")("meet.agent.appoint", { call, hear: true, ...(notes && { notes: true, reviewBeforePost: true }) });
  assert.equal(appointment.status, 200, JSON.stringify(appointment.body));

  let revision = appointment.body.delegation.revision;
  if (notes) {
    const updated = await as("ada")("meet.agent.update", { call, revision, quiet: true });
    assert.equal(updated.status, 200);
    revision = updated.body.delegation.revision;
  }

  async function eventually(cond: () => boolean, what: string, ms = 10_000) {
    const end = Date.now() + ms;
    while (!cond()) {
      assert.ok(Date.now() < end, `timed out waiting for: ${what}`);
      await wait(25);
    }
  }
  await eventually(() => members.every(m => voice.hears(m.participant)), "all microphone tracks heard", 25_000);

  return { as, chat, voice, speech, modelStub, call, revision, members, stagesByName, eventually, TURN_PAUSE_MS, BARGE_IN_MS };
}
