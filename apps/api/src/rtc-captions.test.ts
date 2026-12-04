import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import { setTimeout as wait } from "node:timers/promises";
import { after, before, beforeEach, test, type TestContext } from "node:test";
import type { JoinAnswer } from "@open-workspace/core/call";
import type { Caption, SignalingLive } from "@open-workspace/core/call-agent";
import type { CatalogEntry } from "@open-workspace/core/capability";
import type { ExecutionContext } from "@open-workspace/core/context";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { CALLS, type Calls } from "@open-workspace/server-core/calls";
import { PLATFORM_API, type ServerModule } from "@open-workspace/server-core/module";
import { callVoiceStandIn } from "./call-voice.testing.ts";
import { device, mediaStandIn, opus, signalingClient, track } from "./rtc-media.testing.ts";
import { accountsServer, turnOnWithDefaults, type Headers } from "./testing.ts";
import { installed } from "./server.ts";

/*
 * Captions without an agent (MA2; docs/requirements-agent-host.md: HAT-30 to HAT-32 as far as captions go; AGH-111 to
 * AGH-114, AGH-303, AGH-304, AGH-011, AGH-026), on both databases, over HTTP and on the signaling channel. The media
 * service and the call voice service are the stand-ins of rtc-media.testing.ts and call-voice.testing.ts, and speech
 * is recognized by the stand-in of tests/support/speech-stub.mjs, whose record of what it was sent is what proves
 * that nothing reaches a speech engine while nobody reads captions.
 */

const SAID = "Remind the team about the review on Friday.";
let speech: { port: number; url: string; close(): Promise<void> };
before(async () => {
  const { startSpeechStub } = await import(new URL("../../../tests/support/speech-stub.mjs", import.meta.url).href);
  speech = await startSpeechStub();
});
after(() => speech?.close());
beforeEach(() => fetch(`http://127.0.0.1:${speech.port}/stub/reset`, { method: "POST" }));
/** What the speech stand-in was sent, in order: a stream (`/v1/realtime`) or a file (`/v1/audio/transcriptions`) each. */
const sentToSpeech = async () => (await (await fetch(`http://127.0.0.1:${speech.port}/stub/requests`)).json() as { path: string; model?: string; seconds?: number; format?: string }[])
  .filter((entry) => entry.path !== "/v1/models");
const person = (id: string): ExecutionContext => ({ workspace: "default", actor: { id, name: id, kind: "person" }, scopes: ["read", "write"], channel: "http", requestId: randomUUID() });

