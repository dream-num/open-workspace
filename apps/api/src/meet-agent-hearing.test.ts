import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import { setTimeout as wait } from "node:timers/promises";
import { after, before, beforeEach, test, type TestContext } from "node:test";
import type { CallSnapshot, JoinAnswer, ListeningState } from "@open-workspace/core/call";
import type { MeetingSummary, Transcript } from "@open-workspace/core/call-artifacts";
import type { Caption, SignalingLive } from "@open-workspace/core/call-agent";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { AGENT_ACCOUNTS, type AgentAccounts } from "@open-workspace/server-core/agents";
import { CAPABILITIES, type CapabilityRegistry } from "@open-workspace/server-core/capabilities";
import { PLATFORM_API, type ServerModule } from "@open-workspace/server-core/module";
import { callVoiceStandIn } from "./call-voice.testing.ts";
import { device, mediaStandIn, opus, signalingClient, track } from "./rtc-media.testing.ts";
import { accountsServer, turnOnWithDefaults, type Headers } from "./testing.ts";
import { installed } from "./server.ts";

/*
 * The hosting agent hears the room (MA2 step 4; docs/requirements-agent-host.md: HAT-29, HAT-30, HAT-32;
 * AGH-110 to AGH-114, AGH-175, AGH-304), on both databases, over HTTP, MCP and signaling. Uses the stand-ins of
 * media, call-voice, speech recognition and summary generation.
 */

const SAID = "Remind the team about the review on Friday.";
let speech: { port: number; url: string; close(): Promise<void> };
let llm: { port: number; url: string; key: string; close(): Promise<void> };

before(async () => {
  const { startSpeechStub } = await import(new URL("../../../tests/support/speech-stub.mjs", import.meta.url).href);
  const { startModelStub } = await import(new URL("../../../tests/support/model-stub.mjs", import.meta.url).href);
  speech = await startSpeechStub();
  llm = await startModelStub();
});
after(async () => {
  await speech?.close();
  await llm?.close();
});
beforeEach(async () => {
  await fetch(`http://127.0.0.1:${speech.port}/stub/reset`, { method: "POST" });
  await fetch(`http://127.0.0.1:${llm.port}/stub/reset`, { method: "POST" });
});

const sentToSpeech = async () => (await (await fetch(`http://127.0.0.1:${speech.port}/stub/requests`)).json() as { path: string }[])
  .filter((entry) => entry.path !== "/v1/models");

