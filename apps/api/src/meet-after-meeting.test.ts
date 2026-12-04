import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import { setTimeout as wait } from "node:timers/promises";
import { after, before, beforeEach, test, type TestContext } from "node:test";
import type { JoinAnswer } from "@open-workspace/core/call";
import type { MeetingAgendaView } from "@open-workspace/core/call-agenda";
import type { ActionFollowupView, MeetingMinutesPostView } from "@open-workspace/core/call-after-meeting";
import type { MeetingSummary } from "@open-workspace/core/call-artifacts";
import type { ExecutionContext } from "@open-workspace/core/context";
import type { Instant } from "@open-workspace/core/localization";

interface AgentConversation {
  notices: {
    id: string;
    meetingRecap?: {
      summary: string;
      call: string;
      meeting?: string;
      title?: string;
      decisions: string[];
      actions: { title: string; todo?: string; dueDate?: string; acceptedInMeeting?: boolean }[];
      openQuestions?: string[];
      link: string;
      file?: string;
    };
  }[];
}
import { createTimeService } from "@open-workspace/automation-server/flows";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { CAPABILITIES, type CapabilityRegistry } from "@open-workspace/server-core/capabilities";
import { EVENTS, type Events } from "@open-workspace/server-core/events";
import { PLATFORM_API, type ServerModule } from "@open-workspace/server-core/module";
import { TIME } from "@open-workspace/server-core/time";
import { callVoiceStandIn } from "./call-voice.testing.ts";
import { homeserver, MATRIX_KEY } from "./chat-matrix.testing.ts";
import { device, mediaStandIn, opus, signalingClient, track } from "./rtc-media.testing.ts";
import { accountsServer, turnOnWithDefaults, type Headers } from "./testing.ts";
import { installed } from "./server.ts";

