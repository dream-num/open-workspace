import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import { setTimeout as wait } from "node:timers/promises";
import { after, before, beforeEach, test, type TestContext } from "node:test";
import type { CallSnapshot, JoinAnswer } from "@open-workspace/core/call";
import { attendeePassOnText, type CallAgentFloor, type CallAgentSummary, type Caption, type SignalingLive } from "@open-workspace/core/call-agent";
import { toolName } from "@open-workspace/core/capability";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { withAppointment } from "@open-workspace/server-core/agent-delegations";
import { CALL_AGENTS, type CallAgents } from "@open-workspace/server-core/call-agents";
import { CAPABILITIES, type CapabilityRegistry } from "@open-workspace/server-core/capabilities";
import { CHAT_POSTS, type ChatPosts } from "@open-workspace/server-core/chat-posts";
import { MENTION_TASKS, type MentionTaskStart } from "@open-workspace/server-core/mention-tasks";
import { MENTIONABLE } from "@open-workspace/server-core/mentionable";
import { PLATFORM_API, type ServerModule } from "@open-workspace/server-core/module";
import { callVoiceStandIn } from "./call-voice.testing.ts";
import { homeserver, MATRIX_KEY, spaceAgentFixture } from "./chat-space-agent.testing.ts";
import { device, mediaStandIn, opus, signalingClient, track } from "./rtc-media.testing.ts";
import { installed } from "./server.ts";
import { accountsServer, turnOnWithDefaults, type Headers } from "./testing.ts";

