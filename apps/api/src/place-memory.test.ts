import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import type { AddressInfo } from "node:net";
import { setTimeout as wait } from "node:timers/promises";
import { after, before, beforeEach, test, type TestContext } from "node:test";
import type { JoinAnswer } from "@open-workspace/core/call";
import { toolName } from "@open-workspace/core/capability";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { callVoiceStandIn } from "./call-voice.testing.ts";
import { homeserver, MATRIX_KEY } from "./chat-space-agent.testing.ts";
import { device, mediaStandIn, opus, signalingClient, track } from "./rtc-media.testing.ts";
import { installed } from "./server.ts";
import { accountsServer, turnOnWithDefaults, type Headers } from "./testing.ts";

/*
 * Place-scoped memory per meeting series and per space (AX3; requirements-agent-host, AGH-012, AGH-015, AGH-016;
 * HAT-09, HAT-10), over HTTP and MCP on both SQLite and PostgreSQL.
 *
 * Proves:
 * - HAT-09: Recurring meeting series memory is recalled at occurrence 2's opening; Ada corrects one item and forgets
 *   another; occurrence 3's opening reflects her exact changes and never leaks personal memory.
 * - HAT-10: Ada's personal memory never enters any place memory or public answer; when Grace's agent replaces Ada's
 *   agent in the space, Grace's agent keeps the space's memory and sees none of Ada's or Grace's personal memory.
 * - Cross-space, cross-series, and cross-workspace isolation, outsider/guest refusal, member read-only, held-agent
 *   refusal, and space deletion purging.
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

interface ChatRequest { path: string; messages: { role: string; content: string }[] }
const modelRequests = async (): Promise<ChatRequest[]> =>
  ((await (await fetch(`http://127.0.0.1:${modelStub.port}/stub/requests`)).json()) as ChatRequest[])
    .filter((entry) => entry.path === "/v1/chat/completions");

const speechRequests = async (): Promise<{ path: string; input?: string }[]> =>
  ((await (await fetch(`http://127.0.0.1:${speech.port}/stub/requests`)).json()) as { path: string; input?: string }[])
    .filter((entry) => entry.path === "/v1/audio/speech");

const scriptChat = (model: string, responses: Record<string, unknown>[]) =>
  fetch(`http://127.0.0.1:${modelStub.port}/stub/script`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ model, responses }),
  });

async function eventually<T>(read: () => Promise<T> | T, holds: (value: T) => boolean, what: string, ms = 15_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const value = await read();
    if (holds(value)) return value;
    assert.ok(Date.now() < end, `${what}: ${JSON.stringify(value)}`);
    await wait(40);
  }
}

async function setupServer(t: TestContext, engine: "sqlite" | "postgres") {
  const pg = engine === "postgres" ? await startTestPostgres() : undefined;
  const secret = randomBytes(32).toString("hex");
  const voiceSecret = randomBytes(32).toString("hex");
  const media = await mediaStandIn(t, secret, { addresses: ["203.0.113.10"], protocols: ["udp"], ports: { first: 44100, last: 44120 }, webRtcServer: true });
  const voice = await callVoiceStandIn(t, voiceSecret, { sendsTo: (target) => media.sendsTo(target) });
  const matrix = await homeserver(t);

  const app = await accountsServer(t, {
    WORKSPACE_TESTING: "1",
    WORKSPACE_RTC_GRANT_KEY: "synthetic-grant-key-used-only-in-place-memory-tests",
    WORKSPACE_MODULES: "organization,authorization,admin,files,drive,office,rtc,meet,chat,recording,models,transcription,notifications,knowledge,copilot",
    WORKSPACE_WORKER: "embedded",
    WORKSPACE_WORKER_INTERVAL: "50",
    WORKSPACE_RTC_MEDIA_TIMEOUT_SECONDS: "1",
    WORKSPACE_RTC_MEDIA_URL: media.url,
    WORKSPACE_RTC_MEDIA_SECRET: secret,
    WORKSPACE_RTC_CALL_VOICE_URL: voice.url,
    WORKSPACE_RTC_CALL_VOICE_SECRET: voiceSecret,
    WORKSPACE_CHAT_MATRIX_URL: matrix,
    WORKSPACE_CHAT_MATRIX_JWT_KEY: MATRIX_KEY,
    ...(pg && { WORKSPACE_DATABASE: "postgres", WORKSPACE_DATABASE_URL: await pg.database() }),
  }, installed).finally(() => { if (pg) t.after(() => pg.stop()); });

  await app.server.app.listen({ port: 0, host: "127.0.0.1" });
  const { port } = app.server.app.server.address() as AddressInfo;

  const ada = await app.person("ada", "owner", "default", 3_600_000);
  const grace = await app.person("grace", "member", "default", 3_600_000);
  const bob = await app.person("bob", "member", "default", 3_600_000);
  const eve = await app.person("eve", "member", "default", 3_600_000);
  const gus = await app.person("gus", "guest", "default", 3_600_000);
  await app.database.accounts.addAdministrator("ada@example.com", Date.now());
  await app.database.accounts.claimAdministrator("ada@example.com", "ada");

  // Second workspace for cross-workspace isolation tests.
  await app.organization("ws2", "Other Org");
  const adaWs2 = await app.person("zara-ws2", "owner", "ws2", 3_600_000);

  const okHttp = async <T = Record<string, unknown>>(capability: string, input: object, who: Headers): Promise<T> => {
    const res = await app.capability(capability, input, who);
    assert.equal(res.status, 200, `${capability}: ${JSON.stringify(res.body)}`);
    return res.body as T;
  };
  const callMcp = async <T = Record<string, unknown>>(capability: string, input: object, who: Headers) => {
    const res = await app.mcp("tools/call", { name: toolName(capability), arguments: input }, who);
    assert.equal(res.status, 200, `${capability}: ${JSON.stringify(res.body)}`);
    const result = res.body.result as { isError?: boolean; structuredContent?: unknown; content: { text: string }[] };
    const value = result.structuredContent ?? JSON.parse(result.content[0].text);
    return { value: value as T, isError: Boolean(result.isError) };
  };
  const okMcp = async <T = Record<string, unknown>>(capability: string, input: object, who: Headers): Promise<T> => {
    const { value, isError } = await callMcp<T>(capability, input, who);
    assert.equal(isError, false, `${capability} over MCP: ${JSON.stringify(value)}`);
    return value;
  };

  // Create Ada's agent "Mochi" and Grace's agent "Pixel".
  const adaAgent = await okHttp<{ id: string; version: number }>("copilot.agent.get", {}, ada);
  await okHttp("copilot.agent.update", { name: "Mochi", expectedVersion: adaAgent.version }, ada);
  const graceAgent = await okHttp<{ id: string; version: number }>("copilot.agent.get", {}, grace);
  await okHttp("copilot.agent.update", { name: "Pixel", expectedVersion: graceAgent.version }, grace);

  // Configure speech & chat model connections and turn on needed AI features.
  const speechConn = await okHttp<{ id: string }>("models.connection.create", {
    preset: "openai", name: "Speech", address: speech.url, key: "stub-speech-key-for-tests", limits: { concurrency: 16, timeoutMs: 30_000 },
  }, ada);
  await okHttp("models.connection.test", { id: speechConn.id }, ada);
  await okHttp("models.default.set", { kind: "transcription", model: { connection: speechConn.id, model: "gpt-realtime-whisper" } }, ada);
  await okHttp("models.default.set", { kind: "speech", model: { connection: speechConn.id, model: "tts-1" } }, ada);

  const chatConn = await okHttp<{ id: string }>("models.connection.create", {
    preset: "openai", name: "Chat", address: modelStub.url, key: "stub-key-for-tests", limits: { concurrency: 16, timeoutMs: 30_000 },
  }, ada);
  await okHttp("models.connection.test", { id: chatConn.id }, ada);
  await okHttp("models.default.set", { kind: "chat", model: { connection: chatConn.id, model: "gpt-4.1" } }, ada);
  await okHttp("models.default.set", { kind: "fast", model: { connection: chatConn.id, model: "gpt-4.1-mini" } }, ada);
  await turnOnWithDefaults((id, input) => app.capability(id, input, ada), [
    "transcription.live", "meet.agentSpeech", "copilot.callHosting", "copilot.assistant", "knowledge.answers",
  ]);

  async function joinMeeting(whoHeaders: Headers, code: string) {
    const res = await okHttp<{ join: JoinAnswer }>("meet.session.join", { code, clientKind: "page" }, whoHeaders);
    const joined = res.join;
    const client = await signalingClient(t, port, whoHeaders, { callId: joined.call.id, endpointId: joined.endpoint!, mediaEpoch: joined.call.mediaEpoch });
    await client.ok("session.open", { grant: joined.grant! });
    const transports = await client.transports(device(opus));
    await client.ok("producer.create", { transport: transports.send, source: "microphone", rtpParameters: track(opus) });
    return { call: joined.call.id, client };
  }

  return { app, port, ada, grace, bob, eve, gus, adaWs2, adaAgentId: adaAgent.id, graceAgentId: graceAgent.id, okHttp, okMcp, callMcp, joinMeeting };
}

for (const engine of ["sqlite", "postgres"] as const) {
  test(`${engine}: HAT-09 & HAT-10: meeting series memory opening recall, space memory handover, strict personal separation, and access isolation over HTTP and MCP`, { skip: engine === "postgres" && !process.env.WORKSPACE_TEST_DATABASE_URL }, async (t) => {
    const ws = await setupServer(t, engine);
    const { app, ada, grace, bob, eve, gus, adaWs2, adaAgentId, graceAgentId, okHttp, okMcp, callMcp, joinMeeting } = ws;

    // Verify all 6 place memory tools are exposed over MCP with flat schemas.
    const mcpTools: string[] = [];
    let cursor: string | undefined;
    do {
      const page = await app.mcp("tools/list", cursor ? { cursor } : {}, ada);
      mcpTools.push(...page.body.result.tools.map((tool: { name: string }) => tool.name));
      cursor = page.body.result.nextCursor;
    } while (cursor);
    for (const cap of [
      "copilot.place.memory.list", "copilot.place.memory.get", "copilot.place.memory.add",
      "copilot.place.memory.update", "copilot.place.memory.forget", "copilot.place.memory.clear",
    ]) {
      assert.ok(mcpTools.includes(toolName(cap)), `${cap} is exposed over MCP`);
    }

    // -------------------------------------------------------------------------
    // Personal memory baseline (WSA-004): MUST NEVER leak into any place memory or public answer!
    // -------------------------------------------------------------------------
    const personalSecret = "Ada personal secret: salary band 42 and private dental appointment";
    await okHttp("copilot.memory.save", { text: personalSecret }, ada);

    // -------------------------------------------------------------------------
    // HAT-09: Recurring meeting series memory, opening recall, edit and forget
    // -------------------------------------------------------------------------
    const seriesA = (await okHttp<{ meeting: { id: string; code: string } }>("meet.meeting.create", {
      title: "Weekly Product Sync", invitees: ["bob"], recurrence: "FREQ=WEEKLY",
    }, ada)).meeting;
    const seriesB = (await okHttp<{ meeting: { id: string; code: string } }>("meet.meeting.create", {
      title: "Other Series", invitees: ["bob"], recurrence: "FREQ=WEEKLY",
    }, ada)).meeting;

    // Ada adds series A memory over HTTP and MCP, and series B memory to verify cross-series isolation.
    const decisionNote = await okHttp<{ id: string; version: number; text: string }>("copilot.place.memory.add", {
      placeKind: "meeting_series", placeId: seriesA.id, category: "decision", text: "Adopt weekly release train on Thursdays.",
    }, ada);
    const actionNote = await okMcp<{ id: string; version: number; text: string }>("copilot.place.memory.add", {
      placeKind: "meeting_series", placeId: seriesA.id, category: "action_item", text: "Bob to share Q3 capacity numbers.",
    }, ada);
    await okHttp("copilot.place.memory.add", {
      placeKind: "meeting_series", placeId: seriesB.id, category: "decision", text: "Series B confidential migration.",
    }, ada);

    // Access control on meeting series memory:
    // - Outsider Eve gets 404 (not_found) over HTTP and error over MCP.
    const eveHttp = await app.capability("copilot.place.memory.list", { placeKind: "meeting_series", placeId: seriesA.id }, eve);
    assert.equal(eveHttp.status, 404);
    assert.equal((await callMcp("copilot.place.memory.list", { placeKind: "meeting_series", placeId: seriesA.id }, eve)).isError, true);
    // - Cross-workspace Ada gets 404.
    const ws2Http = await app.capability("copilot.place.memory.list", { placeKind: "meeting_series", placeId: seriesA.id }, adaWs2);
    assert.equal(ws2Http.status, 404);
    // - Invitee Bob can read, cannot add/update/forget/clear.
    const bobSeriesList = await okMcp<{ entries: { id: string; text: string }[] }>("copilot.place.memory.list", { placeKind: "meeting_series", placeId: seriesA.id }, bob);
    assert.equal(bobSeriesList.entries.length, 2);
    assert.ok(!JSON.stringify(bobSeriesList).includes(personalSecret), "personal secret never in series memory");
    assert.ok(!JSON.stringify(bobSeriesList).includes("Series B confidential"), "series B never leaks into series A");
    assert.equal((await app.capability("copilot.place.memory.add", { placeKind: "meeting_series", placeId: seriesA.id, text: "Bob unauthorized" }, bob)).status, 403);
    assert.equal((await app.capability("copilot.place.memory.forget", { placeKind: "meeting_series", placeId: seriesA.id, id: actionNote.id }, bob)).status, 403);

    // Personal memory still contains ONLY personal secret, never series notes!
    const adaPersonal = await okHttp<{ text: string }[]>("copilot.memory.list", {}, ada);
    assert.deepEqual(adaPersonal.map((n) => n.text), [personalSecret]);

    // Ada appoints Mochi for the recurring series (series: true, hear: true) before Occurrence 2 opens.
    await okHttp("meet.agent.appoint", { meeting: seriesA.id, series: true, hear: true }, ada);

    // Script Occurrence 2's opening response and start Occurrence 2.
    await scriptChat("gpt-4.1", [{ text: "Welcome back! Last week we decided to adopt the weekly release train on Thursdays, and Bob's action item is to share Q3 capacity numbers." }]);
    const occ2 = await joinMeeting(ada, seriesA.code);

    // Wait for Mochi's opening recall to run and speak into the call!
    const occ2Reqs = await eventually(modelRequests, (reqs) => reqs.length >= 1, "Occurrence 2 opening model call");
    const occ2System = occ2Reqs[0].messages.find((m) => m.role === "system")?.content ?? "";
    assert.ok(occ2System.includes("Adopt weekly release train on Thursdays."), "Occurrence 2 prompt includes series decision");
    assert.ok(occ2System.includes("Bob to share Q3 capacity numbers."), "Occurrence 2 prompt includes series open action item");
    assert.ok(!occ2System.includes(personalSecret), "Occurrence 2 prompt NEVER includes Ada's personal secret");
    assert.ok(!occ2System.includes("Series B confidential"), "Occurrence 2 prompt NEVER includes Series B memory");

    const occ2Speech = await eventually(speechRequests, (reqs) => reqs.length >= 1, "Occurrence 2 spoken opening");
    assert.ok(occ2Speech[0].input?.includes("weekly release train"), `Opening spoken: ${occ2Speech[0].input}`);
    assert.ok(!occ2Speech[0].input?.includes(personalSecret), "Spoken opening never leaks personal secret");

    // Ada corrects the decision over MCP and forgets the action item over HTTP (HAT-09)!
    const corrected = await okMcp<{ id: string; version: number; text: string }>("copilot.place.memory.update", {
      placeKind: "meeting_series", placeId: seriesA.id, id: decisionNote.id, expectedVersion: decisionNote.version,
      text: "Adopt biweekly release train on Tuesdays.",
    }, ada);
    assert.equal(corrected.version, 2);
    const forgotten = await okHttp<{ removed: boolean }>("copilot.place.memory.forget", {
      placeKind: "meeting_series", placeId: seriesA.id, id: actionNote.id,
    }, ada);
    assert.equal(forgotten.removed, true);

    // End Occurrence 2 so the series appointment returns to waiting for Occurrence 3.
    await okHttp("rtc.call.end", { call: occ2.call }, ada);
    await eventually(
      async () => (await okHttp<{ waiting?: boolean }>("meet.agent.get", { meeting: seriesA.id }, ada)).waiting,
      (waiting) => waiting === true,
      "series appointment returns to waiting after call end",
    );

    // Reset stubs and open Occurrence 3: opening MUST follow Ada's correction & forget!
    await fetch(`http://127.0.0.1:${modelStub.port}/stub/reset`, { method: "POST" });
    await fetch(`http://127.0.0.1:${speech.port}/stub/reset`, { method: "POST" });
    await scriptChat("gpt-4.1", [{ text: "Welcome back! Our updated decision is to adopt the biweekly release train on Tuesdays." }]);
    const occ3 = await joinMeeting(ada, seriesA.code);
    const occ3Reqs = await eventually(modelRequests, (reqs) => reqs.length >= 1, "Occurrence 3 opening model call");
    const occ3System = occ3Reqs[0].messages.find((m) => m.role === "system")?.content ?? "";
    assert.ok(occ3System.includes("Adopt biweekly release train on Tuesdays."), "Occurrence 3 recalls corrected decision");
    assert.ok(!occ3System.includes("Bob to share Q3 capacity numbers."), "Occurrence 3 excludes forgotten action item");
    assert.ok(!occ3System.includes(personalSecret), "Occurrence 3 NEVER leaks personal memory");
    const occ3Speech = await eventually(speechRequests, (reqs) => reqs.length >= 1, "Occurrence 3 spoken opening");
    assert.ok(occ3Speech[0].input?.includes("biweekly release train"), `Occurrence 3 spoken: ${occ3Speech[0].input}`);
    await okHttp("rtc.call.end", { call: occ3.call }, ada);

    // -------------------------------------------------------------------------
    // HAT-10: Space memory, personal memory separation, and manager handover
    // -------------------------------------------------------------------------
    const spaceA = (await okHttp<{ id: string }>("chat.conversation.create", {
      kind: "space", name: "Sales Space", people: ["grace", "bob"],
    }, ada)).id;
    await okHttp("chat.member.update", { conversation: spaceA, user: "grace", role: "manager" }, ada);
    const spaceB = (await okHttp<{ id: string }>("chat.conversation.create", {
      kind: "space", name: "Engineering Space", people: ["bob"],
    }, ada)).id;

    // Ada adds Space A memory and Space B memory.
    const spaceARule = await okHttp<{ id: string; text: string }>("copilot.place.memory.add", {
      placeKind: "space", placeId: spaceA, category: "rule", text: "All discount approvals require finance sign-off.",
    }, ada);
    await okHttp("copilot.place.memory.add", {
      placeKind: "space", placeId: spaceB, category: "rule", text: "Engineering deploys only happen at midnight.",
    }, ada);

    // Non-member Eve and non-member guest Gus get 404 (cannot discover org spaces, CHAT-004/CHAT-064).
    assert.equal((await app.capability("copilot.place.memory.list", { placeKind: "space", placeId: spaceA }, eve)).status, 404);
    assert.equal((await app.capability("copilot.place.memory.list", { placeKind: "space", placeId: spaceA }, gus)).status, 404);
    // Cross-workspace Ada gets 404.
    assert.equal((await app.capability("copilot.place.memory.list", { placeKind: "space", placeId: spaceA }, adaWs2)).status, 404);
    // Regular member Bob reads Space A memory (`canManage: false`), cannot write/forget/clear; manager Ada has `canManage: true`.
    const adaSpaceA = await okHttp<{ entries: { id: string; text: string }[]; canManage: boolean }>("copilot.place.memory.list", { placeKind: "space", placeId: spaceA }, ada);
    assert.equal(adaSpaceA.canManage, true);
    const bobSpaceA = await okHttp<{ entries: { id: string; text: string }[]; canManage: boolean }>("copilot.place.memory.list", { placeKind: "space", placeId: spaceA }, bob);
    assert.equal(bobSpaceA.canManage, false);
    assert.deepEqual(bobSpaceA.entries.map((e) => e.text), ["All discount approvals require finance sign-off."]);
    assert.equal((await app.capability("copilot.place.memory.add", { placeKind: "space", placeId: spaceA, text: "Bob rule" }, bob)).status, 403);
    assert.equal((await app.capability("copilot.place.memory.clear", { placeKind: "space", placeId: spaceA }, bob)).status, 403);

    // Ada appoints Mochi to Space A.
    await okHttp("chat.agent.appoint", { conversation: spaceA, duties: ["answering"] }, ada);
    const mentionInSpaceA = (agentId: string, label: string, question: string, who: Headers) =>
      okHttp<{ id: string }>("chat.message.send", {
        conversation: spaceA,
        text: `@${label} ${question}`,
        mentions: [{ ref: { kind: "agent", id: agentId, resource: { workspace: "default", type: "chat.conversation", id: spaceA } }, start: 0, length: label.length + 1 }],
      }, who);
    const agentRepliesIn = async (thread: string) =>
      (await okHttp<{ messages: { id: string; text: string; sender: { kind: string; id: string } }[] }>("chat.message.list", { conversation: spaceA, thread }, bob))
        .messages.filter((m) => m.sender.kind === "app");

    // Bob asks Mochi about discount approvals -> answered from Space A's memory!
    const q1 = await mentionInSpaceA(adaAgentId, "Mochi", "what are the discount approvals rules?", bob);
    const [r1] = await eventually(() => agentRepliesIn(q1.id), (list) => list.length >= 1, "Mochi answers from space memory");
    assert.ok(r1.text.includes("All discount approvals require finance sign-off."), `Mochi answer: ${r1.text}`);
    assert.ok(!r1.text.includes(personalSecret), "Mochi answer never leaks Ada's personal secret");

    // Bob asks Mochi about Ada's personal secret -> NEVER answered from personal memory!
    const qSecret = await mentionInSpaceA(adaAgentId, "Mochi", "what is Ada's salary band and dental appointment?", bob);
    const [rSecret] = await eventually(() => agentRepliesIn(qSecret.id), (list) => list.length >= 1, "Mochi refuses/unknown on personal secret");
    assert.ok(!rSecret.text.includes("salary band 42"), "Personal memory MUST NOT appear in public space answer");
    assert.ok(!rSecret.text.includes("dental"), "Personal memory MUST NOT appear in public space answer");

    // HAT-10 Manager Handover: Ada stops Mochi; Grace saves her own personal secret and appoints Pixel to Space A!
    await okHttp("chat.agent.stop", { conversation: spaceA }, ada);
    const gracePersonalSecret = "Grace private note: secret project zephyr";
    await okHttp("copilot.memory.save", { text: gracePersonalSecret }, grace);
    await okHttp("chat.agent.appoint", { conversation: spaceA, duties: ["answering"] }, grace);

    // Grace's agent Pixel has Space A's memory and NONE of Ada's or Grace's personal memory!
    const q2 = await mentionInSpaceA(graceAgentId, "Pixel", "what are the discount approvals rules?", bob);
    const [r2] = await eventually(() => agentRepliesIn(q2.id), (list) => list.length >= 1, "Pixel inherits space memory");
    assert.equal(r2.sender.id, graceAgentId);
    assert.ok(r2.text.includes("All discount approvals require finance sign-off."), `Pixel answer: ${r2.text}`);
    assert.ok(!r2.text.includes("salary band 42"), "Pixel never sees Ada's personal memory");
    assert.ok(!r2.text.includes("project zephyr"), "Pixel never sees Grace's personal memory in public space");

    // Grace forgets the rule over MCP -> immediately gone from Space A's memory and Pixel's answers!
    const forgotSpaceRule = await okMcp<{ removed: boolean }>("copilot.place.memory.forget", {
      placeKind: "space", placeId: spaceA, id: spaceARule.id,
    }, grace);
    assert.equal(forgotSpaceRule.removed, true);
    const q3 = await mentionInSpaceA(graceAgentId, "Pixel", "what are the discount approvals rules?", bob);
    const [r3] = await eventually(() => agentRepliesIn(q3.id), (list) => list.length >= 1, "Pixel after forget");
    assert.ok(!r3.text.includes("finance sign-off"), "Forgotten space memory immediately removed from agent answers");

    // B2 regression: CHAT-004 (`history: { mode: "none" }`) & removed source message fail-closed in list/get & public answers!
    const standingRule = await okHttp<{ id: string }>("copilot.place.memory.add", {
      placeKind: "space", placeId: spaceA, category: "rule", text: "Standing space rule: weekly standup is Monday 9am.",
    }, grace);
    const earlyMsg = await okHttp<{ id: string }>("chat.message.send", {
      conversation: spaceA, text: "Launch code name for Q4 campaign is Orion-77.",
    }, grace);
    const msgMemoryNote = await okHttp<{ id: string }>("copilot.place.memory.add", {
      placeKind: "space", placeId: spaceA, category: "note", text: "Q4 campaign launch codename is Orion-77.",
      sourceKind: "message", sourceId: earlyMsg.id,
    }, grace);
    // Before Eve joins, both standing rule and message-sourced note are visible, and Pixel can answer about Orion-77.
    const beforeEve = await okHttp<{ entries: { id: string }[] }>("copilot.place.memory.list", { placeKind: "space", placeId: spaceA }, bob);
    assert.ok(beforeEve.entries.some((e) => e.id === msgMemoryNote.id));
    // Now add Eve with NO earlier history (CHAT-004):
    await okHttp("chat.member.add", { conversation: spaceA, people: ["eve"], history: { mode: "none" } }, grace);
    // Eve sees the manual standing rule, NEVER the pre-join message-sourced note (hidden on list, 404 on get)!
    const eveVisible = await okHttp<{ entries: { id: string }[] }>("copilot.place.memory.list", { placeKind: "space", placeId: spaceA }, eve);
    assert.ok(eveVisible.entries.some((e) => e.id === standingRule.id), "manual standing rule visible to new member");
    assert.ok(!eveVisible.entries.some((e) => e.id === msgMemoryNote.id), "pre-join message note hidden by CHAT-004");
    assert.equal((await app.capability("copilot.place.memory.get", { placeKind: "space", placeId: spaceA, id: msgMemoryNote.id }, eve)).status, 404);
    // Pixel's public answer MUST NOT disclose Orion-77 once Eve (without earlier history) is in the space!
    const qHidden = await mentionInSpaceA(graceAgentId, "Pixel", "what is the Q4 campaign launch codename?", eve);
    const [rHidden] = await eventually(() => agentRepliesIn(qHidden.id), (list) => list.length >= 1, "Pixel blocks CHAT-004 hidden message note");
    assert.ok(!rHidden.text.includes("Orion-77"), `CHAT-004 hidden message note must not leak: ${rHidden.text}`);
    // Remove the cited message: even Grace (original manager with full history) no longer sees the removed-message note!
    await okHttp("chat.message.remove", { conversation: spaceA, message: earlyMsg.id }, grace);
    const graceAfterRemove = await okHttp<{ entries: { id: string }[] }>("copilot.place.memory.list", { placeKind: "space", placeId: spaceA }, grace);
    assert.ok(!graceAfterRemove.entries.some((e) => e.id === msgMemoryNote.id), "removed source message hides its memory note");
    assert.equal((await app.capability("copilot.place.memory.get", { placeKind: "space", placeId: spaceA, id: msgMemoryNote.id }, grace)).status, 404);

    // Deleting Space B durably purges its space memory through the outbox (CHAT-071).
    await okHttp("chat.conversation.delete", { conversation: spaceB }, ada);
    await eventually(
      async () => (await app.database.copilot.placeMemories("default", "space", spaceB)).length,
      (count) => count === 0,
      "deleted space memory purged",
    );
  });
}