async function workspace(t: TestContext, engine: "sqlite" | "postgres", options: { voice?: boolean; enableLive?: boolean; enableMinutes?: boolean } = {}) {
  const pg = engine === "postgres" ? await startTestPostgres() : undefined;
  const secret = randomBytes(32).toString("hex"), voiceSecret = randomBytes(32).toString("hex");
  const media = await mediaStandIn(t, secret, { addresses: ["203.0.113.10"], protocols: ["udp"], ports: { first: 44000, last: 44001 }, webRtcServer: true });
  const voice = await callVoiceStandIn(t, voiceSecret, { sendsTo: (target) => media.sendsTo(target) });
  let accounts!: AgentAccounts, registry!: CapabilityRegistry;
  const probe: ServerModule = {
    manifest: { id: "hearingprobe", platform: PLATFORM_API, version: "1.0.0", testing: true, requires: [AGENT_ACCOUNTS, CAPABILITIES] },
    start(_ctx, services) {
      accounts = services.get(AGENT_ACCOUNTS);
      registry = services.get(CAPABILITIES);
      return {};
    },
  };
  const app = await accountsServer(t, {
    WORKSPACE_TESTING: "1",
    WORKSPACE_RTC_GRANT_KEY: "synthetic-grant-key-used-only-in-agent-hearing-tests",
    WORKSPACE_MODULES: "organization,authorization,admin,rtc,meet,recording,models,transcription,minutes,hearingprobe",
    WORKSPACE_WORKER: "embedded", WORKSPACE_WORKER_INTERVAL: "50", WORKSPACE_RTC_MEDIA_TIMEOUT_SECONDS: "1",
    WORKSPACE_RTC_MEDIA_URL: media.url, WORKSPACE_RTC_MEDIA_SECRET: secret,
    ...(options.voice !== false && { WORKSPACE_RTC_CALL_VOICE_URL: voice.url, WORKSPACE_RTC_CALL_VOICE_SECRET: voiceSecret }),
    ...(pg && { WORKSPACE_DATABASE: "postgres", WORKSPACE_DATABASE_URL: await pg.database() }),
  }, [...installed, probe]).finally(() => { if (pg) t.after(() => pg.stop()); });
  await app.server.app.listen({ port: 0, host: "127.0.0.1" });
  const { port } = app.server.app.server.address() as AddressInfo;

  const who: Record<string, Headers> = {
    ada: await app.person("ada", "owner"),
    bob: await app.person("bob", "member"),
    cho: await app.person("cho", "member"),
    room: await app.person("room", "member"),
    dan: await app.person("dan", "member"),
    gus: await app.person("gus", "guest"),
  };
  await app.database.accounts.addAdministrator("ada@example.com", Date.now());
  await app.database.accounts.claimAdministrator("ada@example.com", "ada");
  const mochi = await accounts.open("default", { id: "ada", name: "ada" }, "Mochi");

  const raw = (as: string) => (id: string, input: object) => app.capability(id, input, who[as]);
  const http = async <T = any>(id: string, input: object, as: string): Promise<T> => {
    const answer = await app.capability(id, input, who[as]);
    assert.equal(answer.status, 200, `${id} as ${as}: ${JSON.stringify(answer.body)}`);
    return answer.body as T;
  };
  const tool = async <T = any>(id: string, input: object, as: string): Promise<T> => {
    const { body } = await app.mcp("tools/call", { name: id.replaceAll(".", "_"), arguments: input }, who[as]);
    assert.ok(body.result && !body.result.isError, `${id} over MCP as ${as}: ${JSON.stringify(body)}`);
    return JSON.parse(body.result.content[0].text) as T;
  };
  async function refused(id: string, input: object, as: string, status: number, says?: RegExp) {
    const answer = await app.capability(id, input, who[as]);
    assert.equal(answer.status, status, `${id} as ${as}: ${JSON.stringify(answer.body)}`);
    if (says) assert.match(JSON.stringify(answer.body), says);
    const { body } = await app.mcp("tools/call", { name: id.replaceAll(".", "_"), arguments: input }, who[as]);
    assert.ok(body.result?.isError || body.error, `${id} over MCP as ${as} was not refused: ${JSON.stringify(body)}`);
  }

  // Configure speech stand-in and optional minutes model stand-in.
  const speechConn = await http<{ id: string }>("models.connection.create", {
    preset: "openai", name: "Speech", address: speech.url, key: "stub-speech-key-for-tests", limits: { concurrency: 16, timeoutMs: 30_000 },
  }, "ada");
  assert.equal((await http<{ ok: boolean }>("models.connection.test", { id: speechConn.id }, "ada")).ok, true);
  await http("models.default.set", { kind: "transcription", model: { connection: speechConn.id, model: "gpt-realtime-whisper" } }, "ada");

  if (options.enableMinutes) {
    const llmConn = await http<{ id: string }>("models.connection.create", {
      preset: "openai-compatible", name: "Minutes LLM", address: llm.url, key: llm.key,
    }, "ada");
    assert.equal((await http<{ ok: boolean }>("models.connection.test", { id: llmConn.id }, "ada")).ok, true);
    await http("models.default.set", { kind: "chat", model: { connection: llmConn.id, model: "gpt-4.1" } }, "ada");
  }
  const features = [
    ...(options.enableLive !== false ? ["transcription.live"] : []),
    ...(options.enableMinutes ? ["minutes.meetings"] : []),
  ];
  if (features.length) assert.deepEqual((await turnOnWithDefaults(raw("ada"), features)).sort(), [...features].sort());

  async function join(id: string, code: string, muted = false) {
    const joined = (await http<{ join: JoinAnswer }>("meet.session.join", { code, clientKind: "page" }, id)).join;
    assert.equal(joined.admission.outcome, "admit", JSON.stringify(joined));
    assert.equal(joined.media.state, "ready", JSON.stringify(joined));
    const client = await signalingClient(t, port, who[id], { callId: joined.call.id, endpointId: joined.endpoint!, mediaEpoch: joined.call.mediaEpoch });
    await client.ok("session.open", { grant: joined.grant! });
    const transports = await client.transports(device(opus));
    const microphone = (await client.ok("producer.create", { transport: transports.send, source: "microphone", rtpParameters: track(opus), ...(muted ? { paused: true } : {}) })).producer;
    const listeningEvents = () => (client.received as unknown as SignalingLive[])
      .filter((m) => m.event === "live").flatMap((m) => m.messages)
      .filter((m): m is { type: "listening"; listening: ListeningState[] } => m.type === "listening")
      .map((m) => m.listening);
    const captions = () => (client.received as unknown as SignalingLive[])
      .filter((m) => m.event === "live").flatMap((m) => m.messages)
      .filter((m): m is { type: "caption"; caption: Caption } => m.type === "caption")
      .map((m) => m.caption);
    return { call: joined.call.id, joined, participant: joined.participant, client, microphone: microphone as string, listeningEvents, captions };
  }

  async function eventually<T>(read: () => Promise<T> | T, holds: (value: T) => boolean, what: string, ms = 25_000): Promise<T> {
    const end = Date.now() + ms;
    for (;;) {
      const value = await read();
      if (holds(value)) return value;
      assert.ok(Date.now() < end, `${what}: ${JSON.stringify(value)}`);
      await wait(50);
    }
  }

  const events = async (type: string) =>
    ((await app.database.work.outbox.list({ workspace: "default", type, limit: 200 })) as unknown as { data: Record<string, any> }[]).reverse();
  const acting = (person: string, agent: { id: string; label: string }): ExecutionContext => ({
    workspace: "default", actor: { id: person, name: person, kind: "person", agent: { id: agent.id, name: agent.label } },
    scopes: ["read", "write"], channel: "automation", requestId: randomUUID(),
  });

  return { app, media, voice, who, mochi, raw, http, tool, refused, join, eventually, events, acting, registry: () => registry };
}

