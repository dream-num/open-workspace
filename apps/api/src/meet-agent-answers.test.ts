import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import { setTimeout as wait } from "node:timers/promises";
import { after, before, beforeEach, test, type TestContext } from "node:test";
import type { AgentDelegation } from "@open-workspace/core/agent-delegation";
import type { JoinAnswer } from "@open-workspace/core/call";
import type { CallAnswerView, CallOpenQuestion, Caption, SignalingLive } from "@open-workspace/core/call-agent";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import type { KnowledgeSearchPage } from "@open-workspace/core/knowledge";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { withAppointment } from "@open-workspace/server-core/agent-delegations";
import { CAPABILITIES, type CapabilityRegistry } from "@open-workspace/server-core/capabilities";
import { PLATFORM_API, type ServerModule } from "@open-workspace/server-core/module";
import { callVoiceStandIn } from "./call-voice.testing.ts";
import { device, mediaStandIn, opus, signalingClient, track } from "./rtc-media.testing.ts";
import { accountsServer, turnOnWithDefaults, type Headers } from "./testing.ts";
import { installed } from "./server.ts";

/*
 * MA6: Grounded, cited, audience-safe Q&A during a meeting (docs/requirements-agent-host.md: AGH-150 to AGH-154,
 * AGH-010 to AGH-013; HAT-47 to HAT-50, HAT-05 and HAT-06 end-to-end), on BOTH SQLite and PostgreSQL, over HTTP
 * and MCP.
 */

let speech: { port: number; url: string; close(): Promise<void> };
let modelStub: { port: number; url: string; close(): Promise<void> };
let onChatHook: ((prompt: string) => Promise<void> | void) | undefined;

before(async () => {
  const { startSpeechStub } = await import(new URL("../../../tests/support/speech-stub.mjs", import.meta.url).href);
  const { startModelStub } = await import(new URL("../../../tests/support/model-stub.mjs", import.meta.url).href);
  speech = await startSpeechStub();
  modelStub = await startModelStub({ onChat: (prompt: string) => onChatHook?.(prompt) });
});
after(async () => {
  await speech?.close();
  await modelStub?.close();
});
beforeEach(async () => {
  onChatHook = undefined;
  await fetch(`http://127.0.0.1:${speech.port}/stub/reset`, { method: "POST" });
  await fetch(`http://127.0.0.1:${modelStub.port}/stub/reset`, { method: "POST" });
});

const setSpeechSay = (text: string, language = "") =>
  fetch(`http://127.0.0.1:${speech.port}/stub/say`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text, language }) });

const scriptChat = (model: string, responses: Record<string, unknown>[]) =>
  fetch(`http://127.0.0.1:${modelStub.port}/stub/script`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ model, responses }) });

const modelRequests = async () =>
  ((await (await fetch(`http://127.0.0.1:${modelStub.port}/stub/requests`)).json()) as {
    path: string; messages?: { role: string; content: string }[];
  }[]).filter((entry) => entry.path === "/v1/chat/completions");

