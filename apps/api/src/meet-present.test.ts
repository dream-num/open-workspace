import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import { setTimeout as wait } from "node:timers/promises";
import { after, before, beforeEach, test, type TestContext } from "node:test";
import { CmdRspCode, UnitAction } from "@univerjs/protocol";
import type { JoinAnswer } from "@open-workspace/core/call";
import type { Caption, SignalingLive } from "@open-workspace/core/call-agent";
import type { CatalogEntry } from "@open-workspace/core/capability";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import { teamDriveOperations, type TeamDrive } from "@open-workspace/core/team-drives";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { CAPABILITIES, type CapabilityRegistry } from "@open-workspace/server-core/capabilities";
import { EVENTS, type Events } from "@open-workspace/server-core/events";
import { PLATFORM_API, type ServerModule } from "@open-workspace/server-core/module";
import { callVoiceStandIn } from "./call-voice.testing.ts";
import { device, mediaStandIn, opus, signalingClient, track } from "./rtc-media.testing.ts";
import { installed } from "./server.ts";
import { accountsServer, turnOnWithDefaults, type Headers } from "./testing.ts";

/*
 * Presenting a workspace file in a call, following via Univer operations, and spoken slide/page narration
 * (MA4; AGH-130 to AGH-135; HAT-38 to HAT-41; issue #1017), verified over HTTP, MCP, Univer authz, real
 * collaboration WebSocket, and MA3 speech/barge-in on SQLite & PostgreSQL.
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

const setSpeechDelay = (options: { speechDelayMs?: number; fixedSpeechMs?: number }) =>
  fetch(`http://127.0.0.1:${speech.port}/stub/delay`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(options) });

const scriptChat = (model: string, responses: Record<string, unknown>[]) =>
  fetch(`http://127.0.0.1:${modelStub.port}/stub/script`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ model, responses }) });

async function narrationWorkspace(
  t: TestContext,
  engine: "sqlite" | "postgres",
  options: { voice?: boolean; enableSpeech?: boolean; enableHosting?: boolean } = {},
) {
  const pg = engine === "postgres" ? await startTestPostgres() : undefined;
  const secret = randomBytes(32).toString("hex");
  const voiceSecret = randomBytes(32).toString("hex");
  const media = await mediaStandIn(t, secret, { addresses: ["203.0.113.10"], protocols: ["udp"], ports: { first: 44100, last: 44110 }, webRtcServer: true });
  const voice = await callVoiceStandIn(t, voiceSecret, { sendsTo: (target) => media.sendsTo(target) });
  let registry!: CapabilityRegistry;
  const narratedEvents: Array<{ type: string; data: Record<string, unknown> }> = [];
  const observer: ServerModule = {
    manifest: { id: "presentnarrationobserver", platform: PLATFORM_API, version: "1.0.0", testing: true, requires: [CAPABILITIES, EVENTS] },
    start(_ctx, services) {
      registry = services.get(CAPABILITIES);
      const events: Events = services.get(EVENTS);
      const stop = events.listen((ev) => {
        if (ev.type === "meet.presentation.narrated") {
          narratedEvents.push({ type: ev.type, data: ev.data as Record<string, unknown> });
        }
      });
      return { close() { stop?.(); } };
    },
  };

  const app = await accountsServer(t, {
    WORKSPACE_TESTING: "1",
    WORKSPACE_EXCHANGE_UNIT_RUNTIME: "in-process",
    WORKSPACE_RTC_GRANT_KEY: "synthetic-grant-key-used-only-in-meet-present-narration-tests",
    WORKSPACE_MODULES: "organization,authorization,admin,files,drive,exchange,office,rtc,meet,recording,models,transcription,copilot,presentnarrationobserver",
    WORKSPACE_WORKER: "embedded",
    WORKSPACE_WORKER_INTERVAL: "50",
    WORKSPACE_RTC_MEDIA_TIMEOUT_SECONDS: "1",
    WORKSPACE_RTC_MEDIA_URL: media.url,
    WORKSPACE_RTC_MEDIA_SECRET: secret,
    ...(options.voice !== false && { WORKSPACE_RTC_CALL_VOICE_URL: voice.url, WORKSPACE_RTC_CALL_VOICE_SECRET: voiceSecret }),
    ...(pg && { WORKSPACE_DATABASE: "postgres", WORKSPACE_DATABASE_URL: await pg.database() }),
  }, [...installed, observer]).finally(() => { if (pg) t.after(() => pg.stop()); });

  await app.server.app.listen({ port: 0, host: "127.0.0.1" });
  const { port } = app.server.app.server.address() as AddressInfo;

  const who: Record<string, Headers> = {};
  who.ada = await app.person("ada", "owner");
  who.bob = await app.person("bob", "member");
  who.gus = await app.person("gus", "guest");
  await app.organization("other-org", "Other Org");
  who.otherOrg = await app.person("other", "owner", "other-org");
  await app.database.accounts.addAdministrator("ada@example.com", Date.now());
  await app.database.accounts.claimAdministrator("ada@example.com", "ada");

  const as = (id: string) => (capability: string, input: object) => app.capability(capability, input, who[id]);

  // Ensure Ada has her Workspace Agent ("Mochi") ready.
  const ensureAgent = await as("ada")("copilot.agent.get", {});
  assert.equal(ensureAgent.status, 200, JSON.stringify(ensureAgent.body));
  const renamed = await as("ada")("copilot.agent.update", { name: "Mochi", expectedVersion: ensureAgent.body.version });
  assert.equal(renamed.status, 200, JSON.stringify(renamed.body));

  // Connect speech stub and chat model stub.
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

  return { app, media, voice, registry: () => registry, narratedEvents, who, as, join, eventually, catalogEntry };
}

for (const engine of ["sqlite", "postgres"] as const) test(`${engine}: call presentation lifecycle, MCP, WebSocket liveshare.operation, and AGH-131 temporary slide access`, async (t) => {
  const pg = engine === "postgres" ? await startTestPostgres() : undefined;
  const app = await accountsServer(t, {
    WORKSPACE_EXCHANGE_UNIT_RUNTIME: "in-process",
    WORKSPACE_WORKER: "embedded",
    WORKSPACE_WORKER_INTERVAL: "50",
    ...(pg && { WORKSPACE_DATABASE: "postgres", WORKSPACE_DATABASE_URL: await pg.database() }),
  });
  if (pg) t.after(() => pg.stop());

  const [ada, gus, outsider] = await Promise.all([
    app.person("ada", "member"),
    app.person("gus", "member"),
    app.person("outsider", "member"),
  ]);

  const ok = async (id: string, input: object, who: Headers) => {
    const res = await app.capability(id, input, who);
    assert.equal(res.status, 200, `${id}: ${JSON.stringify(res.body)}`);
    return res.body;
  };

  // Ada creates a private slide deck that Gus and Outsider cannot open in Drive.
  const made = await app.call("POST", "/workspace-api/files", { kind: "slide", name: "Q3 Deck", parentId: null }, ada);
  assert.equal(made.status, 201, JSON.stringify(made.body));
  const deckId = made.body.id as string;

  await ok("office.slide.add", {
    id: deckId, slides: [{ title: "Quarterly results", notes: "Private Q3 talking points" }],
  }, ada);

  // Verify Gus has no Drive access or collaboration unit access beforehand.
  assert.equal((await app.call("GET", `/workspace-api/files/${deckId}`, undefined, gus)).status, 404);
  assert.equal((await app.call("POST", `/workspace-api/files/${deckId}/unit`, {}, gus)).status, 404);

  // Ada starts a meeting and Ada + Gus join.
  const { meeting } = await ok("meet.meeting.create", { access: "trusted" }, ada);
  const adaJoin = await ok("meet.session.join", { code: meeting.code, clientKind: "page" }, ada);
  const callId = adaJoin.join.call.id as string;
  await ok("meet.session.join", { code: meeting.code, clientKind: "page" }, gus);

  // Ada starts presenting the private deck over HTTP.
  const started = await ok("meet.present.start", { call: callId, file: deckId }, ada);
  assert.equal(started.presentation.file.id, deckId);
  assert.equal(started.presentation.file.kind, "slide");
  assert.equal(started.presentation.presenter.user, "ada");

  // CallView.presenting is visible on rtc.call.get for admitted participants.
  const callState = await ok("rtc.call.get", { call: callId }, gus);
  assert.equal(callState.call.presenting.file.id, deckId);

  // AGH-131: Gus STILL has no persistent Drive access to the file!
  assert.equal((await app.call("GET", `/workspace-api/files/${deckId}`, undefined, gus)).status, 404);

  // AGH-131: Gus receives the visible slide content with view-only rights during the presentation.
  const gusUnit = await app.call("POST", `/workspace-api/files/${deckId}/unit`, {}, gus);
  assert.equal(gusUnit.status, 200, JSON.stringify(gusUnit.body));
  const audienceCopy = JSON.stringify(gusUnit.body.presentedSlides);
  assert.match(audienceCopy, /Quarterly results/);
  assert.doesNotMatch(audienceCopy, /speakerNotes|Private Q3 talking points/);
  const gusAuthz = await app.call("POST", "/universer-api/authz/-/object/-/batch_allowed", {
    requests: [{ unitID: deckId, objectID: deckId, objectType: 1, actions: [UnitAction.View, UnitAction.Edit, UnitAction.Comment, UnitAction.Copy] }],
  }, gus);
  assert.equal(gusAuthz.status, 200);
  assert.deepEqual(gusAuthz.body.objectActions[0].actions, [
    { action: UnitAction.View, allowed: true },
    { action: UnitAction.Edit, allowed: false },
    { action: UnitAction.Comment, allowed: false },
    { action: UnitAction.Copy, allowed: false },
  ]);

  // Outsider (not in the call) is STILL refused.
  assert.equal((await app.call("POST", `/workspace-api/files/${deckId}/unit`, {}, outsider)).status, 404);
  const outsiderAuthz = await app.call("POST", "/universer-api/authz/-/object/-/batch_allowed", {
    requests: [{ unitID: deckId, objectID: deckId, objectType: 1, actions: [UnitAction.View] }],
  }, outsider);
  assert.deepEqual(outsiderAuthz.body.objectActions[0].actions, [{ action: UnitAction.View, allowed: false }]);

  // Single presenter & strict validation checks.
  assert.equal((await app.capability("meet.present.start", { call: callId, file: deckId, takeover: true }, gus)).status, 404, "Gus cannot present a file he cannot read in Drive");
  assert.equal((await app.capability("meet.present.view", {
    call: callId, file: deckId, operation: { id: "slide.operation.set-active-slide", params: { unitId: deckId, subUnitId: "s2" } },
  }, gus)).status, 403, "non-presenter cannot send view operations");
  assert.equal((await app.capability("meet.present.view", {
    call: callId, file: deckId, operation: { id: "slide.mutation.add-slide-page", params: { unitId: deckId } },
  }, ada)).status, 400, "mutation operation is refused");
  assert.equal((await app.capability("meet.present.view", {
    call: callId, file: deckId, operation: { id: "slide.operation.set-active-slide", params: { unitId: "other-file", subUnitId: "s2" } },
  }, ada)).status, 400, "mismatched unitId is refused");
  assert.equal((await app.capability("meet.present.view", {
    call: callId, file: deckId, operation: { id: "slide.operation.set-zoom-ratio", params: { unitId: deckId, zoomRatio: 999 } },
  }, ada)).status, 400, "out-of-range zoomRatio is refused");

  // Exercise room permissions and live view delivery through the Univer WebSocket endpoint.
  const baseUrl = await app.server.app.listen({ host: "127.0.0.1", port: 0 });
  const wsBase = baseUrl.replace(/^http/, "ws");

  // AGH-131 / B4: Gus cannot list document comment threads via temporary presentation view access (Ada can).
  const adaComments = await fetch(`${baseUrl}/universer-api/comment/unit/${encodeURIComponent(deckId)}/list`, { headers: { ...ada } });
  assert.equal(adaComments.status, 200, await adaComments.text());
  const gusComments = await fetch(`${baseUrl}/universer-api/comment/unit/${encodeURIComponent(deckId)}/list`, { headers: { ...gus } });
  assert.equal(gusComments.status, 403, await gusComments.text());
  const joinDeck = async (who: Headers) => {
    const ticketRes = await fetch(`${baseUrl}/universer-api/user/session-ticket?unitID=${encodeURIComponent(deckId)}`, {
      method: "GET",
      headers: { ...who },
    });
    assert.equal(ticketRes.status, 200, await ticketRes.clone().text());
    const ticketBody = await ticketRes.json() as { ticket?: string; sessionTicket?: string; data?: { ticket?: string } };
    const sessionTicket = ticketBody.ticket ?? ticketBody.sessionTicket ?? ticketBody.data?.ticket;
    assert.ok(sessionTicket, JSON.stringify(ticketBody));

    const ws = new WebSocket(`${wsBase}/universer-api/comb/connect?unitID=${encodeURIComponent(deckId)}&sessionTicket=${encodeURIComponent(sessionTicket)}`, { headers: who } as never);
    const received: Array<Record<string, unknown>> = [];
    let wsClosed = false;
    ws.addEventListener("message", (event) => { received.push(JSON.parse(String(event.data)) as Record<string, unknown>); });
    ws.addEventListener("close", () => { wsClosed = true; });
    await new Promise<void>((resolve, reject) => { ws.onopen = () => resolve(); ws.onerror = () => reject(new Error("WS failed to open")); });
    t.after(() => { if (!wsClosed) ws.close(); });

    const until = async (what: string, found: () => boolean) => {
      const end = Date.now() + 5_000;
      while (!found()) {
        if (Date.now() > end) assert.fail(`${what} not received: ${JSON.stringify(received)}`);
        await wait(25);
      }
    };
    ws.send(JSON.stringify({ cmd: 1, routeKey: "" }));
    await until("HELLO", () => received.some((m) => m.cmd === 1));
    ws.send(JSON.stringify({ cmd: 2, routeKey: deckId, joinReq: { rooms: [{ roomID: deckId, args: "" }] } }));
    await until("JOIN", () => received.some((m) => m.cmd === 2));
    return { ws, received, until, joinCode: received.find((m) => m.cmd === 2)?.code, closed: () => wsClosed };
  };
  // A temporary audience copy must not grant access to the original deck's change history.
  const audience = await joinDeck(gus);
  assert.equal(audience.joinCode, CmdRspCode.JOIN_ROOM_PERMISSION_DENIED, JSON.stringify(audience.received));
  audience.ws.close();
  const presenter = await joinDeck(ada);
  const { received, until } = presenter;
  assert.equal(presenter.joinCode, CmdRspCode.OK, JSON.stringify(received));

  // Ada sends a valid view operation over MCP (`meet_present_view`).
  const mcpView = await app.mcp("tools/call", {
    name: "meet_present_view",
    arguments: {
      call: callId,
      file: deckId,
      operation: { id: "slide.operation.set-active-slide", params: { unitId: deckId, subUnitId: "slide-2" } },
    },
  }, ada);
  assert.equal(mcpView.body.result.isError, undefined, JSON.stringify(mcpView.body));
  const viewResult = JSON.parse(mcpView.body.result.content[0].text);
  assert.equal(viewResult.view.revision, 1);

  // Ada's authorized collaboration session receives the view operation.
  await until("liveshare.operation", () => received.some((m) => (m.collaMsg as { eventID?: string } | undefined)?.eventID === "liveshare.operation"));
  const liveMsg = received.find((m) => (m.collaMsg as { eventID?: string } | undefined)?.eventID === "liveshare.operation")!;
  const liveOp = (liveMsg.collaMsg as { liveShareOperation: { unitID: string; operations: Record<string, { id: string; params: string }> } }).liveShareOperation;
  assert.equal(liveOp.unitID, deckId);
  assert.equal(liveOp.operations["slide.operation.set-active-slide"]?.id, "slide.operation.set-active-slide");
  assert.deepEqual(JSON.parse(liveOp.operations["slide.operation.set-active-slide"]!.params), { unitId: deckId, subUnitId: "slide-2" });

  // Late joiner (meet.present.get over MCP) reads the latest view state.
  const mcpGet = await app.mcp("tools/call", { name: "meet_present_get", arguments: { call: callId } }, gus);
  const getResult = JSON.parse(mcpGet.body.result.content[0].text);
  assert.equal(getResult.presentation.view.operations["slide.operation.set-active-slide"].params.subUnitId, "slide-2");

  // Ada stops presenting over MCP (`meet_present_stop`).
  const mcpStop = await app.mcp("tools/call", { name: "meet_present_stop", arguments: { call: callId } }, ada);
  assert.equal(mcpStop.body.result.isError, undefined, JSON.stringify(mcpStop.body));
  assert.equal(JSON.parse(mcpStop.body.result.content[0].text).stopped, true);

  // AGH-131: stopping revokes the audience copy and preserves the owner's session.
  assert.equal(presenter.closed(), false);
  presenter.ws.close();
  assert.equal((await app.call("POST", `/workspace-api/files/${deckId}/unit`, {}, gus)).status, 404);
  const afterAuthz = await app.call("POST", "/universer-api/authz/-/object/-/batch_allowed", {
    requests: [{ unitID: deckId, objectID: deckId, objectType: 1, actions: [UnitAction.View] }],
  }, gus);
  assert.deepEqual(afterAuthz.body.objectActions[0].actions, [{ action: UnitAction.View, allowed: false }]);

  // B3 / EN2: A protected file cannot be opened by an unapproved follower even while actively presented.
  const admin = await app.person("admin", "admin", "default", 600_000);
  const protectedDrive = (await ok(teamDriveOperations.create.id, { name: "Restricted" }, admin)) as TeamDrive;
  await ok(teamDriveOperations.addMember.id, { id: protectedDrive.id, userId: "ada", role: "contentManager" }, admin);
  const protectedDeckRes = await app.call("POST", "/workspace-api/files", { kind: "slide", name: "Board Deck", parentId: protectedDrive.id }, ada);
  assert.equal(protectedDeckRes.status, 201, JSON.stringify(protectedDeckRes.body));
  const protectedDeckId = protectedDeckRes.body.id as string;

  // Ada starts presenting the deck, then admin marks its Team Drive protected (EN2).
  await ok("meet.present.start", { call: callId, file: protectedDeckId }, ada);
  await ok("authorization.protection.set", { resource: { type: "drive.file", id: protectedDrive.id }, reverifyHours: 1, approvers: "managers" }, admin);

  // Unapproved follower Gus is refused opening the collaboration unit (403) and denied View authz on the protected file!
  const gusProtectedUnit = await app.call("POST", `/workspace-api/files/${protectedDeckId}/unit`, {}, gus);
  assert.equal(gusProtectedUnit.status, 403, JSON.stringify(gusProtectedUnit.body));
  const gusProtectedAuthz = await app.call("POST", "/universer-api/authz/-/object/-/batch_allowed", {
    requests: [{ unitID: protectedDeckId, objectID: protectedDeckId, objectType: 1, actions: [UnitAction.View] }],
  }, gus);
  assert.deepEqual(gusProtectedAuthz.body.objectActions[0].actions, [{ action: UnitAction.View, allowed: false }]);
  await ok("meet.present.stop", { call: callId }, ada);
  // Starting a presentation of an already-protected file without an approved browser is also refused (403).
  assert.equal((await app.capability("meet.present.start", { call: callId, file: protectedDeckId }, ada)).status, 403);
});

for (const engine of ["sqlite", "postgres"] as const) {
  test(`${engine}: HAT-39 & AGH-133: spoken narration from speaker notes and content, question between slides, barge-in/hold/slide-change/stop yielding, MCP, and zero Drive access leak`, async (t) => {
    const ws = await narrationWorkspace(t, engine);

    // Ada creates a private 3-slide deck: slide 1 & 3 have speaker notes, slide 2 has NO speaker notes.
    const made = await ws.app.call("POST", "/workspace-api/files", { kind: "slide", name: "Q3 Strategy", parentId: null }, ws.who.ada);
    assert.equal(made.status, 201, JSON.stringify(made.body));
    const deckId = made.body.id as string;

    const added = await ws.as("ada")("office.slide.add", {
      id: deckId,
      slides: [
        { title: "Q3 Overview", body: "Revenue grew 25 percent\nRetention 98 percent", notes: "Welcome everyone, our Q3 revenue grew by 25 percent." },
        { title: "Hiring Plan", body: "Five new engineers in Tokyo and Berlin" },
        { title: "Launch Dates", body: "Public beta in October", notes: "We ship the public beta in October with full partner coverage." },
      ],
    });
    assert.equal(added.status, 200, JSON.stringify(added.body));
    const slides = added.body.slides as Array<{ id: string; number: number; notes?: string }>;
    assert.equal(slides.length, 3);
    assert.ok(slides[0].notes?.includes("25 percent"));
    assert.equal(slides[1].notes, undefined);

    // Confirm Bob and Gus have NO Drive access to Ada's deck beforehand.
    assert.equal((await ws.app.call("GET", `/workspace-api/files/${deckId}`, undefined, ws.who.bob)).status, 404);
    assert.equal((await ws.app.call("GET", `/workspace-api/files/${deckId}`, undefined, ws.who.gus)).status, 404);

    // Ada creates a meeting; Ada, Bob and Gus join; Ada appoints Mochi with room hearing on.
    const createdMeeting = await ws.as("ada")("meet.meeting.create", { title: "Q3 Review", access: "trusted", invitees: ["bob", "gus"] });
    assert.equal(createdMeeting.status, 200, JSON.stringify(createdMeeting.body));
    const code = createdMeeting.body.meeting.code as string;
    const ada = await ws.join("ada", code);
    const bob = await ws.join("bob", code);
    await ws.join("gus", code);
    const call = ada.call;

    const appointed = await ws.as("ada")("meet.agent.appoint", { call, hear: true });
    assert.equal(appointed.status, 200, JSON.stringify(appointed.body));
    const delegation = appointed.body.delegation as { id: string; revision: number; free: string[]; ask: string[]; never: string[]; agent: { id: string; name: string } };
    assert.ok(delegation.free.includes("meet.present.narrate"), "meet.present.narrate starts on host free list");
    assert.ok(delegation.free.includes("meet.present.view"), "meet.present.view starts on host free list");
    assert.ok(delegation.free.includes("meet.present.stop"), "meet.present.stop starts on host free list");
    assert.ok(delegation.ask.includes("meet.present.start"), "meet.present.start starts guarded on host ask list");

    // Verify meet_present_narrate is exposed in MCP tools/list when speech is ready.
    const mcpTools: string[] = [];
    let cursor: string | undefined;
    do {
      const page = await ws.app.mcp("tools/list", cursor ? { cursor } : {}, ws.who.ada);
      mcpTools.push(...page.body.result.tools.map((tool: { name: string }) => tool.name));
      cursor = page.body.result.nextCursor;
    } while (cursor);
    assert.ok(mcpTools.includes("meet_present_narrate"), "meet_present_narrate is listed on MCP");

    await ws.as("ada")("admin.setting.change", { key: "copilot.callBargeInMs", value: 150, expectedVersion: 0 });
    assert.equal((await ws.as("bob")("meet.captions.set", { call, on: true })).status, 200);
    await ws.eventually(() => ws.voice.hears(bob.participant), Boolean, "Bob's mic is heard");

    // Narrating when no presentation is active returns 409 conflict.
    assert.equal((await ws.as("ada")("meet.present.narrate", { call })).status, 409);

    // Ada starts presenting the Q3 Strategy deck.
    const started = await ws.as("ada")("meet.present.start", { call, file: deckId });
    assert.equal(started.status, 200, JSON.stringify(started.body));

    // 1. Slide 1 has speaker notes -> explained directly from speaker notes via meet.agent.say (HTTP).
    const slide1 = await ws.as("ada")("meet.present.narrate", { call });
    assert.equal(slide1.status, 200, JSON.stringify(slide1.body));
    assert.equal(slide1.body.narration.source, "notes");
    assert.equal(slide1.body.narration.pageNumber, 1);
    assert.equal(slide1.body.narration.totalPages, 3);
    assert.equal(slide1.body.narration.ended, "completed");
    assert.equal(slide1.body.narration.active, false);
    assert.match(slide1.body.text, /Q3 revenue grew by 25 percent/);
    assert.ok(slide1.body.utterance);

    const slide1Caption = await ws.eventually(
      () => bob.captions().find((c) => c.byAgent && c.text.includes("Q3 revenue grew by 25 percent")),
      Boolean,
      "Bob receives AI caption for slide 1 speaker notes",
    );
    assert.equal(slide1Caption!.byAgent, true);
    await ws.eventually(
      () => ws.narratedEvents.some((ev) => ev.data.active === true && ev.data.pageNumber === 1 && ev.data.source === "notes"),
      Boolean,
      "meet.presentation.narrated start event delivered",
    );
    await ws.eventually(
      () => ws.narratedEvents.some((ev) => ev.data.active === false && ev.data.ended === "completed"),
      Boolean,
      "meet.presentation.narrated completion event delivered",
    );
    for (const ev of ws.narratedEvents) {
      assert.equal("text" in ev.data, false, "meet.presentation.narrated never leaks speech text (AGH-046)");
    }

    // AGH-131: Bob and Gus STILL have zero Drive access to the presented file during/after narration!
    assert.equal((await ws.app.call("GET", `/workspace-api/files/${deckId}`, undefined, ws.who.bob)).status, 404);
    assert.equal((await ws.app.call("GET", `/workspace-api/files/${deckId}`, undefined, ws.who.gus)).status, 404);

    // 2. Between slides (HAT-39): Bob asks a question in the call and receives an answer cleanly.
    await scriptChat("gpt-4.1", [
      { text: JSON.stringify({ status: "answered", answer: "Q3 revenue grew by 25 percent as just stated.", used: [1] }) },
      { text: "On slide two, our hiring plan adds five new engineers across Tokyo and Berlin." },
    ]);
    await ws.as("bob")("meet.message.post", { call, text: "Revenue grew 25 percent this quarter." });
    const midQuestion = await ws.as("bob")("meet.agent.ask", { call, question: "How much did Q3 revenue grow?", replyIn: "message" });
    assert.equal(midQuestion.status, 200, JSON.stringify(midQuestion.body));
    assert.equal(midQuestion.body.answer.status, "answered");

    // 3. Slide 2 has NO speaker notes -> advance: true over MCP moves to slide 2 and drafts explanation from content (HAT-39)!
    const mcpSlide2 = await ws.app.mcp("tools/call", {
      name: "meet_present_narrate",
      arguments: { call, advance: true },
    }, ws.who.ada);
    assert.equal(mcpSlide2.body.result.isError, undefined, JSON.stringify(mcpSlide2.body));
    const slide2 = JSON.parse(mcpSlide2.body.result.content[0].text);
    assert.equal(slide2.narration.source, "generated");
    assert.equal(slide2.narration.pageNumber, 2);
    assert.equal(slide2.narration.pageId, slides[1].id);
    assert.equal(slide2.narration.ended, "completed");
    assert.match(slide2.text, /five new engineers/i);

    const stateAfterAdvance = await ws.as("bob")("meet.present.get", { call });
    assert.equal(stateAfterAdvance.body.presentation.view.operations["slide.operation.set-active-slide"].params.subUnitId, slides[1].id);

    // 4. Barge-in during Slide 3 narration (AGH-122, AGH-133): Bob speaks -> narration immediately yields!
    await setSpeechDelay({ fixedSpeechMs: 1600 });
    const spokenBeforeBarge = ws.voice.spoken().length;
    const bargeNarration = ws.as("ada")("meet.present.narrate", { call, advance: true });
    await ws.eventually(() => ws.voice.spoken().length > spokenBeforeBarge, Boolean, "slide 3 narration audio started");
    ws.voice.voiceStart(bob.participant);
    const bargeRes = await bargeNarration;
    ws.voice.voiceStop(bob.participant);
    assert.equal(bargeRes.status, 200, JSON.stringify(bargeRes.body));
    assert.equal(bargeRes.body.interrupted, "voice");
    assert.equal(bargeRes.body.narration.ended, "barge_in");
    assert.equal(bargeRes.body.narration.active, false);
    assert.equal(ws.voice.spoken()[spokenBeforeBarge].cleared, true, "barge-in cleared active narration audio");
    assert.ok(ws.voice.spoken()[spokenBeforeBarge].playedMs < ws.voice.spoken()[spokenBeforeBarge].totalMs);

    // A lecture runs beyond its starting request. A fresh read must recover the paused checkpoint.
    const lectureIndex = ws.voice.spoken().length;
    const lecture = await ws.as("ada")("meet.present.narrate", { call, action: "lecture", pageNumber: 1 });
    assert.equal(lecture.status, 200, JSON.stringify(lecture.body));
    assert.equal(lecture.body.narration.lecture, "playing");
    await ws.eventually(() => ws.voice.spoken().length > lectureIndex, Boolean, "lecture audio");
    ws.voice.voiceStart(bob.participant);
    const currentLecture = async () => (await ws.as("ada")("meet.present.get", { call })).body.presentation.narration.lecture;
    await ws.eventually(currentLecture, state => state === "paused", "lecture paused on voice");
    ws.voice.voiceStop(bob.participant);
    assert.equal((await ws.as("bob")("meet.present.narrate", { call, action: "resume" })).status, 403);
    assert.equal((await ws.as("ada")("meet.present.narrate", { call, action: "resume" })).status, 200);
    await ws.eventually(() => ws.voice.spoken().length > lectureIndex + 1, Boolean, "resumed lecture audio");
    assert.equal((await ws.as("ada")("meet.present.narrate", { call, action: "pause" })).status, 200);
    assert.equal(await currentLecture(), "paused");
    assert.equal((await ws.as("ada")("meet.present.narrate", { call, action: "stop" })).status, 200);
    assert.equal(await currentLecture(), undefined);

    // 5. Explicit stop (`action: "stop"`) cuts active narration immediately.
    const spokenBeforeStop = ws.voice.spoken().length;
    const stoppingNarration = ws.as("ada")("meet.present.narrate", { call, pageNumber: 1 });
    await ws.eventually(() => ws.voice.spoken().length > spokenBeforeStop, Boolean, "narration started before explicit stop");
    const stopNarrationRes = await ws.as("ada")("meet.present.narrate", { call, action: "stop" });
    assert.equal(stopNarrationRes.status, 200, JSON.stringify(stopNarrationRes.body));
    assert.equal(stopNarrationRes.body.narration.active, false);
    assert.equal(stopNarrationRes.body.narration.ended, "stopped");
    await stoppingNarration;
    assert.equal(ws.voice.spoken()[spokenBeforeStop].cleared, true, "explicit stop cleared narration audio");

    // 6. Switching slides (`meet.present.view`) cuts active narration immediately (`slide_changed`).
    const spokenBeforeSwitch = ws.voice.spoken().length;
    const switchingNarration = ws.as("ada")("meet.present.narrate", { call, pageNumber: 1 });
    await ws.eventually(() => ws.voice.spoken().length > spokenBeforeSwitch, Boolean, "narration started before slide switch");
    const switched = await ws.as("ada")("meet.present.view", {
      call,
      file: deckId,
      operation: { id: "slide.operation.set-active-slide", params: { unitId: deckId, subUnitId: slides[2].id } },
    });
    assert.equal(switched.status, 200, JSON.stringify(switched.body));
    const switchRes = await switchingNarration;
    assert.equal(switchRes.status, 200, JSON.stringify(switchRes.body));
    assert.equal(switchRes.body.narration.ended, "slide_changed");
    assert.equal(ws.voice.spoken()[spokenBeforeSwitch].cleared, true, "slide switch cleared old slide narration");

    // 7. Host take over (`meet.agent.hold`) cuts active narration and refuses narration while held (409).
    const spokenBeforeHold = ws.voice.spoken().length;
    const heldNarration = ws.as("ada")("meet.present.narrate", { call, pageNumber: 3 });
    await ws.eventually(() => ws.voice.spoken().length > spokenBeforeHold, Boolean, "narration started before hold");
    assert.equal((await ws.as("ada")("meet.agent.hold", { call })).status, 200);
    const heldRes = await heldNarration;
    assert.equal(heldRes.status, 200, JSON.stringify(heldRes.body));
    assert.equal(heldRes.body.narration.ended, "held");
    assert.equal(ws.voice.spoken()[spokenBeforeHold].cleared, true, "hold cleared active narration");
    assert.equal((await ws.as("ada")("meet.present.narrate", { call })).status, 409, "narration refused while agent is held");
    assert.equal((await ws.as("ada")("meet.agent.resume", { call })).status, 200);

    // 8. Unauthorized callers refused (Bob, OAuth app, unmarked agent, cross-workspace, and AX1 never list).
    assert.equal((await ws.as("bob")("meet.present.narrate", { call })).status, 403, "non-appointer refused");
    const helper = await ws.app.app("Helper", ws.who.ada, "read write");
    assert.equal((await ws.app.capability("meet.present.narrate", { call }, helper.headers)).status, 403, "OAuth app refused");
    const crossOrgNarrate = await ws.as("otherOrg")("meet.present.narrate", { call });
    assert.ok(crossOrgNarrate.status === 403 || crossOrgNarrate.status === 404, `cross-workspace caller refused (got ${crossOrgNarrate.status})`);
    assert.equal((await ws.as("otherOrg")("meet.present.get", { call })).status, 404, "cross-workspace caller cannot see presentation");

    const unmarkedAgent: ExecutionContext = {
      workspace: "default",
      actor: { id: "ada", name: "ada", kind: "person", agent: { id: delegation.agent.id, name: delegation.agent.name } },
      scopes: ["read", "write"],
      channel: "page",
      requestId: randomUUID(),
    };
    await assert.rejects(
      ws.registry().execute("meet.present.narrate", { call }, unmarkedAgent),
      (err: unknown) => err instanceof WorkspaceError && err.code === "forbidden",
    );

    // Moving meet.agent.say to `never` blocks meet.present.narrate (zero bypass of AX1 delegation lists!).
    const ttsBeforeNever = (await speechRequests()).filter((req) => req.path === "/v1/audio/speech").length;
    const tightened = await ws.as("ada")("meet.agent.update", {
      call,
      revision: delegation.revision,
      lists: {
        free: delegation.free.filter((id) => id !== "meet.agent.say"),
        ask: delegation.ask.filter((id) => id !== "meet.agent.say"),
        never: [...new Set([...delegation.never, "meet.agent.say"])],
      },
    });
    assert.equal(tightened.status, 200, JSON.stringify(tightened.body));
    const blockedByNever = await ws.as("ada")("meet.present.narrate", { call, pageNumber: 1 });
    assert.equal(blockedByNever.status, 403, JSON.stringify(blockedByNever.body));
    assert.equal((await speechRequests()).filter((req) => req.path === "/v1/audio/speech").length, ttsBeforeNever);

    // Restore meet.agent.say on free and verify meet.present.stop cuts active narration and leaves zero Drive access.
    assert.equal((await ws.as("ada")("meet.agent.update", {
      call,
      revision: tightened.body.delegation.revision,
      lists: { free: delegation.free, ask: delegation.ask, never: delegation.never },
    })).status, 200);
    const spokenBeforeEnd = ws.voice.spoken().length;
    const endNarration = ws.as("ada")("meet.present.narrate", { call, pageNumber: 3 });
    await ws.eventually(() => ws.voice.spoken().length > spokenBeforeEnd, Boolean, "narration started before presentation stop");
    assert.equal((await ws.as("ada")("meet.present.stop", { call })).status, 200);
    await endNarration;
    assert.equal(ws.voice.spoken()[spokenBeforeEnd].cleared, true, "meet.present.stop cleared active narration");
    assert.equal((await ws.app.call("GET", `/workspace-api/files/${deckId}`, undefined, ws.who.bob)).status, 404);
    assert.equal((await ws.app.call("GET", `/workspace-api/files/${deckId}`, undefined, ws.who.gus)).status, 404);

    // 9. EN2 protected file refusal (B2): even when triggered by the host from an approved browser,
    // `PRESENTATION_COLLAB.readPages` refuses before reading snapshot content and makes zero TTS calls.
    const vaultRes = await ws.app.call("POST", "/workspace-api/files", { kind: "folder", name: "Protected Vault", parentId: null }, ws.who.ada);
    assert.equal(vaultRes.status, 201, JSON.stringify(vaultRes.body));
    const vaultId = vaultRes.body.id as string;
    const lockedDeckRes = await ws.app.call("POST", "/workspace-api/files", { kind: "slide", name: "Board Secrets", parentId: vaultId }, ws.who.ada);
    assert.equal(lockedDeckRes.status, 201, JSON.stringify(lockedDeckRes.body));
    const lockedDeckId = lockedDeckRes.body.id as string;
    await ws.as("ada")("office.slide.add", {
      id: lockedDeckId,
      slides: [{ title: "Confidential", body: "Top secret figures", notes: "Confidential speaker notes." }],
    });
    assert.equal((await ws.as("ada")("meet.present.start", { call, file: lockedDeckId })).status, 200);
    const protectedRes = await ws.as("ada")("authorization.protection.set", {
      resource: { type: "drive.file", id: vaultId },
      reverifyHours: 1,
      approvers: "administrators",
    });
    assert.equal(protectedRes.status, 200, JSON.stringify(protectedRes.body));
    const ttsBeforeProtected = (await speechRequests()).filter((req) => req.path === "/v1/audio/speech").length;
    const narrateProtected = await ws.as("ada")("meet.present.narrate", { call });
    assert.equal(narrateProtected.status, 403, JSON.stringify(narrateProtected.body));
    assert.match(narrateProtected.body.message, /Protected files cannot be read by an AI agent for spoken narration/);
    const ttsAfterProtected = (await speechRequests()).filter((req) => req.path === "/v1/audio/speech").length;
    assert.equal(ttsAfterProtected, ttsBeforeProtected, "protected file never reached speech synthesis");
    assert.equal((await ws.as("ada")("meet.present.stop", { call })).status, 200);
  });

  test(`${engine}: AGH-105 graceful degradation: meet.present.narrate refuses cleanly when speech is unconfigured/disabled without breaking visual presentation`, async (t) => {
    const noSpeech = await narrationWorkspace(t, engine, { enableSpeech: false });
    const entryOff = await noSpeech.catalogEntry("ada", "meet.present.narrate");
    assert.equal(entryOff?.availability.state, "not_enabled");

    const made = await noSpeech.app.call("POST", "/workspace-api/files", { kind: "slide", name: "Deck", parentId: null }, noSpeech.who.ada);
    const deckId = made.body.id as string;
    const { meeting } = (await noSpeech.as("ada")("meet.meeting.create", { access: "trusted", invitees: ["bob"] })).body;
    const ada = await noSpeech.join("ada", meeting.code);
    await noSpeech.join("bob", meeting.code);
    assert.equal((await noSpeech.as("ada")("meet.agent.appoint", { call: ada.call })).status, 200);
    assert.equal((await noSpeech.as("ada")("meet.present.start", { call: ada.call, file: deckId })).status, 200);

    // Narration refuses cleanly (`not_enabled` -> 403/503) while visual presentation keeps running!
    const refused = await noSpeech.as("ada")("meet.present.narrate", { call: ada.call });
    assert.ok(refused.status === 403 || refused.status === 503, JSON.stringify(refused.body));
    const stillPresenting = await noSpeech.as("bob")("meet.present.get", { call: ada.call });
    assert.equal(stillPresenting.status, 200);
    assert.equal(stillPresenting.body.presentation.file.id, deckId);

    const noVoice = await narrationWorkspace(t, engine, { voice: false });
    const entryNoVoice = await noVoice.catalogEntry("ada", "meet.present.narrate");
    assert.equal(entryNoVoice?.availability.state, "not_configured");
  });
}
