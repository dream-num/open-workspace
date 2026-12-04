import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import type { JoinAnswer } from "@open-workspace/core/call";
import type { SignalingLive } from "@open-workspace/core/call-agent";
import { SYSTEM_ACTOR, type ExecutionContext } from "@open-workspace/core/context";
import type { EventEnvelope } from "@open-workspace/core/event";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { MEET_REPOSITORY, type MeetRepository } from "@open-workspace/meet-server/repository";
import { AGENT_DELEGATIONS, HOST_ACTS, withAppointment, type AgentDelegations, type HostActs } from "@open-workspace/server-core/agent-delegations";
import { CAPABILITIES, type CapabilityRegistry } from "@open-workspace/server-core/capabilities";
import { EVENTS } from "@open-workspace/server-core/events";
import { PLATFORM_API, type ServerModule } from "@open-workspace/server-core/module";
import { mediaStandIn, signalingClient } from "./rtc-media.testing.ts";
import { installed } from "./server.ts";
import { accountsServer, type Headers } from "./testing.ts";

/*
 * Meet interaction (MA7; AGH-160 to AGH-165; HAT-51 to HAT-55; issue #1020):
 * Polls, Q&A queue, emoji reactions, breakout rooms and quick quizzes over HTTP, MCP and signaling,
 * for people, programs and an appointed hosting agent, on BOTH SQLite and PostgreSQL.
 */