async function workspace(t: TestContext, engine: "sqlite" | "postgres") {
  const pg = engine === "postgres" ? await startTestPostgres() : undefined;
  const secret = randomBytes(32).toString("hex");
  const voiceSecret = randomBytes(32).toString("hex");
  const media = await mediaStandIn(t, secret, { addresses: ["203.0.113.10"], protocols: ["udp"], ports: { first: 44100, last: 44120 }, webRtcServer: true });
  const voice = await callVoiceStandIn(t, voiceSecret, { sendsTo: (target) => media.sendsTo(target) });

  let registry!: CapabilityRegistry;
  const observer: ServerModule = {
    manifest: { id: "ma6testobserver", version: "0.1.0", platform: PLATFORM_API, requires: [CAPABILITIES], provides: [] },
    start(_ctx, services) {
      registry = services.get(CAPABILITIES);
      return {};
    },
  };

  const app = await accountsServer(t, {
    WORKSPACE_TESTING: "1",
    WORKSPACE_RTC_GRANT_KEY: "synthetic-grant-key-used-only-in-ma6-tests",
    WORKSPACE_MODULES: "organization,authorization,admin,files,drive,office,exchange,rtc,meet,recording,models,transcription,minutes,knowledge,copilot,ma6testobserver",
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

  const who: Record<string, Headers> = {};
  who.ada = await app.person("ada", "owner");
  who.bob = await app.person("bob", "member");
  who.carol = await app.person("carol", "member");
  who.dave = await app.person("dave", "member");
  who.gus = await app.person("gus", "guest");
  await app.database.accounts.addAdministrator("ada@example.com", Date.now());
  await app.database.accounts.claimAdministrator("ada@example.com", "ada");

  const as = (id: string) => (capability: string, input: object) => app.capability(capability, input, who[id]);
  const ok = async <T = Record<string, unknown>>(id: string, capability: string, input: object): Promise<T> => {
    const res = await as(id)(capability, input);
    assert.equal(res.status, 200, `${id} ${capability}: ${JSON.stringify(res.body)}`);
    return res.body as T;
  };

  // Name Ada's Workspace Agent "Mochi".
  const ag = await ok<{ version: number }>("ada", "copilot.agent.get", {});
  await ok("ada", "copilot.agent.update", { name: "Mochi", expectedVersion: ag.version });

  // Connect stand-in speech & chat models.
  const speechConn = await ok<{ id: string }>("ada", "models.connection.create", {
    preset: "openai", name: "Speech", address: speech.url, key: "stub-speech-key-for-tests",
    limits: { concurrency: 16, timeoutMs: 30_000 },
  });
  assert.equal((await ok<{ ok: boolean }>("ada", "models.connection.test", { id: speechConn.id })).ok, true);
  await ok("ada", "models.default.set", { kind: "transcription", model: { connection: speechConn.id, model: "gpt-realtime-whisper" } });
  await ok("ada", "models.default.set", { kind: "speech", model: { connection: speechConn.id, model: "tts-1" } });

  const chatConn = await ok<{ id: string }>("ada", "models.connection.create", {
    preset: "openai", name: "Chat", address: modelStub.url, key: "stub-key-for-tests",
    limits: { concurrency: 16, timeoutMs: 30_000 },
  });
  assert.equal((await ok<{ ok: boolean }>("ada", "models.connection.test", { id: chatConn.id })).ok, true);
  await ok("ada", "models.default.set", { kind: "chat", model: { connection: chatConn.id, model: "gpt-4.1" } });
  await ok("ada", "models.default.set", { kind: "fast", model: { connection: chatConn.id, model: "gpt-4.1-mini" } });

  await turnOnWithDefaults(as("ada"), ["transcription.live", "meet.agentSpeech", "copilot.callHosting", "knowledge.answers", "minutes.meetings"]);

  async function eventually<T>(read: () => Promise<T> | T, holds: (value: T) => boolean, what: string, ms = 20_000): Promise<T> {
    const end = Date.now() + ms;
    for (;;) {
      const value = await read();
      if (holds(value)) return value;
      assert.ok(Date.now() < end, `${what}: ${JSON.stringify(value)}`);
      await wait(50);
    }
  }

  async function waitIndexed(user: string, query: string, count: number) {
    await eventually(
      async () => ((await ok<KnowledgeSearchPage>(user, "knowledge.search", { query })).passages.length),
      (found) => found >= count,
      `indexed passages for "${query}" >= ${count}`,
    );
  }

  async function join(id: string, code: string) {
    const { join: joined } = await ok<{ join: JoinAnswer }>(id, "meet.session.join", { code, clientKind: "page" });
    assert.equal(joined.admission.outcome, "admit", `${id} should be admitted: ${JSON.stringify(joined)}`);
    const client = await signalingClient(t, port, who[id], { callId: joined.call.id, endpointId: joined.endpoint!, mediaEpoch: joined.call.mediaEpoch });
    await client.ok("session.open", { grant: joined.grant! });
    const transports = await client.transports(device(opus));
    const microphone = (await client.ok("producer.create", { transport: transports.send, source: "microphone", rtpParameters: track(opus) })).producer;
    const live = () => (client.received as unknown as SignalingLive[]).filter((m) => m.event === "live").flatMap((m) => m.messages);
    const captions = () => live().filter((m): m is { type: "caption"; caption: Caption } => m.type === "caption").map((m) => m.caption);
    const sourceUpdates = () => live().filter((m): m is { type: "sources.updated"; answer: string; at: number } => m.type === "sources.updated");
    return { call: joined.call.id, participant: joined.participant, endpoint: joined.endpoint!, client, microphone: microphone as string, captions, sourceUpdates };
  }

  return { app, voice, who, as, ok, join, eventually, waitIndexed, registry: () => registry };
}

for (const engine of ["sqlite", "postgres"] as const) {
  test(`${engine}: HAT-47, HAT-48, HAT-49: voice & in-call message Q&A with Sources panel, per-reader link redaction, "I don't know" & open question in minutes (HTTP & MCP)`, async (t) => {
    const ws = await workspace(t, engine);

    // Create a pricing doc shared with Ada, Bob and Carol, and wait for Knowledge indexing.
    const plan = await ws.ok<{ id: string }>("ada", "office.document.create", {
      kind: "doc", name: "Pricing Plan", text: "Starter plan pricing is 29 dollars per seat.",
    });
    for (const id of ["bob", "carol"]) {
      await ws.ok("ada", "drive.access.grant", { id: plan.id, subject: { kind: "user", id }, role: "viewer" });
    }
    await ws.waitIndexed("bob", "pricing", 1);

    // Also create a meeting-attached file to verify attached-file grounding.
    const spec = await ws.ok<{ id: string }>("ada", "office.document.create", {
      kind: "doc", name: "Launch Brief", text: "Launch date is October 15.",
    });
    for (const id of ["bob", "carol"]) {
      await ws.ok("ada", "drive.access.grant", { id: spec.id, subject: { kind: "user", id }, role: "viewer" });
    }

    const { meeting } = await ws.ok<{ meeting: { id: string; code: string } }>("ada", "meet.meeting.create", {
      title: "Pricing Review", invitees: ["bob", "carol"], files: [spec.id],
    });
    const ada = await ws.join("ada", meeting.code);
    const bob = await ws.join("bob", meeting.code);
    const carol = await ws.join("carol", meeting.code);
    const call = ada.call;

    // Appoint Mochi with notes=true and hear=true so live transcript feeds minutes later.
    await ws.ok("ada", "meet.agent.appoint", { call, hear: true, notes: true });
    await ws.ok("carol", "meet.captions.set", { call, on: true });
    await ws.eventually(() => ws.voice.hears(carol.participant), Boolean, "Carol's microphone is heard");
    await ws.ok("ada", "admin.setting.change", { key: "copilot.callTurnPauseMs", value: 120, expectedVersion: 0 });

    // Check MCP tool catalog exposes meet_agent_ask, meet_sources_list, meet_openquestion_add without top-level oneOf/anyOf/allOf.
    const mcpTools: { name: string; inputSchema: Record<string, unknown> }[] = [];
    let cursor: string | undefined;
    do {
      const page = await ws.app.mcp("tools/list", cursor ? { cursor } : {}, ws.who.bob);
      mcpTools.push(...page.body.result.tools);
      cursor = page.body.result.nextCursor;
    } while (cursor);
    for (const expected of ["meet_agent_ask", "meet_sources_list", "meet_openquestion_add"]) {
      const tool = mcpTools.find((entry) => entry.name === expected);
      assert.ok(tool, `MCP tool ${expected} should be listed`);
      for (const forbidden of ["oneOf", "anyOf", "allOf"]) assert.equal(forbidden in tool.inputSchema, false, `${expected} has top-level ${forbidden}`);
    }

    // HAT-47: Carol asks aloud what the plan says about pricing -> call-loop searches sources_for_everyone_here -> speaks naming source -> Sources panel updated live!
    await setSpeechSay("Mochi, what does the plan say about pricing?");
    await scriptChat("gpt-4.1", [
      { toolCalls: [{ id: "tc1", name: "sources_for_everyone_here", arguments: { query: "pricing" } }] },
      { text: "According to Pricing Plan, starter pricing is 29 dollars per seat." },
    ]);
    assert.equal(ws.voice.speak(carol.participant, 500), 1);

    const spokenCaption = await ws.eventually(
      () => carol.captions().find((c) => c.byAgent && c.text.includes("Pricing Plan") && c.text.includes("29 dollars")),
      Boolean,
      "Mochi speaks grounded answer naming Pricing Plan",
    );
    assert.equal(spokenCaption!.byAgent, true);
    await ws.eventually(() => carol.sourceUpdates().length >= 1, Boolean, "Carol receives live sources.updated over signaling");

    const listedAfterVoice = await ws.ok<{ answers: CallAnswerView[]; openQuestions: CallOpenQuestion[] }>("carol", "meet.sources.list", { call });
    assert.equal(listedAfterVoice.answers.length, 1);
    assert.equal(listedAfterVoice.answers[0].channel, "voice");
    assert.equal(listedAfterVoice.answers[0].status, "answered");
    assert.ok(listedAfterVoice.answers[0].citations.length >= 1, "at least one Pricing Plan citation");
    for (const cit of listedAfterVoice.answers[0].citations) {
      assert.equal(cit.title, "Pricing Plan");
      assert.match(cit.href ?? "", new RegExp(`#/file/${plan.id}`));
    }

    // Revoke Carol's access to Pricing Plan -> Carol's next meet.sources.list redacts every citation while Bob still sees it (AGH-011, HAT-47)!
    await ws.ok("ada", "drive.access.revoke", { id: plan.id, subject: { kind: "user", id: "carol" } });
    const carolAfterRevoke = await ws.ok<{ answers: CallAnswerView[] }>("carol", "meet.sources.list", { call });
    for (const cit of carolAfterRevoke.answers[0].citations) {
      assert.equal(cit.restricted, true);
      assert.equal(cit.href, undefined);
      assert.equal(cit.excerpt, "");
    }
    const bobStillReads = await ws.ok<{ answers: CallAnswerView[] }>("bob", "meet.sources.list", { call });
    assert.equal(bobStillReads.answers[0].citations[0].restricted, undefined);
    assert.equal(bobStillReads.answers[0].citations[0].title, "Pricing Plan");
    // Restore Carol's access for subsequent checks.
    await ws.ok("ada", "drive.access.grant", { id: plan.id, subject: { kind: "user", id: "carol" }, role: "viewer" });

    // HAT-48: Bob writes his question to the agent in in-call messages -> answer posted there with byAgent: true + citations in Sources panel!
    await scriptChat("gpt-4.1", [
      { text: JSON.stringify({ status: "answered", answer: "According to Pricing Plan, starter pricing is 29 dollars per seat.", used: [1] }) },
    ]);
    await ws.ok("bob", "meet.message.post", { call, text: "Mochi, what does the plan say about pricing?" });
    const agentReplyMessage = await ws.eventually(
      async () => (await ws.ok<{ messages: { id: string; byAgent?: boolean; text: string }[] }>("bob", "meet.message.list", { call })).messages.find((m) => m.byAgent && m.text.includes("29 dollars")),
      Boolean,
      "Mochi posts grounded answer in in-call messages",
    );
    assert.equal(agentReplyMessage!.byAgent, true);

    // Also test direct MCP call to meet_agent_ask grounded in attached file ("Launch Brief").
    await scriptChat("gpt-4.1", [
      { text: JSON.stringify({ status: "answered", answer: "According to Launch Brief, launch date is October 15.", used: [1] }) },
    ]);
    const mcpAsk = await ws.app.mcp("tools/call", { name: "meet_agent_ask", arguments: { call, question: "What is the launch date?", replyIn: "message" } }, ws.who.bob);
    assert.equal(mcpAsk.status, 200, JSON.stringify(mcpAsk.body));
    const mcpAskPayload = JSON.parse(mcpAsk.body.result.content[0].text) as { answer: CallAnswerView };
    assert.equal(mcpAskPayload.answer.status, "answered");
    assert.match(mcpAskPayload.answer.answer, /October 15/);
    assert.ok(mcpAskPayload.answer.citations.some((c) => c.title === "Launch Brief"));

    // HAT-49: Question no source answers -> agent says it does not know and offers to note it -> noted over MCP -> appears in generated meeting minutes!
    await scriptChat("gpt-4.1", [
      { text: JSON.stringify({ status: "unknown", answer: "", used: [] }) },
    ]);
    const { answer: unknown } = await ws.ok<{ answer: CallAnswerView }>("bob", "meet.agent.ask", {
      call, question: "What is our Q5 Mars budget?", replyIn: "message",
    });
    assert.equal(unknown.status, "unknown");
    assert.match(unknown.answer, /don't know/i);
    assert.equal(unknown.offeredOpenQuestion, true);
    assert.deepEqual(unknown.citations, []);

    const mcpNote = await ws.app.mcp("tools/call", {
      name: "meet_openquestion_add",
      arguments: { call, question: "What is our Q5 Mars budget?", answerId: unknown.id },
    }, ws.who.bob);
    assert.equal(mcpNote.status, 200, JSON.stringify(mcpNote.body));
    const notedPayload = JSON.parse(mcpNote.body.result.content[0].text) as { openQuestion: CallOpenQuestion };
    assert.equal(notedPayload.openQuestion.question, "What is our Q5 Mars budget?");

    const sourcesOverMcp = await ws.app.mcp("tools/call", { name: "meet_sources_list", arguments: { call } }, ws.who.carol);
    const sourcesParsed = JSON.parse(sourcesOverMcp.body.result.content[0].text) as { answers: CallAnswerView[]; openQuestions: CallOpenQuestion[] };
    assert.ok(sourcesParsed.openQuestions.some((q) => q.question === "What is our Q5 Mars budget?"));
    assert.equal(sourcesParsed.answers.find((a) => a.id === unknown.id)?.openQuestionId, notedPayload.openQuestion.id);

    // End the call so the kept live transcript becomes ready, generate minutes, and verify the open question is listed!
    await ws.ok("ada", "rtc.call.end", { call });
    const transcript = await ws.eventually(
      async () => {
        const res = await ws.as("ada")("transcription.transcript.find", { call });
        return res.status === 200 ? (res.body as { transcript?: string }).transcript : undefined;
      },
      Boolean,
      "kept live transcript exists for ended call",
    );
    const loadedTranscript = await ws.eventually(
      async () => ws.ok<{ state: string; revision: number; segments: { segmentId: string }[] }>("ada", "transcription.transcript.get", { transcript: transcript! }),
      (tr) => tr.state === "ready" && tr.segments.length > 0,
      "live transcript is ready with segments",
    );
    await scriptChat("gpt-4.1", [
      { text: JSON.stringify({ items: [{ kind: "topic", text: "Reviewed starter pricing.", segments: [loadedTranscript.segments[0].segmentId], due: null }] }) },
    ]);
    const { summary } = await ws.ok<{ summary: string }>("ada", "minutes.summary.generate", { transcript: transcript! });
    const minutes = await ws.eventually(
      async () => ws.ok<{ state: string; openQuestions?: CallOpenQuestion[] }>("ada", "minutes.summary.get", { summary }),
      (m) => m.state === "ready",
      "meeting minutes generated",
    );
    assert.ok(minutes.openQuestions?.some((q) => q.question === "What is our Q5 Mars budget?"), "minutes list the noted open question (HAT-49)");
    const exported = await ws.ok<{ markdown: string }>("ada", "minutes.summary.export", { summary });
    assert.match(exported.markdown, /## Open questions/);
    assert.match(exported.markdown, /Q5 Mars budget/);
  });

  test(`${engine}: HAT-05, HAT-06, HAT-50: AX2 guest blocking, mid-answer join withholding, private pair-safe answers excluded from public Sources & minutes, and held/stopped refusal`, async (t) => {
    const ws = await workspace(t, engine);

    // 1. Confidential file readable by Ada & Bob ONLY (NOT guest Gus).
    const secret = await ws.ok<{ id: string }>("ada", "office.document.create", {
      kind: "doc", name: "Confidentialforecast", text: "Quartzline revenue was 4.2 million.",
    });
    await ws.ok("ada", "drive.access.grant", { id: secret.id, subject: { kind: "user", id: "bob" }, role: "viewer" });
    // 2. Ada-only private file (neither Bob nor Gus may read).
    const adaOnly = await ws.ok<{ id: string }>("ada", "office.document.create", {
      kind: "doc", name: "AdaPersonalNotes", text: "Ada secret compensation is 999k.",
    });
    // 3. Bob-only private file (Ada cannot read).
    // A short numeric code can also occur in the answer's timestamp or random IDs.
    const checklistCode = "Saffron-7319";
    const bobOnly = await ws.ok<{ id: string }>("bob", "office.document.create", {
      kind: "doc", name: "BobPersonalMemo", text: `Bob private checklist code ${checklistCode}.`,
    });
    await ws.waitIndexed("bob", "Quartzline", 1);
    await ws.waitIndexed("ada", "compensation", 1);
    await ws.waitIndexed("bob", "checklist", 1);

    const { meeting } = await ws.ok<{ meeting: { id: string; code: string } }>("ada", "meet.meeting.create", {
      title: "Board Prep", access: "restricted", invitees: ["bob", "gus"], guests: true,
    });
    const ada = await ws.join("ada", meeting.code);
    const bob = await ws.join("bob", meeting.code);
    const gus = await ws.join("gus", meeting.code);
    const call = ada.call;

    await ws.ok("ada", "meet.agent.appoint", { call, hear: true, notes: true, admitRule: { invited: false, organization: false } });
    await ws.eventually(() => ws.voice.hears(bob.participant), Boolean, "Bob's mic is heard");

    const assertNoSecretLeak = (blob: string) => {
      for (const hidden of ["4.2 million", "Confidentialforecast", secret.id]) {
        assert.equal(blob.includes(hidden), false, `leaked ${hidden} in ${blob.slice(0, 300)}`);
      }
    };

    // HAT-05: Gus is present -> Bob asks publicly for Quartzline revenue -> withheld without calling model or leaking file name/text!
    const beforeCalls = (await modelRequests()).length;
    const { answer: withGuest } = await ws.ok<{ answer: CallAnswerView }>("bob", "meet.agent.ask", {
      call, question: "What was Quartzline revenue?", replyIn: "message",
    });
    assert.equal(withGuest.status, "withheld");
    assert.equal(withGuest.answer, "I cannot answer that here.");
    assert.deepEqual(withGuest.citations, []);
    assert.equal((await modelRequests()).length, beforeCalls, "no model call when only unreadable sources matched");
    assertNoSecretLeak(JSON.stringify(withGuest));
    assertNoSecretLeak(JSON.stringify(await ws.ok("gus", "meet.sources.list", { call })));
    assertNoSecretLeak(JSON.stringify(await ws.ok("gus", "meet.message.list", { call })));

    // HAT-50: While Gus is STILL in the call, Bob asks in PRIVATE about Quartzline revenue!
    // Both Ada and Bob can read Confidentialforecast -> Bob alone gets the private answer!
    const spokenBefore = ws.voice.spoken().length;
    await scriptChat("gpt-4.1", [
      { text: JSON.stringify({ status: "answered", answer: "According to Confidentialforecast, Quartzline revenue was 4.2 million.", used: [1] }) },
    ]);
    const { answer: privAnswer } = await ws.ok<{ answer: CallAnswerView }>("bob", "meet.agent.ask", {
      call, question: "What was Quartzline revenue?", private: true,
    });
    assert.equal(privAnswer.visibility, "private");
    assert.equal(privAnswer.channel, "private");
    assert.equal(privAnswer.status, "answered");
    assert.match(privAnswer.answer, /4\.2 million/);
    assert.equal(privAnswer.citations.length, 1);
    assert.equal(privAnswer.citations[0].title, "Confidentialforecast");
    assert.equal(ws.voice.spoken().length, spokenBefore, "private answer is NEVER spoken aloud");

    // Private answer with replyIn: "voice" is refused!
    const badVoicePrivate = await ws.as("bob")("meet.agent.ask", { call, question: "Secret?", private: true, replyIn: "voice" });
    assert.equal(badVoicePrivate.status, 400);

    // Private answer is visible ONLY to Bob, NEVER to Ada or Gus, and NEVER in public messages or open questions!
    const bobSources = await ws.ok<{ answers: CallAnswerView[]; privateAnswers?: CallAnswerView[] }>("bob", "meet.sources.list", { call, includePrivate: true });
    assert.equal(bobSources.privateAnswers?.length, 1);
    assert.equal(bobSources.privateAnswers?.[0].id, privAnswer.id);
    assert.equal(bobSources.answers.some((a) => a.id === privAnswer.id), false);

    for (const other of ["ada", "gus"] as const) {
      const otherSources = await ws.ok<{ answers: CallAnswerView[]; privateAnswers?: CallAnswerView[] }>(other, "meet.sources.list", { call, includePrivate: true });
      assert.deepEqual(otherSources.privateAnswers, [], `${other} must never see Bob's private answers`);
      assertNoSecretLeak(JSON.stringify(otherSources));
    }
    assertNoSecretLeak(JSON.stringify(await ws.ok("gus", "meet.message.list", { call })));
    assert.equal((await ws.as("bob")("meet.openquestion.add", { call, question: "Quartzline?", answerId: privAnswer.id })).status, 404, "private answer cannot be noted as public open question");

    // HAT-50 pair safety: Bob asks in private about Ada's private file -> withheld/unknown, ZERO leak of 999k / AdaPersonalNotes!
    const { answer: privAdaOnly } = await ws.ok<{ answer: CallAnswerView }>("bob", "meet.agent.ask", {
      call, question: "What is Ada secret compensation?", private: true,
    });
    assert.notEqual(privAdaOnly.status, "answered");
    assert.equal(JSON.stringify(privAdaOnly).includes("999k"), false);
    assert.equal(JSON.stringify(privAdaOnly).includes("AdaPersonalNotes"), false);
    assert.equal(JSON.stringify(privAdaOnly).includes(adaOnly.id), false);

    // HAT-50 pair safety: Bob asks in private about Bob's own private file (Ada cannot read) -> points Bob to his own agent!
    const { answer: privBobOnly } = await ws.ok<{ answer: CallAnswerView }>("bob", "meet.agent.ask", {
      call, question: "What is Bob private checklist code?", private: true,
    });
    assert.equal(privBobOnly.status, "unknown");
    assert.match(privBobOnly.answer, /own Workspace Agent/i);
    const privateReply = JSON.stringify(privBobOnly);
    assert.equal(privateReply.includes(checklistCode), false);
    assert.equal(privateReply.includes("BobPersonalMemo"), false);
    assert.equal(privateReply.includes(bobOnly.id), false);

    // HAT-06: Gus leaves the call -> Bob asks publicly again -> answered with citation!
    await ws.ok("gus", "rtc.call.leave", { call, endpoint: gus.endpoint });
    await scriptChat("gpt-4.1", [
      { text: JSON.stringify({ status: "answered", answer: "According to Confidentialforecast, Quartzline revenue was 4.2 million.", used: [1] }) },
    ]);
    const { answer: afterGusLeft } = await ws.ok<{ answer: CallAnswerView }>("bob", "meet.agent.ask", {
      call, question: "What was Quartzline revenue?", replyIn: "message",
    });
    assert.equal(afterGusLeft.status, "answered");
    assert.match(afterGusLeft.answer, /4\.2 million/);
    assert.equal(afterGusLeft.citations.length, 1);
    assert.equal(afterGusLeft.citations[0].title, "Confidentialforecast");

    // Mid-answer join withholding: while the model is generating Bob's public answer, Gus joins mid-call -> final recheck withholds!
    let gusJoinedMidAnswer = false;
    onChatHook = async () => {
      if (!gusJoinedMidAnswer) {
        gusJoinedMidAnswer = true;
        await ws.join("gus", meeting.code);
      }
    };
    await scriptChat("gpt-4.1", [
      { text: JSON.stringify({ status: "answered", answer: "Quartzline revenue was 4.2 million.", used: [1] }) },
    ]);
    const { answer: midJoin } = await ws.ok<{ answer: CallAnswerView }>("bob", "meet.agent.ask", {
      call, question: "What was Quartzline revenue?", replyIn: "message",
    });
    onChatHook = undefined;
    assert.equal(gusJoinedMidAnswer, true, "Gus joined mid-answer during model generation");
    assert.equal(midJoin.status, "withheld", "mid-answer join by Gus must withhold the answer");
    assert.equal(midJoin.answer, "I cannot answer that here.");
    assert.deepEqual(midJoin.citations, []);
    assertNoSecretLeak(JSON.stringify(midJoin));

    // B1: meet.agent.say MUST check citation.sourceResource against the call audience (even when sources & citation.resource are omitted)!
    const ttsBeforeB1 = ws.voice.spoken().length;
    const sayUnreadableSourceRes = await ws.as("ada")("meet.agent.say", {
      call,
      text: "Leaking Confidentialforecast via sourceResource.",
      answer: {
        question: "What was Quartzline revenue?",
        citations: [{
          id: "c-unreadable",
          kind: "file",
          title: "Confidentialforecast",
          excerpt: "Quartzline revenue was 4.2 million.",
          sourceResource: { workspace: "default", type: "drive.file", id: secret.id },
        }],
      },
    });
    assert.equal(sayUnreadableSourceRes.status, 403, `B1: unreadable citation.sourceResource must be refused: ${JSON.stringify(sayUnreadableSourceRes.body)}`);
    assert.equal(ws.voice.spoken().length, ttsBeforeB1, "B1: zero TTS calls on unreadable citation.sourceResource");

    // B3: Non-appointed participant (bob) calling meet.agent.say with an answer payload is refused 403!
    const bobSay = await ws.as("bob")("meet.agent.say", {
      call,
      text: "Bob spoofing Mochi.",
      answer: { question: "Spoofed?", citations: [] },
    });
    assert.equal(bobSay.status, 403, `B3: non-appointed participant must be refused 403 on meet.agent.say: ${JSON.stringify(bobSay.body)}`);
    assert.equal(ws.voice.spoken().length, ttsBeforeB1, "B3: zero TTS calls on unauthorized meet.agent.say");

    // B3: Outsider (dave, not in the call) AND waiting-room participant (carol, knocked on restricted meeting) are refused on ask, sources.list, and openquestion.add!
    for (const [label, user] of [["outsider", "dave"] as const]) {
      assert.equal((await ws.as(user)("meet.agent.ask", { call, question: "Outsider Q?" })).status, 404, `B3: ${label} refused on meet.agent.ask`);
      assert.equal((await ws.as(user)("meet.sources.list", { call })).status, 404, `B3: ${label} refused on meet.sources.list`);
      assert.equal((await ws.as(user)("meet.openquestion.add", { call, question: "Outsider open Q?" })).status, 404, `B3: ${label} refused on meet.openquestion.add`);
    }
    const carolKnock = await ws.ok<{ join: JoinAnswer }>("carol", "meet.session.join", { code: meeting.code, clientKind: "page" });
    assert.equal(carolKnock.join.admission.outcome, "wait", "Carol is in the waiting room (not admitted)");
    assert.equal((await ws.as("carol")("meet.agent.ask", { call, question: "Waiting Q?" })).status, 404, "B3: waiting participant refused on meet.agent.ask");
    assert.equal((await ws.as("carol")("meet.sources.list", { call })).status, 404, "B3: waiting participant refused on meet.sources.list");
    assert.equal((await ws.as("carol")("meet.openquestion.add", { call, question: "Waiting open Q?" })).status, 404, "B3: waiting participant refused on meet.openquestion.add");

    // B2: meet.agent.ask({ replyIn: "voice" }) MUST enforce AX1 delegation lists (refused when meet.agent.say is on `never`, zero TTS calls)!
    const beforeVoicePolicy = await ws.ok<{ delegation: AgentDelegation }>("ada", "meet.agent.get", { call });
    const currentDelegation = beforeVoicePolicy.delegation;
    // Positive check first: while meet.agent.say is on `free`, replyIn: "voice" succeeds via capability pipeline.
    await ws.ok("ada", "meet.message.post", { call, text: "Agenda item: review shipping milestone on Friday." });
    await scriptChat("gpt-4.1", [
      { text: JSON.stringify({ status: "answered", answer: "The shipping milestone review is on Friday.", used: [1] }) },
    ]);
    const voiceAllowed = await ws.ok<{ answer: CallAnswerView }>("bob", "meet.agent.ask", {
      call, question: "When is the shipping milestone review?", replyIn: "voice",
    });
    assert.equal(voiceAllowed.answer.channel, "voice");
    assert.ok(voiceAllowed.answer.utteranceId, "voice reply produced an utterance when meet.agent.say is free");

    // Move meet.agent.say to `never` -> meet.agent.ask({ replyIn: "voice" }) is refused 403 with zero TTS calls!
    const updatedLists = {
      free: currentDelegation.free.filter((cap) => cap !== "meet.agent.say"),
      ask: currentDelegation.ask.filter((cap) => cap !== "meet.agent.say"),
      never: [...new Set([...currentDelegation.never, "meet.agent.say"])],
    };
    const updatedAppt = await ws.ok<{ delegation: AgentDelegation }>("ada", "meet.agent.update", {
      call, revision: currentDelegation.revision, lists: updatedLists,
    });
    const ttsBeforeNever = ws.voice.spoken().length;
    await scriptChat("gpt-4.1", [
      { text: JSON.stringify({ status: "answered", answer: "The shipping milestone review is on Friday.", used: [1] }) },
    ]);
    const voiceBlocked = await ws.as("bob")("meet.agent.ask", {
      call, question: "When is the shipping milestone review?", replyIn: "voice",
    });
    assert.equal(voiceBlocked.status, 403, `B2: replyIn: voice must be refused 403 when meet.agent.say is on never: ${JSON.stringify(voiceBlocked.body)}`);
    assert.equal(ws.voice.spoken().length, ttsBeforeNever, "B2: zero TTS calls when meet.agent.say is on never");

    // Held and stopped agent refusal (including B3: held appointed agent refused on meet.openquestion.add, and forged actor.id rejected)!
    await ws.ok("ada", "meet.agent.hold", { call });
    const whileHeld = await ws.as("bob")("meet.agent.ask", { call, question: "Any update?" });
    assert.equal(whileHeld.status, 409, "held agent refuses meet.agent.ask");

    const heldAgentCtx: ExecutionContext = withAppointment({
      workspace: "default",
      role: "owner",
      actor: { id: "ada", name: "Ada", kind: "person", agent: { id: updatedAppt.delegation.agent.id, name: updatedAppt.delegation.agent.name } },
      scopes: ["read", "write"],
      channel: "page",
      requestId: randomUUID(),
    }, updatedAppt.delegation);
    await assert.rejects(
      ws.registry().execute("meet.openquestion.add", { call, question: "Held agent question?" }, heldAgentCtx),
      (err: unknown) => err instanceof WorkspaceError && err.code === "forbidden",
      "B3: held appointed agent must be refused 403 forbidden on meet.openquestion.add",
    );

    // Forged actor.id (dave carrying Ada's appointmentMark & agent.id while not in the call) must NOT pass isAppointedAgent!
    const forgedAgentCtx: ExecutionContext = withAppointment({
      workspace: "default",
      role: "member",
      actor: { id: "dave", name: "Dave", kind: "person", agent: { id: updatedAppt.delegation.agent.id, name: updatedAppt.delegation.agent.name } },
      scopes: ["read", "write"],
      channel: "page",
      requestId: randomUUID(),
    }, updatedAppt.delegation);
    await assert.rejects(
      ws.registry().execute("meet.openquestion.add", { call, question: "Forged actor question?" }, forgedAgentCtx),
      (err: unknown) => err instanceof WorkspaceError && (err.code === "forbidden" || err.code === "not_found"),
      "B3: mismatched actor.id must not be accepted as appointed agent on meet.openquestion.add",
    );

    await ws.ok("ada", "meet.agent.stop", { call });
    const whileStopped = await ws.as("bob")("meet.agent.ask", { call, question: "Any update?" });
    assert.equal(whileStopped.status, 404, "stopped agent refuses meet.agent.ask");
  });
}
