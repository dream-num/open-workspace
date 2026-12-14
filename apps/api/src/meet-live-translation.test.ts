import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import { setTimeout as wait } from "node:timers/promises";
import { after, before, beforeEach, test, type TestContext } from "node:test";
import type { JoinAnswer } from "@open-workspace/core/call";
import type { Transcript } from "@open-workspace/core/call-artifacts";
import type { Caption, SignalingLive, SpokenInterpretation } from "@open-workspace/core/call-agent";
import type { CallTranslationState, TranslatedCaptionsResult } from "@open-workspace/core/call-translation";
import type { CatalogEntry } from "@open-workspace/core/capability";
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
 * Live translation and spoken interpretation in a call (MA11; docs/requirements-agent-host.md: AGH-195 to AGH-197,
 * AGH-303; HAT-68 to HAT-70), over HTTP, MCP and live signaling on both SQLite and PostgreSQL.
 *
 * Uses the repository's stand-in media service, call voice service, speech recognition/synthesis stand-in
 * (`tests/support/speech-stub.mjs`) and text/translation stand-in (`tests/support/model-stub.mjs`).
 */

const SAID = "Remind the team about the review on Friday.";
const AGENT_SAID = "Welcome everyone, let us begin the review.";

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

const modelRequests = async () =>
  (await (await fetch(`http://127.0.0.1:${llm.port}/stub/requests`)).json() as { path: string; model?: string; messages?: { role: string; content: string }[] }[])
    .filter((entry) => entry.path === "/v1/chat/completions");

const speechSynthesisRequests = async () =>
  (await (await fetch(`http://127.0.0.1:${speech.port}/stub/requests`)).json() as { path: string; input?: string; language?: string; voice?: string }[])
    .filter((entry) => entry.path === "/v1/audio/speech");