for (const engine of ["sqlite", "postgres"] as const) {
  test(`${engine}: HAT-51, HAT-53, HAT-54, HAT-55 — polls, Q&A, ephemeral reactions, breakouts & quizzes with NO model configured`, async (t) => {
    const pg = engine === "postgres" ? await startTestPostgres() : undefined;
    const secret = randomBytes(32).toString("hex");
    const media = await mediaStandIn(t, secret, { addresses: ["203.0.113.10"], protocols: ["udp"], ports: { first: 44100, last: 44110 }, webRtcServer: true });
    const observedEvents: EventEnvelope[] = [];
    let meetRepo!: MeetRepository;
    const observer: ServerModule = {
      manifest: { id: "ma7observer", platform: PLATFORM_API, version: "1.0.0", testing: true, requires: [EVENTS, MEET_REPOSITORY] },
      start(_ctx, services) {
        meetRepo = services.get(MEET_REPOSITORY);
        const stop = services.get(EVENTS).listen((ev) => { observedEvents.push(ev); });
        return { close() { stop(); } };
      },
    };
    const app = await accountsServer(t, {
      WORKSPACE_TESTING: "1",
      WORKSPACE_RTC_GRANT_KEY: "synthetic-grant-key-for-ma7-tests-only",
      WORKSPACE_RTC_MEDIA_URL: media.url,
      WORKSPACE_RTC_MEDIA_SECRET: secret,
      ...(pg && { WORKSPACE_DATABASE: "postgres", WORKSPACE_DATABASE_URL: await pg.database() }),
    }, [...installed, observer]).finally(() => { if (pg) t.after(() => pg.stop()); });

    await app.server.app.listen({ port: 0, host: "127.0.0.1" });
    const { port } = app.server.app.server.address() as AddressInfo;

    // 1 host + 6 participants + 1 outsider + 1 user in another workspace.
    const [ada, p1, p2, p3, p4, p5, p6, outsider] = await Promise.all([
      app.person("ada", "owner"),
      app.person("p1", "member"),
      app.person("p2", "member"),
      app.person("p3", "member"),
      app.person("p4", "member"),
      app.person("p5", "member"),
      app.person("p6", "member"),
      app.person("outsider", "member"),
    ]);

    // Cross-workspace user for isolation checks.
    await app.organization("other-org", "Other Org");
    const otherWs = await app.person("other-user", "owner", "other-org");

    const ok = async (id: string, input: object, who: Headers) => {
      const res = await app.capability(id, input, who);
      assert.equal(res.status, 200, `${id}: ${JSON.stringify(res.body)}`);
      return res.body;
    };
    const mcp = async (name: string, args: object, who: Headers) => {
      const res = await app.mcp("tools/call", { name, arguments: args }, who);
      assert.equal(res.status, 200, `MCP ${name}: ${JSON.stringify(res.body)}`);
      assert.equal(res.body.result.isError, undefined, `MCP ${name} error: ${JSON.stringify(res.body)}`);
      return JSON.parse(res.body.result.content[0].text);
    };

    // Create meeting & join Ada + 6 participants.
    const { meeting } = await ok("meet.meeting.create", { access: "trusted", title: "All Hands" }, ada);
    const adaJoin = (await ok("meet.session.join", { code: meeting.code, clientKind: "page" }, ada)).join as JoinAnswer;
    const callId = adaJoin.call.id;
    const p1Join = (await ok("meet.session.join", { code: meeting.code, clientKind: "page" }, p1)).join as JoinAnswer;
    for (const member of [p2, p3, p4, p5, p6]) {
      await ok("meet.session.join", { code: meeting.code, clientKind: "page" }, member);
    }

    // ---- HAT-51: Polls (named + anonymous, HTTP + MCP, no model configured) ----
    // Non-host cannot create poll; outsider & cross-workspace caller refused.
    assert.equal((await app.capability("meet.poll.create", { call: callId, question: "Hi?", options: ["Yes", "No"] }, p1)).status, 403);
    assert.equal((await app.capability("meet.poll.create", { call: callId, question: "Hi?", options: ["Yes", "No"] }, outsider)).status, 404);
    assert.equal((await app.capability("meet.poll.create", { call: callId, question: "Hi?", options: ["Yes", "No"] }, otherWs)).status, 404);

    const waitForEvent = async (what: string, match: (e: EventEnvelope) => boolean): Promise<EventEnvelope> => {
      const end = Date.now() + 3000;
      while (true) {
        const found = observedEvents.find(match);
        if (found) return found;
        if (Date.now() > end) assert.fail(`Event ${what} not observed; got: ${JSON.stringify(observedEvents.map((e) => e.type))}`);
        await new Promise((r) => setTimeout(r, 20));
      }
    };

    // Host creates an anonymous poll over MCP.
    const anonCreated = await mcp("meet_poll_create", {
      call: callId,
      question: "Ship on Friday?",
      options: ["Yes", "No"],
      anonymous: true,
      showResults: true,
    }, ada);
    const anonPollId = anonCreated.poll.id as string;
    const anonPollCreatedAt = anonCreated.poll.createdAt as number;
    assert.equal(anonCreated.poll.anonymous, true);
    await waitForEvent("meet.poll.opened", (e) => e.type === "meet.poll.opened" && (e.data as { poll?: string }).poll === anonPollId);

    // Wait briefly so voter receipt timestamps strictly differ from poll.createdAt (proves B1a decoupling).
    await new Promise((r) => setTimeout(r, 15));
    const voteStartedAt = Date.now();
    assert.ok(voteStartedAt > anonPollCreatedAt);

    // Participant votes once; second vote is refused (409); outsider refused (404).
    const optYes = anonCreated.poll.options[0].id as string;
    const optNo = anonCreated.poll.options[1].id as string;
    await ok("meet.poll.vote", { call: callId, poll: anonPollId, options: [optYes] }, p1);
    await mcp("meet_poll_vote", { call: callId, poll: anonPollId, options: [optNo] }, p2);
    assert.equal((await app.capability("meet.poll.vote", { call: callId, poll: anonPollId, options: [optYes] }, p1)).status, 409, "duplicate vote refused");
    assert.equal((await app.capability("meet.poll.vote", { call: callId, poll: anonPollId, options: [optYes] }, outsider)).status, 404);

    // B1a: Verify anonymous ballot rows have NO voterId/voterName AND votedAt === poll.createdAt (decoupled from vote time / meet_poll_voters.voted_at).
    const rawAnonVotes = await meetRepo.pollVotes("default", anonPollId);
    const rawAnonVoters = await meetRepo.pollVoters("default", anonPollId);
    assert.equal(rawAnonVotes.length, 2);
    assert.deepEqual([...rawAnonVoters].sort(), ["p1", "p2"]);
    for (const ballot of rawAnonVotes) {
      assert.equal(ballot.voterId, undefined, "anonymous ballot row must not store voterId");
      assert.equal(ballot.voterName, undefined, "anonymous ballot row must not store voterName");
      assert.equal(ballot.votedAt, anonPollCreatedAt, "anonymous ballot votedAt must be constant poll.createdAt");
      assert.ok(ballot.votedAt < voteStartedAt, "anonymous ballot votedAt is decoupled from actual voting timestamp");
    }

    // B1b: Verify meet.poll.voted event for anonymous poll strips voter identity (actorid === SYSTEM_ACTOR.id).
    const anonVotedEvent = await waitForEvent(
      "meet.poll.voted",
      (e) => e.type === "meet.poll.voted" && (e.data as { poll?: string }).poll === anonPollId,
    );
    assert.equal(anonVotedEvent.actorid, SYSTEM_ACTOR.id, "anonymous poll vote event must not leak voter actorid");
    assert.equal(anonVotedEvent.actorkind, "system");

    // Host closes anonymous poll; ZERO voter identities anywhere in results!
    const anonClosed = await mcp("meet_poll_close", { call: callId, poll: anonPollId }, ada);
    assert.equal(anonClosed.poll.state, "closed");
    assert.equal(anonClosed.poll.totalVotes, 2);
    assert.equal(anonClosed.poll.options[0].votes, 1);
    assert.equal(anonClosed.poll.options[1].votes, 1);
    assert.equal(anonClosed.poll.options[0].voters, undefined, "anonymous poll must never expose voters");
    assert.equal(anonClosed.poll.options[1].voters, undefined, "anonymous poll must never expose voters");
    await waitForEvent("meet.poll.closed", (e) => e.type === "meet.poll.closed" && (e.data as { poll?: string }).poll === anonPollId);
    // Voting after close is refused.
    assert.equal((await app.capability("meet.poll.vote", { call: callId, poll: anonPollId, options: [optYes] }, p3)).status, 409);

    // ---- HAT-53: Q&A queue (submit, upvote, sort by upvotes & time, answer with assignee, hide) ----
    const q1 = (await ok("meet.question.submit", { call: callId, text: "First question?" }, p1)).question;
    const q2 = (await ok("meet.question.submit", { call: callId, text: "Most popular question?" }, p2)).question;
    const q3 = (await ok("meet.question.submit", { call: callId, text: "Anonymous question?", anonymous: true }, p3)).question;
    assert.equal(q3.author, undefined, "anonymous question omits author");
    const q2SubmittedEvent = await waitForEvent("meet.question.submitted", (e) => e.type === "meet.question.submitted" && (e.data as { question?: string }).question === q2.id);
    assert.equal(q2SubmittedEvent.actorid, "p2", "named question event keeps submitter actorid");
    // B1b: Verify anonymous question event strips submitter actorid!
    const q3SubmittedEvent = await waitForEvent("meet.question.submitted (anonymous)", (e) => e.type === "meet.question.submitted" && (e.data as { question?: string }).question === q3.id);
    assert.equal(q3SubmittedEvent.actorid, SYSTEM_ACTOR.id, "anonymous question event must not leak submitter actorid");
    assert.equal(q3SubmittedEvent.actorkind, "system");
    // Outsider & cross-workspace caller refused 404 on question list and reaction summary.
    assert.equal((await app.capability("meet.question.list", { call: callId }, outsider)).status, 404);
    assert.equal((await app.capability("meet.question.list", { call: callId }, otherWs)).status, 404);
    assert.equal((await app.capability("meet.reaction.summary", { call: callId }, outsider)).status, 404);
    assert.equal((await app.capability("meet.reaction.summary", { call: callId }, otherWs)).status, 404);

    // Upvote q2 twice (p1, p3) and q1 once (p4).
    await ok("meet.question.vote", { call: callId, question: q2.id, upvote: true }, p1);
    await mcp("meet_question_vote", { call: callId, question: q2.id, upvote: true }, p3);
    await ok("meet.question.vote", { call: callId, question: q1.id, upvote: true }, p4);

    const listed = await mcp("meet_question_list", { call: callId, sort: "popular" }, p1);
    assert.deepEqual(listed.questions.map((q: { id: string }) => q.id), [q2.id, q1.id, q3.id]);
    assert.equal(listed.questions[0].upvotes, 2);
    assert.equal(listed.questions[0].upvotedByMe, true);

    // Non-host cannot answer or hide.
    assert.equal((await app.capability("meet.question.answer", { call: callId, question: q2.id, answer: "Nope" }, p1)).status, 403);
    assert.equal((await app.capability("meet.question.hide", { call: callId, question: q3.id }, p1)).status, 403);

    // Host answers top-voted question and assigns to p2; hides q3.
    const answered = await mcp("meet_question_answer", { call: callId, question: q2.id, answer: "Shipping Monday.", assignedTo: "p2" }, ada);
    assert.equal(answered.question.state, "answered");
    assert.equal(answered.question.assignedTo.id, "p2");
    await waitForEvent("meet.question.answered", (e) => e.type === "meet.question.answered" && (e.data as { question?: string }).question === q2.id);

    await ok("meet.question.hide", { call: callId, question: q3.id, hidden: true }, ada);
    const visibleToP1 = (await ok("meet.question.list", { call: callId }, p1)).questions;
    assert.equal(visibleToP1.some((q: { id: string }) => q.id === q3.id), false, "hidden question invisible to non-host");
    const visibleToHost = (await ok("meet.question.list", { call: callId }, ada)).questions;
    assert.equal(visibleToHost.some((q: { id: string }) => q.id === q3.id), true, "host still sees hidden question");

    // ---- HAT-54: Ephemeral emoji reactions (live signaling broadcast, off business bus, rate limit, host disable) ----
    const sig = await signalingClient(t, port, p1, { callId, endpointId: p1Join.endpoint!, mediaEpoch: p1Join.call.mediaEpoch });
    await sig.ok("session.open", { grant: p1Join.grant! });
    const liveMessages = () => (sig.received as unknown as SignalingLive[]).filter((m) => m.event === "live").flatMap((m) => m.messages);

    // Wait for any prior outbox confirmations to settle before measuring reaction events.
    await new Promise((r) => setTimeout(r, 80));
    const eventsBeforeReactions = observedEvents.length;
    const sentReaction = await ok("meet.reaction.send", { call: callId, emoji: "🎉" }, p2);
    assert.equal(sentReaction.reaction.emoji, "🎉");
    // Disallowed emoji rejected.
    assert.equal((await app.capability("meet.reaction.send", { call: callId, emoji: "😈" }, p2)).status, 400);

    // Wait for live signaling broadcast of the reaction.
    const deadline = Date.now() + 3000;
    while (!liveMessages().some((item) => item.type === "reaction" && item.reaction.emoji === "🎉")) {
      if (Date.now() > deadline) assert.fail(`No live reaction received over signaling: ${JSON.stringify(sig.received)}`);
      await new Promise((r) => setTimeout(r, 25));
    }
    await new Promise((r) => setTimeout(r, 80));
    // Reactions MUST stay off the business event bus (AGH-046)!
    assert.equal(observedEvents.length, eventsBeforeReactions, "reactions must NOT emit business events");

    // Rate limit enforcement (burst = 5): 4 more succeed, 6th returns 429.
    for (let i = 0; i < 4; i += 1) {
      await ok("meet.reaction.send", { call: callId, emoji: "👍" }, p2);
    }
    assert.equal((await app.capability("meet.reaction.send", { call: callId, emoji: "👍" }, p2)).status, 429, "rate limit triggers");

    // Host turns reactions off; subsequent send is refused with reason (HAT-54).
    assert.equal((await app.capability("meet.reaction.set", { call: callId, enabled: false }, p1)).status, 403);
    await mcp("meet_reaction_set", { call: callId, enabled: false }, ada);
    const blockedReaction = await app.capability("meet.reaction.send", { call: callId, emoji: "👏" }, p3);
    assert.equal(blockedReaction.status, 403);
    assert.match(String(blockedReaction.body.message ?? blockedReaction.body.error?.message ?? ""), /off/i);

    // ---- HAT-55: Breakout rooms (6 people -> 3 rooms at random, 5-min timer + 30s countdown, help, broadcast, close) + Quick quiz ----
    // Non-host p1 refused 403 on all host breakout capabilities; outsider & other-workspace refused 404 on get.
    assert.equal((await app.capability("meet.breakout.create", { call: callId, count: 2 }, p1)).status, 403);
    assert.equal((await app.capability("meet.breakout.get", { call: callId }, outsider)).status, 404);
    assert.equal((await app.capability("meet.breakout.get", { call: callId }, otherWs)).status, 404);

    const createdBr = await mcp("meet_breakout_create", { call: callId, count: 3, shuffle: true }, ada);
    assert.equal(createdBr.breakout.rooms.length, 3);
    const totalAssigned = createdBr.breakout.rooms.reduce((sum: number, r: { participants: unknown[] }) => sum + r.participants.length, 0);
    assert.equal(totalAssigned, 6, "all 6 non-host participants randomly split across 3 rooms");
    for (const r of createdBr.breakout.rooms) assert.equal(r.participants.length, 2, "even random split: 2 per room");
    assert.equal((await app.capability("meet.breakout.assign", { call: callId, shuffle: true }, p1)).status, 403);
    assert.equal((await app.capability("meet.breakout.open", { call: callId }, p1)).status, 403);

    const openedBr = await mcp("meet_breakout_open", { call: callId, durationSeconds: 300, countdownSeconds: 30 }, ada);
    assert.equal(openedBr.breakout.state, "open");
    assert.equal(openedBr.breakout.countdownSeconds, 30);
    assert.ok(openedBr.breakout.rooms.every((r: { callId?: string }) => typeof r.callId === "string" && r.callId.length > 0));
    await waitForEvent("meet.breakout.opened", (e) => e.type === "meet.breakout.opened");
    assert.equal((await app.capability("meet.breakout.broadcast", { call: callId, text: "Nope" }, p1)).status, 403);
    assert.equal((await app.capability("meet.breakout.close", { call: callId }, p1)).status, 403);

    // Assigned participant can join their breakout RTC call; unassigned participant is denied!
    const room0 = openedBr.breakout.rooms[0] as { id: string; callId: string; participants: { id: string }[] };
    const room1 = openedBr.breakout.rooms[1] as { id: string; callId: string; participants: { id: string }[] };
    const headersByUser: Record<string, Headers> = { p1, p2, p3, p4, p5, p6 };
    const memberInRoom0 = headersByUser[room0.participants[0].id];
    const memberInRoom1 = headersByUser[room1.participants[0].id];
    const joinedRoom0 = await ok("rtc.call.join", { call: room0.callId, clientKind: "page" }, memberInRoom0);
    assert.equal(joinedRoom0.admission.outcome, "admit");
    assert.equal((await app.capability("rtc.call.join", { call: room0.callId, clientKind: "page" }, memberInRoom1)).status, 404, "unassigned participant refused from another breakout room");

    // Room 0 calls for help; reaches host! Unassigned participant cannot call for help for room 0.
    assert.equal((await app.capability("meet.breakout.help", { call: callId, room: room0.id, message: "Help" }, memberInRoom1)).status, 403);
    const helpRes = await ok("meet.breakout.help", { call: callId, room: room0.id, message: "Need clarification on Q2" }, memberInRoom0);
    assert.equal(helpRes.breakout.rooms[0].help.message, "Need clarification on Q2");
    await waitForEvent("meet.breakout.help", (e) => e.type === "meet.breakout.help" && (e.data as { room?: string }).room === room0.id);

    // Host broadcasts message to all breakout rooms.
    const broadcastRes = await mcp("meet_breakout_broadcast", { call: callId, text: "Wrapping up soon!" }, ada);
    assert.equal(broadcastRes.broadcast.text, "Wrapping up soon!");
    await waitForEvent("meet.breakout.broadcast", (e) => e.type === "meet.breakout.broadcast");

    // Start 30-second countdown, verify inCountdown === true, then close cleanly and verify breakout RTC calls ended!
    const closingBr = await ok("meet.breakout.close", { call: callId, countdownSeconds: 30 }, ada);
    assert.equal(closingBr.breakout.state, "closing");
    assert.equal(closingBr.breakout.inCountdown, true);
    assert.ok(closingBr.breakout.remainingSeconds <= 30);

    const closedBr = await mcp("meet_breakout_close", { call: callId }, ada);
    assert.equal(closedBr.breakout.state, "closed");
    await waitForEvent("meet.breakout.closed", (e) => e.type === "meet.breakout.closed");
    // Breakout room RTC call is ended cleanly!
    const room0After = await ok("rtc.call.get", { call: room0.callId }, memberInRoom0);
    assert.equal(room0After.call.state, "ended");

    // B2c: Reopen closed breakout session WITHOUT durationSeconds — stale endsAt & help alerts must be cleared!
    const reopenedBr = await ok("meet.breakout.open", { call: callId }, ada);
    assert.equal(reopenedBr.breakout.state, "open");
    assert.equal(reopenedBr.breakout.endsAt, undefined, "reopen without durationSeconds must clear stale endsAt");
    assert.equal(reopenedBr.breakout.inCountdown, false);
    assert.equal(reopenedBr.breakout.rooms[0].help, undefined, "reopen must clear stale help alerts");
    const afterReopenGet = await ok("meet.breakout.get", { call: callId }, ada);
    assert.equal(afterReopenGet.breakout.state, "open", "reopened untimed breakout must stay open on read");
    assert.equal(afterReopenGet.breakout.endsAt, undefined);
    await ok("meet.breakout.close", { call: callId }, ada);

    // Quick quiz (anonymous & named): verify answer hiding while open, reveal & score summary on close, zero leakage on anonymous!
    const anonQuiz = await mcp("meet_poll_create", {
      call: callId,
      kind: "quiz",
      question: "What is the breakout room limit?",
      options: ["10", "50", "100"],
      correctOptions: [2],
      explanation: "Google Meet supports up to 100 breakout rooms.",
      anonymous: true,
    }, ada);
    const qzId = anonQuiz.poll.id as string;
    // Non-host does NOT see correct answers while quiz is open!
    const p1SeesOpen = await ok("meet.poll.get", { call: callId, poll: qzId }, p1);
    assert.equal(p1SeesOpen.poll.correctOptionIds, undefined, "correct answer hidden while quiz is open");
    assert.equal(p1SeesOpen.poll.options[2].correct, undefined);

    await ok("meet.poll.vote", { call: callId, poll: qzId, options: [anonQuiz.poll.options[2].id] }, p1); // right
    await ok("meet.poll.vote", { call: callId, poll: qzId, options: [anonQuiz.poll.options[0].id] }, p2); // wrong

    const closedAnonQuiz = await mcp("meet_poll_close", { call: callId, poll: qzId }, ada);
    assert.deepEqual(closedAnonQuiz.poll.correctOptionIds, [anonQuiz.poll.options[2].id]);
    assert.equal(closedAnonQuiz.poll.quizSummary.totalResponses, 2);
    assert.equal(closedAnonQuiz.poll.quizSummary.correctCount, 1);
    assert.equal(closedAnonQuiz.poll.quizSummary.accuracy, 50);
    assert.equal(closedAnonQuiz.poll.quizSummary.scores, undefined, "anonymous quiz must NOT leak individual scores");
    assert.equal(closedAnonQuiz.poll.options[2].voters, undefined, "anonymous quiz must NOT leak voters");

    // Named quiz reveals individual scores on close!
    const namedQuiz = await ok("meet.poll.create", {
      call: callId,
      kind: "quiz",
      question: "Countdown length?",
      options: ["15s", "30s"],
      correctOptions: [1],
      anonymous: false,
    }, ada);
    await ok("meet.poll.vote", { call: callId, poll: namedQuiz.poll.id, options: [namedQuiz.poll.options[1].id] }, p1);
    const closedNamedQuiz = await ok("meet.poll.close", { call: callId, poll: namedQuiz.poll.id }, ada);
    assert.equal(closedNamedQuiz.poll.quizSummary.correctCount, 1);
    assert.equal(closedNamedQuiz.poll.quizSummary.accuracy, 100);
    assert.deepEqual(closedNamedQuiz.poll.quizSummary.scores, [{ userId: "p1", name: "p1", correct: true, score: 100 }]);
  });

  test(`${engine}: HAT-52 & AX1 security — appointed hosting agent operates polls, Q&A, reactions summary (no names), breakouts; held/stopped/cross-call refused`, async (t) => {
    const pg = engine === "postgres" ? await startTestPostgres() : undefined;
    const secret = randomBytes(32).toString("hex");
    const media = await mediaStandIn(t, secret, { addresses: ["203.0.113.10"], protocols: ["udp"], ports: { first: 44120, last: 44130 }, webRtcServer: true });
    let registry!: CapabilityRegistry;
    let delegations!: AgentDelegations;
    let hostActs!: HostActs;
    const probe: ServerModule = {
      manifest: { id: "ma7agentprobe", platform: PLATFORM_API, version: "1.0.0", testing: true, requires: [CAPABILITIES, AGENT_DELEGATIONS, HOST_ACTS] },
      start(_ctx, services) {
        registry = services.get(CAPABILITIES);
        delegations = services.get(AGENT_DELEGATIONS);
        hostActs = services.get(HOST_ACTS);
        return {};
      },
    };
    const app = await accountsServer(t, {
      WORKSPACE_TESTING: "1",
      WORKSPACE_RTC_GRANT_KEY: "synthetic-grant-key-for-ma7-agent-tests",
      WORKSPACE_RTC_MEDIA_URL: media.url,
      WORKSPACE_RTC_MEDIA_SECRET: secret,
      ...(pg && { WORKSPACE_DATABASE: "postgres", WORKSPACE_DATABASE_URL: await pg.database() }),
    }, [...installed, probe]).finally(() => { if (pg) t.after(() => pg.stop()); });

    const [ada, bob] = await Promise.all([
      app.person("ada", "owner"),
      app.person("bob", "member"),
    ]);

    // Ensure Ada has her Workspace Agent ("Mochi").
    const ensureAgent = await app.capability("copilot.agent.get", {}, ada);
    assert.equal(ensureAgent.status, 200);
    const updatedAgent = await app.capability("copilot.agent.update", { name: "Mochi", expectedVersion: ensureAgent.body.version }, ada);
    assert.equal(updatedAgent.status, 200);

    // Start two meetings: callA (agent appointed) and callB (no agent appointed).
    const mA = (await app.capability("meet.meeting.create", { access: "trusted", title: "Call A" }, ada)).body.meeting;
    const mB = (await app.capability("meet.meeting.create", { access: "trusted", title: "Call B" }, ada)).body.meeting;
    const callA = (await app.capability("meet.session.join", { code: mA.code, clientKind: "page" }, ada)).body.join.call.id as string;
    await app.capability("meet.session.join", { code: mA.code, clientKind: "page" }, bob);
    const callB = (await app.capability("meet.session.join", { code: mB.code, clientKind: "page" }, ada)).body.join.call.id as string;

    // Appoint Mochi to callA.
    const appointed = await app.capability("meet.agent.appoint", { call: callA }, ada);
    assert.equal(appointed.status, 200, JSON.stringify(appointed.body));
    const delegation = appointed.body.delegation as { id: string; agent: { id: string; name: string } };
    assert.ok(hostActs.of("host").some((a) => a.capability === "meet.poll.create"), "MA7 host acts registered in HOST_ACTS");

    const agentContext = (): ExecutionContext => withAppointment({
      workspace: "default",
      actor: { id: "ada", name: "Ada", kind: "person", agent: { id: delegation.agent.id, name: delegation.agent.name } },
      role: "owner",
      scopes: ["read", "write"],
      channel: "http",
      requestId: "agent-req",
    }, delegation);

    // 1. AX1 guard check: poll runs "free", quiz returns "ask" (AGH-165)!
    const pollRuling = await delegations.rule(agentContext(), { id: "meet.poll.create" }, { call: callA, kind: "poll", question: "A or B?", options: ["A", "B"] });
    assert.equal(pollRuling?.ruling, "free");
    const quizRuling = await delegations.rule(agentContext(), { id: "meet.poll.create" }, { call: callA, kind: "quiz", question: "Q?", options: ["A", "B"], correctOptions: [0] });
    assert.equal(quizRuling?.ruling, "ask", "agent quiz creation must ask host first (AGH-165)");

    // 2. HAT-52: Appointed agent creates poll, Bob votes, agent closes poll and reads result!
    const createdPoll = await registry.execute("meet.poll.create", { call: callA, question: "Vote on A or B", options: ["A", "B"] }, agentContext()) as { poll: { id: string; options: { id: string }[] } };
    await app.capability("meet.poll.vote", { call: callA, poll: createdPoll.poll.id, options: [createdPoll.poll.options[0].id] }, bob);
    const closedPoll = await registry.execute("meet.poll.close", { call: callA, poll: createdPoll.poll.id }, agentContext()) as { poll: { state: string; totalVotes: number } };
    assert.equal(closedPoll.poll.state, "closed");
    assert.equal(closedPoll.poll.totalVotes, 1);

    // 3. HAT-54: Bob sends reaction; agent reads reaction summary and sees ONLY count, NEVER sender names!
    assert.equal((await app.capability("meet.reaction.send", { call: callA, emoji: "👍" }, bob)).status, 200);
    const summaryForAgent = await registry.execute("meet.reaction.summary", { call: callA }, agentContext()) as { total: number; counts: Record<string, number>; recent?: unknown };
    assert.equal(summaryForAgent.total, 1);
    assert.equal(summaryForAgent.counts["👍"], 1);
    assert.equal(summaryForAgent.recent, undefined, "agent must NEVER see who reacted");

    // 4. Cross-call refusal: agent appointed to callA CANNOT act in callB!
    await assert.rejects(
      () => registry.execute("meet.poll.create", { call: callB, question: "Wrong call", options: ["X", "Y"] }, agentContext()),
      (err: { code?: string }) => err.code === "forbidden",
    );

    // 5. Held refusal: host holds agent -> mutating host acts refused!
    assert.equal((await app.capability("meet.agent.hold", { call: callA }, ada)).status, 200);
    await assert.rejects(
      () => registry.execute("meet.poll.create", { call: callA, question: "While held", options: ["X", "Y"] }, agentContext()),
      (err: { code?: string }) => err.code === "forbidden",
    );

    // 6. Resume -> works again; Stop -> refused!
    assert.equal((await app.capability("meet.agent.resume", { call: callA }, ada)).status, 200);
    const afterResume = await registry.execute("meet.breakout.create", { call: callA, count: 2 }, agentContext()) as { breakout: { rooms: unknown[] } };
    assert.equal(afterResume.breakout.rooms.length, 2);

    assert.equal((await app.capability("meet.agent.stop", { call: callA }, ada)).status, 200);
    await assert.rejects(
      () => registry.execute("meet.breakout.open", { call: callA }, agentContext()),
      (err: { code?: string }) => err.code === "forbidden",
    );
  });
}