/*
 * Several agents in one place (AX5; docs/requirements-agent-host.md: AGH-025, AGH-026, AGH-027; HAT-13 to HAT-15;
 * CHAT-105; requirements-workspace-agent, section 6 — no agents negotiating with each other), verified over HTTP and
 * MCP on both SQLite and PostgreSQL.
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

const setSpeechDelay = (options: { speechDelayMs?: number; fixedSpeechMs?: number }) =>
  fetch(`http://127.0.0.1:${speech.port}/stub/delay`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(options) });

const setSpeechSay = (text: string, language = "") =>
  fetch(`http://127.0.0.1:${speech.port}/stub/say`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text, language }) });

const scriptChat = (model: string, responses: Record<string, unknown>[]) =>
  fetch(`http://127.0.0.1:${modelStub.port}/stub/script`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ model, responses }) });

async function meetWorkspace(t: TestContext, engine: "sqlite" | "postgres") {
  const pg = engine === "postgres" ? await startTestPostgres() : undefined;
  const secret = randomBytes(32).toString("hex");
  const voiceSecret = randomBytes(32).toString("hex");
  const media = await mediaStandIn(t, secret, { addresses: ["203.0.113.10"], protocols: ["udp"], ports: { first: 44100, last: 44120 }, webRtcServer: true });
  const voice = await callVoiceStandIn(t, voiceSecret, { sendsTo: (target) => media.sendsTo(target), paceMs: 10 });
  let callAgents!: CallAgents;
  let registry!: CapabilityRegistry;
  const observer: ServerModule = {
    manifest: { id: "ax5observer", platform: PLATFORM_API, version: "1.0.0", testing: true, requires: [CALL_AGENTS, CAPABILITIES] },
    start(_ctx, services) {
      callAgents = services.get(CALL_AGENTS);
      registry = services.get(CAPABILITIES);
      return {};
    },
  };

  const app = await accountsServer(t, {
    WORKSPACE_TESTING: "1",
    WORKSPACE_RTC_GRANT_KEY: "synthetic-grant-key-used-only-in-ax5-tests",
    WORKSPACE_MODULES: "organization,authorization,admin,files,drive,office,rtc,meet,recording,models,transcription,copilot,ax5observer",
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
    dana: await app.person("dana", "member"),
    gus: await app.person("gus", "guest"),
  };
  await app.database.accounts.addAdministrator("ada@example.com", Date.now());
  await app.database.accounts.claimAdministrator("ada@example.com", "ada");

  const http = (id: string) => (capability: string, input: object) => app.capability(capability, input, who[id]);
  const mcp = (id: string) => async (capability: string, input: object) => {
    const res = await app.mcp("tools/call", { name: toolName(capability), arguments: input }, who[id]);
    assert.ok(res.body.result, `${capability}: ${JSON.stringify(res.body)}`);
    return {
      ok: !res.body.result.isError,
      body: res.body.result.isError ? res.body.result.structuredContent : JSON.parse(res.body.result.content[0].text),
    };
  };

  // Name each member's personal Workspace Agent.
  for (const [person, name] of [["ada", "Mochi"], ["bob", "Bolt"], ["carol", "Pico"], ["dana", "Kibo"]] as const) {
    const got = await http(person)("copilot.agent.get", {});
    assert.equal(got.status, 200, JSON.stringify(got.body));
    const renamed = await http(person)("copilot.agent.update", { name, expectedVersion: got.body.version });
    assert.equal(renamed.status, 200, JSON.stringify(renamed.body));
  }

  // Configure stand-in speech & chat models and enable required AI features.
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

  return { app, media, voice, who, http, mcp, join, callAgents, registry };
}

async function eventually<T>(read: () => Promise<T | undefined | false>, what: string, timeoutMs = 8_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const found = await read();
    if (found) return found;
    await wait(50);
  }
  assert.fail(`Timed out waiting for: ${what}`);
}

for (const engine of ["sqlite", "postgres"] as const) {
  test(`${engine}: HAT-13 & AGH-025: one hosting agent + two attending agents coexist, floor coordination, human barge-in, and private mic isolation`, { skip: engine === "postgres" && !process.env.WORKSPACE_TEST_DATABASE_URL }, async (t) => {
    const ws = await meetWorkspace(t, engine);
    const created = await ws.http("ada")("meet.meeting.create", { title: "Product Review", cohosts: ["bob"], invitees: ["carol", "dana"] });
    assert.equal(created.status, 200);
    const { id: meetingId, code } = (created.body as { meeting: { id: string; code: string } }).meeting;

    const ada = await ws.join("ada", code);
    const bob = await ws.join("bob", code);
    const callId = ada.call;

    // 1. Ada appoints Mochi as the single hosting agent; Bob turns captions on to observe.
    const mochiAppointRes = await ws.http("ada")("meet.agent.appoint", { call: callId });
    assert.equal(mochiAppointRes.status, 200);
    const mochiDelegation = mochiAppointRes.body.delegation;
    assert.equal((await ws.http("bob")("meet.captions.set", { call: callId, on: true })).status, 200);

    // 2. Attempting a 2nd hosting agent (by co-host Bob over HTTP & MCP) is cleanly refused;
    // Ada also cannot appoint her already-hosting agent as attending in the same call (B4, AGH-025).
    const dupHttp = await ws.http("bob")("meet.agent.appoint", { call: callId });
    assert.equal(dupHttp.status, 403);
    const dupMcp = await ws.mcp("bob")("meet.agent.appoint", { call: callId });
    assert.equal(dupMcp.ok, false);
    const dualRoleHttp = await ws.http("ada")("meet.agent.appoint", { call: callId, role: "attending" });
    assert.equal(dualRoleHttp.status, 409, JSON.stringify(dualRoleHttp.body));

    // 3. Carol appoints Pico and Dana appoints Kibo as attending agents in the same call (HTTP + MCP).
    const picoRes = await ws.http("carol")("meet.agent.appoint", { call: callId, role: "attending" });
    assert.equal(picoRes.status, 200, JSON.stringify(picoRes.body));
    const picoDelegationObj = picoRes.body.delegation;
    const picoDelegation = picoDelegationObj.id as string;

    const kiboRes = await ws.mcp("dana")("meet.agent.appoint", { call: callId, role: "attending" });
    assert.equal(kiboRes.ok, true, JSON.stringify(kiboRes.body));
    const kiboDelegation = kiboRes.body.delegation.id as string;

    // Guests cannot send attending agents.
    const guestAttending = await ws.http("gus")("meet.agent.appoint", { call: callId, role: "attending" });
    assert.equal(guestAttending.status >= 400, true);

    // 4. Inspect over meet.agent.get AND rtc.call.get (both HTTP and MCP): all 3 agents carry explicit role + appointedBy metadata.
    const checkState = (body: { agents?: CallAgentSummary[]; floor?: CallAgentFloor }) => {
      assert.equal(body.agents?.length, 3, JSON.stringify(body));
      const byRole = body.agents!.map((a) => ({ role: a.role, appointedBy: a.appointedBy, participantRole: a.participant.agent?.role, hasFloor: Boolean(a.hasFloor) }));
      assert.deepEqual(byRole, [
        { role: "host", appointedBy: "ada", participantRole: "host", hasFloor: true },
        { role: "attending", appointedBy: "carol", participantRole: "attending", hasFloor: false },
        { role: "attending", appointedBy: "dana", participantRole: "attending", hasFloor: false },
      ]);
      assert.equal(body.floor?.role, "host");
    };
    checkState((await ws.http("ada")("meet.agent.get", { call: callId })).body);
    checkState((await ws.mcp("bob")("meet.agent.get", { call: callId })).body);

    const rtcSnap = (await ws.mcp("bob")("rtc.call.get", { call: callId })).body as CallSnapshot;
    const agentParticipants = rtcSnap.participants.filter((p) => p.kind === "agent");
    assert.equal(agentParticipants.length, 3);
    assert.equal(agentParticipants.filter((p) => p.agent?.role === "host").length, 1);
    assert.equal(agentParticipants.filter((p) => p.agent?.role === "attending").length, 2);

    // Wait for worker to hold the voice session so all 3 agent endpoints are connected.
    await eventually(async () => {
      const snap = (await ws.http("ada")("rtc.call.get", { call: callId })).body as CallSnapshot;
      const connected = snap.participants.filter((p) => p.kind === "agent" && p.endpoints.some((e) => e.state === "connected"));
      return connected.length === 3 ? snap : false;
    }, "all 3 agent endpoints connected");

    // 5. Attending agent audio without floor is strictly refused at BOTH Meet and RTC layers (AGH-025, HAT-13).
    const ungrantedMeet = await ws.http("carol")("meet.agent.say", { call: callId, delegation: picoDelegation, text: "Unasked update" });
    assert.equal(ungrantedMeet.status, 403, JSON.stringify(ungrantedMeet.body));
    await assert.rejects(
      () => ws.callAgents.say("default", callId, picoDelegation, { id: randomUUID(), format: "opus", audio: (async function* () {})() }),
      (error: unknown) => error instanceof WorkspaceError && error.code === "forbidden",
    );

    // Attending agent's owner cannot grant floor to themselves (only host/co-host/unheld hosting agent).
    assert.equal((await ws.http("carol")("meet.agent.floor", { call: callId, delegation: picoDelegation })).status, 403);

    // B1: OAuth-delegated host cannot manage the speaking floor; held hosting agent cannot manage it either.
    const oauthHostCtx: ExecutionContext = {
      workspace: "default", role: "owner",
      actor: { id: "ada", name: "Ada", kind: "person" },
      delegation: { grant: "oauth-g1", client: "ext-app", scopes: ["read", "write"] } as never,
      scopes: ["read", "write"], channel: "http", requestId: randomUUID(),
    };
    await assert.rejects(
      () => ws.registry.execute("meet.agent.floor", { call: callId, delegation: picoDelegation }, oauthHostCtx),
      (error: unknown) => error instanceof WorkspaceError && error.code === "forbidden",
    );
    const mochiAgentCtx: ExecutionContext = withAppointment({
      workspace: "default", role: "owner",
      actor: { id: "ada", name: "Ada", kind: "person", agent: { id: mochiDelegation.agent.id, name: mochiDelegation.agent.name } },
      scopes: ["read", "write"], channel: "http", requestId: randomUUID(),
    }, mochiDelegation);
    // While held, the hosting agent is strictly refused on meet.agent.floor (B1).
    assert.equal((await ws.http("ada")("meet.agent.hold", { call: callId })).status, 200);
    await assert.rejects(
      () => ws.registry.execute("meet.agent.floor", { call: callId, delegation: picoDelegation }, mochiAgentCtx),
      (error: unknown) => error instanceof WorkspaceError && error.code === "forbidden",
    );
    assert.equal((await ws.http("ada")("meet.agent.resume", { call: callId })).status, 200);

    // B3: Attending agent calling CAPABILITIES.execute directly (actor.agent + withAppointment):
    // refused on meet.agent.say without floor, refused on host acts, and succeeds on meet.agent.say once granted the floor.
    const picoAgentCtx: ExecutionContext = withAppointment({
      workspace: "default", role: "member",
      actor: { id: "carol", name: "Carol", kind: "person", agent: { id: picoDelegationObj.agent.id, name: picoDelegationObj.agent.name } },
      scopes: ["read", "write"], channel: "http", requestId: randomUUID(),
    }, picoDelegationObj);
    await assert.rejects(
      () => ws.registry.execute("meet.agent.say", { call: callId, delegation: picoDelegation, text: "Unasked agent speech" }, picoAgentCtx),
      (error: unknown) => error instanceof WorkspaceError && error.code === "forbidden",
    );
    await assert.rejects(
      () => ws.registry.execute("rtc.participant.restrict", { call: callId, participant: bob.participant, stop: ["audio"] }, picoAgentCtx),
      (error: unknown) => error instanceof WorkspaceError && error.code === "forbidden",
    );
    await assert.rejects(
      () => ws.registry.execute("meet.agenda.advance", { call: callId }, picoAgentCtx),
      (error: unknown) => error instanceof WorkspaceError && error.code === "forbidden",
    );

    // 6. Unheld hosting agent (or host over MCP) grants floor to Pico; Pico speaks as its own appointed agent via CAPABILITIES.execute; floor returns to Mochi.
    const grantedByHostAgent = await ws.registry.execute("meet.agent.floor", { call: callId, delegation: picoDelegation }, mochiAgentCtx) as { floor?: CallAgentFloor };
    assert.equal(grantedByHostAgent.floor?.delegation, picoDelegation);
    assert.equal(grantedByHostAgent.floor?.role, "attending");
    const passOnSpeech = attendeePassOnText("Carol");
    const picoAgentSaid = await ws.registry.execute("meet.agent.say", { call: callId, delegation: picoDelegation, text: passOnSpeech, passOn: true }, picoAgentCtx) as { utterance: string };
    assert.ok(picoAgentSaid.utterance);
    const picoAgentCaption = await eventually(
      async () => bob.captions().find((c) => c.text.includes("pass that question on to Carol")),
      "attending agent CAPABILITIES.execute caption marked byAgent",
    );
    assert.equal(picoAgentCaption.byAgent, true);
    assert.equal((await ws.http("ada")("meet.agent.get", { call: callId })).body.floor?.role, "host", "floor returned after attending agent spoke");

    // Host grants floor to Pico over MCP; Carol speaks on Pico's behalf; floor automatically returns to Mochi.
    const granted = await ws.mcp("ada")("meet.agent.floor", { call: callId, delegation: picoDelegation });
    assert.equal(granted.ok, true, JSON.stringify(granted.body));
    assert.equal(granted.body.floor.delegation, picoDelegation);
    assert.equal(granted.body.floor.role, "attending");

    const picoSay = await ws.http("carol")("meet.agent.say", { call: callId, delegation: picoDelegation, text: "Carol's update: Q3 design is complete." });
    assert.equal(picoSay.status, 200, JSON.stringify(picoSay.body));

    // Caption is stamped byAgent: true, and floor returns to hosting agent after Pico's turn finishes.
    const picoCaption = await eventually(
      async () => bob.captions().find((c) => c.text.includes("Carol's update")),
      "attending agent caption marked byAgent",
    );
    assert.equal(picoCaption.byAgent, true);
    const afterPico = (await ws.http("ada")("meet.agent.get", { call: callId })).body as { floor?: CallAgentFloor };
    assert.equal(afterPico.floor?.role, "host", "floor automatically returned to hosting agent");

    // Pico cannot speak a second time without another floor grant.
    const secondTry = await ws.http("carol")("meet.agent.say", { call: callId, delegation: picoDelegation, text: "Another unasked update" });
    assert.equal(secondTry.status, 403);

    // 7. Hosting agent preempts an actively speaking attending agent cleanly without audio collision (AGH-025).
    await setSpeechDelay({ fixedSpeechMs: 4000 });
    assert.equal((await ws.http("ada")("meet.agent.floor", { call: callId, delegation: picoDelegation })).status, 200);
    const spokenBeforePreempt = ws.voice.spoken().length;
    const picoLong = ws.http("carol")("meet.agent.say", { call: callId, delegation: picoDelegation, text: "Pico's long update that Mochi preempts." });
    await eventually(async () => ws.voice.spoken().length > spokenBeforePreempt, "pico speech active before preemption");
    await setSpeechDelay({ fixedSpeechMs: 0 });
    const mochiPreempt = await ws.http("ada")("meet.agent.say", { call: callId, text: "Thanks Pico, moving to the next item." });
    assert.equal(mochiPreempt.status, 200, JSON.stringify(mochiPreempt.body));
    const picoLongDone = await picoLong;
    assert.equal(picoLongDone.status, 200);
    assert.equal(ws.voice.spoken()[spokenBeforePreempt]?.cleared, true, "hosting agent preempted attending agent speech cleanly");
    assert.equal((await ws.http("ada")("meet.agent.get", { call: callId })).body.floor?.role, "host", "hosting agent reclaimed floor on preemption");

    // 8. Human barge-in immediately interrupts attending agent speech and releases its floor (AGH-122, AGH-025).
    await ws.http("ada")("meet.listening.set", { call: callId, on: true });
    await eventually(async () => ws.voice.hears(bob.participant), "bob human track heard by call-voice");
    await setSpeechDelay({ fixedSpeechMs: 4000 });
    assert.equal((await ws.http("ada")("meet.agent.floor", { call: callId, delegation: kiboDelegation })).status, 200);
    // Lower bargeInMs for fast deterministic test.
    assert.equal((await ws.http("ada")("admin.setting.change", { key: "copilot.callBargeInMs", value: 50, expectedVersion: 0 })).status, 200);
    const spokenBefore = ws.voice.spoken().length;
    const kiboSpeaking = ws.http("dana")("meet.agent.say", { call: callId, delegation: kiboDelegation, text: "Dana's long update that Bob will interrupt." });
    await eventually(async () => ws.voice.spoken().length > spokenBefore, "kibo speech active");
    // Simulate Bob (human) speaking on his microphone -> triggers barge-in.
    assert.ok(ws.voice.voiceStart(bob.participant) > 0);
    await wait(120);
    ws.voice.voiceStop(bob.participant);
    const kiboDone = await kiboSpeaking;
    assert.equal(kiboDone.status, 200);
    assert.equal(ws.voice.spoken().at(-1)?.cleared, true, "human barge-in cleared attending agent speech");
    assert.equal((await ws.http("ada")("meet.agent.get", { call: callId })).body.floor?.role, "host", "barge-in released attending agent floor");
    await setSpeechDelay({ fixedSpeechMs: 0 });

    // 8. Bob uses his own microphone for his private agent (`copilot.meeting.ask`, AGH-026, HAT-13).
    await scriptChat("gpt-4.1", [{ text: "Here is your private summary for Bob only." }]);
    const privateAsk = await ws.http("bob")("copilot.meeting.ask", {
      call: callId, endpoint: bob.endpoint, utterance: "utt-bob-private-1", prompt: "Summarize my action items",
    });
    assert.equal(privateAsk.status, 200, JSON.stringify(privateAsk.body));

    // Bob cannot pass an agent's endpoint to copilot.meeting.ask, and an agent cannot call copilot.meeting.ask.
    const mochiEndpoint = agentParticipants.find((p) => p.agent?.role === "host")!.endpoints[0]!.id;
    assert.equal((await ws.http("bob")("copilot.meeting.ask", {
      call: callId, endpoint: mochiEndpoint, utterance: "utt-bob-bad-ep", prompt: "Read Mochi's audio",
    })).status, 403);
    const agentCtx: ExecutionContext = {
      workspace: "default", role: "member",
      actor: { id: "bob", name: "Bob", kind: "person", agent: { id: "agent-bob", name: "Bolt" } },
      scopes: ["read", "write"], channel: "http", requestId: randomUUID(),
    };
    await assert.rejects(
      () => ws.registry.execute("copilot.meeting.ask", { call: callId, endpoint: bob.endpoint, utterance: "utt-agent-ask", prompt: "Agent self ask" }, agentCtx),
      (error: unknown) => error instanceof WorkspaceError && error.code === "forbidden",
    );

    // 9. Stopping attending agents leaves Mochi hosting cleanly; stopping Mochi then appointing Mochi as attending refuses dual-role host appointment (B4).
    const stoppedPico = await ws.http("carol")("meet.agent.stop", { call: callId, role: "attending" });
    assert.equal(stoppedPico.status, 200, JSON.stringify(stoppedPico.body));
    const afterStop = (await ws.http("ada")("meet.agent.get", { call: callId })).body as { agents?: CallAgentSummary[]; delegation?: { id: string } };
    assert.ok(afterStop.delegation, "hosting agent stays active");
    assert.equal(afterStop.agents?.length, 2, "only Mochi and Kibo remain");
    assert.equal((await ws.http("ada")("meet.agent.stop", { call: callId })).status, 200);
    // Ada leaves in person before appointing Mochi as an attending agent (AGH-193), then dual-role host appointment is refused (B4).
    assert.equal((await ws.http("ada")("rtc.call.leave", { call: callId, endpoint: ada.endpoint })).status, 200);
    assert.equal((await ws.http("ada")("meet.agent.appoint", { call: callId, role: "attending" })).status, 200);
    const dualReverse = await ws.http("ada")("meet.agent.appoint", { call: callId });
    assert.equal(dualReverse.status, 409, JSON.stringify(dualReverse.body));
    assert.ok(meetingId);
  });

  test(`${engine}: HAT-14 & AGH-026/AGH-027: RTC refuses feeding agent audio into hearing; agent speech/chat never triggers any other agent`, { skip: engine === "postgres" && !process.env.WORKSPACE_TEST_DATABASE_URL }, async (t) => {
    const ws = await meetWorkspace(t, engine);
    const created = await ws.http("ada")("meet.meeting.create", { title: "No Agent Loops", invitees: ["bob", "carol"] });
    const { code } = (created.body as { meeting: { id: string; code: string } }).meeting;

    const ada = await ws.join("ada", code);
    const bob = await ws.join("bob", code);
    const callId = ada.call;

    // Ada appoints Mochi with room hearing on; Carol adds attending agent Pico; Bob enables captions.
    const mochiRes = await ws.http("ada")("meet.agent.appoint", { call: callId, hear: true });
    assert.equal(mochiRes.status, 200, JSON.stringify(mochiRes.body));
    const mochiDelegation = mochiRes.body.delegation;
    assert.equal((await ws.http("carol")("meet.agent.appoint", { call: callId, role: "attending" })).status, 200);
    assert.equal((await ws.http("bob")("meet.captions.set", { call: callId, on: true })).status, 200);

    // Wait for human tracks to be attached to call-voice.
    await eventually(
      async () => ws.voice.hears(ada.participant) && ws.voice.hears(bob.participant),
      "human tracks attached to call-voice",
    );

    // Mochi speaks a sentence explicitly naming Bob's agent ("Bolt") and Carol's attending agent ("Pico") and asking a question.
    const mochiSays = await ws.http("ada")("meet.agent.say", {
      call: callId,
      text: "Bolt, can you check Bob's calendar? Pico, what is your update?",
    });
    assert.equal(mochiSays.status, 200, JSON.stringify(mochiSays.body));

    const mochiCaption = await eventually(
      async () => bob.captions().find((c) => c.text.includes("Bolt, can you check")),
      "Mochi caption delivered with byAgent: true",
    );
    assert.equal(mochiCaption.byAgent, true);

    // Verify RTC hearing NEVER opened an exit or call-voice track for ANY agent participant (AGH-026, HAT-13/14).
    const snap = (await ws.http("ada")("rtc.call.get", { call: callId })).body as CallSnapshot;
    const agentIds = new Set(snap.participants.filter((p) => p.kind === "agent").map((p) => p.id));
    assert.equal(agentIds.size, 2);
    for (const agentParticipantId of agentIds) {
      assert.equal(ws.voice.hears(agentParticipantId), false, `Agent participant ${agentParticipantId} must never be fed into hearing`);
    }
    for (const session of ws.voice.sessions()) {
      for (const tr of session.tracks) {
        assert.equal(agentIds.has(tr.participant), false, `Agent track ${tr.participant} must never be opened in call-voice`);
      }
    }

    // Wait briefly and verify ZERO runs started in Bob's private agent conversation ("Bolt") and ZERO extra speech calls occurred (HAT-14).
    await wait(350);
    const bobConv = await ws.http("bob")("copilot.agent.conversation.get", { includeNotices: false });
    assert.equal(bobConv.status, 200);
    assert.equal((bobConv.body.messages ?? []).length, 0, "Mochi naming Bolt must start ZERO runs in Bob's agent");

    // Verify an agent-authored in-call message addressing Mochi NEVER triggers an auto-reply (AGH-027).
    const mochiCtx: ExecutionContext = withAppointment({
      workspace: "default", role: "owner",
      actor: { id: "ada", name: "Ada", kind: "person", agent: { id: mochiDelegation.agent.id, name: mochiDelegation.agent.name } },
      scopes: ["read", "write"], channel: "page", requestId: randomUUID(),
    }, mochiDelegation);
    const postedByAgent = await ws.registry.execute("meet.message.post", { call: callId, text: "Mochi, what is the Q3 forecast?" }, mochiCtx) as { message: { id: string; byAgent?: boolean } };
    assert.equal(postedByAgent.message.byAgent, true);
    await wait(300);
    const messages = (await ws.http("ada")("meet.message.list", { call: callId })).body.messages as { id: string }[];
    assert.equal(messages.length, 1, "agent in-call message must NOT trigger another agent reply");

    // Calling meet.agent.ask as an agent is cleanly refused (no agent-to-agent Q&A).
    await assert.rejects(
      () => ws.registry.execute("meet.agent.ask", { call: callId, question: "Negotiate a meeting time" }, mochiCtx),
      (error: unknown) => error instanceof WorkspaceError && error.code === "forbidden",
    );
    await setSpeechSay("");
  });

  test(`${engine}: HAT-15, AGH-025, AGH-027, CHAT-105: one space agent per space, and agent/app messages or mentions never trigger any space agent`, { skip: engine === "postgres" && !process.env.WORKSPACE_TEST_DATABASE_URL }, async (t) => {
    const pg = engine === "postgres" ? await startTestPostgres() : undefined;
    const matrix = await homeserver(t);
    const fixture = spaceAgentFixture();
    let chatPosts!: ChatPosts;
    let registry!: CapabilityRegistry;
    const startedMentionTasks: MentionTaskStart[] = [];
    const observer: ServerModule = {
      manifest: { id: "ax5chatobserver", platform: PLATFORM_API, version: "1.0.0", testing: true, requires: [CHAT_POSTS, CAPABILITIES], provides: [MENTIONABLE, MENTION_TASKS] },
      start(_ctx, services) {
        chatPosts = services.get(CHAT_POSTS);
        registry = services.get(CAPABILITIES);
        const bot = { id: "github-bot", name: "GitHub", kind: "agent" as const, description: "External app stand-in" };
        services.provide(MENTIONABLE, {
          async list() { return [bot]; },
          async get(_w, _p, _place, id) { return id === bot.id ? bot : undefined; },
        });
        services.provide(MENTION_TASKS, {
          async start(input) { startedMentionTasks.push(input); },
        });
        return {};
      },
    };
    const server = await accountsServer(t, {
      WORKSPACE_MODULES: "organization,authorization,admin,files,drive,chat,notifications,spaceagentfixture,ax5chatobserver",
      WORKSPACE_TESTING: "1",
      WORKSPACE_WORKER: "embedded",
      WORKSPACE_WORKER_INTERVAL: "50",
      WORKSPACE_CHAT_MATRIX_URL: matrix,
      WORKSPACE_CHAT_MATRIX_JWT_KEY: MATRIX_KEY,
      ...(pg ? { WORKSPACE_DATABASE: engine, WORKSPACE_DATABASE_URL: await pg.database() } : {}),
    }, [...installed, fixture.module, observer]).finally(() => { if (pg) t.after(() => pg.stop()); });

    const { database } = server;
    const ada = await server.person("ada", "owner", "default", 3_600_000);
    const grace = await server.person("grace", "member", "default", 3_600_000);
    const bob = await server.person("bob", "member", "default", 3_600_000);
    for (const [person, name] of [["ada", "Mochi"], ["grace", "Pico"], ["bob", "Bolt"]] as const) {
      assert.ok(await database.accounts.putAgentAccount({ workspace: "default", id: `agent-${person}`, person, name, createdAt: Date.now(), updatedAt: Date.now() }));
    }

    // Set managed wait to 0 seconds so any accidental managed wake would fire immediately.
    const waitSetting = ((await server.capability("admin.setting.list", { scope: "organization" }, ada)).body as { key: string; own?: { version: number } }[])
      .find((s) => s.key === "chat.agents.waitSeconds");
    if (waitSetting) {
      await server.capability("admin.setting.change", { key: "chat.agents.waitSeconds", value: 0, expectedVersion: waitSetting.own?.version ?? 0 }, ada);
    }

    const space = (await server.capability("chat.conversation.create", { kind: "space", name: "Operations", people: ["grace", "bob"] }, ada)).body as { id: string };
    assert.equal((await server.capability("chat.member.update", { conversation: space.id, user: "grace", role: "manager" }, ada)).status, 200);

    // Seed a thread mentioning the outside app before turning on managed mode so the outside app is admitted to reply.
    const appThreadRes = await server.capability("chat.message.send", {
      conversation: space.id,
      text: "@GitHub status thread",
      mentions: [{ ref: { kind: "connector", id: "github-bot", resource: { workspace: "default", type: "chat.conversation", id: space.id } }, start: 0, length: 7 }],
    }, ada);
    assert.equal(appThreadRes.status, 200, JSON.stringify(appThreadRes.body));
    const appThreadRoot = appThreadRes.body as { id: string };
    assert.ok(appThreadRoot.id);
    // Let Ada's initial human mention task settle before measuring agent/app posts.
    await eventually(async () => startedMentionTasks.length >= 1, "human @GitHub mention settled");

    // 1. Ada appoints Mochi and turns on managed mode with answering + housekeeping + todos + summaries.
    const appointed = await server.capability("chat.agent.appoint", {
      conversation: space.id,
      duties: ["answering", "housekeeping", "todos", "summaries"],
      rules: ["No external links"],
    }, ada);
    assert.equal(appointed.status, 200, JSON.stringify(appointed.body));
    const delegation = appointed.body.delegation;
    assert.equal((await server.capability("chat.agent.mode.set", { conversation: space.id, mode: "managed" }, ada)).status, 200);

    // 2. Second manager (Grace) tries to appoint Pico over HTTP AND MCP -> refused with conflict (HAT-15, AGH-025).
    const dupHttp = await server.capability("chat.agent.appoint", { conversation: space.id }, grace);
    assert.equal(dupHttp.status, 409, JSON.stringify(dupHttp.body));
    assert.match(dupHttp.body.message, /Mochi/);
    const dupMcp = await server.mcp("tools/call", { name: toolName("chat.agent.appoint"), arguments: { conversation: space.id } }, grace);
    assert.equal(dupMcp.body.result.isError, true);
    assert.equal(dupMcp.body.result.structuredContent.code, "conflict");

    const mentionsBefore = (await database.work.outbox.list({ workspace: "default", type: "chat.mention.created", limit: 200 })).length;
    const wakesBefore = fixture.runs.wakes.length;
    const mentionTasksBefore = startedMentionTasks.length;

    // 3. Space agent Mochi posts a message mentioning an app/bot and asking a question -> starts NOTHING (HAT-15, CHAT-105).
    const mochiRunCtx: ExecutionContext = withAppointment({
      workspace: "default", role: "owner",
      actor: { id: "ada", name: "Ada", kind: "person", agent: { id: "agent-ada", name: "Mochi · Ada's agent" } },
      scopes: ["read", "write"], channel: "automation", requestId: randomUUID(),
    }, delegation);
    const mochiMsg = await registry.execute("chat.message.send", {
      conversation: space.id,
      text: "@GitHub @Pico what is our refund window? https://example.com I'll send the report tomorrow",
    }, mochiRunCtx) as { id: string; sender: { kind: string; id: string } };
    assert.equal(mochiMsg.sender.kind, "app");

    // 4. Another person's personal agent (Bob's Bolt, NOT the space agent) posts a question & @Mochi into the space -> starts NOTHING (AGH-027, CHAT-105).
    const bobAgentCtx: ExecutionContext = {
      workspace: "default", role: "member",
      actor: { id: "bob", name: "Bob", kind: "person", agent: { id: "agent-bob", name: "Bolt · Bob's agent" } },
      scopes: ["read", "write"], channel: "automation", requestId: randomUUID(),
    };
    const bobAgentMsg = await registry.execute("chat.message.send", {
      conversation: space.id,
      text: "@Mochi what is our refund policy? https://example.com",
    }, bobAgentCtx) as { id: string };
    assert.ok(bobAgentMsg.id);

    // 5. An outside app/bot posts a question into the space -> starts NOTHING (CHAT-105).
    const appPostId = await chatPosts.post({
      workspace: "default", conversation: space.id, thread: appThreadRoot.id, connector: "github-bot", requester: "ada",
      text: "What is our refund policy? @Mochi https://example.com",
    });
    assert.ok(appPostId);

    await wait(350);

    // Verify ZERO mention events, ZERO mention tasks, ZERO space-agent wakes, ZERO rule flags, ZERO loops!
    const mentionsAfter = (await database.work.outbox.list({ workspace: "default", type: "chat.mention.created", limit: 200 })).length;
    assert.equal(mentionsAfter, mentionsBefore, "agent and app posts must emit ZERO chat.mention.created events");
    assert.equal(startedMentionTasks.length, mentionTasksBefore, "agent and app posts must start ZERO mention tasks");
    assert.equal(fixture.runs.wakes.length, wakesBefore, "agent and app posts must wake ZERO space-agent runs");
    const createdEvents = await database.work.outbox.list({ workspace: "default", type: "chat.message.created", limit: 200 });
    const bobAgentEvent = createdEvents.find((e) => (e.data as { message?: string }).message === bobAgentMsg.id);
    assert.equal(bobAgentEvent?.actorkind, "agent", "personal agent post carries actorkind=agent on chat.message.created");
    const appPostEvent = createdEvents.find((e) => (e.data as { message?: string }).message === appPostId);
    assert.equal(appPostEvent?.actorkind, "service", "outside app post carries actorkind=service on chat.message.created");

    // 6. Clean handover: stopping Mochi lets Grace appoint Pico cleanly over MCP.
    assert.equal((await server.capability("chat.agent.stop", { conversation: space.id }, grace)).status, 200);
    const graceAppoint = await server.mcp("tools/call", { name: toolName("chat.agent.appoint"), arguments: { conversation: space.id } }, grace);
    assert.equal(graceAppoint.body.result.isError, undefined, JSON.stringify(graceAppoint.body));
    const appointedGrace = JSON.parse(graceAppoint.body.result.content[0].text);
    assert.equal(appointedGrace.agent.agent.id, "agent-grace");
  });
}