async function workspace(
  t: TestContext,
  engine: "sqlite" | "postgres",
  options: { enableTranslator?: boolean; chatOnly?: boolean; enableInterpretationSpeech?: boolean; enableAgentSpeech?: boolean; voice?: boolean } = {},
) {
  const pg = engine === "postgres" ? await startTestPostgres() : undefined;
  const secret = randomBytes(32).toString("hex");
  const voiceSecret = randomBytes(32).toString("hex");
  const media = await mediaStandIn(t, secret, { addresses: ["203.0.113.10"], protocols: ["udp"], ports: { first: 44000, last: 44001 }, webRtcServer: true });
  const voice = await callVoiceStandIn(t, voiceSecret, { sendsTo: (target) => media.sendsTo(target) });
  let accounts!: AgentAccounts;
  let registry!: CapabilityRegistry;
  const probe: ServerModule = {
    manifest: { id: "translationprobe", platform: PLATFORM_API, version: "1.0.0", testing: true, requires: [AGENT_ACCOUNTS, CAPABILITIES] },
    start(_ctx, services) {
      accounts = services.get(AGENT_ACCOUNTS);
      registry = services.get(CAPABILITIES);
      return {};
    },
  };
  const app = await accountsServer(t, {
    WORKSPACE_TESTING: "1",
    WORKSPACE_RTC_MEETING_PARTICIPANTS: "25",
    WORKSPACE_RTC_GRANT_KEY: "synthetic-grant-key-used-only-in-live-translation-tests",
    WORKSPACE_MODULES: "organization,authorization,admin,rtc,meet,recording,models,transcription,translation,translationprobe",
    WORKSPACE_WORKER: "embedded",
    WORKSPACE_WORKER_INTERVAL: "50",
    WORKSPACE_RTC_MEDIA_TIMEOUT_SECONDS: "1",
    WORKSPACE_RTC_MEDIA_URL: media.url,
    WORKSPACE_RTC_MEDIA_SECRET: secret,
    ...(options.voice !== false && { WORKSPACE_RTC_CALL_VOICE_URL: voice.url, WORKSPACE_RTC_CALL_VOICE_SECRET: voiceSecret }),
    ...(pg && { WORKSPACE_DATABASE: "postgres", WORKSPACE_DATABASE_URL: await pg.database() }),
  }, [...installed, probe]).finally(() => { if (pg) t.after(() => pg.stop()); });
  await app.server.app.listen({ port: 0, host: "127.0.0.1" });
  const { port } = app.server.app.server.address() as AddressInfo;

  const who: Record<string, Headers> = {
    ada: await app.person("ada", "owner"),
    bob: await app.person("bob", "member"),
    cho: await app.person("cho", "member"),
    dan: await app.person("dan", "member"),
    erin: await app.person("erin", "member"),
    gus: await app.person("gus", "guest"),
  };
  await app.database.accounts.addAdministrator("ada@example.com", Date.now());
  await app.database.accounts.claimAdministrator("ada@example.com", "ada");

  // Second organization for cross-workspace isolation checks.
  await app.organization("other-org", "Other Org");
  who.outsider = await app.person("outsider", "owner", "other-org");

  const mochi = await accounts.open("default", { id: "ada", name: "ada" }, "Mochi");
  const bobAgent = await accounts.open("default", { id: "bob", name: "bob" }, "Echo");
  const acting = (person: string, agent: { id: string; label: string }): ExecutionContext => ({
    workspace: "default",
    actor: { id: person, name: person, kind: "person", agent: { id: agent.id, name: agent.label } },
    scopes: ["read", "write"],
    channel: "http",
    requestId: randomUUID(),
  });

  const raw = (as: string) => (id: string, input: object) => app.capability(id, input, who[as]);
  const http = async <T = any>(id: string, input: object, as: string): Promise<T> => {
    const answer = await app.capability(id, input, who[as]);
    assert.equal(answer.status, 200, `${id} as ${as}: ${JSON.stringify(answer.body)}`);
    return answer.body as T;
  };
  const tool = async <T = any>(id: string, input: object, as: string): Promise<T> => {
    const { body } = await app.mcp("tools/call", { name: id.replaceAll(".", "_"), arguments: input }, who[as]);
    assert.ok(body.result && !body.result.isError, `${id} over MCP as ${as}: ${JSON.stringify(body)}`);
    let text = body.result.content[0].text;
    let cursor = body.result.structuredContent?.cursor;
    while (cursor) {
      const page = (await app.mcp("tools/call", { name: "workspace_result_continue", arguments: { cursor } }, who[as])).body.result;
      assert.ok(page && !page.isError, page?.content[0].text);
      text += page.content[0].text;
      cursor = page.structuredContent?.cursor;
    }
    return JSON.parse(text) as T;
  };
  const mcpTools = async (as: string): Promise<string[]> => {
    const names: string[] = [];
    let cursor: string | undefined;
    do {
      const { body } = await app.mcp("tools/list", cursor ? { cursor } : {}, who[as]);
      names.push(...(body.result.tools as { name: string }[]).map((entry) => entry.name));
      cursor = body.result.nextCursor;
    } while (cursor);
    return names;
  };
  const catalogEntry = async (as: string, capability: string) => {
    const response = await app.call("GET", "/workspace-api/capabilities", undefined, who[as]);
    assert.equal(response.status, 200, JSON.stringify(response.body));
    return (response.body as CatalogEntry[]).find((entry) => entry.id === capability);
  };
  const refused = async (id: string, input: object, as: string, statuses: number[], says?: RegExp) => {
    const answer = await app.capability(id, input, who[as]);
    assert.ok(statuses.includes(answer.status), `${id} HTTP as ${as} expected ${statuses}, got ${answer.status}: ${JSON.stringify(answer.body)}`);
    if (says) assert.match(JSON.stringify(answer.body), says);
    const { body } = await app.mcp("tools/call", { name: id.replaceAll(".", "_"), arguments: input }, who[as]);
    assert.ok(body.result?.isError || body.error, `${id} MCP as ${as} was not refused: ${JSON.stringify(body)}`);
  };

  // Always configure live speech recognition so captions can run.
  const speechConn = await http<{ id: string }>("models.connection.create", {
    preset: "openai", name: "Speech stand-in", address: speech.url, key: "stub-speech-key-for-tests", limits: { concurrency: 16, timeoutMs: 30_000 },
  }, "ada");
  assert.equal((await http<{ ok: boolean }>("models.connection.test", { id: speechConn.id }, "ada")).ok, true);
  await http("models.default.set", { kind: "transcription", model: { connection: speechConn.id, model: "gpt-realtime-whisper" } }, "ada");

  const features: string[] = ["transcription.live"];
  if (options.enableTranslator !== false) {
    const llmConn = await http<{ id: string }>("models.connection.create", {
      preset: "openai-compatible", name: "Translator LLM", address: llm.url, key: llm.key,
    }, "ada");
    assert.equal((await http<{ ok: boolean }>("models.connection.test", { id: llmConn.id }, "ada")).ok, true);
    await http("models.default.set", { kind: "translation", model: { connection: llmConn.id, model: "gpt-4.1-mini" } }, "ada");
    features.push(options.chatOnly ? "translation.chat" : "meet.captionTranslation");
  }
  if (options.enableInterpretationSpeech || options.enableAgentSpeech) {
    await http("models.default.set", { kind: "speech", model: { connection: speechConn.id, model: "tts-1" } }, "ada");
    if (options.enableInterpretationSpeech) features.push("meet.interpretation");
    if (options.enableAgentSpeech) features.push("meet.agentSpeech");
  }
  assert.deepEqual((await turnOnWithDefaults(raw("ada"), features)).sort(), [...features].sort());

  async function join(id: string, code: string) {
    const joined = (await http<{ join: JoinAnswer }>("meet.session.join", { code, clientKind: "page" }, id)).join;
    assert.equal(joined.admission.outcome, "admit", JSON.stringify(joined));
    assert.equal(joined.media.state, "ready", JSON.stringify(joined));
    const client = await signalingClient(t, port, who[id], { callId: joined.call.id, endpointId: joined.endpoint!, mediaEpoch: joined.call.mediaEpoch });
    await client.ok("session.open", { grant: joined.grant! });
    const transports = await client.transports(device(opus));
    const microphone = (await client.ok("producer.create", { transport: transports.send, source: "microphone", rtpParameters: track(opus) })).producer;
    const captions = () => (client.received as unknown as SignalingLive[])
      .filter((m) => m.event === "live").flatMap((m) => m.messages)
      .filter((m): m is { type: "caption"; caption: Caption } => m.type === "caption")
      .map((m) => m.caption);
    const interpretations = () => (client.received as unknown as SignalingLive[])
      .filter((m) => m.event === "live").flatMap((m) => m.messages)
      .filter((m): m is { type: "interpretation"; interpretation: SpokenInterpretation } => m.type === "interpretation")
      .map((m) => m.interpretation);
    return { call: joined.call.id, participant: joined.participant, client, microphone: microphone as string, captions, interpretations };
  }

  async function eventually<T, U extends T>(read: () => Promise<T> | T, holds: (value: T) => value is U, what: string, ms?: number): Promise<U>;
  async function eventually<T>(read: () => Promise<T> | T, holds: (value: T) => boolean, what: string, ms?: number): Promise<T>;
  async function eventually<T>(read: () => Promise<T> | T, holds: (value: T) => boolean, what: string, ms = 15_000): Promise<T> {
    const end = Date.now() + ms;
    for (;;) {
      const value = await read();
      if (holds(value)) return value;
      assert.ok(Date.now() < end, `${what}: ${JSON.stringify(value)}`);
      await wait(50);
    }
  }

  return { app, media, voice, who, mochi, bobAgent, speechConnectionId: speechConn.id, acting, registry: () => registry, raw, http, tool, mcpTools, catalogEntry, refused, join, eventually };
}