/*
 * After the meeting (MA9; docs/requirements-agent-host.md: AGH-180 to AGH-183, HAT-61 to HAT-64,
 * Owner Decisions #9 & #10, WSA-056, CAL-010, CHAT-040, CHAT-041, AGH-154), verified on BOTH SQLite
 * and PostgreSQL over BOTH HTTP and MCP with an injectable clock.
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

const scriptChat = (model: string, responses: Record<string, unknown>[]) =>
  fetch(`http://127.0.0.1:${modelStub.port}/stub/script`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model, responses }),
  });

async function workspace(t: TestContext, engine: "sqlite" | "postgres", opts: { knowledge?: boolean } = {}) {
  const pg = engine === "postgres" ? await startTestPostgres() : undefined;
  const matrix = await homeserver(t);
  const secret = randomBytes(32).toString("hex");
  const voiceSecret = randomBytes(32).toString("hex");
  const media = await mediaStandIn(t, secret, {
    addresses: ["203.0.113.10"],
    protocols: ["udp"],
    ports: { first: 44200, last: 44210 },
    webRtcServer: true,
  });
  const voice = await callVoiceStandIn(t, voiceSecret, { sendsTo: (target) => media.sendsTo(target), paceMs: 5 });

  let currentTimeMs = Date.UTC(2026, 11, 10, 9, 0, 0); // 2026-12-10T09:00:00Z
  const clock = { now: () => new Date(currentTimeMs).toISOString() as Instant };
  let registry!: CapabilityRegistry;
  let events!: Events;

  const clockFixture: ServerModule = {
    manifest: { id: "ma9clockfixture", platform: PLATFORM_API, version: "1.0.0", testing: true, requires: [CAPABILITIES, EVENTS], provides: [TIME] },
    start(_ctx, services) {
      registry = services.get(CAPABILITIES);
      events = services.get(EVENTS);
      services.provide(TIME, createTimeService({ clock }));
      return {};
    },
  };

  const app = await accountsServer(t, {
    WORKSPACE_TESTING: "1",
    WORKSPACE_RTC_GRANT_KEY: "synthetic-grant-key-used-only-in-ma9-tests",
    WORKSPACE_MODULES: `organization,authorization,admin,files,drive,office,chat,calendar,todos,notifications,rtc,meet,recording,models,transcription,minutes,${opts.knowledge ? "knowledge," : ""}copilot,ma9clockfixture`,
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
  }, [...installed, clockFixture]).finally(() => { if (pg) t.after(() => pg.stop()); });

  await app.server.app.listen({ port: 0, host: "127.0.0.1" });
  const { port } = app.server.app.server.address() as AddressInfo;

  const who: Record<string, Headers> = {};
  who.ada = await app.person("ada", "owner");
  who.bob = await app.person("bob", "member");
  who.carol = await app.person("carol", "member");
  who.dana = await app.person("dana", "member");
  who.erin = await app.person("erin", "member");
  who.frank = await app.person("frank", "member");
  who.mei = await app.person("mei", "member");
  who.gus = await app.person("gus", "guest");
  await app.database.accounts.addAdministrator("ada@example.com", Date.now());
  await app.database.accounts.claimAdministrator("ada@example.com", "ada");

  const as = (id: string) => (capability: string, input: object) => app.capability(capability, input, who[id]);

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

  // Name Ada's Workspace Agent "Mochi" and initialize Dana's & Erin's agents (Frank keeps his stopped).
  const adaAgent = await as("ada")("copilot.agent.get", {});
  assert.equal(adaAgent.status, 200);
  assert.equal((await as("ada")("copilot.agent.update", { name: "Mochi", expectedVersion: adaAgent.body.version })).status, 200);
  assert.equal((await as("dana")("copilot.agent.get", {})).status, 200);
  assert.equal((await as("erin")("copilot.agent.get", {})).status, 200);
  assert.equal((await as("frank")("copilot.agent.get", {})).status, 200);
  assert.equal((await as("frank")("copilot.agent.stop", {})).status, 200);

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

  await turnOnWithDefaults(as("ada"), ["transcription.live", "meet.agentSpeech", "copilot.callHosting", "minutes.meetings", ...(opts.knowledge ? ["knowledge.answers"] : [])]);

  async function join(id: string, code: string) {
    const res = await as(id)("meet.session.join", { code, clientKind: "page" });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    const joined = (res.body as { join: JoinAnswer }).join;
    const client = await signalingClient(t, port, who[id], { callId: joined.call.id, endpointId: joined.endpoint!, mediaEpoch: joined.call.mediaEpoch });
    await client.ok("session.open", { grant: joined.grant! });
    const transports = await client.transports(device(opus));
    const microphone = (await client.ok("producer.create", { transport: transports.send, source: "microphone", rtpParameters: track(opus) })).producer;
    return { call: joined.call.id, participant: joined.participant, client, microphone: microphone as string };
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
    app, who, as, mcpCall, join, eventually,
    getRegistry: () => registry,
    getEvents: () => events,
    getNow: () => currentTimeMs,
    advanceMs: (delta: number) => { currentTimeMs += delta; },
  };
}

for (const engine of ["sqlite", "postgres"] as const) {
  test(`${engine}: HAT-61 & HAT-62 — minutes posted once to space thread with membership-synced card, private answer excluded, absent recaps respect read access`, async (t) => {
    const w = await workspace(t, engine);

    // 1. Create a Space with Ada, Bob, Carol, Dana, Frank (NOT Erin, and NOT Mei yet!).
    const spaceRes = await w.as("ada")("chat.conversation.create", {
      kind: "space",
      name: "Launch War Room",
      people: ["bob", "carol", "dana", "frank"],
    });
    assert.equal(spaceRes.status, 200, JSON.stringify(spaceRes.body));
    const spaceId = (spaceRes.body as { id: string }).id;

    // Post a thread root message in the space that the meeting starts from.
    const rootRes = await w.as("ada")("chat.message.send", {
      conversation: spaceId,
      text: "Starting our Q4 launch sync in this thread.",
    });
    assert.equal(rootRes.status, 200, JSON.stringify(rootRes.body));
    const threadRootId = (rootRes.body as { id: string }).id;

    // 2. Create a meeting linked to that space thread, inviting Bob, Carol, Dana, Erin, Frank.
    const created = await w.as("ada")("meet.meeting.create", {
      title: "Launch Sync",
      invitees: ["bob", "carol", "dana", "erin", "frank"],
      start: w.getNow(),
      end: w.getNow() + 30 * 60_000,
      recurrence: "FREQ=WEEKLY;BYDAY=TH",
      conversation: { id: spaceId, thread: threadRootId },
      postMinutes: { reviewBeforePost: false, share: "viewer" },
    });
    assert.equal(created.status, 200, JSON.stringify(created.body));
    const meeting = (created.body as { meeting: { id: string; code: string } }).meeting;

    // 3. Ada, Bob, Carol join the call (Dana, Erin, Frank are ABSENT!).
    const ada = await w.join("ada", meeting.code);
    const bob = await w.join("bob", meeting.code);
    const carol = await w.join("carol", meeting.code);

    // Appoint Mochi with notes on.
    const appointed = await w.as("ada")("meet.agent.appoint", { call: ada.call, hear: false, notes: true });
    assert.equal(appointed.status, 200, JSON.stringify(appointed.body));
    const delegationId = appointed.body.delegation.id as string;

    // Record a private MA6 answer for Bob (backed by a shared file both Ada and Bob can read, MUST NEVER leak into minutes or posted conversation!).
    const bonusDoc = await w.as("ada")("office.document.create", { name: "Bob Bonus Memo", kind: "doc", content: "Bob's private bonus is CONFIDENTIAL_PRIVATE_BONUS_42000." });
    assert.equal(bonusDoc.status, 200, JSON.stringify(bonusDoc.body));
    const bonusDocId = (bonusDoc.body as { id: string }).id;
    assert.equal((await w.as("ada")("drive.access.grant", { id: bonusDocId, subject: { kind: "user", id: "bob" }, role: "viewer" })).status, 200);
    await scriptChat("gpt-4.1", [
      { promptIncludes: "What is my private bonus?", text: JSON.stringify({ status: "answered", answer: "CONFIDENTIAL_PRIVATE_BONUS_42000", citations: [{ kind: "file", id: bonusDocId, title: "Bob Bonus Memo", passage: "CONFIDENTIAL_PRIVATE_BONUS_42000" }] }) },
    ]);
    const privAsk = await w.as("bob")("meet.agent.ask", {
      call: ada.call,
      question: "What is my private bonus?",
      private: true,
      files: [bonusDocId],
    });
    assert.equal(privAsk.status, 200, JSON.stringify(privAsk.body));
    await fetch(`http://127.0.0.1:${modelStub.port}/stub/reset`, { method: "POST" });

    // Set agenda decisions & actions (Bob accepted aloud, Dana has an assigned action, plus an unowned action).
    await w.as("ada")("meet.agenda.update", {
      call: ada.call,
      goal: "Ship Q4 release",
      items: [{ title: "Release checklist", minutes: 15 }],
    });
    await w.as("ada")("meet.agenda.advance", { call: ada.call, action: "open" });
    await w.as("ada")("meet.agenda.decide", {
      call: ada.call, kind: "decision", text: "Ship release candidate on Friday", confirmed: true,
    });
    await w.as("ada")("meet.agenda.decide", {
      call: ada.call, kind: "action", text: "Publish rollout checklist", owner: "bob", dueDate: "2026-12-12", confirmed: true, acceptedInMeeting: true,
    });
    await w.as("ada")("meet.agenda.decide", {
      call: ada.call, kind: "action", text: "Review launch blog post", owner: "dana", dueDate: "2026-12-13", confirmed: true,
    });
    await w.as("ada")("meet.agenda.decide", {
      call: ada.call, kind: "action", text: "Audit legacy webhooks", confirmed: true,
    });

    // End the call cleanly.
    assert.equal((await w.as("ada")("rtc.call.end", { call: ada.call })).status, 200);
    ada.client.socket.close();
    bob.client.socket.close();
    carol.client.socket.close();

    // 4. Seed live transcript & generate the ONE set of minutes.
    const transcriptId = randomUUID();
    await w.app.database.transcripts.add({
      id: transcriptId,
      workspace: "default",
      call: ada.call,
      owner: "ada",
      task: transcriptId,
      source: "live",
      liveSource: {
        call: ada.call,
        origin: { type: "meet.meeting", id: meeting.id },
        owner: "ada",
        delegation: delegationId,
        startedAt: w.getNow() - 60_000,
        endedAt: w.getNow(),
      },
      state: "ready",
      language: "en",
      revision: 1,
      originalRevision: 1,
      sourceRevision: 1,
      completedTracks: ["mic-ada"],
      segments: [
        { segmentId: "seg-1", sourceTrack: "mic-ada", startMs: 1000, endMs: 4000, speaker: { label: "Ada" }, text: "We decided to ship release candidate on Friday.", language: "en" },
        { segmentId: "seg-2", sourceTrack: "mic-ada", startMs: 4500, endMs: 8000, speaker: { label: "Bob" }, text: "I accept publishing the rollout checklist by 2026-12-12.", language: "en" },
        { segmentId: "seg-3", sourceTrack: "mic-ada", startMs: 8500, endMs: 11000, speaker: { label: "Ada" }, text: "Dana will review launch blog post by 2026-12-13.", language: "en" },
        { segmentId: "seg-4", sourceTrack: "mic-ada", startMs: 11500, endMs: 14000, speaker: { label: "Carol" }, text: "Someone should audit legacy webhooks later.", language: "en" },
      ],
    });
    await scriptChat("gpt-4.1", [{
      promptIncludes: "ship release candidate on Friday",
      text: JSON.stringify({
        items: [
          { kind: "decision", text: "Ship release candidate on Friday", segments: ["seg-1"], due: null, owner: null },
          { kind: "action", text: "Publish rollout checklist", segments: ["seg-2"], due: null, owner: null },
          { kind: "action", text: "Review launch blog post", segments: ["seg-3"], due: null, owner: null },
          { kind: "action", text: "Audit legacy webhooks", segments: ["seg-4"], due: null, owner: null },
        ],
      }),
    }]);
    const gen = await w.as("ada")("minutes.summary.generate", { transcript: transcriptId });
    assert.equal(gen.status, 200, JSON.stringify(gen.body));
    const summaryId = gen.body.summary as string;

    // 5. HAT-61: Wait for minutes post-back to complete automatically in the thread!
    const statusView = await w.eventually(
      async () => ((await w.as("ada")("meet.minutes.status", { meeting: meeting.id, call: ada.call })).body as { posts: MeetingMinutesPostView[] }).posts[0],
      (p) => p?.state === "posted" && Boolean(p.file) && Boolean(p.message),
      "minutes posted automatically to linked space thread (HAT-61)",
    );
    assert.equal(statusView.conversation, spaceId);
    assert.equal(statusView.thread, threadRootId);
    assert.equal(statusView.share, "viewer");
    const minutesFileId = statusView.file!;
    const firstMessageId = statusView.message!;

    // Verify the thread message contains decisions, action items, Drive file card, agent label, and ZERO private MA6 answer!
    const threadRes = await w.as("bob")("chat.message.list", { conversation: spaceId, thread: threadRootId });
    assert.equal(threadRes.status, 200, JSON.stringify(threadRes.body));
    const threadMessages = (threadRes.body as { messages: { id: string; text: string; files?: { id: string }[]; sender?: { kind: string; name: string; personalAgent?: boolean; of?: string } }[] }).messages;
    const postedMsgs = threadMessages.filter((m) => m.id === firstMessageId || (m.files ?? []).some((f) => f.id === minutesFileId));
    assert.equal(postedMsgs.length, 1, "minutes posted exactly once in the thread");
    assert.match(postedMsgs[0].text, /Ship release candidate on Friday/);
    assert.match(postedMsgs[0].text, /Publish rollout checklist/);
    assert.equal(postedMsgs[0].text.includes("CONFIDENTIAL_PRIVATE_BONUS_42000"), false, "private MA6 answer must NEVER appear in posted summary");
    assert.ok((postedMsgs[0].files ?? []).some((f) => f.id === minutesFileId), "posted message carries Drive file card (CHAT-040)");
    assert.equal(postedMsgs[0].sender?.kind, "app", "posted message is labeled as host's agent (WSA-031)");
    assert.equal(postedMsgs[0].sender?.personalAgent, true, "posted message is marked personalAgent (WSA-031)");
    assert.match(postedMsgs[0].sender?.name ?? "", /^Mochi/, "posted message carries host agent's name (WSA-031)");

    // Verify minutes document itself has ZERO private MA6 answer and is the ONE set of minutes (WSA-056).
    const docRead = await w.as("bob")("office.doc.read", { id: minutesFileId });
    assert.equal(docRead.status, 200, JSON.stringify(docRead.body));
    assert.equal(JSON.stringify(docRead.body).includes("CONFIDENTIAL_PRIVATE_BONUS_42000"), false, "private MA6 answer must NEVER appear in minutes doc");

    // HAT-61: Re-deliver minutes.summary.ready -> MUST NOT post a duplicate message or second file!
    const redeliverCtx: ExecutionContext = {
      workspace: "default",
      actor: { kind: "person", id: "ada", name: "Ada" },
      scopes: ["read", "write"],
      channel: "automation",
      requestId: randomUUID(),
    };
    await w.getEvents().publish(redeliverCtx, "minutes.summary.ready", { summary: summaryId, revision: 1 }, { subject: summaryId });
    await wait(300);
    const threadAfterDup = await w.as("bob")("chat.message.list", { conversation: spaceId, thread: threadRootId });
    const postedAfterDup = (threadAfterDup.body as { messages: { files?: { id: string }[] }[] }).messages.filter((m) => (m.files ?? []).some((f) => f.id === minutesFileId));
    assert.equal(postedAfterDup.length, 1, "re-delivering minutes.summary.ready does not duplicate the post (HAT-61)");

    // HAT-61 & CHAT-041: Space members open as viewer (Bob cannot edit); Mei joins -> Mei can open; Bob leaves -> Bob can no longer open!
    assert.equal((await w.as("bob")("office.doc.write", { id: minutesFileId, text: "Bob unauthorized edit" })).status, 403, "viewer cannot edit");
    assert.notEqual((await w.as("mei")("office.doc.read", { id: minutesFileId })).status, 200, "Mei cannot open before joining space");
    assert.equal((await w.as("ada")("chat.member.add", { conversation: spaceId, people: ["mei"] })).status, 200);
    assert.equal((await w.as("mei")("office.doc.read", { id: minutesFileId })).status, 200, "Mei can open minutes after joining space (HAT-61, CHAT-041)");

    assert.equal((await w.as("bob")("chat.conversation.leave", { conversation: spaceId })).status, 200);
    assert.notEqual((await w.as("bob")("office.doc.read", { id: minutesFileId })).status, 200, "Bob can no longer open minutes after leaving space (HAT-61, CHAT-041)");

    // 6. HAT-62: Absent invitee recaps!
    // - Dana (invited, absent, in space -> has read access, active agent) gets a private recap from her own agent!
    const danaConv = await w.eventually(
      async () => (await w.as("dana")("copilot.agent.conversation.get", {})).body as AgentConversation,
      (conv) => conv.notices.some((n) => n.meetingRecap?.summary === summaryId),
      "Dana receives private recap from her own agent (HAT-62)",
    );
    const danaRecap = danaConv.notices.find((n) => n.meetingRecap?.summary === summaryId)!.meetingRecap!;
    assert.ok(danaRecap.decisions.includes("Ship release candidate on Friday"));
    assert.ok(danaRecap.actions.some((a) => a.title === "Review launch blog post"));
    assert.equal(danaRecap.file, minutesFileId);
    assert.equal(JSON.stringify(danaRecap).includes("CONFIDENTIAL_PRIVATE_BONUS_42000"), false, "absent recap never leaks private answers");

    // - Frank (invited, absent, in space -> has read access, agent STOPPED) gets a native notification with the link!
    const frankNotifs = await w.eventually(
      async () => ((await w.as("frank")("notifications.notification.list", { limit: 20 })).body as { notifications: { title: string; link?: string }[] }).notifications,
      (list) => list.some((n) => (n.link ?? "").includes(minutesFileId)),
      "Frank whose agent does no work on its own gets notification with minutes link (AGH-181)",
    );
    assert.ok(frankNotifs.some((n) => (n.link ?? "").includes(minutesFileId)));

    // - Erin (invited, absent, NOT in space -> NO read access) gets NOTHING!
    await wait(300);
    const erinConv = (await w.as("erin")("copilot.agent.conversation.get", {})).body as AgentConversation;
    assert.equal(erinConv.notices.some((n) => n.meetingRecap?.summary === summaryId), false, "Erin without read access gets NO recap (HAT-62)");
    const erinNotifs = ((await w.as("erin")("notifications.notification.list", { limit: 20 })).body as { notifications: { link?: string }[] }).notifications;
    assert.equal(erinNotifs.some((n) => (n.link ?? "").includes(minutesFileId) || (n.link ?? "").includes(summaryId)), false, "Erin without read access gets NO link notification (HAT-62)");

    // If Dana later leaves the space and loses access, re-reading her agent conversation no longer exposes the recap!
    assert.equal((await w.as("dana")("chat.conversation.leave", { conversation: spaceId })).status, 200);
    const danaConvAfterLeave = (await w.as("dana")("copilot.agent.conversation.get", {})).body as AgentConversation;
    assert.equal(danaConvAfterLeave.notices.some((n) => n.meetingRecap?.summary === summaryId), false, "recap disappears live when read access is revoked");
  });

  test(`${engine}: HAT-61 ("show me first"), HAT-63 & HAT-64 — host approval before post, accepted-in-meeting pending to-do, pre-due reminder, next occurrence opening, completion, overdue, mute & expiry over HTTP and MCP`, async (t) => {
    const w = await workspace(t, engine);

    // Space for the "show me first" + editor share test (Owner Decision #10).
    const spaceRes = await w.as("ada")("chat.conversation.create", {
      kind: "space",
      name: "Engineering Weekly",
      people: ["bob", "carol"],
    });
    assert.equal(spaceRes.status, 200);
    const spaceId = (spaceRes.body as { id: string }).id;

    // Create recurring meeting with reviewBeforePost: true and share: "editor"!
    const created = await w.as("ada")("meet.meeting.create", {
      title: "Engineering Weekly",
      invitees: ["bob", "carol"],
      start: w.getNow(),
      end: w.getNow() + 30 * 60_000,
      recurrence: "FREQ=WEEKLY;BYDAY=TH",
      conversation: { id: spaceId },
      postMinutes: { reviewBeforePost: true, share: "editor" },
    });
    assert.equal(created.status, 200, JSON.stringify(created.body));
    const meeting = (created.body as { meeting: { id: string; code: string } }).meeting;

    const ada = await w.join("ada", meeting.code);
    const bob = await w.join("bob", meeting.code);
    const carol = await w.join("carol", meeting.code);

    const appointed = await w.as("ada")("meet.agent.appoint", { call: ada.call, hear: false, notes: true, reviewBeforePost: true, minutesShare: "editor" });
    assert.equal(appointed.status, 200, JSON.stringify(appointed.body));
    const delegationId = appointed.body.delegation.id as string;

    // Record agenda outcomes:
    // - Bob accepts aloud (acceptedInMeeting: true) with due 2026-12-12
    // - Carol has owned action with due 2026-12-12
    // - Unowned action (MUST NOT create a to-do — CAL-010)
    await w.as("ada")("meet.agenda.update", {
      call: ada.call,
      goal: "Weekly engineering sync",
      items: [{ title: "Migrations", minutes: 15 }],
    });
    await w.as("ada")("meet.agenda.advance", { call: ada.call, action: "open" });
    await w.as("ada")("meet.agenda.decide", {
      call: ada.call, kind: "decision", text: "Use Postgres 16 in staging", confirmed: true,
    });
    const bobAction = await w.as("ada")("meet.agenda.decide", {
      call: ada.call, kind: "action", text: "Run staging migration dry run", owner: "bob", dueDate: "2026-12-12", confirmed: true, acceptedInMeeting: true,
    });
    assert.equal(bobAction.status, 200);
    assert.equal(bobAction.body.entry.acceptedInMeeting, true);
    await w.as("ada")("meet.agenda.decide", {
      call: ada.call, kind: "action", text: "Update rollback runbook", owner: "carol", dueDate: "2026-12-12", confirmed: true,
    });
    await w.as("ada")("meet.agenda.decide", {
      call: ada.call, kind: "action", text: "Explore caching options", confirmed: true,
    });
    await w.as("ada")("meet.agenda.advance", { call: ada.call, action: "close" });

    assert.equal((await w.as("ada")("rtc.call.end", { call: ada.call })).status, 200);
    ada.client.socket.close();
    bob.client.socket.close();
    carol.client.socket.close();

    // Generate minutes -> triggers after-meeting handler!
    const transcriptId = randomUUID();
    await w.app.database.transcripts.add({
      id: transcriptId,
      workspace: "default",
      call: ada.call,
      owner: "ada",
      task: transcriptId,
      source: "live",
      liveSource: {
        call: ada.call,
        origin: { type: "meet.meeting", id: meeting.id },
        owner: "ada",
        delegation: delegationId,
        startedAt: w.getNow() - 60_000,
        endedAt: w.getNow(),
      },
      state: "ready",
      language: "en",
      revision: 1,
      originalRevision: 1,
      sourceRevision: 1,
      completedTracks: ["mic-ada"],
      segments: [
        { segmentId: "s1", sourceTrack: "mic-ada", startMs: 1000, endMs: 4000, speaker: { label: "Ada" }, text: "Use Postgres 16 in staging.", language: "en" },
        { segmentId: "s2", sourceTrack: "mic-ada", startMs: 4500, endMs: 8000, speaker: { label: "Bob" }, text: "I accept running the staging migration dry run by Dec 12.", language: "en" },
        { segmentId: "s3", sourceTrack: "mic-ada", startMs: 8500, endMs: 11000, speaker: { label: "Carol" }, text: "I will update rollback runbook by Dec 12.", language: "en" },
        { segmentId: "s4", sourceTrack: "mic-ada", startMs: 11500, endMs: 14000, speaker: { label: "Ada" }, text: "Explore caching options sometime.", language: "en" },
      ],
    });
    await scriptChat("gpt-4.1", [{
      promptIncludes: "Use Postgres 16 in staging",
      text: JSON.stringify({
        items: [
          { kind: "decision", text: "Use Postgres 16 in staging", segments: ["s1"], due: null, owner: null },
          { kind: "action", text: "Run staging migration dry run", segments: ["s2"], due: null, owner: null },
          { kind: "action", text: "Update rollback runbook", segments: ["s3"], due: null, owner: null },
          { kind: "action", text: "Explore caching options", segments: ["s4"], due: null, owner: null },
        ],
      }),
    }]);
    const gen = await w.as("ada")("minutes.summary.generate", { transcript: transcriptId });
    assert.equal(gen.status, 200);
    const summaryId = gen.body.summary as string;

    // Owner Decision #10 ("show me first"): held in pending_review, NOT yet posted to space!
    const heldStatus = await w.eventually(
      async () => ((await w.as("ada")("meet.minutes.status", { meeting: meeting.id, call: ada.call })).body as { posts: MeetingMinutesPostView[] }).posts[0],
      (p) => p?.state === "pending_review",
      "minutes held for host review when reviewBeforePost is true",
    );
    assert.equal(heldStatus.message, undefined);

    // Non-host Bob is refused approving & posting minutes!
    assert.equal((await w.as("bob")("meet.minutes.post", { meeting: meeting.id, call: ada.call, summary: summaryId })).status, 403);
    // An agent cannot self-approve the host's review hold!
    const agentCtx: ExecutionContext = {
      workspace: "default",
      actor: { kind: "person", id: "ada", name: "Ada", agent: { id: "agent-ada", name: "Mochi" } },
      scopes: ["read", "write"],
      channel: "http",
      requestId: randomUUID(),
    };
    await assert.rejects(
      () => w.getRegistry().execute("meet.minutes.post", { meeting: meeting.id, call: ada.call, summary: summaryId }, agentCtx),
      /in person|host/i,
    );

    // Host Ada approves and posts via MCP!
    const postedMcp = await w.mcpCall("ada", "meet_minutes_post", { meeting: meeting.id, call: ada.call, summary: summaryId, share: "editor" });
    assert.equal(postedMcp.ok, true, JSON.stringify(postedMcp));
    const postResult = (postedMcp.body as { post: MeetingMinutesPostView }).post;
    assert.equal(postResult.state, "posted");
    assert.equal(postResult.share, "editor");
    assert.ok(postResult.file);
    assert.ok(postResult.message);

    // Because host chose "editor", space member Bob CAN edit the minutes document (HAT-61)!
    const bobEdit = await w.as("bob")("office.doc.write", { id: postResult.file!, text: "Bob added benchmark numbers." });
    assert.equal(bobEdit.status, 200, JSON.stringify(bobEdit.body));

    // HAT-63 (Owner Decision #9 & CAL-010):
    // - Bob's item arrives in Bob's PENDING to-dos marked acceptedInMeeting: true (NEVER auto-confirmed!).
    const bobPending = await w.eventually(
      async () => ((await w.as("bob")("todos.item.list", { view: "pending" })).body as { items: { id: string; title: string; state: string; acceptedInMeeting?: boolean; version: number }[] }).items,
      (items) => items.some((i) => i.title === "Run staging migration dry run"),
      "Bob's action item arrives as pending to-do (HAT-63)",
    );
    const bobTodo = bobPending.find((i) => i.title === "Run staging migration dry run")!;
    assert.equal(bobTodo.state, "pending", "accepted-in-meeting item still waits for owner confirmation (Owner Decision #9)");
    assert.equal(bobTodo.acceptedInMeeting, true, "marked acceptedInMeeting (HAT-63)");

    // - Carol's item arrives in Carol's PENDING to-dos with acceptedInMeeting NOT set.
    const carolPending = await w.eventually(
      async () => ((await w.as("carol")("todos.item.list", { view: "pending" })).body as { items: { id: string; title: string; state: string; acceptedInMeeting?: boolean; version: number }[] }).items,
      (items) => items.some((i) => i.title === "Update rollback runbook"),
      "Carol's action item arrives as pending to-do",
    );
    const carolTodo = carolPending.find((i) => i.title === "Update rollback runbook")!;
    assert.equal(carolTodo.state, "pending");
    assert.notEqual(carolTodo.acceptedInMeeting, true);

    // - Unowned action item ("Explore caching options") created NO to-do anywhere (CAL-010)!
    const followupsInitial = await w.mcpCall("ada", "meet_followup_list", { meeting: meeting.id });
    assert.equal(followupsInitial.ok, true, JSON.stringify(followupsInitial));
    const tracked = (followupsInitial.body as { followups: ActionFollowupView[] }).followups;
    assert.equal(tracked.length, 2, "only owned action items are tracked as to-dos (CAL-010)");
    assert.equal(tracked.some((f) => f.title === "Explore caching options"), false);

    // Bob confirms his to-do; Carol confirms hers too.
    assert.equal((await w.as("bob")("todos.item.confirm", { item: bobTodo.id, expectedVersion: bobTodo.version })).status, 200);
    assert.equal((await w.as("carol")("todos.item.confirm", { item: carolTodo.id, expectedVersion: carolTodo.version })).status, 200);

    // HAT-63: Advance injectable clock to 2026-12-11T15:00:00Z (within 24h before 2026-12-12T23:59:59Z -> no, wait: 2026-12-12T23:59:59Z - 24h = 2026-12-11T23:59:59Z, so advance to 2026-12-12T08:00:00Z = 16h before end of Dec 12)!
    w.advanceMs(47 * 60 * 60_000); // 2026-12-12T08:00:00Z
    const preDueCheck = await w.mcpCall("ada", "meet_followup_check", { meeting: meeting.id });
    assert.equal(preDueCheck.ok, true, JSON.stringify(preDueCheck));
    assert.equal((preDueCheck.body as { reminded: number }).reminded, 2, "both Bob and Carol receive private pre-due reminders");

    const bobNotifs = ((await w.as("bob")("notifications.notification.list", { limit: 20 })).body as { notifications: { title: string; link?: string }[] }).notifications;
    assert.ok(bobNotifs.some((n) => (n.link ?? "").includes(bobTodo.id)), "Bob received pre-due reminder notification (HAT-63)");

    // Second check at same time does NOT duplicate reminder!
    const preDueRepeat = await w.as("ada")("meet.followup.check", { meeting: meeting.id });
    assert.equal(preDueRepeat.body.reminded, 0, "pre-due reminder is sent once");

    // HAT-63: Start the NEXT recurring occurrence -> opening agenda reports live state of previous action items!
    const nextOcc = await w.join("ada", meeting.code);
    const nextAgenda = await w.as("ada")("meet.agenda.get", { call: nextOcc.call });
    assert.equal(nextAgenda.status, 200, JSON.stringify(nextAgenda.body));
    const prevActions = (nextAgenda.body as MeetingAgendaView).agenda.previousOpen?.actions ?? [];
    const prevBob = prevActions.find((a) => a.text === "Run staging migration dry run");
    assert.ok(prevBob, "next occurrence recalls Bob's previous action item");
    assert.equal(prevBob.todoId, bobTodo.id);
    assert.equal(prevBob.status, "open", "next occurrence reports live status of Bob's confirmed to-do (HAT-63)");

    // HAT-64: Bob completes his to-do -> following Bob's item ends immediately!
    assert.equal((await w.as("bob")("todos.item.complete", { item: bobTodo.id })).status, 200);
    const afterBobDone = await w.eventually(
      async () => ((await w.as("ada")("meet.followup.list", { meeting: meeting.id })).body as { followups: ActionFollowupView[] }).followups,
      (list) => list.find((f) => f.todoId === bobTodo.id)?.state === "completed",
      "completing Bob's to-do ends follow-up immediately (HAT-64)",
    );
    assert.equal(afterBobDone.find((f) => f.todoId === bobTodo.id)?.state, "completed");
    assert.equal(afterBobDone.find((f) => f.todoId === bobTodo.id)?.todoState, "done");

    // Verify next occurrence's live agenda now reflects Bob's item as "done"!
    const nextAgendaAfterDone = (await w.as("ada")("meet.agenda.get", { call: nextOcc.call })).body as MeetingAgendaView;
    assert.equal(nextAgendaAfterDone.agenda.previousOpen?.actions.find((a) => a.todoId === bobTodo.id)?.status, "done");
    assert.equal((await w.as("ada")("rtc.call.end", { call: nextOcc.call })).status, 200);
    nextOcc.client.socket.close();

    // HAT-64: Advance clock past Carol's due date (2026-12-13T10:00:00Z) -> Ada (host) is told Carol's item is overdue!
    w.advanceMs(26 * 60 * 60_000);
    const overdueCheck = await w.as("ada")("meet.followup.check", { meeting: meeting.id });
    assert.equal(overdueCheck.status, 200);
    assert.equal(overdueCheck.body.overdue, 1, "Carol's open item triggers overdue notice to host (HAT-64)");
    const adaNotifs = ((await w.as("ada")("notifications.notification.list", { limit: 20 })).body as { notifications: { link?: string }[] }).notifications;
    assert.ok(adaNotifs.some((n) => (n.link ?? "").includes(carolTodo.id)), "Ada receives overdue notice for Carol's item (HAT-64)");

    // HAT-64: Advance clock past the 30-day follow-up window -> follow-up expires and nothing more is sent!
    w.advanceMs(31 * 24 * 60 * 60_000);
    const expiryCheck = await w.as("ada")("meet.followup.check", { meeting: meeting.id });
    assert.equal(expiryCheck.status, 200);
    assert.equal(expiryCheck.body.ended, 1, "follow-up stops automatically after 30-day window (HAT-64)");
    assert.equal(expiryCheck.body.reminded, 0);
    assert.equal(expiryCheck.body.overdue, 0);
    const finalList = ((await w.as("ada")("meet.followup.list", { meeting: meeting.id })).body as { followups: ActionFollowupView[] }).followups;
    assert.equal(finalList.find((f) => f.todoId === carolTodo.id)?.state, "expired");
  });

  test(`${engine}: AGH-183 owner mute (WSA-031) stops reminders and notifies host`, async (t) => {
    const w = await workspace(t, engine);
    const created = await w.as("ada")("meet.meeting.create", {
      title: "Mute Follow-up Check",
      invitees: ["bob"],
      start: w.getNow(),
      end: w.getNow() + 30 * 60_000,
    });
    const meeting = (created.body as { meeting: { id: string; code: string } }).meeting;
    const ada = await w.join("ada", meeting.code);
    const bob = await w.join("bob", meeting.code);
    const appointed = await w.as("ada")("meet.agent.appoint", { call: ada.call, hear: false, notes: true });
    await w.as("ada")("meet.agenda.update", { call: ada.call, items: [{ title: "Follow-up", minutes: 10 }] });
    await w.as("ada")("meet.agenda.advance", { call: ada.call, action: "open" });
    await w.as("ada")("meet.agenda.decide", { call: ada.call, kind: "action", text: "Send vendor quote", owner: "bob", dueDate: "2026-12-15", confirmed: true });
    assert.equal((await w.as("ada")("rtc.call.end", { call: ada.call })).status, 200);
    ada.client.socket.close();
    bob.client.socket.close();

    const transcriptId = randomUUID();
    await w.app.database.transcripts.add({
      id: transcriptId, workspace: "default", call: ada.call, owner: "ada", task: transcriptId, source: "live",
      liveSource: { call: ada.call, origin: { type: "meet.meeting", id: meeting.id }, owner: "ada", delegation: appointed.body.delegation.id, startedAt: w.getNow() - 60_000, endedAt: w.getNow() },
      state: "ready", language: "en", revision: 1, originalRevision: 1, sourceRevision: 1, completedTracks: ["mic-ada"],
      segments: [{ segmentId: "m1", sourceTrack: "mic-ada", startMs: 1000, endMs: 4000, speaker: { label: "Bob" }, text: "I will send vendor quote by Dec 15.", language: "en" }],
    });
    await scriptChat("gpt-4.1", [{ promptIncludes: "send vendor quote", text: JSON.stringify({ items: [{ kind: "action", text: "Send vendor quote", segments: ["m1"], due: null, owner: null }] }) }]);
    assert.equal((await w.as("ada")("minutes.summary.generate", { transcript: transcriptId })).status, 200);

    const followups = await w.eventually(
      async () => ((await w.as("bob")("meet.followup.list", { meeting: meeting.id })).body as { followups: ActionFollowupView[] }).followups,
      (list) => list.length === 1,
      "follow-up registered for Bob",
    );
    const fu = followups[0];

    // Carol (not the owner) cannot mute Bob's follow-up!
    assert.ok([403, 404].includes((await w.as("carol")("meet.followup.mute", { followup: fu.id })).status));

    // Bob (the owner) mutes his own follow-up via MCP (WSA-031)!
    const muted = await w.mcpCall("bob", "meet_followup_mute", { followup: fu.id });
    assert.equal(muted.ok, true, JSON.stringify(muted));
    assert.equal((muted.body as { stopped: number }).stopped, 1);
    const afterMute = ((await w.as("bob")("meet.followup.list", { meeting: meeting.id })).body as { followups: ActionFollowupView[] }).followups;
    assert.equal(afterMute.find((f) => f.id === fu.id)?.state, "muted");

    // Advancing clock into pre-due and overdue sends NOTHING for Bob's muted item!
    w.advanceMs(6 * 24 * 60 * 60_000);
    const check = await w.as("ada")("meet.followup.check", { meeting: meeting.id });
    assert.equal(check.status, 200);
    assert.equal(check.body.reminded, 0);
    assert.equal(check.body.overdue, 0);
  });

  test(`${engine}: B1, B2, B3, B5 — IDOR blocked on meet.minutes.post, preview/access gating on meet.minutes.status, scoped meet.followup.check, and durable revocation before follow-ups/post-back`, async (t) => {
    const w = await workspace(t, engine);

    // Space A (Ada + Bob, NOT Erin, NOT Gus) and Space B (Bob's own space for IDOR test).
    const spaceA = (await w.as("ada")("chat.conversation.create", { kind: "space", name: "Ada Confidential", people: ["bob"] })).body as { id: string };
    const spaceB = (await w.as("bob")("chat.conversation.create", { kind: "space", name: "Bob Space", people: ["carol"] })).body as { id: string };

    // Ada's meeting A with "show me first" enabled, inviting Bob, Erin (no space access), and Gus (guest).
    const meetingA = ((await w.as("ada")("meet.meeting.create", {
      title: "Board Strategy",
      invitees: ["bob", "erin", "gus"],
      guests: true,
      conversation: { id: spaceA.id },
      postMinutes: { reviewBeforePost: true, share: "viewer" },
    })).body as { meeting: { id: string; code: string } }).meeting;

    // Bob's meeting B linked to Bob's own space.
    const meetingB = ((await w.as("bob")("meet.meeting.create", {
      title: "Bob Sync",
      invitees: ["carol"],
      conversation: { id: spaceB.id },
    })).body as { meeting: { id: string; code: string } }).meeting;

    const ada = await w.join("ada", meetingA.code);
    const bob = await w.join("bob", meetingA.code);
    const appointed = await w.as("ada")("meet.agent.appoint", { call: ada.call, hear: false, notes: true, reviewBeforePost: true });
    assert.equal(appointed.status, 200);
    await w.as("ada")("meet.agenda.update", { call: ada.call, items: [{ title: "Confidential M&A", minutes: 10 }] });
    await w.as("ada")("meet.agenda.advance", { call: ada.call, action: "open" });
    await w.as("ada")("meet.agenda.decide", { call: ada.call, kind: "decision", text: "Acquire Acme for 50M", confirmed: true });
    await w.as("ada")("meet.agenda.decide", { call: ada.call, kind: "action", text: "Draft term sheet", owner: "bob", dueDate: "2026-12-15", confirmed: true });
    assert.equal((await w.as("ada")("rtc.call.end", { call: ada.call })).status, 200);
    ada.client.socket.close();
    bob.client.socket.close();

    const transcriptId = randomUUID();
    await w.app.database.transcripts.add({
      id: transcriptId, workspace: "default", call: ada.call, owner: "ada", task: transcriptId, source: "live",
      liveSource: { call: ada.call, origin: { type: "meet.meeting", id: meetingA.id }, owner: "ada", delegation: appointed.body.delegation.id, startedAt: w.getNow() - 60_000, endedAt: w.getNow() },
      state: "ready", language: "en", revision: 1, originalRevision: 1, sourceRevision: 1, completedTracks: ["mic-ada"],
      segments: [
        { segmentId: "x1", sourceTrack: "mic-ada", startMs: 1000, endMs: 4000, speaker: { label: "Ada" }, text: "Acquire Acme for 50M.", language: "en" },
        { segmentId: "x2", sourceTrack: "mic-ada", startMs: 4500, endMs: 8000, speaker: { label: "Bob" }, text: "Draft term sheet by Dec 15.", language: "en" },
      ],
    });
    await scriptChat("gpt-4.1", [{
      promptIncludes: "Acquire Acme for 50M",
      text: JSON.stringify({
        items: [
          { kind: "decision", text: "Acquire Acme for 50M", segments: ["x1"], due: null, owner: null },
          { kind: "action", text: "Draft term sheet", segments: ["x2"], due: null, owner: null },
        ],
      }),
    }]);
    const gen = await w.as("ada")("minutes.summary.generate", { transcript: transcriptId });
    assert.equal(gen.status, 200);
    const summaryA = gen.body.summary as string;

    // Wait for Ada's meeting A minutes to be held in pending_review.
    await w.eventually(
      async () => ((await w.as("ada")("meet.minutes.status", { meeting: meetingA.id, call: ada.call })).body as { posts: MeetingMinutesPostView[] }).posts[0],
      (p) => p?.state === "pending_review",
      "meeting A minutes held in pending_review",
    );

    // B1: Cross-meeting IDOR — Bob CANNOT post Ada's summaryA by passing his own meetingB!
    const idorWithMeeting = await w.as("bob")("meet.minutes.post", { meeting: meetingB.id, summary: summaryA, conversation: spaceB.id });
    assert.equal(idorWithMeeting.status, 404, "cross-meeting IDOR must fail with 404");
    const idorDirect = await w.as("bob")("meet.minutes.post", { summary: summaryA, conversation: spaceB.id });
    assert.equal(idorDirect.status, 403, "non-host direct post must fail with 403");
    const spaceBMessages = ((await w.as("bob")("chat.message.list", { conversation: spaceB.id })).body as { messages: { text: string; files?: unknown[] }[] }).messages;
    assert.equal(spaceBMessages.some((m) => m.text.includes("Acquire Acme") || (m.files ?? []).length > 0), false, "zero minutes leaked into Bob's space");

    // B2(a): While pending_review, invitee Bob & Erin & guest Gus CANNOT see unapproved preview!
    const bobPendingList = ((await w.as("bob")("meet.minutes.status", { meeting: meetingA.id, call: ada.call })).body as { posts: MeetingMinutesPostView[] }).posts;
    assert.equal(bobPendingList.length, 0, "invitee cannot read pending_review draft before host approval");
    const bobPendingBySum = ((await w.as("bob")("meet.minutes.status", { summary: summaryA })).body as { posts: MeetingMinutesPostView[] }).posts;
    assert.equal(bobPendingBySum.length, 0, "invitee cannot read pending_review by summary id before host approval");

    // Host Ada approves and posts minutes to Space A!
    const postedRes = await w.as("ada")("meet.minutes.post", { meeting: meetingA.id, call: ada.call, summary: summaryA });
    assert.equal(postedRes.status, 200, JSON.stringify(postedRes.body));

    // B2(b): After posting:
    // - Bob (in Space A -> has read access to minutes file) CAN see preview & file.
    const bobPosted = ((await w.as("bob")("meet.minutes.status", { summary: summaryA })).body as { posts: MeetingMinutesPostView[] }).posts[0];
    assert.ok(bobPosted?.preview?.decisions.includes("Acquire Acme for 50M"));
    assert.ok(bobPosted?.file);
    // - Erin (invited, absent, NOT in Space A -> NO read access) gets NO preview and NO file!
    const erinPosted = ((await w.as("erin")("meet.minutes.status", { summary: summaryA })).body as { posts: MeetingMinutesPostView[] }).posts[0];
    assert.equal(erinPosted?.preview, undefined, "absent invitee without minutes read access receives no preview");
    assert.equal(erinPosted?.file, undefined, "absent invitee without minutes read access receives no file id");
    // - Guest Gus (no read access) gets refused!
    const gusBySum = await w.as("gus")("meet.minutes.status", { summary: summaryA });
    assert.equal(gusBySum.status, 404, "guest without live read access is refused meet.minutes.status");

    // B3: Unscoped / unauthorized meet.followup.check refused for uninvited members and guests!
    assert.equal((await w.as("carol")("meet.followup.check", {})).status, 403, "non-admin cannot run unscoped meet.followup.check({})");
    assert.equal((await w.as("carol")("meet.followup.check", { call: ada.call })).status, 404, "uninvited member cannot run meet.followup.check({ call })");
    assert.equal((await w.as("gus")("meet.followup.check", {})).status, 403, "guest cannot run meet.followup.check({})");
    assert.equal((await w.as("gus")("meet.followup.check", { call: ada.call })).status, 403, "guest cannot run meet.followup.check({ call })");

    // B5: Durable call revocation guard (AGH-004) blocks BOTH follow-up registration AND auto-posting!
    const revokedMeeting = ((await w.as("ada")("meet.meeting.create", {
      title: "Revoked Host Sync",
      invitees: ["bob"],
      conversation: { id: spaceA.id },
      postMinutes: { reviewBeforePost: false, share: "viewer" },
    })).body as { meeting: { id: string; code: string } }).meeting;
    const adaRev = await w.join("ada", revokedMeeting.code);
    const bobRev = await w.join("bob", revokedMeeting.code);
    const revAppointed = await w.as("ada")("meet.agent.appoint", { call: adaRev.call, hear: false, notes: true });
    assert.equal(revAppointed.status, 200);
    await w.as("ada")("meet.agenda.update", { call: adaRev.call, items: [{ title: "Revoke test", minutes: 10 }] });
    await w.as("ada")("meet.agenda.advance", { call: adaRev.call, action: "open" });
    await w.as("ada")("meet.agenda.decide", { call: adaRev.call, kind: "action", text: "Should never follow up", owner: "bob", dueDate: "2026-12-16", confirmed: true });
    // Host explicitly stops/revokes Mochi BEFORE ending the call!
    assert.equal((await w.as("ada")("meet.agent.stop", { call: adaRev.call })).status, 200);
    assert.equal((await w.as("ada")("rtc.call.end", { call: adaRev.call })).status, 200);
    adaRev.client.socket.close();
    bobRev.client.socket.close();

    const revTranscriptId = randomUUID();
    await w.app.database.transcripts.add({
      id: revTranscriptId, workspace: "default", call: adaRev.call, owner: "ada", task: revTranscriptId, source: "live",
      liveSource: { call: adaRev.call, origin: { type: "meet.meeting", id: revokedMeeting.id }, owner: "ada", delegation: revAppointed.body.delegation.id, startedAt: w.getNow() - 60_000, endedAt: w.getNow() },
      state: "ready", language: "en", revision: 1, originalRevision: 1, sourceRevision: 1, completedTracks: ["mic-ada"],
      segments: [{ segmentId: "r1", sourceTrack: "mic-ada", startMs: 1000, endMs: 4000, speaker: { label: "Bob" }, text: "Should never follow up.", language: "en" }],
    });
    await scriptChat("gpt-4.1", [{ promptIncludes: "Should never follow up", text: JSON.stringify({ items: [{ kind: "action", text: "Should never follow up", segments: ["r1"], due: null, owner: null }] }) }]);
    const revGen = await w.as("ada")("minutes.summary.generate", { transcript: revTranscriptId });
    assert.equal(revGen.status, 200);
    const revSummary = revGen.body.summary as string;

    const revPost = await w.eventually(
      async () => ((await w.as("ada")("meet.minutes.status", { summary: revSummary })).body as { posts: MeetingMinutesPostView[] }).posts[0],
      (p) => p?.state === "skipped",
      "revoked call skips automatic post-back durably (B5)",
    );
    assert.equal(revPost.state, "skipped");
    assert.equal(revPost.message, undefined);
    const revFollowups = ((await w.as("ada")("meet.followup.list", { meeting: revokedMeeting.id })).body as { followups: ActionFollowupView[] }).followups;
    assert.equal(revFollowups.length, 0, "revoked call must NOT register action-item follow-ups (B5)");
  });

  test(`${engine}: B4 — CA6 space meeting receives exactly one minutes card when minutes.summary.ready fires and task queue drains`, async (t) => {
    const w = await workspace(t, engine, { knowledge: true });

    // Create a space, appoint Ada's agent to manage it (CA1), and arrange a meeting via CA6!
    const space = (await w.as("ada")("chat.conversation.create", { kind: "space", name: "CA6 Sync Space", people: ["bob"] })).body as { id: string };
    const appointedSpace = await w.as("ada")("chat.agent.appoint", { conversation: space.id, duties: ["meetings"] });
    assert.equal(appointedSpace.status, 200, JSON.stringify(appointedSpace.body));

    const proposed = await w.as("ada")("chat.meeting.propose", {
      conversation: space.id,
      title: "CA6 + MA9 Sync",
      durationMinutes: 30,
      from: new Date(w.getNow()).toISOString(),
      to: new Date(w.getNow() + 3 * 24 * 60 * 60_000).toISOString(),
    });
    assert.equal(proposed.status, 200, JSON.stringify(proposed.body));
    const spaceMeeting = (proposed.body as { meeting: { id: string; thread: string } }).meeting;

    const confirmed = await w.as("ada")("chat.meeting.confirm", {
      conversation: space.id,
      meeting: spaceMeeting.id,
      slot: 0,
      minutesShare: "viewer",
    });
    assert.equal(confirmed.status, 200, JSON.stringify(confirmed.body));
    const meetId = (confirmed.body as { meeting: { meetId?: string; meetCode?: string } }).meeting.meetId!;
    const meetCode = (confirmed.body as { meeting: { meetCode?: string } }).meeting.meetCode!;
    assert.ok(meetId && meetCode);

    // Run the Meet call, appoint Mochi, end call, and generate minutes -> BOTH MA9 and CA6 subscribe to minutes.summary.ready!
    const ada = await w.join("ada", meetCode);
    const bob = await w.join("bob", meetCode);
    const callAppointed = await w.as("ada")("meet.agent.appoint", { call: ada.call, hear: false, notes: true });
    assert.equal(callAppointed.status, 200);
    assert.equal((await w.as("ada")("rtc.call.end", { call: ada.call })).status, 200);
    ada.client.socket.close();
    bob.client.socket.close();

    const transcriptId = randomUUID();
    await w.app.database.transcripts.add({
      id: transcriptId, workspace: "default", call: ada.call, owner: "ada", task: transcriptId, source: "live",
      liveSource: { call: ada.call, origin: { type: "meet.meeting", id: meetId }, owner: "ada", delegation: callAppointed.body.delegation.id, startedAt: w.getNow() - 60_000, endedAt: w.getNow() },
      state: "ready", language: "en", revision: 1, originalRevision: 1, sourceRevision: 1, completedTracks: ["mic-ada"],
      segments: [{ segmentId: "c1", sourceTrack: "mic-ada", startMs: 1000, endMs: 4000, speaker: { label: "Ada" }, text: "Decided to ship single card.", language: "en" }],
    });
    await scriptChat("gpt-4.1", [{ promptIncludes: "ship single card", text: JSON.stringify({ items: [{ kind: "decision", text: "Ship single card", segments: ["c1"], due: null, owner: null }] }) }]);
    assert.equal((await w.as("ada")("minutes.summary.generate", { transcript: transcriptId })).status, 200);

    // Wait for minutes to post, then give the embedded task worker plenty of time for CA6's queued MEETING_MINUTES_TASK to drain too!
    await w.eventually(
      async () => ((await w.as("ada")("chat.message.list", { conversation: space.id, thread: spaceMeeting.thread })).body as { messages: { files?: { id: string }[] }[] }).messages,
      (msgs) => msgs.some((m) => (m.files ?? []).length > 0),
      "minutes card posted into CA6 space thread",
    );
    await wait(600);
    const threadMsgs = ((await w.as("ada")("chat.message.list", { conversation: space.id, thread: spaceMeeting.thread })).body as { messages: { id: string; files?: { id: string }[] }[] }).messages;
    const cardMsgs = threadMsgs.filter((m) => (m.files ?? []).length > 0);
    assert.equal(cardMsgs.length, 1, `CA6 + MA9 must post EXACTLY ONE minutes card, got ${cardMsgs.length}`);
  });
}
