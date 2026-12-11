import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import { setTimeout as wait } from "node:timers/promises";
import { after, before, beforeEach, test, type TestContext } from "node:test";
import type { JoinAnswer } from "@open-workspace/core/call";
import type { MeetingAgendaView } from "@open-workspace/core/call-agenda";
import type { Caption, SignalingLive } from "@open-workspace/core/call-agent";
import type { MeetingSummary } from "@open-workspace/core/call-artifacts";
import type { ExecutionContext } from "@open-workspace/core/context";
import { createTimeService } from "@open-workspace/automation-server/flows";
import type { Instant } from "@open-workspace/core/localization";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { CAPABILITIES, type CapabilityRegistry } from "@open-workspace/server-core/capabilities";
import { PLATFORM_API, type ServerModule } from "@open-workspace/server-core/module";
import { TIME } from "@open-workspace/server-core/time";
import { callVoiceStandIn } from "./call-voice.testing.ts";
import { device, mediaStandIn, opus, signalingClient, track } from "./rtc-media.testing.ts";
import { accountsServer, turnOnWithDefaults, type Headers } from "./testing.ts";
import { installed } from "./server.ts";

/*
 * Hosting by the agenda (MA5; docs/requirements-agent-host.md: AGH-140 to AGH-147, HAT-42 to HAT-46,
 * AGH-010, AGH-011, AGH-013, AGH-016, AGH-171, AGH-175), on both SQLite and PostgreSQL, over HTTP and MCP,
 * with an injectable clock for deterministic timekeeping and off-topic parking.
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
    path: string; model?: string; input?: string; voice?: string; language?: string;
  }[]).filter((entry) => entry.path === "/v1/audio/speech");

const scriptChat = (model: string, responses: Record<string, unknown>[]) =>
  fetch(`http://127.0.0.1:${modelStub.port}/stub/script`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ model, responses }) });

async function workspace(t: TestContext, engine: "sqlite" | "postgres") {
  const pg = engine === "postgres" ? await startTestPostgres() : undefined;
  const secret = randomBytes(32).toString("hex");
  const voiceSecret = randomBytes(32).toString("hex");
  const media = await mediaStandIn(t, secret, { addresses: ["203.0.113.10"], protocols: ["udp"], ports: { first: 44100, last: 44110 }, webRtcServer: true });
  const voice = await callVoiceStandIn(t, voiceSecret, { sendsTo: (target) => media.sendsTo(target) });

  let currentTimeMs = Date.UTC(2026, 11, 10, 9, 0, 0);
  const clock = { now: () => new Date(currentTimeMs).toISOString() as Instant };
  let registry!: CapabilityRegistry;

  const clockFixture: ServerModule = {
    manifest: { id: "agendaclockfixture", platform: PLATFORM_API, version: "1.0.0", testing: true, requires: [CAPABILITIES], provides: [TIME] },
    start(_ctx, services) {
      registry = services.get(CAPABILITIES);
      services.provide(TIME, createTimeService({ clock }));
      return {};
    },
  };

  const app = await accountsServer(t, {
    WORKSPACE_TESTING: "1",
    WORKSPACE_RTC_GRANT_KEY: "synthetic-grant-key-used-only-in-meet-agenda-tests",
    WORKSPACE_MODULES: "organization,authorization,admin,files,drive,calendar,rtc,meet,recording,models,transcription,minutes,copilot,agendaclockfixture",
    WORKSPACE_WORKER: "embedded",
    WORKSPACE_WORKER_INTERVAL: "50",
    WORKSPACE_RTC_MEDIA_TIMEOUT_SECONDS: "1",
    WORKSPACE_RTC_MEDIA_URL: media.url,
    WORKSPACE_RTC_MEDIA_SECRET: secret,
    WORKSPACE_RTC_CALL_VOICE_URL: voice.url,
    WORKSPACE_RTC_CALL_VOICE_SECRET: voiceSecret,
    ...(pg && { WORKSPACE_DATABASE: "postgres", WORKSPACE_DATABASE_URL: await pg.database() }),
  }, [...installed, clockFixture]).finally(() => { if (pg) t.after(() => pg.stop()); });

  await app.server.app.listen({ port: 0, host: "127.0.0.1" });
  const { port } = app.server.app.server.address() as AddressInfo;

  const who: Record<string, Headers> = {};
  who.ada = await app.person("ada", "owner");
  who.bob = await app.person("bob", "member");
  who.carol = await app.person("carol", "member");
  who.gus = await app.person("gus", "guest");
  await app.database.accounts.addAdministrator("ada@example.com", Date.now());
  await app.database.accounts.claimAdministrator("ada@example.com", "ada");

  const as = (id: string) => (capability: string, input: object) => app.capability(capability, input, who[id]);

  // MCP helper calling POST /workspace-api/mcp as `id`.
  async function mcpCall(id: string, name: string, args: object) {
    const res = await app.call("POST", "/workspace-api/mcp?toolsets=all", {
      jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args },
    }, { ...who[id], accept: "application/json, text/event-stream" });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    const body = res.body as { result?: { isError?: boolean; content: { text: string }[] }; error?: { message: string } };
    if (body.error) return { ok: false, error: body.error.message };
    const text = body.result?.content?.[0]?.text ?? "{}";
    let parsed: unknown;
    try { parsed = JSON.parse(text); } catch { parsed = text; }
    return { ok: !body.result?.isError, body: parsed };
  }

  // Name Ada's Workspace Agent "Mochi".
  const ag = await as("ada")("copilot.agent.get", {});
  assert.equal(ag.status, 200);
  assert.equal((await as("ada")("copilot.agent.update", { name: "Mochi", expectedVersion: ag.body.version })).status, 200);

  // Connect speech & chat model stand-ins and enable AI features.
  const speechConn = await as("ada")("models.connection.create", {
    preset: "openai", name: "Speech", address: speech.url, key: "stub-speech-key-for-tests", limits: { concurrency: 16, timeoutMs: 30_000 },
  });
  assert.equal(speechConn.status, 200);
  assert.equal((await as("ada")("models.connection.test", { id: speechConn.body.id })).body.ok, true);
  assert.equal((await as("ada")("models.default.set", { kind: "transcription", model: { connection: speechConn.body.id, model: "gpt-realtime-whisper" } })).status, 200);
  assert.equal((await as("ada")("models.default.set", { kind: "speech", model: { connection: speechConn.body.id, model: "tts-1" } })).status, 200);

  const chatConn = await as("ada")("models.connection.create", {
    preset: "openai", name: "Chat", address: modelStub.url, key: "stub-key-for-tests", limits: { concurrency: 16, timeoutMs: 30_000 },
  });
  assert.equal(chatConn.status, 200);
  assert.equal((await as("ada")("models.connection.test", { id: chatConn.body.id })).body.ok, true);
  assert.equal((await as("ada")("models.default.set", { kind: "chat", model: { connection: chatConn.body.id, model: "gpt-4.1" } })).status, 200);
  assert.equal((await as("ada")("models.default.set", { kind: "fast", model: { connection: chatConn.body.id, model: "gpt-4.1-mini" } })).status, 200);

  await turnOnWithDefaults(as("ada"), ["transcription.live", "meet.agentSpeech", "copilot.callHosting", "minutes.meetings"]);

  async function meeting(host: string, extra: Record<string, unknown> = {}) {
    const made = await as(host)("meet.meeting.create", {
      title: "Q4 Planning",
      invitees: ["bob", "carol"],
      start: currentTimeMs,
      end: currentTimeMs + 30 * 60_000,
      recurrence: "FREQ=WEEKLY;BYDAY=TH",
      ...extra,
    });
    assert.equal(made.status, 200, JSON.stringify(made.body));
    return (made.body as { meeting: { id: string; code: string; calendarEventId: string } }).meeting;
  }

  async function join(id: string, code: string) {
    const res = await as(id)("meet.session.join", { code, clientKind: "page" });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    const joined = (res.body as { join: JoinAnswer }).join;
    const client = await signalingClient(t, port, who[id], { callId: joined.call.id, endpointId: joined.endpoint!, mediaEpoch: joined.call.mediaEpoch });
    await client.ok("session.open", { grant: joined.grant! });
    const transports = await client.transports(device(opus));
    const microphone = (await client.ok("producer.create", { transport: transports.send, source: "microphone", rtpParameters: track(opus) })).producer;
    const live = () => (client.received as unknown as SignalingLive[]).filter((m) => m.event === "live").flatMap((m) => m.messages);
    const captions = () => live().filter((m): m is { type: "caption"; caption: Caption } => m.type === "caption").map((m) => m.caption);
    return { call: joined.call.id, participant: joined.participant, client, microphone: microphone as string, captions };
  }

  async function eventually<T>(read: () => Promise<T> | T, holds: (value: T) => boolean, what: string, ms = 12_000): Promise<T> {
    const end = Date.now() + ms;
    for (;;) {
      const value = await read();
      if (holds(value)) return value;
      assert.ok(Date.now() < end, `${what}: ${JSON.stringify(value)}`);
      await wait(40);
    }
  }

  return {
    app, who, as, mcpCall, meeting, join, eventually, voice,
    getRegistry: () => registry,
    getNow: () => currentTimeMs,
    advanceMs: (delta: number) => { currentTimeMs += delta; },
  };
}

for (const engine of ["sqlite", "postgres"] as const) {
  test(`${engine}: the organizer event and room share edits and cancellation`, async t => {
    const w = await workspace(t, engine);
    const host = w.as("ada");
    const start = w.getNow(), end = start + 1_800_000;
    const created = await host("meet.meeting.create", { title: "Team review", start, end, invitees: ["bob"] });
    assert.equal(created.status, 200);
    const { meeting } = created.body as { meeting: { id: string; code: string; calendarEventId: string; revision: number } };
    const event = meeting.calendarEventId;
    assert.ok(event);
    const moved = await host("meet.meeting.update", { meeting: meeting.id, start: end, end: end + 1_800_000, expectedRevision: meeting.revision });
    assert.equal(moved.status, 200, JSON.stringify(moved.body));
    const slot = await host("calendar.event.get", { event });
    assert.equal(slot.status, 200);
    const record = slot.body as { time: { start: string }; version: number };
    assert.equal(record.time.start.slice(0, 19), new Date(end).toISOString().slice(0, 19));
    const changed = await host("calendar.event.update", { event, expectedVersion: record.version, title: "New title" });
    assert.equal(changed.status, 200);
    const invited = await w.as("bob")("meet.meeting.get", { meeting: meeting.id });
    assert.equal((invited.body as { meeting: { title: string } }).meeting.title, "New title");
    assert.equal((await host("calendar.event.delete", { event })).status, 200);
    assert.equal((await host("meet.meeting.get", { code: meeting.code })).status, 404);
    assert.equal((await w.as("bob")("meet.session.join", { code: meeting.code })).status, 404);
  });

  test(`${engine}: a split calendar series keeps independent rooms and retires removed links`, async t => {
    const w = await workspace(t, engine);
    const host = w.as("ada");
    const room = await w.meeting("ada", { timeZone: "UTC", cohosts: ["bob"], access: "restricted" });
    const read = async (meeting: string) => {
      const result = await host("meet.meeting.get", { meeting });
      assert.equal(result.status, 200, JSON.stringify(result.body));
      return result.body.meeting;
    };
    const first = await read(room.id);
    const event = first.calendarEventId;
    const getEvent = async (id: string) => (await host("calendar.event.get", { event: id })).body;
    const edit = async (id: string, patch: object) => {
      const result = await host("calendar.event.update", { event: id, expectedVersion: (await getEvent(id)).version, ...patch });
      assert.equal(result.status, 200, JSON.stringify(result.body));
      return result.body.event;
    };
    w.advanceMs(31 * 60_000);
    assert.equal((await read(room.id)).occurrence.start, "2026-12-17T09:00:00.000Z");
    const on = (day: string) => `2026-12-${day}T09:00:00`;
    const time = (day: string) => ({ kind: "zoned", timeZone: "UTC", start: `2026-12-${day}T11:00:00`, end: `2026-12-${day}T11:30:00` });
    await edit(event, { scope: "this", recurrenceId: on("17"), time: time("17") });
    assert.equal((await read(room.id)).occurrence.start, "2026-12-17T11:00:00.000Z");
    const split = await edit(event, { scope: "following", recurrenceId: on("24"), title: "New series", time: time("24"), attendees: ["carol"] });
    const laterRoom = split.attachments.find((entry: { type: string }) => entry.type === "meet.meeting").id;
    assert.notEqual(laterRoom, room.id);
    const later = await read(laterRoom);
    assert.equal(later.calendarEventId, split.id);
    assert.deepEqual(later.cohosts, []);
    assert.deepEqual(later.invitees, ["carol"]);
    assert.equal((await host("calendar.event.delete", { event, scope: "this", recurrenceId: on("17") })).status, 200);
    assert.equal((await read(room.id)).occurrence, undefined);
    assert.equal((await read(laterRoom)).occurrence.start, "2026-12-24T11:00:00.000Z");
    const replacement = await w.meeting("ada", { calendarEvent: false });
    await edit(split.id, { attachments: [{ type: "meet.meeting", id: replacement.id }] });
    assert.equal((await host("meet.meeting.get", { meeting: laterRoom })).status, 404);
    assert.equal((await read(replacement.id)).calendarEventId, split.id);
    await edit(split.id, { attachments: [] });
    assert.equal((await host("meet.meeting.get", { meeting: replacement.id })).status, 404);
    assert.equal((await read(room.id)).calendarEventId, event);
  });

  test(`${engine}: HAT-42 & HAT-43 — calendar-linked 3-item agenda, previous open items, missing invitee, opening, 80%/100% warnings & +5m extension`, async (t) => {
    const w = await workspace(t, engine);
    const m = await w.meeting("ada");

    // Seed a prior occurrence's closed agenda directly so HAT-42 tests previous-occurrence recall (AGH-016).
    const firstCall = await w.join("ada", m.code);
    await w.as("ada")("meet.agenda.update", {
      call: firstCall.call,
      goal: "Prior week sync",
      items: [{ title: "Release checklist", minutes: 10 }],
    });
    await w.as("ada")("meet.agenda.advance", { call: firstCall.call, action: "open" });
    await w.as("ada")("meet.agenda.decide", { call: firstCall.call, kind: "decision", text: "Freeze schema Friday", confirmed: true });
    await w.as("ada")("meet.agenda.decide", { call: firstCall.call, kind: "action", text: "Publish migration notes", owner: "bob", confirmed: true });
    await w.as("ada")("meet.agenda.park", { call: firstCall.call, text: "Team offsite location", raisedBy: "bob" });
    await w.as("ada")("meet.agenda.advance", { call: firstCall.call, action: "close" });
    assert.equal((await w.as("ada")("rtc.call.end", { call: firstCall.call })).status, 200);
    firstCall.client.socket.close();

    // Set the structured agenda on the organizer's existing Calendar event (AGH-140).
    const existing = await w.as("ada")("calendar.event.get", { event: m.calendarEventId });
    const calEv = await w.as("ada")("calendar.event.update", {
      event: m.calendarEventId, expectedVersion: existing.body.version,
      agenda: {
        goal: "Approve Q4 roadmap and budget",
        items: [
          { title: "Roadmap", minutes: 5, owner: "ada" },
          { title: "Budget review", minutes: 10, owner: "bob" },
          { title: "Launch risks", minutes: 5, owner: "carol" },
        ],
      },
    });
    assert.equal(calEv.status, 200, JSON.stringify(calEv.body));

    // Start the second occurrence: Ada and Bob join (Carol is missing!).
    const ada = await w.join("ada", m.code);
    const bob = await w.join("bob", m.code);

    // Reading agenda via HTTP and MCP pulls Calendar's 3-item agenda, missing Carol, and previous open items (HAT-42).
    const initialHttp = await w.as("ada")("meet.agenda.get", { call: ada.call });
    assert.equal(initialHttp.status, 200, JSON.stringify(initialHttp.body));
    const view = initialHttp.body as MeetingAgendaView;
    assert.equal(view.agenda.goal, "Approve Q4 roadmap and budget");
    assert.deepEqual(view.agenda.items.map((i) => [i.title, i.minutes]), [["Roadmap", 5], ["Budget review", 10], ["Launch risks", 5]]);
    assert.deepEqual(view.missing.map((p) => p.id), ["carol"]);
    assert.ok(view.agenda.previousOpen?.decisions.includes("Freeze schema Friday"));
    assert.equal(view.agenda.previousOpen?.actions[0]?.text, "Publish migration notes");
    assert.equal(view.agenda.previousOpen?.parked[0]?.text, "Team offsite location");

    const initialMcp = await w.mcpCall("bob", "meet_agenda_get", { call: ada.call });
    assert.equal(initialMcp.ok, true, JSON.stringify(initialMcp));
    assert.equal((initialMcp.body as MeetingAgendaView).agenda.items.length, 3);

    // Script stand-in model for autonomous opening turn + 80% warning + 100% overrun + host "five more" instruction!
    await scriptChat("gpt-4.1", [
      {
        toolCalls: [{ name: "meet_agenda_advance", arguments: { call: ada.call, action: "open" } }],
      },
      {
        text: "Welcome to Q4 Planning! Our goal is to approve Q4 roadmap and budget across three items: Roadmap (5 min), Budget review (10 min), and Launch risks (5 min). Carol is missing today. From last time we decided to freeze schema Friday and Bob has Publish migration notes.",
      },
    ]);

    // Appoint Mochi with room hearing on -> opening prompt fires automatically in call loop!
    const appointed = await w.as("ada")("meet.agent.appoint", { call: ada.call, hear: true, notes: true });
    assert.equal(appointed.status, 200, JSON.stringify(appointed.body));

    await w.eventually(
      async () => ((await w.as("ada")("meet.agenda.get", { call: ada.call })).body as MeetingAgendaView).agenda.phase,
      (phase) => phase === "active",
      "opening turn opens agenda to item 1",
    );
    const spokenOpen = await w.eventually(
      () => speechRequests(),
      (reqs) => reqs.some((r) => (r.input ?? "").includes("Approve Q4 roadmap") || (r.input ?? "").includes("Carol is missing")),
      "agent states opening aloud with goal, items, missing invitee and previous open items (HAT-42)",
    );
    assert.ok(spokenOpen.some((r) => (r.input ?? "").includes("Carol is missing")));
    await w.eventually(() => w.voice.spoken(), (utterances) => utterances.some((entry) => entry.done), "opening playback finishes");

    // Move to item 2 ("Budget review", 10 min) and verify HAT-43: 80% warning, 100% overrun, and +5 min extension!
    const moved = await w.as("ada")("meet.agenda.advance", { call: ada.call, action: "next" });
    assert.equal(moved.status, 200);
    const item2 = (moved.body as MeetingAgendaView).agenda.items[1];
    assert.equal(item2.status, "current");

    // Script 80% warning reply, 100% overrun reply, and host instruction ("five more") calling meet.agenda.update extend.
    await scriptChat("gpt-4.1", [
      { text: "Heads up: Budget review is at 80 percent of its time with two minutes left. Would you like to wrap up, extend, or move on?" },
      { text: "Time is up for Budget review. Shall we extend by five minutes, park remaining points, or move on?" },
      {
        toolCalls: [{ name: "meet_agenda_update", arguments: { call: ada.call, extend: { itemId: item2.id, addMinutes: 5 } } }],
      },
      { text: "Extended Budget review by five more minutes to 15 minutes total." },
    ]);

    // Advance injectable clock to 8 minutes (80% of 10 min) -> 80% warning fires!
    w.advanceMs(8 * 60_000);
    const at80 = (await w.as("ada")("meet.agenda.get", { call: ada.call })).body as MeetingAgendaView;
    assert.equal(at80.timekeeping.warningReached, true);
    assert.equal(at80.timekeeping.overrun, false);
    await w.eventually(
      () => speechRequests(),
      (reqs) => reqs.some((r) => (r.input ?? "").includes("80 percent")),
      "80% warning spoken aloud (HAT-43)",
    );

    // Advance clock to 10 minutes (100% overrun) -> overrun prompt fires!
    w.advanceMs(2 * 60_000);
    const at100 = (await w.as("ada")("meet.agenda.get", { call: ada.call })).body as MeetingAgendaView;
    assert.equal(at100.timekeeping.overrun, true);
    await w.eventually(
      () => speechRequests(),
      (reqs) => reqs.some((r) => (r.input ?? "").includes("Time is up")),
      "100% overrun warning spoken aloud (HAT-43)",
    );

    // Ada instructs Mochi "five more" -> agent extends item 2 to 15 minutes and overrun clears!
    const instr = await w.as("ada")("meet.agent.instruct", { call: ada.call, instruction: "Give five more minutes on Budget review." });
    assert.equal(instr.status, 200, JSON.stringify(instr.body));
    const afterExtend = await w.eventually(
      async () => (await w.as("ada")("meet.agenda.get", { call: ada.call })).body as MeetingAgendaView,
      (v) => v.agenda.items[1].minutes === 15,
      "item 2 extended to 15 minutes (HAT-43)",
    );
    assert.equal(afterExtend.timekeeping.overrun, false);
    assert.equal(afterExtend.timekeeping.remainingSeconds, 5 * 60);

    ada.client.socket.close();
    bob.client.socket.close();
  });

  test(`${engine}: HAT-44, HAT-45, HAT-46 — strict hand order, off-topic parking into minutes, decision correction & open owner, closing & ask-before-end`, async (t) => {
    const w = await workspace(t, engine);
    const m = await w.meeting("ada", { guests: true });
    const ada = await w.join("ada", m.code);
    const bob = await w.join("bob", m.code);
    const carol = await w.join("carol", m.code);

    // Set 3-item agenda via MCP and open it.
    const setRes = await w.mcpCall("ada", "meet_agenda_update", {
      call: ada.call,
      goal: "Ship release",
      items: [
        { title: "Architecture", minutes: 10 },
        { title: "QA readiness", minutes: 10 },
        { title: "Rollout", minutes: 10 },
      ],
    });
    assert.equal(setRes.ok, true, JSON.stringify(setRes));
    assert.equal((await w.mcpCall("ada", "meet_agenda_advance", { call: ada.call, action: "open" })).ok, true);

    // HAT-44: Bob, Carol and Ada raise their hands in that exact order (spaced by 10ms so timestamps are strictly ordered).
    assert.equal((await w.as("bob")("rtc.participant.hand", { call: ada.call, raised: true })).status, 200);
    await wait(15);
    assert.equal((await w.as("carol")("rtc.participant.hand", { call: ada.call, raised: true })).status, 200);
    await wait(15);
    assert.equal((await w.as("ada")("rtc.participant.hand", { call: ada.call, raised: true })).status, 200);

    const queueView = (await w.as("ada")("meet.agenda.get", { call: ada.call })).body as MeetingAgendaView;
    assert.deepEqual(queueView.hands.map((h) => [h.user.id, h.position]), [["bob", 1], ["carol", 2], ["ada", 3]]);

    // Call hands one by one via meet.hand.next (HTTP + MCP): Bob -> Carol -> Ada, each lowered as called!
    const c1 = await w.as("ada")("meet.hand.next", { call: ada.call });
    assert.equal(c1.status, 200, JSON.stringify(c1.body));
    assert.equal(c1.body.called.user.id, "bob");
    assert.deepEqual(c1.body.remaining.map((h: { user: { id: string } }) => h.user.id), ["carol", "ada"]);

    const c2 = await w.mcpCall("ada", "meet_hand_next", { call: ada.call });
    assert.equal(c2.ok, true);
    assert.equal((c2.body as { called: { user: { id: string } } }).called.user.id, "carol");

    const c3 = await w.as("ada")("meet.hand.next", { call: ada.call });
    assert.equal(c3.status, 200);
    assert.equal(c3.body.called.user.id, "ada");
    assert.deepEqual(c3.body.remaining, []);

    // Verify all hands are actually lowered in RTC roster!
    const snap = await w.as("ada")("rtc.call.get", { call: ada.call });
    assert.equal(snap.status, 200);
    assert.equal((snap.body.participants as { hand?: number }[]).some((p) => p.hand !== undefined), false);

    // Appoint Mochi for HAT-45 (off-topic parking) & HAT-46 (aloud decision confirmation + correction + open owner + closing).
    const appointed = await w.as("ada")("meet.agent.appoint", { call: ada.call, hear: true, notes: true });
    assert.equal(appointed.status, 200, JSON.stringify(appointed.body));

    // HAT-45: Mark off-topic discussion started and advance clock by 2 minutes (120s) -> parking offer fires!
    await scriptChat("gpt-4.1", [
      {
        toolCalls: [{ name: "meet_agenda_park", arguments: { call: ada.call, text: "Office espresso machine upgrade", raisedBy: "bob" } }],
      },
      { text: "We have been off topic for two minutes. I parked Bob's point about the office espresso machine upgrade for the minutes." },
    ]);
    assert.equal((await w.as("ada")("meet.agenda.update", { call: ada.call, offTopic: true })).status, 200);
    w.advanceMs(125_000);
    const parkedView = await w.eventually(
      async () => (await w.as("bob")("meet.agenda.get", { call: ada.call })).body as MeetingAgendaView,
      (v) => v.agenda.parked.length === 1,
      "off-topic point parked and visible to everyone (HAT-45)",
    );
    assert.equal(parkedView.agenda.parked[0].text, "Office espresso machine upgrade");
    assert.equal(parkedView.agenda.parked[0].raisedBy, "bob");

    // HAT-46: Record decision + action item with initial date, announce aloud, Bob corrects date -> re-announced & kept!
    const d1 = await w.as("ada")("meet.agenda.decide", {
      call: ada.call, kind: "decision", text: "Adopt streaming RPC", confirmed: true, announce: true,
    });
    assert.equal(d1.status, 200, JSON.stringify(d1.body));
    assert.ok(d1.body.announced, "decision stated aloud via meet.agent.say");

    const a1 = await w.as("ada")("meet.agenda.decide", {
      call: ada.call, kind: "action", text: "Write rollout guide", owner: "bob", dueDate: "2026-12-12", confirmed: false, announce: true,
    });
    assert.equal(a1.status, 200, JSON.stringify(a1.body));
    // Correct due date to 2026-12-15 and confirm aloud!
    const a1Fixed = await w.as("ada")("meet.agenda.decide", {
      call: ada.call, kind: "action", entryId: a1.body.entry.id, dueDate: "2026-12-15", confirmed: true, announce: true,
    });
    assert.equal(a1Fixed.status, 200, JSON.stringify(a1Fixed.body));
    assert.equal(a1Fixed.body.entry.dueDate, "2026-12-15");
    assert.equal(a1Fixed.body.entry.confirmed, true);
    const reqsAfterFix = await speechRequests();
    assert.ok(reqsAfterFix.some((r) => (r.input ?? "").includes("2026-12-15")), "corrected date stated aloud again (HAT-46)");

    // Advance to last item and record an action item with NO owner -> stays open (never fabricated, RTC-046, HAT-46)!
    await w.as("ada")("meet.agenda.advance", { call: ada.call, action: "next" });
    await w.as("ada")("meet.agenda.advance", { call: ada.call, action: "next" });
    const a2 = await w.as("ada")("meet.agenda.decide", {
      call: ada.call, kind: "action", text: "Monitor canary metrics", confirmed: true,
    });
    assert.equal(a2.status, 200);
    assert.equal(a2.body.entry.owner, undefined, "unnamed owner stays open");
    assert.equal(a2.body.entry.dueDate, undefined, "unnamed due date stays open");

    // Closing lists decisions, action items (open owner kept open), parked items, and next meeting (AGH-147, HAT-46).
    const closing = await w.as("ada")("meet.agenda.advance", { call: ada.call, action: "closing" });
    assert.equal(closing.status, 200, JSON.stringify(closing.body));
    const summaryText = closing.body.closingSummary as string;
    assert.match(summaryText, /Adopt streaming RPC \(confirmed\)/);
    assert.match(summaryText, /Write rollout guide.*2026-12-15/);
    assert.match(summaryText, /Monitor canary metrics \(owner open, date open\)/);
    assert.match(summaryText, /Office espresso machine upgrade/);
    assert.match(summaryText, /Next meeting:/);

    // HAT-46: Ending the call for everyone by the hosting agent starts on `ask` in the delegation — never ends silently!
    const agentView = await w.as("ada")("meet.agent.get", { call: ada.call });
    assert.equal(agentView.status, 200);
    assert.ok((agentView.body.delegation.ask as string[]).includes("rtc.call.end"), "rtc.call.end asks Ada first by default");

    // HAT-45 & AGH-146: Verify parked items (with who raised them) and confirmed-in-meeting decisions appear in Minutes!
    // Feed a minimal transcript & generate minutes for this call.
    const seedTranscriptId = randomUUID();
    await w.app.database.transcripts.add({
      id: seedTranscriptId, workspace: "default", call: ada.call, owner: "ada", task: seedTranscriptId,
      source: "live",
      liveSource: { call: ada.call, origin: { type: "meet.meeting", id: m.id }, owner: "ada", delegation: agentView.body.delegation.id, startedAt: w.getNow() - 60_000, endedAt: w.getNow() },
      state: "ready", language: "en", revision: 1, originalRevision: 1, sourceRevision: 1, completedTracks: ["mic-ada"],
      segments: [{ segmentId: "seg-1", sourceTrack: "mic-ada", startMs: 1000, endMs: 5000, speaker: { label: "Ada" }, text: "We decided to adopt streaming RPC.", language: "en" }],
    });
    await scriptChat("gpt-4.1", [{
      text: JSON.stringify({ items: [{ kind: "decision", text: "Adopt streaming RPC", segments: ["seg-1"], due: null }] }),
    }]);
    const gen = await w.as("ada")("minutes.summary.generate", { transcript: seedTranscriptId });
    assert.equal(gen.status, 200, JSON.stringify(gen.body));
    const summaryId = gen.body.summary as string;
    const readyMinutes = await w.eventually(
      async () => (await w.as("ada")("minutes.summary.get", { summary: summaryId })).body as MeetingSummary,
      (s) => s.state === "ready",
      "minutes generated with agenda parked items and confirmed mark",
    );
    assert.equal(readyMinutes.structuredResult[0]?.confirmedInMeeting, true, "confirmed decision marked confirmedInMeeting");
    assert.equal(readyMinutes.parkedItems?.[0]?.text, "Office espresso machine upgrade");
    assert.equal(readyMinutes.parkedItems?.[0]?.raisedBy, "bob");

    const exported = await w.as("ada")("minutes.summary.export", { summary: summaryId });
    assert.equal(exported.status, 200, JSON.stringify(exported.body));
    assert.match(exported.body.markdown, /Confirmed in meeting/);
    assert.match(exported.body.markdown, /## Parked items/);
    assert.match(exported.body.markdown, /Office espresso machine upgrade.*raised by/);

    ada.client.socket.close();
    bob.client.socket.close();
    carol.client.socket.close();
  });

  test(`${engine}: security — non-hosts, guests, unappointed agents, OAuth apps, held/stopped agents and AX2 private materials refused`, async (t) => {
    const w = await workspace(t, engine);
    const m = await w.meeting("ada", { access: "open", guests: true });
    const ada = await w.join("ada", m.code);
    const bob = await w.join("bob", m.code);

    // Guest joins (admitted by host Ada).
    const gusJoin = await w.as("gus")("meet.session.join", { code: m.code, clientKind: "page" });
    assert.equal(gusJoin.status, 200);
    if (gusJoin.body.join.admission.outcome === "wait") {
      assert.equal((await w.as("ada")("rtc.participant.admit", { call: ada.call, participant: gusJoin.body.join.participant, admit: true })).status, 200);
    }

    // Create a private Drive file owned by Ada (unreadable by Gus!) to verify AX2 on meet.agenda.decide announce!
    const priv = await w.as("ada")("drive.folder.create", { name: "Secret Salary Notes" });
    assert.equal(priv.status, 200, JSON.stringify(priv.body));
    const secretRef = { workspace: "default", type: "drive.file", id: (priv.body.id ?? priv.body.file?.id) as string };

    assert.equal((await w.as("ada")("meet.agenda.update", {
      call: ada.call,
      goal: "Security check",
      items: [{ title: "Comp review", minutes: 10, materials: [secretRef] }],
    })).status, 200);
    assert.equal((await w.as("ada")("meet.agenda.advance", { call: ada.call, action: "open" })).status, 200);

    // Appoint Mochi first so non-host/guest attempts on meet.agent.instruct are tested against an active appointment (403).
    assert.equal((await w.as("ada")("meet.agent.appoint", { call: ada.call })).status, 200);

    // 1. Non-host participant (Bob) and Guest (Gus) can READ agenda, but are REFUSED all mutations!
    assert.equal((await w.as("bob")("meet.agenda.get", { call: ada.call })).status, 200);
    for (const [cap, payload] of [
      ["meet.agenda.update", { call: ada.call, goal: "Hijacked" }],
      ["meet.agenda.advance", { call: ada.call, action: "next" }],
      ["meet.agenda.park", { call: ada.call, text: "Bob unauthorized park" }],
      ["meet.agenda.decide", { call: ada.call, kind: "decision", text: "Unauthorized decision" }],
      ["meet.hand.next", { call: ada.call }],
      ["meet.agent.instruct", { call: ada.call, instruction: "Mute Ada" }],
    ] as const) {
      assert.equal((await w.as("bob")(cap, payload)).status, 403, `Bob refused on ${cap}`);
      assert.equal((await w.as("gus")(cap, payload)).status, 403, `Gus refused on ${cap}`);
    }

    // 2. Verify AX2 refuses announcing a decision backed by Ada's private file while Gus is present,
    //    AND leaves the agenda unchanged (decision never saved or emitted on AX2 403).
    const leaked = await w.as("ada")("meet.agenda.decide", {
      call: ada.call, kind: "decision", text: "Approve salary band", confirmed: true, announce: true,
    });
    assert.equal(leaked.status, 403, "AX2 refuses speaking decision whose item material Gus cannot read");
    const afterRefusal = await w.as("ada")("meet.agenda.get", { call: ada.call });
    assert.equal(afterRefusal.status, 200);
    assert.equal(
      afterRefusal.body.agenda.items.some((it: any) => it.decisions.some((d: any) => d.text === "Approve salary band")),
      false,
      "AX2 refusal must leave the agenda untouched without saving the blocked decision",
    );

    // 3. Unmarked/other agent and non-participant service account are REFUSED meet.agenda.get AND mutations!
    const unmarkedAgentCtx: ExecutionContext = {
      workspace: "default",
      actor: { id: "ada", name: "Ada", kind: "person", agent: { id: "agent-ada", name: "Mochi" } },
      scopes: ["read", "write"],
      channel: "http",
      requestId: randomUUID(),
    };
    await assert.rejects(
      () => w.getRegistry().execute("meet.agenda.advance", { call: ada.call, action: "next" }, unmarkedAgentCtx),
      /forbidden|appointed/i,
    );
    const rogueAgentCtx: ExecutionContext = {
      workspace: "default",
      actor: { id: "carol", name: "Carol", kind: "person", agent: { id: "agent-carol", name: "RogueBot" } },
      scopes: ["read", "write"],
      channel: "http",
      requestId: randomUUID(),
    };
    await assert.rejects(
      () => w.getRegistry().execute("meet.agenda.get", { call: ada.call }, rogueAgentCtx),
      /not_found|unavailable/i,
    );
    const serviceCtx: ExecutionContext = {
      workspace: "default",
      actor: { id: "svc-outsider", name: "Outside Service", kind: "service" },
      scopes: ["read", "write"],
      channel: "http",
      requestId: randomUUID(),
    };
    await assert.rejects(
      () => w.getRegistry().execute("meet.agenda.get", { call: ada.call }, serviceCtx),
      /not_found|unavailable/i,
    );

    // 3b. A visibility: "private" Calendar event linked to a meeting NEVER leaks description/agenda into the call.
    const privMeeting = await w.meeting("ada", { title: "Private Cal Test", access: "open", guests: true });
    const original = await w.as("ada")("calendar.event.get", { event: privMeeting.calendarEventId });
    const privEv = await w.as("ada")("calendar.event.update", {
      event: privMeeting.calendarEventId, expectedVersion: original.body.version,
      title: "Private HR Sync", description: "Secret board memo\n- Executive comp (15m)", visibility: "private",
      agenda: { goal: "Confidential comp review", items: [{ title: "Secret comp", minutes: 15 }] },
    });
    assert.equal(privEv.status, 200, JSON.stringify(privEv.body));
    const privJoin = await w.join("ada", privMeeting.code);
    const privAgenda = await w.as("ada")("meet.agenda.get", { call: privJoin.call });
    assert.equal(privAgenda.status, 200);
    assert.equal(privAgenda.body.agenda.goal, undefined, "private Calendar event goal must not leak");
    assert.equal(privAgenda.body.agenda.items.length, 0, "private Calendar event items must not leak");
    privJoin.client.socket.close();

    // 4. OAuth app acting for Ada without a host grant is refused by the grant pipeline on agenda mutations and instruct!
    const oauthCtx: ExecutionContext = {
      workspace: "default",
      actor: { id: "ada", name: "Ada", kind: "person" },
      delegation: { grant: "g1", client: "app1", scopes: ["read", "write"] } as never,
      scopes: ["read", "write"],
      channel: "http",
      requestId: randomUUID(),
    };
    await assert.rejects(
      () => w.getRegistry().execute("meet.agenda.update", { call: ada.call, goal: "OAuth hijack" }, oauthCtx),
      /host act|forbidden|in person/i,
    );
    await assert.rejects(
      () => w.getRegistry().execute("meet.agent.instruct", { call: ada.call, instruction: "Extend" }, oauthCtx),
      /host act|forbidden|in person/i,
    );

    // 5. Holding the agent stops meet.agent.instruct (conflict); stopping the agent ends appointment (not_found)!
    assert.equal((await w.as("ada")("meet.agent.hold", { call: ada.call })).status, 200);
    assert.equal((await w.as("ada")("meet.agent.instruct", { call: ada.call, instruction: "Keep going" })).status, 409);

    assert.equal((await w.as("ada")("meet.agent.stop", { call: ada.call })).status, 200);
    assert.equal((await w.as("ada")("meet.agent.instruct", { call: ada.call, instruction: "Keep going" })).status, 404);

    ada.client.socket.close();
    bob.client.socket.close();
  });
}