async function workspace(t: TestContext, engine: "sqlite" | "postgres", options: { model?: "gpt-realtime-whisper" | "whisper-1"; capacity?: { sessions: number; tracks: number }; voice?: boolean; concurrency?: number; targetIp?: string } = {}) {
  const pg = engine === "postgres" ? await startTestPostgres() : undefined;
  const secret = randomBytes(32).toString("hex"), voiceSecret = randomBytes(32).toString("hex");
  const media = await mediaStandIn(t, secret, { addresses: ["203.0.113.10"], protocols: ["udp"], ports: { first: 44000, last: 44001 }, webRtcServer: true });
  const voice = await callVoiceStandIn(t, voiceSecret, { sendsTo: (target) => media.sendsTo(target), ...(options.capacity ? { capacity: options.capacity } : {}), ...(options.targetIp ? { targetIp: options.targetIp } : {}) });
  let calls!: Calls;
  const roster = new Map<string, Set<string>>();
  const fixture: ServerModule = {
    manifest: { id: "captionsfixture", platform: PLATFORM_API, version: "1.0.0", testing: true, requires: [CALLS] },
    start(_ctx, services) {
      calls = services.get(CALLS);
      calls.origin({ type: "meet.room", async admit(ctx, origin) {
        const members = roster.get(origin.id);
        return { outcome: members?.has(ctx.actor.id) ? "admit" : "deny", role: [...members ?? []][0] === ctx.actor.id ? "host" : "participant", source: "room.member", reason: "On the room's roster" };
      } });
      return {};
    },
  };
  const app = await accountsServer(t, {
    WORKSPACE_TESTING: "1", WORKSPACE_RTC_GRANT_KEY: "synthetic-grant-key-used-only-in-rtc-captions-tests",
    WORKSPACE_MODULES: "organization,authorization,admin,rtc,meet,recording,models,transcription,captionsfixture",
    // The workers run in this process, as on a small deployment: they hold the calls' voice sessions.
    WORKSPACE_WORKER: "embedded", WORKSPACE_WORKER_INTERVAL: "50", WORKSPACE_RTC_MEDIA_TIMEOUT_SECONDS: "1",
    WORKSPACE_RTC_MEDIA_URL: media.url, WORKSPACE_RTC_MEDIA_SECRET: secret,
    ...(options.voice !== false && { WORKSPACE_RTC_CALL_VOICE_URL: voice.url, WORKSPACE_RTC_CALL_VOICE_SECRET: voiceSecret }),
    ...(pg && { WORKSPACE_DATABASE: "postgres", WORKSPACE_DATABASE_URL: await pg.database() }),
  }, [...installed, fixture]).finally(() => { if (pg) t.after(() => pg.stop()); });
  await app.server.app.listen({ port: 0, host: "127.0.0.1" });
  const { port } = app.server.app.server.address() as AddressInfo;
  const who: Record<string, Headers> = {};
  for (const id of ["ada", "bob", "cho", "room", "dan"]) who[id] = await app.person(id, id === "ada" ? "owner" : "member");
  await app.database.accounts.addAdministrator("ada@example.com", Date.now());
  await app.database.accounts.claimAdministrator("ada@example.com", "ada");
  const as = (id: string) => (capability: string, input: object) => app.capability(capability, input, who[id]);
  // The organization's speech model is the stand-in, and live captions are turned on (decision 0054).
  // Sixteen places, of which one organization takes eight: a stream on each microphone of these calls fits.
  const made = await as("ada")("models.connection.create", { preset: "openai", name: "Speech", address: speech.url, key: "stub-speech-key-for-tests",
    limits: { concurrency: options.concurrency ?? 16, timeoutMs: 30_000 } });
  assert.equal(made.status, 200, JSON.stringify(made.body));
  assert.equal((await as("ada")("models.connection.test", { id: made.body.id })).body.ok, true);
  assert.equal((await as("ada")("models.default.set", { kind: "transcription", model: { connection: made.body.id, model: options.model ?? "gpt-realtime-whisper" } })).status, 200);
  assert.deepEqual(await turnOnWithDefaults(as("ada"), ["transcription.live"]), ["transcription.live"]);

  async function start(members: string[]) {
    const room = randomUUID();
    roster.set(room, new Set(members));
    return await calls.start(person(members[0]), { mode: "meeting", origin: { type: "meet.room", id: room }, operationId: randomUUID() });
  }
  /** A person joins with a device that publishes a microphone, muted or not, and listens on its signaling session. */
  async function join(id: string, call: string, muted = false) {
    const joined = (await as(id)("rtc.call.join", { call })).body as JoinAnswer;
    assert.equal(joined.media.state, "ready", JSON.stringify(joined));
    const client = await signalingClient(t, port, who[id], { callId: call, endpointId: joined.endpoint!, mediaEpoch: joined.call.mediaEpoch });
    await client.ok("session.open", { grant: joined.grant! });
    const transports = await client.transports(device(opus));
    const microphone = (await client.ok("producer.create", { transport: transports.send, source: "microphone", rtpParameters: track(opus), ...(muted ? { paused: true } : {}) })).producer;
    /** The captions this device was sent, as it keeps them. */
    const captions = () => (client.received as unknown as SignalingLive[]).filter((message) => message.event === "live").flatMap((message) => message.messages)
      .filter((message): message is { type: "caption"; caption: Caption } => message.type === "caption").map((message) => message.caption);
    return { participant: joined.participant, client, microphone: microphone as string, captions };
  }
  async function eventually<T>(read: () => Promise<T> | T, holds: (value: T) => boolean, what: string, ms = 15_000): Promise<T> {
    const end = Date.now() + ms;
    for (;;) {
      const value = await read();
      if (holds(value)) return value;
      assert.ok(Date.now() < end, `${what}: ${JSON.stringify(value)}`);
      await wait(50);
    }
  }
  const captions = (id: string, call: string, on: boolean) => as(id)("meet.captions.set", { call, on });
  const catalogEntry = async (id: string, capability: string) => {
    const response = await app.call("GET", "/workspace-api/capabilities", undefined, who[id]);
    assert.equal(response.status, 200, JSON.stringify(response.body));
    return (response.body as CatalogEntry[]).find((entry) => entry.id === capability);
  };
  return { app, media, voice, who, as, start, join, eventually, captions, catalogEntry };
}

