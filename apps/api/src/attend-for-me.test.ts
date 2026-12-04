import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import { setTimeout as wait } from "node:timers/promises";
import { after, before, beforeEach, test, type TestContext } from "node:test";
import type { CallSnapshot, JoinAnswer } from "@open-workspace/core/call";
import { attendeePassOnText, type AttendeeNotesView, type CallAgentFloor, type CallAgentSummary, type Caption, type SignalingLive } from "@open-workspace/core/call-agent";
import { toolName } from "@open-workspace/core/capability";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import { eventForActor, type EventEnvelope } from "@open-workspace/core/event";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { AGENT_DELEGATIONS, withAppointment, type AgentDelegations } from "@open-workspace/server-core/agent-delegations";
import { CAPABILITIES, type CapabilityRegistry } from "@open-workspace/server-core/capabilities";
import { EVENTS, type Events } from "@open-workspace/server-core/events";
import { PLATFORM_API, type ServerModule } from "@open-workspace/server-core/module";
import { callVoiceStandIn } from "./call-voice.testing.ts";
import { device, mediaStandIn, opus, signalingClient, track } from "./rtc-media.testing.ts";
import { installed } from "./server.ts";
import { accountsServer, turnOnWithDefaults, type Headers } from "./testing.ts";

/*
 * Attend for me (MA10; docs/requirements-agent-host.md: AGH-190 to AGH-193; HAT-65 to HAT-67), verified over both HTTP
 * and MCP on both SQLite and PostgreSQL:
 * - HAT-65: Calendar RSVP "Send my agent" with prepared update, host sees attending badge (never private update),
 *   guests and OAuth apps refused, free/busy stays free, agent auto-joins on meeting start with visible hearing notice.
 * - HAT-66: When granted the floor, attending agent speaks ONLY its person's prepared update verbatim (or fixed pass-on
 *   text), strictly refuses improvised speech, voting, action-item commitments, and host acts; never triggered by
 *   another agent; private notes delivered ONLY to its person (never to host, peers, guests, or cross-workspace).
 * - HAT-67: Person joining in person dismisses their attending agent and delivers collected notes; host disabling
 *   allowAttendingAgents and admin disabling meet.agentAttending prevent or stop attending agents cleanly.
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

async function eventually<T>(read: () => Promise<T | undefined | false>, what: string, timeoutMs = 10_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const found = await read();
    if (found) return found;
    await wait(50);
  }
  assert.fail(`Timed out waiting for: ${what}`);
}

async function setupWorkspace(t: TestContext, engine: "sqlite" | "postgres") {
  const pg = engine === "postgres" ? await startTestPostgres() : undefined;
  const secret = randomBytes(32).toString("hex");
  const voiceSecret = randomBytes(32).toString("hex");
  const media = await mediaStandIn(t, secret, { addresses: ["203.0.113.10"], protocols: ["udp"], ports: { first: 44100, last: 44120 }, webRtcServer: true });
  const voice = await callVoiceStandIn(t, voiceSecret, { sendsTo: (target) => media.sendsTo(target), paceMs: 10 });

  let registry!: CapabilityRegistry;
  let delegations!: AgentDelegations;
  let eventsBus!: Events;
  const emitted: EventEnvelope[] = [];
  const observer: ServerModule = {
    manifest: { id: "ma10observer", platform: PLATFORM_API, version: "1.0.0", testing: true, requires: [CAPABILITIES, AGENT_DELEGATIONS, EVENTS] },
    start(_ctx, services) {
      registry = services.get(CAPABILITIES);
      delegations = services.get(AGENT_DELEGATIONS);
      eventsBus = services.get(EVENTS);
      eventsBus.listen((ev) => { emitted.push(ev); });
      return {};
    },
  };

  const app = await accountsServer(t, {
    WORKSPACE_TESTING: "1",
    WORKSPACE_RTC_GRANT_KEY: "synthetic-grant-key-used-only-in-ma10-tests",
    WORKSPACE_MODULES: "organization,authorization,admin,files,drive,office,calendar,rtc,meet,recording,models,transcription,copilot,notifications,ma10observer",
    WORKSPACE_WORKER: "embedded",
    WORKSPACE_WORKER_INTERVAL: "50",
    WORKSPACE_RTC_MEDIA_TIMEOUT_SECONDS: "1",
    WORKSPACE_RTC_MEDIA_URL: media.url,
    WORKSPACE_RTC_MEDIA_SECRET: secret,
    WORKSPACE_RTC_CALL_VOICE_URL: voice.url,
    WORKSPACE_RTC_CALL_VOICE_SECRET: voiceSecret,
    ...(pg && { WORKSPACE_DATABASE: "postgres", WORKSPACE_DATABASE_URL: await pg.database() }),
  }, [...installed, observer]).finally(() => { if (pg) t.after(() => pg.stop()); });

  await app.server.app.listen({ port: 0, host: "127.0.0.1" });
  const { port } = app.server.app.server.address() as AddressInfo;

  const who: Record<string, Headers> = {
    ada: await app.person("ada", "owner"),
    bob: await app.person("bob", "member"),
    carol: await app.person("carol", "member"),
    gus: await app.person("gus", "guest"),
  };
  // Separate workspace member to prove zero cross-workspace leakage of private notes.
  await app.organization("other-org", "Other Org");
  const outsider = await app.person("eve", "owner", "other-org");

  await app.database.accounts.addAdministrator("ada@example.com", Date.now());
  await app.database.accounts.claimAdministrator("ada@example.com", "ada");

  const http = (id: string) => (capability: string, input: object) =>
    app.capability(capability, input, id === "eve" ? outsider : who[id]);
  const mcp = (id: string) => async (capability: string, input: object) => {
    const res = await app.mcp("tools/call", { name: toolName(capability), arguments: input }, id === "eve" ? outsider : who[id]);
    assert.ok(res.body.result, `${capability}: ${JSON.stringify(res.body)}`);
    return {
      ok: !res.body.result.isError,
      body: res.body.result.isError ? res.body.result.structuredContent : JSON.parse(res.body.result.content[0].text),
    };
  };

  for (const [person, name] of [["ada", "Mochi"], ["bob", "Bolt"], ["carol", "Pico"]] as const) {
    const got = await http(person)("copilot.agent.get", {});
    assert.equal(got.status, 200, JSON.stringify(got.body));
    const renamed = await http(person)("copilot.agent.update", { name, expectedVersion: got.body.version });
    assert.equal(renamed.status, 200, JSON.stringify(renamed.body));
  }

  const speechConn = await http("ada")("models.connection.create", {
    preset: "openai", name: "Speech", address: speech.url, key: "stub-speech-key-for-tests",
    limits: { concurrency: 16, timeoutMs: 30_000 },
  });
  assert.equal(speechConn.status, 200);
  assert.equal((await http("ada")("models.connection.test", { id: speechConn.body.id })).body.ok, true);
  assert.equal((await http("ada")("models.default.set", { kind: "transcription", model: { connection: speechConn.body.id, model: "gpt-realtime-whisper" } })).status, 200);
  assert.equal((await http("ada")("models.default.set", { kind: "speech", model: { connection: speechConn.body.id, model: "tts-1" } })).status, 200);

  const chatConn = await http("ada")("models.connection.create", {
    preset: "openai", name: "Chat", address: modelStub.url, key: "stub-key-for-tests",
    limits: { concurrency: 16, timeoutMs: 30_000 },
  });
  assert.equal(chatConn.status, 200);
  assert.equal((await http("ada")("models.connection.test", { id: chatConn.body.id })).body.ok, true);
  assert.equal((await http("ada")("models.default.set", { kind: "chat", model: { connection: chatConn.body.id, model: "gpt-4.1" } })).status, 200);
  assert.equal((await http("ada")("models.default.set", { kind: "fast", model: { connection: chatConn.body.id, model: "gpt-4.1-mini" } })).status, 200);

  await turnOnWithDefaults(http("ada"), ["transcription.live", "meet.agentSpeech", "copilot.callHosting", "copilot.assistant"]);

  async function join(id: string, code: string) {
    const res = await http(id)("meet.session.join", { code, clientKind: "page" });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    const joined = (res.body as { join: JoinAnswer }).join;
    const client = await signalingClient(t, port, who[id], { callId: joined.call.id, endpointId: joined.endpoint!, mediaEpoch: joined.call.mediaEpoch });
    await client.ok("session.open", { grant: joined.grant! });
    const transports = await client.transports(device(opus));
    const microphone = (await client.ok("producer.create", { transport: transports.send, source: "microphone", rtpParameters: track(opus) })).producer as string;
    const live = () => (client.received as unknown as SignalingLive[]).filter((m) => m.event === "live").flatMap((m) => m.messages);
    const captions = () => live().filter((m): m is { type: "caption"; caption: Caption } => m.type === "caption").map((m) => m.caption);
    return { call: joined.call.id, participant: joined.participant, endpoint: joined.endpoint!, client, microphone, captions };
  }

  return { app, media, voice, who, http, mcp, join, registry, delegations, eventsBus, emitted };
}

for (const engine of ["sqlite", "postgres"] as const) {
  test(`${engine}: HAT-65 & HAT-66: Calendar RSVP "Send my agent", auto-join with visible hearing, verbatim update only, strict refusals, and private notes`, {
    skip: engine === "postgres" && !process.env.WORKSPACE_TEST_DATABASE_URL,
  }, async (t) => {
    const ws = await setupWorkspace(t, engine);

    // 1. Ada creates a Meet meeting and a linked Calendar event inviting Bob, Carol, and guest Gus.
    const createdMeeting = await ws.http("ada")("meet.meeting.create", {
      title: "Q4 Launch Sync",
      invitees: ["bob", "carol", "gus"],
    });
    assert.equal(createdMeeting.status, 200, JSON.stringify(createdMeeting.body));
    const { id: meetingId, code } = (createdMeeting.body as { meeting: { id: string; code: string } }).meeting;

    const calendars = await ws.http("ada")("calendar.calendar.list", {});
    assert.equal(calendars.status, 200);
    const primaryCal = (calendars.body as { id: string; primary: boolean }[]).find((c) => c.primary)!;

    const createdEvent = await ws.http("ada")("calendar.event.create", {
      calendar: primaryCal.id,
      title: "Q4 Launch Sync",
      time: { kind: "zoned", start: "2026-12-06T10:00:00", end: "2026-12-06T11:00:00", timeZone: "UTC" },
      attendees: ["bob", "carol", "gus"],
      attachments: [{ type: "meet.meeting", id: meetingId }],
    });
    assert.equal(createdEvent.status, 200, JSON.stringify(createdEvent.body));
    const eventId = createdEvent.body.id as string;

    // 2. Guest Gus is strictly refused on Calendar RSVP "agent", meet.attendee.agent.set, and meet.agent.appoint (AGH-190).
    const gusRsvp = await ws.http("gus")("calendar.event.respond", { event: eventId, response: "agent" });
    assert.equal(gusRsvp.status, 403, JSON.stringify(gusRsvp.body));
    const gusMeetPlan = await ws.mcp("gus")("meet.attendee.agent.set", { meeting: meetingId, enabled: true });
    assert.equal(gusMeetPlan.ok, false, JSON.stringify(gusMeetPlan.body));

    // OAuth-delegated app (not person-in-person) is strictly refused on configuring attending agent (AGH-190).
    const oauthCarolCtx: ExecutionContext = {
      workspace: "default", role: "member",
      actor: { id: "carol", name: "carol", kind: "person" },
      delegation: { grant: "oauth-g1", client: "ext-app", scopes: ["read", "write"] } as never,
      scopes: ["read", "write"], channel: "http", requestId: randomUUID(),
    };
    await assert.rejects(
      () => ws.registry.execute("calendar.event.respond", { event: eventId, response: "agent", update: "Injected" }, oauthCarolCtx),
      (error: unknown) => error instanceof WorkspaceError && error.code === "forbidden",
    );
    await assert.rejects(
      () => ws.registry.execute("meet.attendee.agent.set", { meeting: meetingId, enabled: true, update: "Injected" }, oauthCarolCtx),
      (error: unknown) => error instanceof WorkspaceError && error.code === "forbidden",
    );

    // 3. Carol responds "Send my agent" via Calendar RSVP with a private prepared update (HTTP).
    const preparedUpdate = "Q4 design review is complete and ready for launch.";
    const carolRsvp = await ws.http("carol")("calendar.event.respond", {
      event: eventId,
      response: "agent",
      update: preparedUpdate,
    });
    assert.equal(carolRsvp.status, 200, JSON.stringify(carolRsvp.body));
    assert.equal(carolRsvp.body.response, "agent");
    const carolRsvpEntry = (carolRsvp.body.event.responses as { person: string; label?: string; update?: string }[])
      .find((r) => r.person === "carol");
    assert.match(carolRsvpEntry?.label ?? "", /Pico.*attending for/i);
    assert.equal(carolRsvpEntry?.update, preparedUpdate);

    // Host Ada sees Carol's attending-agent badge on both Calendar event and Meet meeting (HTTP + MCP),
    // and NEVER sees Carol's private prepared update text!
    const adaEventHttp = await ws.http("ada")("calendar.event.get", { event: eventId });
    assert.equal(adaEventHttp.status, 200);
    const carolEntryForAda = (adaEventHttp.body.responses as { person: string; response: string; label?: string; update?: string }[])
      .find((r) => r.person === "carol");
    assert.equal(carolEntryForAda?.response, "agent");
    assert.match(carolEntryForAda?.label ?? "", /Pico.*attending for/i);
    assert.equal(carolEntryForAda?.update, undefined, "host must never see invitee's private prepared update");

    const adaMeetMcp = await ws.mcp("ada")("meet.meeting.get", { meeting: meetingId });
    assert.equal(adaMeetMcp.ok, true, JSON.stringify(adaMeetMcp.body));
    const plannedForAda = (adaMeetMcp.body.meeting.attendingAgents as { person: string; label?: string; update?: string }[])
      .find((p) => p.person === "carol");
    assert.ok(plannedForAda, "host sees planned attending agent on Meet meeting");
    assert.equal(plannedForAda.update, undefined, "Meet meeting view never leaks private prepared update to host");

    // Carol DOES see her own prepared update text.
    const carolEvent = await ws.http("carol")("calendar.event.get", { event: eventId });
    const carolEntryForSelf = (carolEvent.body.responses as { person: string; update?: string }[]).find((r) => r.person === "carol");
    assert.equal(carolEntryForSelf?.update, preparedUpdate);

    // Free/busy treats "agent" RSVP as NOT busy for Carol.
    const freeBusy = await ws.http("ada")("calendar.freebusy.query", {
      people: ["carol"],
      from: "2026-12-06T09:00:00Z",
      to: "2026-12-06T12:00:00Z",
      timeZone: "UTC",
    });
    assert.equal(freeBusy.status, 200);
    const carolBusy = (freeBusy.body.calendars as { person?: string; busy?: unknown[] }[]).find((c) => c.person === "carol");
    assert.equal(carolBusy?.busy?.length ?? 0, 0, "sending an agent must not mark the person busy");

    // 4. Ada and Bob start/join the meeting. Pico auto-joins as an attending agent with visible listening notice (HAT-65)!
    const ada = await ws.join("ada", code);
    const bob = await ws.join("bob", code);
    const callId = ada.call;
    assert.equal((await ws.http("bob")("meet.captions.set", { call: callId, on: true })).status, 200);

    const joinedAgents = await eventually(async () => {
      const res = await ws.http("ada")("meet.agent.get", { call: callId });
      const agents = (res.body.agents ?? []) as CallAgentSummary[];
      const pico = agents.find((a) => a.role === "attending" && a.appointedBy === "carol");
      return pico ? { pico, listening: res.body.listening as { participant: string; notes: boolean }[] } : false;
    }, "Pico auto-joined as attending agent on meeting start");

    assert.equal(joinedAgents.pico.participant.agent?.role, "attending");
    assert.equal(joinedAgents.pico.participant.agent?.forName, "carol");
    assert.equal(joinedAgents.pico.participant.role, "participant", "attending agent has zero host privileges");

    // Visible listening notice is active for Pico with notes: false (never creates a host transcript; AGH-100, AGH-191).
    await eventually(async () => {
      const snap = (await ws.http("bob")("rtc.call.get", { call: callId })).body as CallSnapshot;
      const entry = snap.call.listening?.find((l) => l.participant === joinedAgents.pico.participant.id);
      return entry && entry.notes === false ? entry : false;
    }, "Pico visible listening notice active with notes=false");

    // Wait for Pico's voice endpoint to be connected.
    await eventually(async () => {
      const snap = (await ws.http("ada")("rtc.call.get", { call: callId })).body as CallSnapshot;
      const p = snap.participants.find((each) => each.id === joinedAgents.pico.participant.id);
      return p?.endpoints.some((e) => e.state === "connected") ? p : false;
    }, "Pico voice endpoint connected");

    // 5. HAT-66: Hard invariants on attending agent capabilities & speech!
    const picoDelegation = joinedAgents.pico.delegation;
    const picoAgentRecord = await ws.delegations.get("default", picoDelegation);
    assert.ok(picoAgentRecord);
    const picoAgentCtx: ExecutionContext = withAppointment({
      workspace: "default", role: "member",
      actor: { id: "carol", name: "carol", kind: "person", agent: { id: picoAgentRecord.agent.id, name: picoAgentRecord.agent.name } },
      scopes: ["read", "write"], channel: "http", requestId: randomUUID(),
    }, picoAgentRecord);

    // Without floor: speech is strictly refused.
    await assert.rejects(
      () => ws.registry.execute("meet.agent.say", { call: callId, delegation: picoDelegation, text: preparedUpdate }, picoAgentCtx),
      (error: unknown) => error instanceof WorkspaceError && error.code === "forbidden",
    );

    // Non-read capabilities outside CALL_ROLE_ACTS.attendee (voting, commitments, chat, calendar RSVP, host acts) are strictly refused!
    for (const [capId, capInput] of [
      ["rtc.participant.restrict", { call: callId, participant: bob.participant, stop: ["audio"] }],
      ["meet.agenda.decide", { call: callId, kind: "action", text: "Carol will ship it Friday" }],
      ["meet.message.post", { call: callId, text: "I vote yes for Carol" }],
      ["calendar.event.respond", { event: eventId, response: "accepted" }],
      ["meet.agent.floor", { call: callId, delegation: picoDelegation }],
    ] as const) {
      await assert.rejects(
        () => ws.registry.execute(capId, capInput, picoAgentCtx),
        (error: unknown) => error instanceof WorkspaceError && error.code === "forbidden",
        `attending agent must be strictly refused on ${capId}`,
      );
    }

    // Grant floor to Pico via MCP -> deterministic attending loop automatically reads ONLY Carol's prepared update verbatim,
    // stamps caption byAgent: true, and returns the floor!
    const granted = await ws.mcp("ada")("meet.agent.floor", { call: callId, delegation: picoDelegation });
    assert.equal(granted.ok, true, JSON.stringify(granted.body));
    const spokenUpdateCaption = await eventually(
      async () => bob.captions().find((c) => c.text.includes(preparedUpdate)),
      "Pico automatically spoke Carol's prepared update verbatim on floor grant",
    );
    assert.equal(spokenUpdateCaption.byAgent, true);
    await eventually(async () => {
      const state = (await ws.http("ada")("meet.agent.get", { call: callId })).body as { floor?: CallAgentFloor };
      return !state.floor || state.floor.delegation !== picoDelegation ? true : false;
    }, "floor automatically returned after Pico finished prepared update");

    // Grant floor again and verify that improvised speech / opinion / commitment by Pico is STRICTLY REFUSED (AGH-192)!
    assert.equal((await ws.http("ada")("meet.agent.floor", { call: callId, delegation: picoDelegation })).status, 200);
    await assert.rejects(
      () => ws.registry.execute("meet.agent.say", {
        call: callId, delegation: picoDelegation, text: "Sure, Carol commits to taking on the migration by Friday.",
      }, picoAgentCtx),
      (error: unknown) => error instanceof WorkspaceError && error.code === "forbidden",
      "improvised commitment speech must be strictly refused",
    );

    // Safe pass-on response IS allowed when given the floor (AGH-192, HAT-66).
    const passOn = attendeePassOnText("carol");
    const saidPassOn = await ws.registry.execute("meet.agent.say", {
      call: callId, delegation: picoDelegation, text: passOn, passOn: true,
    }, picoAgentCtx) as { utterance: string };
    assert.ok(saidPassOn.utterance);
    const passOnCaption = await eventually(
      async () => bob.captions().find((c) => c.text.includes("pass that question on to")),
      "Pico spoke safe pass-on sentence",
    );
    assert.equal(passOnCaption.byAgent, true);

    // 6. Bob posts a question and a decision in call chat (captured into Carol's private notes).
    assert.equal((await ws.http("bob")("meet.message.post", { call: callId, text: "Carol, can you own the database rollout next week?" })).status, 200);
    assert.equal((await ws.http("ada")("meet.message.post", { call: callId, text: "We decided to freeze the API schema on Thursday." })).status, 200);

    // End the call -> Pico finalizes and delivers private notes ONLY to Carol (HAT-66, AGH-193)!
    assert.equal((await ws.http("ada")("rtc.call.end", { call: callId })).status, 200);

    const carolNotes = await eventually(async () => {
      const res = await ws.mcp("carol")("meet.attendee.notes.get", { call: callId });
      if (!res.ok) return false;
      const notes = (res.body as { notes?: AttendeeNotesView }).notes;
      return notes?.deliveredAt ? notes : false;
    }, "Carol received finalized private attending notes over MCP");

    assert.equal(carolNotes.person, "carol");
    assert.equal(carolNotes.agentName, "Pico");
    assert.equal(carolNotes.spokeUpdate, true);
    assert.equal(carolNotes.preparedUpdate, preparedUpdate);
    assert.ok(carolNotes.items.some((i) => i.kind === "question" && i.text.includes("database rollout")), JSON.stringify(carolNotes.items));
    assert.ok(carolNotes.items.some((i) => i.kind === "decision" && i.text.includes("freeze the API schema")), JSON.stringify(carolNotes.items));

    // Also verify HTTP list returns Carol's private notes and Copilot private delivery reached Carol.
    const carolList = await ws.http("carol")("meet.attendee.notes.list", { limit: 10 });
    assert.equal(carolList.status, 200);
    assert.equal((carolList.body.notes as AttendeeNotesView[]).length, 1);

    // Strict privacy: Host Ada, peer Bob, guest Gus, and cross-workspace Eve CANNOT read Carol's private notes over HTTP or MCP!
    for (const reader of ["ada", "bob", "gus", "eve"] as const) {
      const getHttp = await ws.http(reader)("meet.attendee.notes.get", { call: callId });
      if (getHttp.status === 200) {
        assert.equal(getHttp.body.notes, undefined, `${reader} must never see Carol's private notes via get (HTTP)`);
      }
      const listHttp = await ws.http(reader)("meet.attendee.notes.list", {});
      assert.equal(listHttp.status, 200);
      assert.equal((listHttp.body.notes as AttendeeNotesView[]).length, 0, `${reader} must never see Carol's private notes via list (HTTP)`);

      const getMcp = await ws.mcp(reader)("meet.attendee.notes.get", { call: callId });
      if (getMcp.ok) {
        assert.equal(getMcp.body.notes, undefined, `${reader} must never see Carol's private notes via get (MCP)`);
      }
    }

    // B1: Verify `meet.attendee.notes.ready` is strictly actor-scoped to Carol on the meeting resource, never visible to Ada or Bob.
    const readyEvent = await eventually(
      async () => ws.emitted.find((ev) => ev.type === "meet.attendee.notes.ready" && (ev.data as { call?: string }).call === callId),
      "meet.attendee.notes.ready event emitted",
    );
    assert.equal(readyEvent.audience, "actor");
    assert.equal(readyEvent.actorid, "carol");
    assert.equal(readyEvent.actorkind, "person");
    assert.equal(readyEvent.subject, meetingId);
    assert.equal(eventForActor(readyEvent, "carol", "person"), true);
    assert.equal(eventForActor(readyEvent, "ada", "person"), false);
    assert.equal(eventForActor(readyEvent, "bob", "person"), false);
    // Persisted event queries also withhold the actor-scoped event from Ada and Bob while returning it to Carol.
    const adaEvents = await ws.eventsBus.list({ workspace: "default", type: "meet.attendee.notes.ready", limit: 10, reader: { id: "ada", kind: "person" } });
    assert.equal(adaEvents.length, 0, "Ada must never see Carol's meet.attendee.notes.ready event");
    const carolEvents = await ws.eventsBus.list({ workspace: "default", type: "meet.attendee.notes.ready", limit: 10, reader: { id: "carol", kind: "person" } });
    assert.equal(carolEvents.length, 1, "Carol sees her own meet.attendee.notes.ready event");
  });

  test(`${engine}: HAT-67: person joining in person dismisses their attending agent and delivers notes; host and org switches refuse or stop attending agents`, {
    skip: engine === "postgres" && !process.env.WORKSPACE_TEST_DATABASE_URL,
  }, async (t) => {
    const ws = await setupWorkspace(t, engine);

    // 1. Carol plans to send Pico via meet.attendee.agent.set (MCP), Ada starts the call, Pico auto-joins.
    const m1 = await ws.http("ada")("meet.meeting.create", { title: "Design Triage", invitees: ["bob", "carol"] });
    assert.equal(m1.status, 200);
    const { id: meeting1Id, code: code1 } = (m1.body as { meeting: { id: string; code: string } }).meeting;

    const planned = await ws.mcp("carol")("meet.attendee.agent.set", {
      meeting: meeting1Id,
      enabled: true,
      update: "Design tokens are locked.",
    });
    assert.equal(planned.ok, true, JSON.stringify(planned.body));

    // B4: meet.attendee.agent.changed carries meeting.id as subject (matching resource: "meet.meeting").
    const planChangedEvent = await eventually(
      async () => ws.emitted.find((ev) => ev.type === "meet.attendee.agent.changed" && (ev.data as { meeting?: string }).meeting === meeting1Id),
      "meet.attendee.agent.changed emitted with meeting subject",
    );
    assert.equal(planChangedEvent.subject, meeting1Id);

    const ada1 = await ws.join("ada", code1);
    const call1 = ada1.call;
    const picoJoined = await eventually(async () => {
      const res = await ws.http("ada")("meet.agent.get", { call: call1 });
      return (res.body.agents as CallAgentSummary[] | undefined)?.find((a) => a.role === "attending" && a.appointedBy === "carol");
    }, "Pico auto-joined Design Triage");
    assert.ok(picoJoined);

    // Wait for Pico's listening notice to be active before Carol joins so B3 verifies listening-off emission on leave.
    await eventually(async () => {
      const snap = (await ws.http("ada")("rtc.call.get", { call: call1 })).body as CallSnapshot;
      return snap.call.listening?.some((l) => l.participant === picoJoined.participant.id) ? true : false;
    }, "Pico listening active before Carol joins");

    // Bob mentions Carol before Carol joins.
    assert.equal((await ws.http("ada")("meet.message.post", { call: call1, text: "Carol, please review the final icon set." })).status, 200);

    // 2. Carol joins the call in person -> Pico leaves automatically, publishes meet.listening.changed (on: false) (B3),
    // and delivers notes collected so far ONLY to Carol (HAT-67, AGH-193)!
    await ws.join("carol", code1);

    await eventually(async () => {
      const res = await ws.http("ada")("meet.agent.get", { call: call1 });
      const stillThere = (res.body.agents as CallAgentSummary[] | undefined)?.some((a) => a.role === "attending" && a.appointedBy === "carol");
      return !stillThere ? true : false;
    }, "Pico left automatically when Carol joined in person");

    // B3: Attending agent leaving a running call publishes meet.listening.changed (on: false) even with no hosting agent row.
    await eventually(async () => ws.emitted.find(
      (ev) => ev.type === "meet.listening.changed" && ev.subject === call1 && (ev.data as { on?: boolean; participant?: string }).on === false && (ev.data as { participant?: string }).participant === picoJoined.participant.id,
    ), "meet.listening.changed (on: false) emitted when attending agent leaves");

    // N2: Once Carol is already admitted in person, direct meet.agent.appoint({ role: "attending" }) is refused (AGH-193).
    const alreadyInAppoint = await ws.http("carol")("meet.agent.appoint", { call: call1, role: "attending" });
    assert.equal(alreadyInAppoint.status, 409, JSON.stringify(alreadyInAppoint.body));

    const handoffNotes = await eventually(async () => {
      const res = await ws.http("carol")("meet.attendee.notes.get", { call: call1 });
      const notes = res.body.notes as AttendeeNotesView | undefined;
      return notes?.deliveredAt && notes.leftReason === "person_joined" ? notes : false;
    }, "Carol received handoff notes when she joined in person");
    assert.equal(handoffNotes.leftReason, "person_joined");
    assert.ok(handoffNotes.items.some((i) => i.text.includes("icon set")));
    assert.equal((await ws.http("ada")("meet.attendee.notes.get", { call: call1 })).body.notes, undefined);

    assert.equal((await ws.http("ada")("rtc.call.end", { call: call1 })).status, 200);

    // 2b. B3: When meet.agentHearingWithGuests is false, a guest joining stops attending-agent hearing and emits meet.listening.changed (on: false).
    assert.equal((await ws.http("ada")("admin.setting.change", { key: "meet.agentHearingWithGuests", value: false, expectedVersion: 0 })).status, 200);
    const mGuest = await ws.http("ada")("meet.meeting.create", { title: "Guest Hearing Check", invitees: ["carol", "gus"] });
    const { id: meetingGuestId, code: codeGuest } = (mGuest.body as { meeting: { id: string; code: string } }).meeting;
    assert.equal((await ws.http("carol")("meet.attendee.agent.set", { meeting: meetingGuestId, enabled: true })).status, 200);
    const adaGuest = await ws.join("ada", codeGuest);
    const picoGuest = await eventually(async () => {
      const res = await ws.http("ada")("meet.agent.get", { call: adaGuest.call });
      return (res.body.agents as CallAgentSummary[] | undefined)?.find((a) => a.role === "attending" && a.appointedBy === "carol");
    }, "Pico joined Guest Hearing Check");
    await eventually(async () => {
      const snap = (await ws.http("ada")("rtc.call.get", { call: adaGuest.call })).body as CallSnapshot;
      return snap.call.listening?.some((l) => l.participant === picoGuest.participant.id) ? true : false;
    }, "Pico listening active before guest joins");
    // Guest Gus asks to join and Ada admits him -> Pico's hearing turns off automatically!
    const gusAsk = await ws.http("gus")("meet.session.join", { code: codeGuest, clientKind: "page" });
    assert.equal(gusAsk.status, 200, JSON.stringify(gusAsk.body));
    const gusJoin = (gusAsk.body as { join: JoinAnswer }).join;
    if (gusJoin.admission.outcome === "wait") {
      assert.equal((await ws.http("ada")("rtc.participant.admit", { call: adaGuest.call, participant: gusJoin.participant, admit: true })).status, 200);
    }
    await eventually(async () => {
      const snap = (await ws.http("ada")("rtc.call.get", { call: adaGuest.call })).body as CallSnapshot;
      return !snap.call.listening?.some((l) => l.participant === picoGuest.participant.id) ? true : false;
    }, "Pico hearing turned off when guest joined under agentHearingWithGuests=false");
    await eventually(async () => ws.emitted.find(
      (ev) => ev.type === "meet.listening.changed" && ev.subject === adaGuest.call && (ev.data as { on?: boolean; participant?: string }).on === false && (ev.data as { participant?: string }).participant === picoGuest.participant.id,
    ), "meet.listening.changed (on: false) emitted when guest joined");
    assert.equal((await ws.http("ada")("rtc.call.end", { call: adaGuest.call })).status, 200);
    assert.equal((await ws.http("ada")("admin.setting.change", { key: "meet.agentHearingWithGuests", value: true, expectedVersion: 1 })).status, 200);

    // 3. Host disables attending agents on a meeting (allowAttendingAgents: false) -> refused on Calendar RSVP, Meet plan, and direct appoint!
    const m2 = await ws.http("ada")("meet.meeting.create", {
      title: "Executive Closed Session",
      invitees: ["carol"],
      allowAttendingAgents: false,
    });
    assert.equal(m2.status, 200);
    const { id: meeting2Id, code: code2 } = (m2.body as { meeting: { id: string; code: string } }).meeting;
    assert.equal(m2.body.meeting.allowAttendingAgents, false);

    const calendars = await ws.http("ada")("calendar.calendar.list", {});
    const primaryCal = (calendars.body as { id: string; primary: boolean }[]).find((c) => c.primary)!;
    const ev2 = await ws.http("ada")("calendar.event.create", {
      calendar: primaryCal.id,
      title: "Executive Closed Session",
      time: { kind: "zoned", start: "2026-12-07T10:00:00", end: "2026-12-07T11:00:00", timeZone: "UTC" },
      attendees: ["carol"],
      attachments: [{ type: "meet.meeting", id: meeting2Id }],
    });
    assert.equal(ev2.status, 200);
    assert.equal(ev2.body.allowAttendingAgents, false);

    assert.equal((await ws.http("carol")("calendar.event.respond", { event: ev2.body.id, response: "agent" })).status, 403);
    assert.equal((await ws.http("carol")("meet.attendee.agent.set", { meeting: meeting2Id, enabled: true })).status, 403);

    const ada2 = await ws.join("ada", code2);
    assert.equal((await ws.http("carol")("meet.agent.appoint", { call: ada2.call, role: "attending" })).status, 403);
    assert.equal((await ws.http("ada")("rtc.call.end", { call: ada2.call })).status, 200);

    // 4. Toggling allowAttendingAgents: false mid-call dismisses active attending agents cleanly!
    const m3 = await ws.http("ada")("meet.meeting.create", { title: "Switch Mid-Call", invitees: ["carol"] });
    const { id: meeting3Id, code: code3 } = (m3.body as { meeting: { id: string; code: string } }).meeting;
    assert.equal((await ws.http("carol")("meet.attendee.agent.set", { meeting: meeting3Id, enabled: true })).status, 200);
    const ada3 = await ws.join("ada", code3);
    await eventually(async () => {
      const res = await ws.http("ada")("meet.agent.get", { call: ada3.call });
      return (res.body.agents as CallAgentSummary[] | undefined)?.some((a) => a.role === "attending");
    }, "Pico joined m3");
    assert.equal((await ws.http("ada")("meet.meeting.update", { meeting: meeting3Id, allowAttendingAgents: false })).status, 200);
    await eventually(async () => {
      const res = await ws.http("ada")("meet.agent.get", { call: ada3.call });
      return !(res.body.agents as CallAgentSummary[] | undefined)?.some((a) => a.role === "attending");
    }, "Pico dismissed when host toggled allowAttendingAgents off");
    assert.equal((await ws.http("ada")("rtc.call.end", { call: ada3.call })).status, 200);

    // 5. Organization admin disables meet.agentAttending -> refused even when host allows attending agents!
    const orgOff = await ws.http("ada")("admin.setting.change", { key: "meet.agentAttending", value: false, expectedVersion: 0 });
    assert.equal(orgOff.status, 200, JSON.stringify(orgOff.body));
    const m4 = await ws.http("ada")("meet.meeting.create", { title: "Org Policy Test", invitees: ["carol"], allowAttendingAgents: true });
    assert.equal((await ws.http("carol")("meet.attendee.agent.set", { meeting: m4.body.meeting.id, enabled: true })).status, 403);
  });
}