for (const engine of ["sqlite", "postgres"] as const) {
  test(`${engine}: HAT-29, HAT-30, HAT-32: agent hears room with notes, late joiner sees notice before and after joining, multi-speaker tracks & kept live transcript feed minutes`, async (t) => {
    const ws = await workspace(t, engine, { enableMinutes: true });
    const { meeting } = await ws.http<{ meeting: { id: string; code: string } }>("meet.meeting.create", {
      title: "Architecture review", access: "open", cohosts: ["bob"], invitees: ["cho", "room"],
    }, "ada");
    const ada = await ws.join("ada", meeting.code);
    const bob = await ws.join("bob", meeting.code);
    const cho = await ws.join("cho", meeting.code, true); // muted
    const room = await ws.join("room", meeting.code);
    const call = ada.call;

    // Appoint Mochi with hear: true and notes: true over HTTP.
    const appointed = await ws.http<{ delegation: { id: string }; settings: { notes?: boolean } }>("meet.agent.appoint", {
      call, hear: true, notes: true,
    }, "ada");
    assert.equal(appointed.settings.notes, true);

    // Everyone — including Dan before joining via meet.meeting.get — sees Mochi listening with notes taken (HAT-29).
    const snapshot = await ws.tool<CallSnapshot>("rtc.call.get", { call }, "bob");
    assert.equal(snapshot.call.listening?.length, 1);
    assert.equal(snapshot.call.listening![0].notes, true);
    assert.equal(snapshot.call.listening![0].by, "ada");
    assert.equal(snapshot.call.listening![0].name, "Mochi · ada's agent");

    const beforeJoining = await ws.http<{ meeting: { call?: { listening?: ListeningState[] } } }>("meet.meeting.get", { code: meeting.code }, "dan");
    assert.equal(beforeJoining.meeting.call?.listening?.length, 1);
    assert.equal(beforeJoining.meeting.call!.listening![0].notes, true);
    assert.equal(beforeJoining.meeting.call!.listening![0].name, "Mochi · ada's agent");

    // Signaling delivers live listening update to connected participants.
    await ws.eventually(() => bob.listeningEvents(), (list) => list.some((entry) => entry.length === 1 && entry[0].notes === true), "Bob receives live listening notice");

    // Wait for call voice service to open exits for unmuted tracks only (HAT-30).
    await ws.eventually(() => ws.voice.hears(ada.participant) && ws.voice.hears(bob.participant) && ws.voice.hears(room.participant), (ok) => ok, "all unmuted microphones are heard");
    assert.equal(ws.voice.hears(cho.participant), false, "muted participant is not heard");

    // Three speakers talk over each other; muted Cho produces zero frames.
    assert.equal(ws.voice.speak(ada.participant, 1000), 1);
    assert.equal(ws.voice.speak(room.participant, 1000), 1);
    assert.equal(ws.voice.speak(bob.participant, 800), 1);
    assert.equal(ws.voice.speak(cho.participant, 1000), 0, "muted speaker sends nothing");

    // Kept live transcript accumulates all 3 speakers' passages under Ada's ownership (AGH-114).
    const found = await ws.eventually(
      async () => {
        const res = await ws.tool<{ transcript?: string }>("transcription.transcript.find", { call }, "ada");
        if (!res.transcript) return undefined;
        return ws.tool<Transcript>("transcription.transcript.get", { transcript: res.transcript }, "ada");
      },
      (tr): tr is Transcript => !!tr && tr.segments.length >= 3,
      "kept live transcript contains all three speakers",
    );
    if (!found) throw new Error("expected kept live transcript");
    assert.equal(found.source, "live");
    assert.equal(found.recordingRef, undefined);
    assert.equal(found.liveSource?.call, call);
    assert.equal(found.liveSource?.owner, "ada");
    assert.equal(found.liveSource?.delegation, appointed.delegation.id);
    assert.deepEqual(new Set(found.segments.map((s) => s.speaker.endpointId)), new Set([ada.participant, room.participant, bob.participant]));
    assert.ok(!found.segments.some((s) => s.speaker.endpointId === cho.participant), "muted Cho is absent from transcript");

    // Private ownership: Bob cannot find or read Ada's kept live transcript without a grant (RTC-027).
    assert.deepEqual(await ws.http("transcription.transcript.find", { call }, "bob"), {});
    const bobRead = await ws.raw("bob")("transcription.transcript.get", { transcript: found.id });
    assert.ok(bobRead.status === 403 || bobRead.status === 404, `Bob must not read Ada's live transcript: ${bobRead.status}`);

    // Late joiner Dan joins and sees listening state immediately in JoinAnswer and rtc.call.get (HAT-29).
    const dan = await ws.join("dan", meeting.code);
    assert.equal(dan.joined.call.listening?.length, 1);
    assert.equal(dan.joined.call.listening![0].notes, true);

    // Hold pauses hosting while keeping listening/noting active (AGH-175); resume restores listening state.
    assert.deepEqual(await ws.http("meet.agent.hold", { call }, "bob"), { state: "held" });
    assert.equal((await ws.http<CallSnapshot>("rtc.call.get", { call }, "ada")).call.listening?.length, 1, "hold keeps listening active per AGH-175");
    assert.deepEqual(await ws.http("meet.agent.resume", { call }, "ada"), { state: "listening" });

    // Ada turns hearing off over MCP: notice disappears, voice session closes, speech stand-in receives nothing more (HAT-29).
    const off = await ws.tool<{ listening: ListeningState[] }>("meet.listening.set", { call, on: false }, "ada");
    assert.deepEqual(off, { listening: [] });
    await ws.eventually(() => bob.listeningEvents(), (list) => list.at(-1)?.length === 0, "Bob receives live listening cleared");
    assert.equal((await ws.http<CallSnapshot>("rtc.call.get", { call }, "dan")).call.listening, undefined);
    await ws.eventually(() => ws.voice.sessions(), (sessions) => sessions.length === 0, "call voice session closes when hearing stops");
    const speechCountBefore = (await sentToSpeech()).length;
    assert.equal(ws.voice.speak(ada.participant, 800), 0);
    await wait(1200);
    assert.equal((await sentToSpeech()).length, speechCountBefore, "speech stand-in receives nothing after hearing is off");

    // Live transcript finalizes to ready with endedAt and works with search, WebVTT export and minutes generation.
    const ready = await ws.eventually(
      () => ws.http<Transcript>("transcription.transcript.get", { transcript: found.id }, "ada"),
      (tr) => tr.state === "ready" && tr.liveSource?.endedAt !== undefined,
      "live transcript becomes ready",
    );
    const vtt = await ws.http<{ webvtt: string }>("transcription.transcript.export", { transcript: ready.id, expectedRevision: ready.revision }, "ada");
    assert.match(vtt.webvtt, /review on Friday/);
    const search = await ws.http<{ segments: unknown[] }>("transcription.transcript.search", { transcript: ready.id, revision: ready.revision, query: "Friday" }, "ada");
    assert.equal(search.segments.length, 3);

    // Minutes can be generated directly from the kept live transcript (no recording required!).
    const segId = ready.segments[0].segmentId;
    await fetch(`http://127.0.0.1:${llm.port}/stub/script`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model: "gpt-4.1", responses: [{ text: JSON.stringify({ items: [{ kind: "decision", text: "Hold the review on Friday.", due: null, segments: [segId] }] }) }] }),
    });
    const { summary } = await ws.http<{ summary: string }>("minutes.summary.generate", { transcript: ready.id }, "ada");
    const minutes = await ws.eventually(
      () => ws.http<MeetingSummary>("minutes.summary.get", { summary }, "ada"),
      (m) => m.state === "ready",
      "minutes generated from kept live transcript",
    );
    assert.equal(minutes.structuredResult.length, 1);
    assert.equal(minutes.structuredResult[0].evidence[0].segmentId, segId);

    // Audit & events hold the session/actions and NEVER the spoken words (HAT-32).
    const outbox = JSON.stringify(await ws.app.database.work.outbox.list({ workspace: "default", limit: 500 }));
    assert.doesNotMatch(outbox, /review on Friday/);
    const listeningChanged = await ws.events("meet.listening.changed");
    assert.deepEqual(listeningChanged.map((e) => ({ on: e.data.on, notes: e.data.notes })), [{ on: true, notes: true }, { on: false, notes: false }]);
    const audit = await ws.http<{ capability?: string }[]>("admin.audit.list", {}, "ada");
    assert.doesNotMatch(JSON.stringify(audit), /review on Friday/);
    assert.ok(audit.some((entry) => entry.capability === "meet.listening.set"), "audit records meet.listening.set");
  });

  test(`${engine}: HAT-32: hearing without notes (notes: false) and captions-only leave NO kept transcript and NO transcript events`, async (t) => {
    const ws = await workspace(t, engine);
    // 1. Agent hears with notes: false
    const { meeting: m1 } = await ws.http<{ meeting: { id: string; code: string } }>("meet.meeting.create", { title: "No notes", access: "open" }, "ada");
    const ada1 = await ws.join("ada", m1.code);
    await ws.http("meet.agent.appoint", { call: ada1.call, hear: true, notes: false }, "ada");
    await ws.eventually(() => ws.voice.hears(ada1.participant), (ok) => ok, "Ada's mic heard without notes");
    assert.equal((await ws.http<CallSnapshot>("rtc.call.get", { call: ada1.call }, "ada")).call.listening?.[0]?.notes, false);
    ws.voice.speak(ada1.participant, 1000);
    await ws.eventually(sentToSpeech, (list) => list.length >= 1, "speech recognized");
    await ws.http("rtc.call.end", { call: ada1.call }, "ada");
    await ws.eventually(() => ws.app.database.rtc.captions("default", ada1.call, 0, 10), (rows) => rows.length === 0, "temporary captions deleted");
    assert.deepEqual(await ws.app.database.transcripts.forCall("default", ada1.call), [], "no transcript kept when notes: false");
    assert.deepEqual(await ws.http("transcription.transcript.find", { call: ada1.call }, "ada"), {});

    // 2. Captions-only (no agent listening)
    const { meeting: m2 } = await ws.http<{ meeting: { id: string; code: string } }>("meet.meeting.create", { title: "Captions only", access: "open", invitees: ["bob"] }, "ada");
    const ada2 = await ws.join("ada", m2.code);
    const bob2 = await ws.join("bob", m2.code);
    await ws.http("meet.captions.set", { call: ada2.call, on: true }, "bob");
    await ws.eventually(() => ws.voice.hears(ada2.participant), (ok) => ok, "Ada's mic heard for captions");
    assert.equal((await ws.http<CallSnapshot>("rtc.call.get", { call: ada2.call }, "bob")).call.listening, undefined, "captions-only never sets call.listening");
    ws.voice.speak(ada2.participant, 1000);
    await ws.eventually(() => bob2.captions(), (list) => list.some((c) => c.final), "Bob sees caption");
    await ws.http("rtc.call.end", { call: ada2.call }, "ada");
    await ws.eventually(() => ws.app.database.rtc.captions("default", ada2.call, 0, 10), (rows) => rows.length === 0, "captions forgotten on end");
    assert.deepEqual(await ws.app.database.transcripts.forCall("default", ada2.call), [], "captions-only keeps no transcript");
    assert.equal((await ws.events("transcription.transcript.changed")).length, 0, "no transcript events for captions-only or notes: false");
    assert.equal((await ws.events("transcription.transcript.ready")).length, 0);
  });

  test(`${engine}: AGH-110, AGH-013, AGH-030: refusals, stop ends listening, and guest policy turns hearing off`, async (t) => {
    const ws = await workspace(t, engine);
    const { meeting } = await ws.http<{ meeting: { id: string; code: string } }>("meet.meeting.create", {
      title: "Policy check", access: "open", guests: true, cohosts: ["bob"], invitees: ["cho"],
    }, "ada");
    const ada = await ws.join("ada", meeting.code);
    await ws.join("bob", meeting.code);
    const call = ada.call;

    await ws.http("meet.agent.appoint", { call, notes: true }, "ada");
    // Only the host in person turns hearing on/off; co-host, agent callers and OAuth apps are refused (AGH-110, AGH-013, AGH-026).
    await ws.refused("meet.listening.set", { call, on: true }, "bob", 403, /host/);
    await assert.rejects(
      ws.registry().execute("meet.listening.set", { call, on: true }, ws.acting("ada", ws.mochi)),
      (err: unknown) => err instanceof WorkspaceError && err.code === "forbidden",
    );
    const helper = await ws.app.app("Helper", ws.who.ada, "read write");
    const appListen = await ws.app.capability("meet.listening.set", { call, on: true }, helper.headers);
    assert.equal(appListen.status, 403, `OAuth app must be refused meet.listening.set: ${JSON.stringify(appListen.body)}`);
    assert.match(JSON.stringify(appListen.body), /in person/);

    // Organization disables agent hearing: refused until re-enabled.
    await ws.http("admin.setting.change", { key: "meet.agentHearing", value: false, expectedVersion: 0 }, "ada");
    await ws.refused("meet.listening.set", { call, on: true }, "ada", 403, /does not let agents hear/);
    await ws.http("admin.setting.change", { key: "meet.agentHearing", value: true, expectedVersion: 1 }, "ada");

    // Turn hearing on, then forbid hearing with guests and admit a guest -> hearing automatically turns off!
    await ws.http("meet.listening.set", { call, on: true }, "ada");
    await ws.eventually(() => ws.voice.hears(ada.participant), (ok) => ok, "hearing active before guest");
    await ws.http("admin.setting.change", { key: "meet.agentHearingWithGuests", value: false, expectedVersion: 0 }, "ada");
    // Guest Gus requests to join and Ada admits Gus.
    const gusAsk = (await ws.http<{ join: JoinAnswer }>("meet.session.join", { code: meeting.code, clientKind: "page" }, "gus")).join;
    await ws.http("rtc.participant.admit", { call, participant: gusAsk.participant, admit: true }, "ada");
    await ws.eventually(async () => (await ws.http<CallSnapshot>("rtc.call.get", { call }, "ada")).call.listening, (list) => !list || list.length === 0, "hearing turns off when guest joins");
    await ws.eventually(() => ws.voice.sessions(), (sessions) => sessions.length === 0, "voice session closes when guest joins");
    await ws.refused("meet.listening.set", { call, on: true }, "ada", 403, /guest/);

    // Remove guest, re-enable hearing, speak, then stop agent -> listening ends and kept transcript finalizes!
    await ws.http("rtc.participant.remove", { call, participant: gusAsk.participant }, "ada");
    await ws.http("meet.listening.set", { call, on: true }, "ada");
    await ws.eventually(() => ws.voice.hears(ada.participant), (ok) => ok, "hearing active after guest removed");
    ws.voice.speak(ada.participant, 900);
    const kept = await ws.eventually(
      async () => (await ws.http<{ transcript?: string }>("transcription.transcript.find", { call }, "ada")).transcript,
      (id): id is string => Boolean(id),
      "transcript created before stop",
    );
    await ws.http("meet.agent.stop", { call }, "ada");
    assert.equal((await ws.http<CallSnapshot>("rtc.call.get", { call }, "ada")).call.listening, undefined, "stop clears listening");
    await ws.eventually(() => ws.voice.sessions(), (sessions) => sessions.length === 0, "stop closes voice session");
    await ws.eventually(
      () => ws.http<Transcript>("transcription.transcript.get", { transcript: kept }, "ada"),
      (tr) => tr.state === "ready",
      "stop finalizes kept live transcript",
    );
  });

  test(`${engine}: AGH-105: hearing fails closed when call voice service or live transcription feature is unavailable`, async (t) => {
    // Missing call voice service
    const noVoice = await workspace(t, engine, { voice: false });
    const { meeting: m1 } = await noVoice.http<{ meeting: { id: string; code: string } }>("meet.meeting.create", { title: "No voice" }, "ada");
    const a1 = await noVoice.join("ada", m1.code);
    await noVoice.refused("meet.agent.appoint", { call: a1.call, hear: true }, "ada", 503, /call voice service/);
    await noVoice.http("meet.agent.appoint", { call: a1.call }, "ada");
    await noVoice.refused("meet.listening.set", { call: a1.call, on: true }, "ada", 503, /call voice service/);

    // Live transcription AI feature turned off
    const noLive = await workspace(t, engine, { enableLive: false });
    const { meeting: m2 } = await noLive.http<{ meeting: { id: string; code: string } }>("meet.meeting.create", { title: "No live model" }, "ada");
    const a2 = await noLive.join("ada", m2.code);
    await noLive.refused("meet.agent.appoint", { call: a2.call, hear: true }, "ada", 403);
    await noLive.http("meet.agent.appoint", { call: a2.call }, "ada");
    await noLive.refused("meet.listening.set", { call: a2.call, on: true }, "ada", 403);
  });
}