for (const engine of ["sqlite", "postgres"] as const) {
  test(`${engine}: HAT-31, HAT-30: a person turns captions on for themselves; each speaker is their track's; a muted microphone and an unread call are not heard`, async (t) => {
    const ws = await workspace(t, engine);
    const call = (await ws.start(["ada", "bob", "cho", "room", "dan"])).id;
    const ada = await ws.join("ada", call), bob = await ws.join("bob", call), cho = await ws.join("cho", call, true), room = await ws.join("room", call);

    // Nobody reads captions: nothing of the call is heard, and the speech engine is sent nothing (AGH-111).
    await wait(1500);
    assert.deepEqual(ws.voice.sessions(), [], "no session is open at the call voice service");
    assert.deepEqual(ws.media.objects(call, "exit"), [], "no microphone leaves the media service");
    assert.equal(ws.voice.speak(ada.participant, 600), 0);
    assert.deepEqual(await sentToSpeech(), []);

    // Bob turns captions on for himself, over HTTP: nobody else is told (AGH-113).
    const offered = await ws.catalogEntry("bob", "meet.captions.set");
    assert.deepEqual(offered?.availability, { state: "ready" });
    const on = await ws.captions("bob", call, true);
    assert.equal(on.status, 200, JSON.stringify(on.body));
    assert.deepEqual(on.body, { on: true });
    await ws.eventually(() => ws.voice.hears(ada.participant) && ws.voice.hears(room.participant) && ws.voice.hears(bob.participant), (heard) => heard, "the people's microphones are heard");
    assert.equal(ws.voice.hears(cho.participant), false, "a muted microphone sends nothing");
    assert.ok(ws.voice.openings.every((opening) => opening.answer !== "unauthenticated"), "the stream was opened with the holder's signed fence");

    // Ada, the room's shared microphone and Bob speak over each other; Cho speaks muted.
    assert.equal(ws.voice.speak(ada.participant, 1200), 1);
    assert.equal(ws.voice.speak(room.participant, 1200), 1);
    assert.equal(ws.voice.speak(bob.participant, 800), 1);
    assert.equal(ws.voice.speak(cho.participant, 1200), 0, "the muted participant is not transcribed");
    const finals = await ws.eventually(() => bob.captions().filter((caption) => caption.final), (list) => new Set(list.map((caption) => caption.participant)).size === 3, "Bob reads three speakers' final captions");
    // Each caption is its track's participant's: the room stays the room, and nobody is guessed from a voice (AGH-112).
    assert.deepEqual(new Set(finals.map((caption) => caption.participant)), new Set([ada.participant, room.participant, bob.participant]));
    for (const caption of finals) {
      assert.equal(caption.text, SAID);
      assert.equal(typeof caption.position, "number");
      assert.ok(caption.startAt <= (caption.endAt ?? 0));
    }
    assert.ok(bob.captions().some((caption) => !caption.final), "words come before the speaker finishes, as partial captions");
    // Nobody else is told, nor shown a word.
    for (const other of [ada, cho, room]) assert.deepEqual(other.captions(), [], "a participant without captions sees none");
    const streams = (await sentToSpeech()).filter((entry) => entry.path.startsWith("/v1/realtime"));
    assert.equal(streams.length, 3, "one stream per utterance, on the three microphones heard");

    // The list gives the final captions from Bob's admission, in order, and is a person's alone.
    const listed = await ws.as("bob")("meet.captions.list", { call });
    assert.equal(listed.status, 200, JSON.stringify(listed.body));
    assert.deepEqual(listed.body.captions.map((caption: Caption) => caption.position), [1, 2, 3]);
    assert.equal(listed.body.position, 3);
    assert.deepEqual((await ws.as("bob")("meet.captions.list", { call, after: 2 })).body.captions.map((caption: Caption) => caption.position), [3]);
    assert.equal((await ws.as("ada")("meet.captions.list", { call })).status, 403, "who has captions off reads none");
    const tools = (await ws.app.mcp("tools/list", {}, ws.who.bob)).body.result.tools.map((tool: { name: string }) => tool.name);
    assert.ok(!tools.includes("meet_captions_set") && !tools.includes("meet_captions_list"), "captions are no tool (AGH-026)");

    // Dan joins late: he is given nothing said before he was admitted (AGH-011), and what is said after.
    const dan = await ws.join("dan", call);
    assert.equal((await ws.captions("dan", call, true)).status, 200);
    assert.deepEqual((await ws.as("dan")("meet.captions.list", { call })).body, { captions: [], position: 0 });
    await ws.eventually(() => ws.voice.hears(dan.participant), (heard) => heard, "Dan's microphone is heard");
    ws.voice.speak(ada.participant, 800);
    await ws.eventually(() => dan.captions().filter((caption) => caption.final), (list) => list.length === 1, "Dan reads what Ada said after he came");
    assert.deepEqual((await ws.as("dan")("meet.captions.list", { call })).body.captions.map((caption: Caption) => caption.position), [4]);
  });

  test(`${engine}: AGH-111, HAT-29 for captions: once the last reader turns captions off, the call is heard no more and the speech engine is sent nothing`, async (t) => {
    const ws = await workspace(t, engine, { model: "whisper-1" });
    const call = (await ws.start(["ada", "bob"])).id;
    const ada = await ws.join("ada", call), bob = await ws.join("bob", call);
    assert.equal((await ws.captions("bob", call, true)).status, 200);
    await ws.eventually(() => ws.voice.hears(ada.participant), (heard) => heard, "Ada's microphone is heard");
    // A model that answers at the end is sent each utterance as the Ogg Opus the call carried, and gives final text only.
    ws.voice.speak(ada.participant, 1000);
    const [caption] = await ws.eventually(() => bob.captions(), (list) => list.length > 0, "a caption");
    assert.deepEqual({ text: caption.text, final: caption.final, participant: caption.participant }, { text: SAID, final: true, participant: ada.participant });
    assert.deepEqual((await sentToSpeech()).map(({ path, format, seconds }) => ({ path, format, seconds })), [{ path: "/v1/audio/transcriptions", format: "ogg", seconds: 1 }]);

    assert.deepEqual((await ws.captions("bob", call, false)).body, { on: false });
    await ws.eventually(() => ws.voice.sessions(), (sessions) => sessions.length === 0, "the call voice service's session is closed");
    await ws.eventually(() => ws.media.objects(call, "exit"), (exits) => exits.length === 0, "no microphone leaves the media service");
    const before = (await sentToSpeech()).length;
    assert.equal(ws.voice.speak(ada.participant, 1000), 0, "what Ada says now reaches nobody");
    await wait(1500);
    assert.equal((await sentToSpeech()).length, before, "the speech engine was sent nothing more");
    assert.equal(bob.captions().length, 1);
  });

  test(`${engine}: HAT-32: no audio is kept, the captions go with the call, and the audit and the events hold none of its words`, async (t) => {
    const ws = await workspace(t, engine, { model: "whisper-1" });
    const call = (await ws.start(["ada", "bob"])).id;
    const ada = await ws.join("ada", call), bob = await ws.join("bob", call);
    assert.equal((await ws.captions("bob", call, true)).status, 200);
    await ws.eventually(() => ws.voice.hears(ada.participant), (heard) => heard, "Ada's microphone is heard");
    ws.voice.speak(ada.participant, 1000);
    await ws.eventually(() => bob.captions(), (list) => list.some((caption) => caption.final), "a final caption");
    assert.equal((await ws.app.database.rtc.captions("default", call, 0, 10)).length, 1, "the final caption is a row while the call runs");

    assert.equal((await ws.as("ada")("rtc.call.end", { call })).status, 200);
    await ws.eventually(() => ws.app.database.rtc.captions("default", call, 0, 10), (rows) => rows.length === 0, "the call's captions are forgotten when it ends");
    assert.deepEqual(await ws.app.database.rtc.captionReaders("default", call), []);
    await ws.eventually(() => ws.voice.sessions(), (sessions) => sessions.length === 0, "nothing is heard after the call");
    // Nothing anywhere holds what was said: not the events, not the audit.
    const outbox = JSON.stringify(await ws.app.database.work.outbox.list({ workspace: "default", limit: 500 }));
    assert.doesNotMatch(outbox, /review on Friday/);
    const audit = await ws.as("ada")("admin.audit.list", {});
    assert.equal(audit.status, 200, JSON.stringify(audit.body));
    assert.doesNotMatch(JSON.stringify(audit.body), /review on Friday/);
    assert.ok((audit.body as { capability?: string }[]).some((entry) => entry.capability === "meet.captions.set"), "the audit shows that captions were turned on");
  });

  test(`${engine}: AGH-304, AGH-105: captions are refused with the reason where the call cannot be heard, never thinned out`, async (t) => {
    const ws = await workspace(t, engine, { capacity: { sessions: 4, tracks: 1 } });
    const call = (await ws.start(["ada", "bob"])).id;
    await ws.join("ada", call);
    await ws.join("bob", call);
    const refused = await ws.captions("bob", call, true);
    assert.equal(refused.status, 503, JSON.stringify(refused.body));
    assert.match(refused.body.message, /no room to hear this call's 2 microphones/);
    assert.deepEqual(ws.voice.sessions(), [], "nothing was turned on");
    // Someone not admitted to the call cannot turn captions on in it.
    const stranger = await ws.captions("dan", call, true);
    assert.equal(stranger.status, 403, JSON.stringify(stranger.body));
  });

  test(`${engine}: AGH-304: a streaming speech model whose connection has no room for the call's microphones refuses captions`, async (t) => {
    const ws = await workspace(t, engine, { concurrency: 2 });
    const call = (await ws.start(["ada", "bob"])).id;
    await ws.join("ada", call);
    await ws.join("bob", call);
    const refused = await ws.captions("bob", call, true);
    assert.equal(refused.status, 503, JSON.stringify(refused.body));
    assert.match(refused.body.message, /takes 1 stream at once for this organization, and this call has 2 microphones/);
    assert.deepEqual(ws.voice.sessions(), []);
  });

  test(`${engine}: a microphone is sent only to an address the deployment allows for the call voice service`, async (t) => {
    // The service asks for its tracks at an address rtc.callVoiceAddresses does not list.
    const ws = await workspace(t, engine, { targetIp: "192.0.2.77" });
    const call = (await ws.start(["ada", "bob"])).id;
    const ada = await ws.join("ada", call);
    await ws.join("bob", call);
    assert.equal((await ws.captions("bob", call, true)).status, 200);
    await ws.eventually(() => ws.voice.sessions(), (sessions) => sessions.some((session) => session.tracks.length >= 2), "the service was asked for the tracks");
    await wait(1500);
    assert.deepEqual(ws.media.objects(call, "exit"), [], "no exit was made to an address the deployment does not allow");
    assert.equal(ws.media.calls.filter((entry) => entry.method === "exit.create").length, 0, "the media service was not even asked");
    assert.equal(ws.voice.hears(ada.participant), false);
  });

  test(`${engine}: AGH-105: without a call voice service captions are offered disabled with the reason`, async (t) => {
    const ws = await workspace(t, engine, { voice: false });
    const entry = await ws.catalogEntry("bob", "meet.captions.set");
    assert.equal(entry?.availability.state, "not_configured", JSON.stringify(entry));
    assert.match(entry?.availability.reason ?? "", /no call voice service/);
    const call = (await ws.start(["ada", "bob"])).id;
    await ws.join("ada", call);
    await ws.join("bob", call);
    const refused = await ws.captions("bob", call, true);
    assert.equal(refused.status, 503, JSON.stringify(refused.body));
    assert.equal(refused.body.code, "not_configured");
    assert.match(refused.body.message, /no call voice service/);
  });
}