test("25 participants share translation and speech work by target language over live signaling", async (t) => {
  const ws = await workspace(t, "sqlite", { enableInterpretationSpeech: true });
  const { meeting } = await ws.http<{ meeting: { code: string } }>("meet.meeting.create", { title: "Two languages", access: "open" }, "ada");
  const ada = await ws.join("ada", meeting.code);
  const call = ada.call;
  const listeners: { session: Awaited<ReturnType<typeof ws.join>>; language: string; interpretation: boolean }[] = [];
  for (let i = 0; i < 24; i++) {
    const id = "listener" + i;
    ws.who[id] = await ws.app.person(id, "member");
    const session = await ws.join(id, meeting.code);
    const language = i % 2 ? "fr" : "zh-CN";
    const interpretation = i % 3 !== 0;
    await ws.http("meet.translation.set", { call, language, interpretation }, id);
    await ws.http("meet.captions.set", { call, on: true }, id);
    listeners.push({ session, language, interpretation });
  }
  await ws.eventually(() => ws.voice.hears(ada.participant), ok => ok, "Ada is heard");
  assert.equal(ws.voice.speak(ada.participant, 1000), 1);
  await ws.eventually(
    () => listeners.filter(({ session, interpretation }) => session.captions().some(c => c.final) && (!interpretation || session.interpretations().length)).length,
    count => count === listeners.length, "All listeners receive their caption and requested audio",
  );
  for (const { session, language, interpretation } of listeners) {
    const text = language + ": " + SAID;
    assert.deepEqual(session.captions().filter(c => c.final).map(c => c.translation?.text), [text]);
    assert.deepEqual(session.interpretations().map(i => i.text), interpretation ? [text] : []);
  }
  assert.equal((await modelRequests()).length, 2);
  assert.equal((await speechSynthesisRequests()).length, 2);
});

for (const engine of ["sqlite", "postgres"] as const) {
  test(`${engine}: quick setup rechecks organization policy before enabling a proposed Meet translator`, async (t) => {
    const ws = await workspace(t, engine, { chatOnly: true });
    await ws.http("admin.setting.change", { key: "workspace.mcpAdministration", value: true, expectedVersion: 0 }, "ada");
    const feature = "meet.captionTranslation";
    const proposal = async () => {
      const plan = await ws.tool<{ features: { id: string; enabled: boolean; proposed: boolean; setupIssue?: string }[] }>("models.feature.list", {}, "ada");
      return plan.features.find(row => row.id === feature)!;
    };
    assert.equal((await proposal()).proposed, true);
    await ws.http("admin.setting.change", {
      key: "models.policy.allowedModels", value: [`${ws.speechConnectionId}/gpt-realtime-whisper`], expectedVersion: 0,
    }, "ada");
    await ws.refused("models.setup.confirm", { features: [feature] }, "ada", [503], /organization allows/);
    const blocked = await proposal();
    assert.match(blocked.setupIssue ?? "", /organization allows/);
    assert.equal(blocked.proposed, false);
    assert.equal(blocked.enabled, false);
  });

  test(`${engine}: Meet uses only its administrator-selected translator and keeps original captions through failures and revocation`, async (t) => {
    const ws = await workspace(t, engine, { chatOnly: true, enableInterpretationSpeech: true });
    const { meeting } = await ws.http<{ meeting: { code: string } }>("meet.meeting.create", { title: "Language routing", access: "open" }, "ada");
    const ada = await ws.join("ada", meeting.code);
    const bob = await ws.join("bob", meeting.code);
    const call = ada.call;
    const state = () => ws.http<CallTranslationState>("meet.translation.get", { call }, "bob");
    const feature = "meet.captionTranslation";
    const { features } = await ws.http<{ features: {
      id: string; version: number; enabled: boolean; uses: { kind: string; model?: { connection: string; model: string } }[];
    }[] }>("models.feature.list", {}, "ada");
    const chat = features.find(item => item.id === "translation.chat")!;
    const meet = features.find(item => item.id === feature)!;
    assert.equal(chat.enabled, true);
    assert.equal(meet.enabled, false);
    assert.deepEqual(meet.uses.map(use => use.kind), ["translation"]);
    assert.notEqual((await state()).translation.state, "ready");
    assert.notEqual((await state()).spokenInterpretation.state, "ready");
    await ws.refused("meet.translation.set", { call, language: "fr" }, "bob", [403, 503]);

    const model = { connection: chat.uses[0].model!.connection, model: "gpt-4.1" };
    assert.notEqual(chat.uses[0].model!.model, model.model);
    const enable = (expectedVersion: number) => ws.http<{ version: number }>("models.feature.enable", {
      feature, expectedVersion, uses: [{ use: feature, model, followsRole: false }],
    }, "ada");
    const enabled = await enable(meet.version);
    await ws.http("meet.translation.set", { call, language: "fr", interpretation: true }, "bob");
    await ws.http("meet.captions.set", { call, on: true }, "bob");
    await ws.eventually(() => ws.voice.hears(ada.participant), ok => ok, "Ada is heard");
    async function speak() {
      const received = bob.captions().filter(c => c.final).length;
      assert.equal(ws.voice.speak(ada.participant, 1000), 1);
      return ws.eventually(() => bob.captions().filter(c => c.final)[received], c => !!c, "Bob receives the next caption");
    }
    assert.equal((await speak()).translation?.text, `fr: ${SAID}`);
    await ws.eventually(() => bob.interpretations().length, count => count === 1, "Bob hears the translation");
    assert.deepEqual((await modelRequests()).map(request => request.model), [model.model]);

    const disabled = await ws.http<{ version: number }>("models.feature.disable", { feature, expectedVersion: enabled.version }, "ada");
    assert.notEqual((await state()).spokenInterpretation.state, "ready");
    const original = await speak();
    assert.equal(original.text, SAID);
    assert.equal(original.translation, undefined);
    const list = () => ws.http<{ captions: Caption[] }>("meet.captions.list", { call }, "bob");
    assert.ok((await list()).captions.every(c => !c.translation), "no cached translations while disabled");
    assert.equal((await modelRequests()).length, 1);
    assert.equal((await speechSynthesisRequests()).length, 1);

    await enable(disabled.version);
    const scripted = await fetch(`http://127.0.0.1:${llm.port}/stub/script`, {
      method: "POST", body: JSON.stringify({ model: model.model, responses: [{ status: 500 }, { status: 500 }] }),
    });
    assert.ok(scripted.ok);
    const degraded = await speak();
    assert.equal(degraded.text, SAID);
    assert.equal(degraded.translation, undefined);
    assert.equal((await speechSynthesisRequests()).length, 1);
    assert.ok((await list()).captions.some(c => c.id === degraded.id && c.text === SAID));
    assert.equal((await speak()).translation?.text, `fr: ${SAID}`);
    await ws.eventually(() => bob.interpretations().length, count => count === 2, "Speech resumes with translation");
    assert.ok((await modelRequests()).every(request => request.model === model.model));
  });

  test(`${engine}: HAT-68, AGH-195, AGH-197: independent per-listener translated captions, deduplication across same-language listeners, and original-language transcript invariant`, async (t) => {
    const ws = await workspace(t, engine, { enableTranslator: true });
    const { meeting } = await ws.http<{ meeting: { id: string; code: string } }>("meet.meeting.create", {
      title: "Global sync", access: "open", languages: { caption: "en-US", transcription: "en-US" },
    }, "ada");
    const ada = await ws.join("ada", meeting.code);
    const bob = await ws.join("bob", meeting.code);
    const cho = await ws.join("cho", meeting.code);
    const dan = await ws.join("dan", meeting.code);
    const call = ada.call;

    // Appoint hosting agent with notes enabled so the kept live transcript records everything said (AGH-114, AGH-197).
    await ws.http("meet.agent.appoint", { call, hear: true, notes: true }, "ada");

    // Each listener chooses their own target language independently (over MCP and HTTP):
    // Ada stays original; Bob and Dan both choose zh-CN (deduplication test); Cho chooses fr.
    const bobSet = await ws.tool<CallTranslationState>("meet.translation.set", { call, language: "zh-CN" }, "bob");
    assert.equal(bobSet.language, "zh-CN");
    assert.equal(bobSet.interpretation, false);
    assert.equal(bobSet.translation.state, "ready");
    assert.deepEqual(bobSet.meetingLanguages, { caption: "en-US", transcription: "en-US" });
    assert.equal(bobSet.transcriptPreservesOriginal, true);

    const choSet = await ws.http<CallTranslationState>("meet.translation.set", { call, language: "fr" }, "cho");
    assert.equal(choSet.language, "fr");
    const danSet = await ws.http<CallTranslationState>("meet.translation.set", { call, language: "zh-CN" }, "dan");
    assert.equal(danSet.language, "zh-CN");

    // Ada's preference was untouched by Bob, Cho and Dan.
    const adaGet = await ws.tool<CallTranslationState>("meet.translation.get", { call }, "ada");
    assert.equal(adaGet.language, undefined);
    assert.deepEqual(adaGet.meetingLanguages, { caption: "en-US", transcription: "en-US" });

    // Declared event `meet.translation.changed` recorded on outbox with `audience: "actor"` and no caption text (B1, AGH-195).
    const outboxEvents = await ws.app.database.work.outbox.list({ workspace: "default", type: "meet.translation.changed", limit: 20 });
    assert.equal(outboxEvents.length, 3);
    assert.ok(outboxEvents.every((event) => event.audience === "actor"), "meet.translation.changed must be restricted to actor audience");

    // Everyone turns on live captions.
    for (const user of ["ada", "bob", "cho", "dan"]) {
      assert.deepEqual(await ws.http("meet.captions.set", { call, on: true }, user), { on: true });
    }
    await ws.eventually(() => ws.voice.hears(ada.participant), (ok) => ok, "Ada's microphone is heard");

    // Ada speaks English.
    assert.equal(ws.voice.speak(ada.participant, 1000), 1);

    // Ada receives original English without translation (HAT-68).
    const adaFinal = await ws.eventually(() => ada.captions().find((c) => c.final), (c): c is Caption => !!c, "Ada reads English");
    assert.equal(adaFinal.text, SAID);
    assert.equal(adaFinal.translation, undefined);

    // Bob and Dan receive Chinese with original English intact one step away (AGH-195, HAT-68).
    const bobFinal = await ws.eventually(() => bob.captions().find((c) => c.final && c.translation?.language === "zh-CN"), (c): c is Caption => !!c, "Bob reads Chinese");
    assert.equal(bobFinal.text, SAID);
    assert.equal(bobFinal.translation?.text, `zh-CN: ${SAID}`);

    const danFinal = await ws.eventually(() => dan.captions().find((c) => c.final && c.translation?.language === "zh-CN"), (c): c is Caption => !!c, "Dan reads Chinese");
    assert.equal(danFinal.text, SAID);
    assert.equal(danFinal.translation?.text, `zh-CN: ${SAID}`);

    // Cho independently receives French with original English intact (HAT-68).
    const choFinal = await ws.eventually(() => cho.captions().find((c) => c.final && c.translation?.language === "fr"), (c): c is Caption => !!c, "Cho reads French");
    assert.equal(choFinal.text, SAID);
    assert.equal(choFinal.translation?.text, `fr: ${SAID}`);

    // Deduplication: Bob + Dan both chose zh-CN -> translator called ONCE for zh-CN, ONCE for fr (2 total calls, not 3!).
    const callsAfterLive = await modelRequests();
    assert.equal(callsAfterLive.length, 2, `Expected exactly 2 translator calls (1 zh-CN + 1 fr), got ${callsAfterLive.length}`);

    // Reading via meet.translation.captions (MCP & HTTP) and meet.captions.list (HTTP) hits the cache (0 additional calls!).
    const bobMcp = await ws.tool<TranslatedCaptionsResult>("meet.translation.captions", { call }, "bob");
    assert.equal(bobMcp.language, "zh-CN");
    assert.equal(bobMcp.captions.length, 1);
    assert.equal(bobMcp.captions[0].text, SAID);
    assert.equal(bobMcp.captions[0].translation?.text, `zh-CN: ${SAID}`);

    const choHttp = await ws.http<{ captions: Caption[] }>("meet.captions.list", { call }, "cho");
    assert.equal(choHttp.captions[0].text, SAID);
    assert.equal(choHttp.captions[0].translation?.text, `fr: ${SAID}`);

    const adaHttp = await ws.http<{ captions: Caption[] }>("meet.captions.list", { call }, "ada");
    assert.equal(adaHttp.captions[0].text, SAID);
    assert.equal(adaHttp.captions[0].translation, undefined);

    assert.equal((await modelRequests()).length, 2, "cached translations prevent redundant model calls");

    // HARD INVARIANT (AGH-197): the kept live transcript stores ONLY what was said in the original spoken language.
    const transcript = await ws.eventually(
      async () => {
        const found = await ws.tool<{ transcript?: string }>("transcription.transcript.find", { call }, "ada");
        if (!found.transcript) return undefined;
        return ws.tool<Transcript>("transcription.transcript.get", { transcript: found.transcript }, "ada");
      },
      (tr): tr is Transcript => !!tr && tr.segments.length >= 1,
      "kept live transcript exists",
    );
    assert.equal(transcript.segments[0].text, SAID);
    assert.doesNotMatch(transcript.segments[0].text, /zh-CN:|fr:/, "kept transcript must never contain translated text");

    // Bob returns to original language (`language: null`).
    const bobCleared = await ws.tool<CallTranslationState>("meet.translation.set", { call, language: null }, "bob");
    assert.equal(bobCleared.language, undefined);
    assert.equal(bobCleared.interpretation, false);
  });

  test(`${engine}: HAT-69, AGH-196: private spoken interpretation for enabled listeners only (human & agent speech), deduplicated TTS, never leaked to others`, async (t) => {
    const ws = await workspace(t, engine, { enableTranslator: true, enableInterpretationSpeech: true, enableAgentSpeech: true });
    const { meeting } = await ws.http<{ meeting: { id: string; code: string } }>("meet.meeting.create", { title: "Interpreted briefing", access: "open" }, "ada");
    const ada = await ws.join("ada", meeting.code);
    const bob = await ws.join("bob", meeting.code);
    const cho = await ws.join("cho", meeting.code);
    const dan = await ws.join("dan", meeting.code);
    const call = ada.call;

    // Appoint hosting agent Mochi so we can also test AGH-196 agent speech interpretation.
    await ws.http("meet.agent.appoint", { call, hear: false }, "ada");

    // Bob and Dan enable Chinese spoken interpretation; Cho enables Chinese captions ONLY (no interpretation); Ada leaves everything off.
    const bobState = await ws.tool<CallTranslationState>("meet.translation.set", { call, language: "zh-CN", interpretation: true }, "bob");
    assert.equal(bobState.language, "zh-CN");
    assert.equal(bobState.interpretation, true);
    assert.equal(bobState.spokenInterpretation.state, "ready");
    await ws.http("meet.translation.set", { call, language: "zh-CN", interpretation: true }, "dan");
    await ws.http("meet.translation.set", { call, language: "zh-CN", interpretation: false }, "cho");
    await ws.http("meet.captions.set", { call, on: true }, "cho");

    // Enabling spoken interpretation automatically starts room hearing even though Bob did not toggle captions.
    await ws.eventually(() => ws.voice.hears(ada.participant), (ok) => ok, "Ada's microphone is heard for interpretation listeners");

    // Ada speaks English.
    assert.equal(ws.voice.speak(ada.participant, 1000), 1);

    // Bob and Dan alone receive private Chinese spoken interpretation marked as machine interpretation (HAT-69).
    const bobInterp = await ws.eventually(() => bob.interpretations().find((i) => i.participant === ada.participant), (i): i is SpokenInterpretation => !!i, "Bob receives spoken interpretation");
    assert.equal(bobInterp.machineInterpretation, true);
    assert.equal(bobInterp.language, "zh-CN");
    assert.equal(bobInterp.text, `zh-CN: ${SAID}`);
    assert.equal(bobInterp.originalText, SAID);
    assert.ok(Buffer.from(bobInterp.audio, "base64").byteLength > 0);

    const danInterp = await ws.eventually(() => dan.interpretations().find((i) => i.participant === ada.participant), (i): i is SpokenInterpretation => !!i, "Dan receives spoken interpretation");
    assert.equal(danInterp.machineInterpretation, true);
    assert.equal(danInterp.text, `zh-CN: ${SAID}`);

    // Cho receives translated captions ONLY, never spoken interpretation; Ada receives neither!
    await ws.eventually(() => cho.captions().find((c) => c.final && c.translation?.language === "zh-CN"), (c) => !!c, "Cho reads Chinese caption");
    assert.deepEqual(cho.interpretations(), [], "Cho did not enable interpretation and hears no change");
    assert.deepEqual(ada.interpretations(), [], "Ada hears no change");

    // TTS deduplication: Bob + Dan both received Chinese interpretation, yet `/v1/audio/speech` was called ONCE!
    const ttsAfterHuman = await speechSynthesisRequests();
    assert.equal(ttsAfterHuman.length, 1, `Expected 1 TTS call for shared zh-CN interpretation, got ${ttsAfterHuman.length}`);
    assert.equal(ttsAfterHuman[0].input, `zh-CN: ${SAID}`);

    // On-demand `meet.translation.interpret` over MCP returns cached interpretation with zero extra TTS calls.
    const onDemand = await ws.tool<SpokenInterpretation>("meet.translation.interpret", { call, caption: bobInterp.captionId }, "bob");
    assert.equal(onDemand.machineInterpretation, true);
    assert.equal(onDemand.text, `zh-CN: ${SAID}`);
    assert.equal((await speechSynthesisRequests()).length, 1, "on-demand interpret reuses cached audio");

    // Hosting agent Mochi speaks English -> Bob receives Chinese machine interpretation with `byAgent: true` (AGH-196).
    await ws.http("meet.agent.say", { call, text: AGENT_SAID, language: "en" }, "ada");
    const agentInterp = await ws.eventually(
      () => bob.interpretations().find((i) => i.byAgent === true),
      (i): i is SpokenInterpretation => !!i,
      "Bob receives spoken interpretation of hosting agent's speech",
    );
    assert.equal(agentInterp.machineInterpretation, true);
    assert.equal(agentInterp.language, "zh-CN");
    const disclosedAgentSaid = `Hello, I am Mochi \u00b7 ada's agent, an AI assistant in this meeting. ${AGENT_SAID}`;
    assert.equal(agentInterp.text, `zh-CN: ${disclosedAgentSaid}`);
    assert.equal(agentInterp.originalText, disclosedAgentSaid);
    assert.deepEqual(ada.interpretations(), [], "Ada still receives zero interpretation messages");
    assert.deepEqual(cho.interpretations(), [], "Cho still receives zero interpretation messages");

    // AGH-026 (B2): captions and live translation are never a tap for an agent acting for a participant.
    const asBobAgent = ws.acting("bob", ws.bobAgent);
    for (const [capability, input] of [
      ["meet.translation.get", { call }],
      ["meet.translation.set", { call, language: "fr" }],
      ["meet.translation.captions", { call }],
      ["meet.translation.interpret", { call, caption: bobInterp.captionId }],
    ] as const) {
      await assert.rejects(
        ws.registry().execute(capability, input, asBobAgent),
        (err: unknown) => err instanceof WorkspaceError && err.code === "forbidden",
        `Agent must be refused 403 on ${capability}`,
      );
    }
  });

  test(`${engine}: HAT-70, security & isolation: unconfigured translator/speech degrade with reasons; outsiders, waiting guests, cross-workspace callers and late joiners are enforced; cleanup on call end`, async (t) => {
    // 1. No translator configured (HAT-70).
    const noTrans = await workspace(t, engine, { enableTranslator: false, enableInterpretationSpeech: false });
    const { meeting: m1 } = await noTrans.http<{ meeting: { id: string; code: string } }>("meet.meeting.create", { title: "No translator", access: "restricted", invitees: ["bob"] }, "ada");
    const ada1 = await noTrans.join("ada", m1.code);
    await noTrans.join("bob", m1.code);

    const state1 = await noTrans.tool<CallTranslationState>("meet.translation.get", { call: ada1.call }, "bob");
    assert.notEqual(state1.translation.state, "ready");
    assert.ok(state1.translation.reason && state1.translation.reason.length > 0, "reason is reported when no translator is configured");
    assert.notEqual(state1.spokenInterpretation.state, "ready");
    assert.ok(state1.spokenInterpretation.reason && state1.spokenInterpretation.reason.length > 0);

    // Setting a target language is refused with the reason (HTTP & MCP).
    await noTrans.refused("meet.translation.set", { call: ada1.call, language: "zh-CN" }, "bob", [403, 503]);

    // Translated captions & interpretation tools are NOT offered on MCP without a translator (HAT-70).
    const bobTools = await noTrans.mcpTools("bob");
    assert.ok(!bobTools.includes("meet_translation_captions"), "meet_translation_captions is withheld without a translator");
    assert.ok(!bobTools.includes("meet_translation_interpret"), "meet_translation_interpret is withheld without a translator");
    const captionsCatalog = await noTrans.catalogEntry("bob", "meet.translation.captions");
    assert.notEqual(captionsCatalog?.availability.state, "ready");
    assert.ok(captionsCatalog?.availability.reason);

    // 2. Translator + speech configured, NO call voice service -> AGH-304 hearing admission refuses `interpretation: true` BEFORE persisting (B3).
    const noVoice = await workspace(t, engine, { enableTranslator: true, enableInterpretationSpeech: true, voice: false });
    const plan = await noVoice.http<{ features: { id: string; setupIssue?: string }[] }>("models.feature.list", {}, "ada");
    for (const id of ["transcription.live", "meet.captionTranslation", "meet.interpretation"]) {
      assert.match(plan.features.find(row => row.id === id)?.setupIssue ?? "", /call voice service/i);
    }
    const { meeting: mNoVoice } = await noVoice.http<{ meeting: { id: string; code: string } }>("meet.meeting.create", { title: "No voice service", access: "restricted", invitees: ["bob"] }, "ada");
    const adaNoVoice = await noVoice.join("ada", mNoVoice.code);
    await noVoice.join("bob", mNoVoice.code);
    const noVoiceLang = await noVoice.http<CallTranslationState>("meet.translation.set", { call: adaNoVoice.call, language: "zh-CN" }, "bob");
    assert.equal(noVoiceLang.language, "zh-CN");
    assert.equal(noVoiceLang.interpretation, false);
    await noVoice.refused("meet.translation.set", { call: adaNoVoice.call, interpretation: true }, "bob", [403, 503]);
    const afterRefusal = await noVoice.http<CallTranslationState>("meet.translation.get", { call: adaNoVoice.call }, "bob");
    assert.equal(afterRefusal.interpretation, false, "failed hearing admission must not persist interpretation: true");

    // 3. Translator configured, NO speech model configured -> translated captions work, spoken interpretation disabled with reason.
    const transOnly = await workspace(t, engine, { enableTranslator: true, enableInterpretationSpeech: false });
    const { meeting: m2 } = await transOnly.http<{ meeting: { id: string; code: string } }>("meet.meeting.create", { title: "Restricted call", access: "restricted", invitees: ["bob", "dan"] }, "ada");
    const ada2 = await transOnly.join("ada", m2.code);
    await transOnly.join("bob", m2.code);
    const call2 = ada2.call;

    const bobLang = await transOnly.tool<CallTranslationState>("meet.translation.set", { call: call2, language: "zh-CN" }, "bob");
    assert.equal(bobLang.language, "zh-CN");
    assert.equal(bobLang.translation.state, "ready");
    assert.notEqual(bobLang.spokenInterpretation.state, "ready");
    assert.ok(bobLang.spokenInterpretation.reason && bobLang.spokenInterpretation.reason.length > 0);
    await transOnly.refused("meet.translation.set", { call: call2, interpretation: true }, "bob", [403, 503]);

    // Waiting-room guest `gus` asks to join (unadmitted) -> refused!
    const waiting = (await transOnly.http<{ join: JoinAnswer }>("meet.session.join", { code: m2.code, clientKind: "page" }, "gus")).join;
    assert.equal(waiting.admission.outcome, "wait");
    await transOnly.refused("meet.translation.get", { call: call2 }, "gus", [403]);
    await transOnly.refused("meet.translation.set", { call: call2, language: "fr" }, "gus", [403]);
    await transOnly.refused("meet.translation.captions", { call: call2 }, "gus", [403]);
    await transOnly.refused("meet.translation.interpret", { call: call2, caption: "c1", language: "fr" }, "gus", [403, 404]);

    // Non-participant member `erin` -> refused!
    await transOnly.refused("meet.translation.get", { call: call2 }, "erin", [403]);
    await transOnly.refused("meet.translation.set", { call: call2, language: "fr" }, "erin", [403]);
    await transOnly.refused("meet.translation.captions", { call: call2 }, "erin", [403]);
    await transOnly.refused("meet.translation.interpret", { call: call2, caption: "c1", language: "fr" }, "erin", [403, 404]);

    // Cross-workspace caller `outsider` -> refused!
    await transOnly.refused("meet.translation.get", { call: call2 }, "outsider", [403, 404]);
    await transOnly.refused("meet.translation.set", { call: call2, language: "fr" }, "outsider", [403, 404]);
    await transOnly.refused("meet.translation.captions", { call: call2 }, "outsider", [403, 404]);
    await transOnly.refused("meet.translation.interpret", { call: call2, caption: "c1", language: "fr" }, "outsider", [403, 404]);

    // Late joiner `dan` joins AFTER Ada spoke -> cannot read or interpret earlier captions (AGH-011).
    await transOnly.http("meet.captions.set", { call: call2, on: true }, "bob");
    await transOnly.eventually(() => transOnly.voice.hears(ada2.participant), (ok) => ok, "Ada's mic heard");
    transOnly.voice.speak(ada2.participant, 1000);
    const bobRead = await transOnly.eventually(
      async () => (await transOnly.http<TranslatedCaptionsResult>("meet.translation.captions", { call: call2 }, "bob")).captions,
      (list) => list.length === 1 && list[0].translation?.text === `zh-CN: ${SAID}`,
      "Bob sees translated caption",
    );
    await transOnly.join("dan", m2.code);
    await transOnly.http("meet.translation.set", { call: call2, language: "es" }, "dan");
    const danCaptions = await transOnly.tool<TranslatedCaptionsResult>("meet.translation.captions", { call: call2 }, "dan");
    assert.deepEqual(danCaptions.captions, [], "late joiner never sees captions spoken before admission");

    // Enable spoken interpretation model on `transOnly` and confirm `meet.translation.interpret` also enforces waiting/outsider/cross-workspace/late-joiner isolation.
    await transOnly.http("models.default.set", { kind: "speech", model: { connection: transOnly.speechConnectionId, model: "tts-1" } }, "ada");
    assert.deepEqual(await turnOnWithDefaults(transOnly.raw("ada"), ["meet.interpretation"]), ["meet.interpretation"]);
    await transOnly.refused("meet.translation.interpret", { call: call2, caption: bobRead[0].id, language: "fr" }, "gus", [403, 404]);
    await transOnly.refused("meet.translation.interpret", { call: call2, caption: bobRead[0].id, language: "fr" }, "erin", [403, 404]);
    await transOnly.refused("meet.translation.interpret", { call: call2, caption: bobRead[0].id, language: "fr" }, "outsider", [403, 404]);
    await transOnly.refused("meet.translation.interpret", { call: call2, caption: bobRead[0].id, language: "es" }, "dan", [403, 404]);

    // Ending the call forgets per-call preferences and cached translations (AGH-114).
    assert.equal((await transOnly.app.database.rtc.captionPreferences("default", call2)).length, 2);
    await transOnly.http("rtc.call.end", { call: call2 }, "ada");
    await transOnly.eventually(() => transOnly.app.database.rtc.captionPreferences("default", call2), (rows) => rows.length === 0, "caption preferences forgotten when call ends");
    assert.equal(await transOnly.app.database.rtc.captionTranslation("default", call2, (await transOnly.app.database.rtc.captions("default", call2, 0, 10))[0]?.id ?? "c1", "zh-CN"), undefined);
  });
}
