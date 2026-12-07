import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { standInModels } from "@open-workspace/chat-server/space-agent-testing";
import { toolName } from "@open-workspace/core/capability";
import type { ChatPollView, ChatSurveyView, SpaceStandupConfigView, SpaceStandupRoundView } from "@open-workspace/core/space-async";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { homeserver, MATRIX_KEY, spaceAgentFixture } from "./chat-space-agent.testing.ts";
import { installed } from "./server.ts";
import { accountsServer, type Headers } from "./testing.ts";

/*
 * Asynchronous work in a Chat space end-to-end (CA7; requirements-agent-host, AGH-260 to AGH-262; HAT-96 to HAT-98),
 * over BOTH HTTP and MCP on BOTH SQLite and PostgreSQL, with the real Identity AX1 AGENT_DELEGATIONS keeper,
 * Calendar (G4 business calendars + free/busy), Localization, Chat, and Notifications modules.
 */

interface Message {
  id: string;
  text: string;
  sender: { kind: string; id: string };
  poll?: ChatPollView;
  survey?: ChatSurveyView;
}

const START_MONDAY = Date.parse("2030-01-07T08:00:00.000Z");

for (const engine of ["sqlite", "postgres"] as const) {
  test(`${engine}: CA7 polls (no model + agent auto-close), truly anonymous surveys, and working-day stand-ups with leave & holidays (HAT-96 to HAT-98)`, {
    skip: engine === "postgres" && !process.env.WORKSPACE_TEST_DATABASE_URL,
  }, async (t) => {
    const realNow = Date.now.bind(Date);
    let offset = START_MONDAY - realNow();
    t.mock.method(Date, "now", () => realNow() + offset);
    const moveTo = (targetMs: number) => {
      offset = targetMs - realNow();
    };

    const pg = engine === "postgres" ? await startTestPostgres() : undefined;
    const matrix = await homeserver(t);
    const models = standInModels();
    const fixture = spaceAgentFixture({ models: models.port, useAnswer: true });
    const server = await accountsServer(t, {
      WORKSPACE_MODULES: "localization,organization,authorization,admin,files,drive,calendar,chat,notifications,spaceagentfixture",
      WORKSPACE_TESTING: "1",
      WORKSPACE_WORKER: "embedded",
      WORKSPACE_WORKER_INTERVAL: "50",
      WORKSPACE_CHAT_MATRIX_URL: matrix,
      WORKSPACE_CHAT_MATRIX_JWT_KEY: MATRIX_KEY,
      ...(pg ? { WORKSPACE_DATABASE: engine, WORKSPACE_DATABASE_URL: await pg.database() } : {}),
    }, [...installed, fixture.module]).finally(() => { if (pg) t.after(() => pg.stop()); });
    const { database } = server;

    const until = async <T>(read: () => Promise<T | undefined | false>, what: string): Promise<T> => {
      for (let tries = 0; tries < 300; tries++) {
        const found = await read().catch(() => undefined);
        if (found) return found;
        await wait(50);
      }
      assert.fail(`${what} did not happen`);
    };

    for (const channel of ["http", "mcp"] as const) await t.test(channel, async () => {
      moveTo(START_MONDAY);
      const id = (name: string) => `${name}-${channel}-ca7`;
      const ttl = 30 * 86_400_000;
      const session = (name: string, role: "member" | "owner" | "guest" = "member") => server.person(id(name), role, "default", ttl);
      const owner = await session("owner", "owner");
      const ada = await session("ada", "member");
      const bob = await session("bob", "member");
      const carol = await session("carol", "member");
      const mei = await session("mei", "member");
      const outsider = await session("outsider", "member");
      const guest = await session("gus", "guest");
      assert.ok(await database.accounts.putAgentAccount({
        workspace: "default", id: id("agent-ada"), person: id("ada"), name: `Mochi${channel}`, createdAt: Date.now(), updatedAt: Date.now(),
      }));

      async function call(capability: string, input: object, who: Headers) {
        if (channel === "http") {
          const answer = await server.capability(capability, input, who);
          return { body: answer.body, error: answer.status >= 400 };
        }
        const { result, error } = (await server.mcp("tools/call", { name: toolName(capability), arguments: input }, who)).body;
        if (!result) return { body: error, error: true };
        return { body: result.isError ? result.structuredContent : JSON.parse(result.content[0].text), error: Boolean(result.isError) };
      }
      const ok = async <T>(capability: string, input: object, who: Headers) => {
        const { body, error } = await call(capability, input, who);
        assert.equal(error, false, `${capability}: ${JSON.stringify(body)}`);
        return body as T;
      };
      const refused = async (capability: string, input: object, who: Headers) => {
        const { body, error } = await call(capability, input, who);
        assert.equal(error, true, `${capability} should have been refused`);
        return body as { code?: string; message?: string };
      };

      // Create the space (no agent appointed yet!).
      const conversation = (await ok<{ id: string }>("chat.conversation.create", {
        kind: "space", name: `Async ${channel}`, people: [id("bob"), id("carol")],
      }, ada)).id;

      // ===========================================================================================================
      // HAT-96 Part 1: Polls built for people & programs FIRST (no agent, no model)
      // ===========================================================================================================
      const createdPoll = await ok<{ poll: ChatPollView; message: string }>("chat.poll.create", {
        conversation,
        question: "Team lunch on Friday?",
        options: ["Pizza", "Sushi", "Tacos"],
        multiple: false,
        anonymous: false,
      }, ada);
      assert.equal(createdPoll.poll.state, "open");
      assert.equal(createdPoll.poll.options.length, 3);

      // Outsider and non-member guest cannot read or vote on the poll (CHAT-064).
      await refused("chat.poll.get", { conversation, poll: createdPoll.poll.id }, outsider);
      await refused("chat.poll.vote", { conversation, poll: createdPoll.poll.id, options: [0] }, guest);

      // Bob votes for Pizza, then switches to Sushi; live tallies follow.
      let voted = await ok<{ poll: ChatPollView }>("chat.poll.vote", { conversation, poll: createdPoll.poll.id, options: [0] }, bob);
      assert.equal(voted.poll.options[0].count, 1);
      assert.deepEqual(voted.poll.options[0].voters, [id("bob")]);
      voted = await ok<{ poll: ChatPollView }>("chat.poll.vote", { conversation, poll: createdPoll.poll.id, options: [1] }, bob);
      assert.equal(voted.poll.options[0].count, 0);
      assert.equal(voted.poll.options[1].count, 1);
      assert.deepEqual(voted.poll.myVotes, [1]);

      // Single-choice poll refuses multiple selections.
      await refused("chat.poll.vote", { conversation, poll: createdPoll.poll.id, options: [0, 1] }, ada);
      await ok("chat.poll.vote", { conversation, poll: createdPoll.poll.id, options: [1] }, ada);

      // Remind non-voters -> Carol has not voted yet!
      const reminded = await ok<{ reminded: string[]; pendingCount: number; message?: string }>("chat.poll.remind", { conversation, poll: createdPoll.poll.id }, ada);
      assert.deepEqual(reminded.reminded, [id("carol")]);
      assert.equal(reminded.pendingCount, 1);
      assert.ok(reminded.message);

      // Timeline message carries the live poll card.
      const timeline = await ok<{ messages: Message[] }>("chat.message.list", { conversation }, bob);
      const pollMsg = timeline.messages.find((m) => m.id === createdPoll.message);
      assert.equal(pollMsg?.poll?.id, createdPoll.poll.id);
      assert.equal(pollMsg?.poll?.totalVoters, 2);

      // Non-creator non-manager (Bob) cannot close Ada's poll; Ada closes it and summary posts.
      await refused("chat.poll.close", { conversation, poll: createdPoll.poll.id }, bob);
      const closedPoll = await ok<{ poll: ChatPollView; resultMessage?: string }>("chat.poll.close", { conversation, poll: createdPoll.poll.id }, ada);
      assert.equal(closedPoll.poll.state, "closed");
      assert.ok(closedPoll.resultMessage);
      // Voting after close is refused.
      await refused("chat.poll.vote", { conversation, poll: createdPoll.poll.id, options: [2] }, carol);

      // Multi-choice anonymous poll: voters never exposed, double voting refused.
      const anonPoll = await ok<{ poll: ChatPollView }>("chat.poll.create", {
        conversation, question: "Pick preferred retro topics", options: ["CI speed", "Docs", "Monitoring"], multiple: true, anonymous: true,
      }, ada);
      await ok("chat.poll.vote", { conversation, poll: anonPoll.poll.id, options: [0, 2] }, bob);
      await refused("chat.poll.vote", { conversation, poll: anonPoll.poll.id, options: [1] }, bob);
      const anonReadAsManager = await ok<{ poll: ChatPollView }>("chat.poll.get", { conversation, poll: anonPoll.poll.id }, ada);
      assert.equal(anonReadAsManager.poll.totalVoters, 1);
      assert.equal(anonReadAsManager.poll.options[0].count, 1);
      assert.equal(anonReadAsManager.poll.options[2].count, 1);
      assert.equal(anonReadAsManager.poll.options[0].voters, undefined);
      assert.equal(anonReadAsManager.poll.myVotes, undefined);
      assert.equal((await database.chat.pollVotes("default", anonPoll.poll.id)).length, 0);

      // B2 regression: reminding on an anonymous poll NEVER returns individual user IDs (count only).
      const anonReminded = await ok<{ reminded: string[]; pendingCount: number; message?: string }>("chat.poll.remind", { conversation, poll: anonPoll.poll.id }, ada);
      assert.deepEqual(anonReminded.reminded, [], "anonymous poll remind must never return non-voter user IDs");
      assert.equal(anonReminded.pendingCount, 2);
      assert.ok(anonReminded.message);

      // History rule (CHAT-004): Mei added with history mode "none" cannot see earlier polls!
      await ok("chat.member.add", { conversation, people: [id("mei")], history: { mode: "none" } }, ada);
      await refused("chat.poll.get", { conversation, poll: createdPoll.poll.id }, mei);
      const meiPolls = await ok<{ polls: ChatPollView[] }>("chat.poll.list", { conversation }, mei);
      assert.equal(meiPolls.polls.length, 0);

      // ===========================================================================================================
      // HAT-97: Short survey of 3 questions with TRUE anonymity
      // ===========================================================================================================
      const createdSurvey = await ok<{ survey: ChatSurveyView; message: string }>("chat.survey.create", {
        conversation,
        title: "Q4 Team Pulse",
        anonymous: true,
        questions: [
          { id: "q1", prompt: "How sustainable is the current pace?", kind: "choice", options: ["Great", "Busy", "Overloaded"] },
          { id: "q2", prompt: "Which areas need focus?", kind: "choice", options: ["Testing", "Docs", "Tooling"], multiple: true },
          { id: "q3", prompt: "One thing we should improve next sprint?", kind: "text" },
        ],
      }, ada);
      assert.equal(createdSurvey.survey.anonymous, true);
      assert.equal(createdSurvey.survey.questions.length, 3);

      // Ada, Bob, Carol each submit privately.
      await ok("chat.survey.answer", {
        conversation, survey: createdSurvey.survey.id,
        answers: [
          { questionId: "q1", choiceIndices: [0] },
          { questionId: "q2", choiceIndices: [0, 2] },
          { questionId: "q3", text: "Faster preview deploys" },
        ],
      }, ada);
      // Duplicate submission is refused.
      await refused("chat.survey.answer", {
        conversation, survey: createdSurvey.survey.id,
        answers: [{ questionId: "q1", choiceIndices: [1] }, { questionId: "q2", choiceIndices: [1] }, { questionId: "q3", text: "Dup" }],
      }, ada);
      await ok("chat.survey.answer", {
        conversation, survey: createdSurvey.survey.id,
        answers: [
          { questionId: "q1", choiceIndices: [1] },
          { questionId: "q2", choiceIndices: [0] },
          { questionId: "q3", text: "Clearer API error hints" },
        ],
      }, bob);
      await ok("chat.survey.answer", {
        conversation, survey: createdSurvey.survey.id,
        answers: [
          { questionId: "q1", choiceIndices: [0] },
          { questionId: "q2", choiceIndices: [1, 2] },
          { questionId: "q3", text: "More design reviews" },
        ],
      }, carol);

      // Verify answers were NEVER posted to the timeline before closing.
      const beforeCloseTimeline = await ok<{ messages: Message[] }>("chat.message.list", { conversation }, ada);
      assert.equal(beforeCloseTimeline.messages.some((m) => m.text.includes("Faster preview deploys")), false);

      // CRITICAL SQL-LEVEL PRIVACY CHECK: NO row in chat_survey_responses carries respondent or submittedAt!
      const rawResponses = await database.chat.surveyResponses("default", createdSurvey.survey.id);
      assert.equal(rawResponses.length, 3);
      for (const row of rawResponses) {
        assert.equal(row.respondent, undefined, "anonymous survey response MUST have respondent=undefined/NULL");
        assert.equal(row.submittedAt, undefined, "anonymous survey response MUST have submittedAt=undefined/NULL");
      }

      // Close survey -> compiled counts + text answers posted with ZERO member attribution!
      const closedSurvey = await ok<{ survey: ChatSurveyView; resultMessage?: string }>("chat.survey.close", {
        conversation, survey: createdSurvey.survey.id,
      }, ada);
      assert.equal(closedSurvey.survey.state, "closed");
      assert.equal(closedSurvey.survey.responseCount, 3);
      assert.ok(closedSurvey.resultMessage);

      // Manager reading via API cannot trace any answer to any member!
      const surveyAsManager = await ok<{ survey: ChatSurveyView }>("chat.survey.get", { conversation, survey: createdSurvey.survey.id }, ada);
      const q1 = surveyAsManager.survey.compiled!.find((q) => q.questionId === "q1")!;
      assert.deepEqual(q1.choices?.map((c) => [c.text, c.count, c.voters]), [
        ["Great", 2, undefined], ["Busy", 1, undefined], ["Overloaded", 0, undefined],
      ]);
      const q3 = surveyAsManager.survey.compiled!.find((q) => q.questionId === "q3")!;
      assert.equal(q3.namedTextAnswers, undefined);
      assert.equal(q3.textAnswers?.length, 3);
      const serializedSurvey = JSON.stringify(surveyAsManager);
      for (const personId of [id("bob"), id("carol"), id("mei")]) {
        assert.equal(serializedSurvey.includes(personId), false, `anonymous survey response must never contain ${personId}`);
      }

      // ===========================================================================================================
      // HAT-96 Part 2: Appointed space agent creates a poll on mention with a closing time and auto-closes it!
      // ===========================================================================================================
      await ok("chat.agent.appoint", { conversation, duties: ["answering", "polls", "standups"] }, ada);
      await ok("chat.agent.mode.set", { conversation, mode: "managed" }, ada);

      // Mention the agent asking for a poll with a 30-minute closing time.
      const mentionText = `@Mochi${channel} create a poll: "Ship on Wednesday?" options: Yes, No closes in 30 minutes`;
      await ok("chat.message.send", {
        conversation,
        text: mentionText,
        mentions: [{ start: 0, length: `@Mochi${channel}`.length, ref: { kind: "agent", id: id("agent-ada"), resource: { workspace: "default", type: "chat.conversation", id: conversation } } }],
      }, ada);

      const agentPoll = await until(async () => {
        const listed = await ok<{ polls: ChatPollView[] }>("chat.poll.list", { conversation }, ada);
        return listed.polls.find((p) => p.question === "Ship on Wednesday?" && p.createdByAgent);
      }, "space agent poll created from mention");
      assert.equal(agentPoll.state, "open");
      assert.ok(agentPoll.closesAt && agentPoll.closesAt > Date.now());

      await ok("chat.poll.vote", { conversation, poll: agentPoll.id, options: [0] }, bob);

      // B1 regression: regular non-creator member Bob mentioning `@Agent close the poll` MUST NOT close Ada's/agent's poll!
      await ok("chat.message.send", {
        conversation,
        text: `@Mochi${channel} close the poll`,
        mentions: [{ start: 0, length: `@Mochi${channel}`.length, ref: { kind: "agent", id: id("agent-ada"), resource: { workspace: "default", type: "chat.conversation", id: conversation } } }],
      }, bob);
      await wait(250);
      const stillOpen = await ok<{ poll: ChatPollView }>("chat.poll.get", { conversation, poll: agentPoll.id }, bob);
      assert.equal(stillOpen.poll.state, "open", "non-creator member cannot close another member's poll via agent mention");

      // Advance clock past the 30-minute closing time -> poll auto-closes and agent posts result summary!
      moveTo(agentPoll.closesAt! + 5_000);
      const autoClosed = await until(async () => {
        const read = await ok<{ poll: ChatPollView }>("chat.poll.get", { conversation, poll: agentPoll.id }, bob);
        return read.poll.state === "closed" && read.poll.resultMessageId ? read.poll : undefined;
      }, "agent poll auto-closed at closing time");
      assert.equal(autoClosed.options[0].count, 1);

      // Manager/creator Ada mentioning `@Agent close the poll` closes the open anonymous poll via the capability registry.
      await ok("chat.message.send", {
        conversation,
        text: `@Mochi${channel} close the poll`,
        mentions: [{ start: 0, length: `@Mochi${channel}`.length, ref: { kind: "agent", id: id("agent-ada"), resource: { workspace: "default", type: "chat.conversation", id: conversation } } }],
      }, ada);
      const closedByMention = await until(async () => {
        const read = await ok<{ poll: ChatPollView }>("chat.poll.get", { conversation, poll: anonPoll.poll.id }, ada);
        return read.poll.state === "closed" ? read.poll : undefined;
      }, "manager closed poll via agent mention");
      assert.equal(closedByMention.state, "closed");

      // ===========================================================================================================
      // HAT-98: Daily stand-up on working days with one participant on leave and a public holiday in the week!
      // ===========================================================================================================
      // Remove Mei from this space so expected participants are cleanly Ada, Bob, Carol.
      await ok("chat.member.remove", { conversation, user: id("mei") }, ada);

      // Save organization business calendar (G4) with Tuesday 2030-01-08 as a public holiday (HTTP admin capability).
      const calId = `company-${channel}`;
      const savedCal = await server.capability("calendar.businesscalendar.save", {
        id: calId,
        name: "Company Calendar",
        expectedVersion: 0,
        rules: {
          timeZone: "UTC",
          workingDays: [1, 2, 3, 4, 5],
          hours: [{ start: "09:00", end: "17:00" }],
          holidays: [{ date: "2030-01-08", name: "Founders Day" }],
          exceptions: [],
        },
      }, owner);
      assert.equal(savedCal.status, 200, JSON.stringify(savedCal.body));

      // Carol is on leave on Monday 2030-01-07 (all-day busy event on her primary calendar).
      await ok("calendar.event.create", {
        title: "ANNUAL_LEAVE_PRIVATE_TITLE",
        busy: true,
        visibility: "private",
        time: { kind: "allDay", start: "2030-01-07", end: "2030-01-08" },
      }, carol);

      // Non-manager Bob cannot configure stand-up.
      await refused("chat.standup.set", { conversation, enabled: true, time: "09:30" }, bob);

      // Manager Ada configures stand-up at 09:30 UTC on working days, remind after 30 min, cut-off after 60 min.
      const configured = await ok<{ standup: SpaceStandupConfigView }>("chat.standup.set", {
        conversation,
        enabled: true,
        time: "09:30",
        remindAfterMinutes: 30,
        cutoffMinutes: 60,
        businessCalendar: calId,
        timeZone: "UTC",
        questions: ["Yesterday?", "Today?", "Any blockers?"],
      }, ada);
      assert.equal(configured.standup.enabled, true);
      assert.equal(configured.standup.time, "09:30");

      // Advance clock to Monday 2030-01-07 09:30:05 UTC -> stand-up starts automatically!
      moveTo(Date.parse("2030-01-07T09:30:05.000Z"));
      const mondayRound = await until(async () => {
        const read = await ok<{ activeRound?: SpaceStandupRoundView }>("chat.standup.get", { conversation }, ada);
        return read.activeRound?.date === "2030-01-07" ? read.activeRound : undefined;
      }, "Monday stand-up started at 09:30");

      // Carol (on leave) is completely left out of expected participants!
      assert.deepEqual([...mondayRound.expected].sort(), [id("ada"), id("bob")].sort());
      assert.equal(mondayRound.expected.includes(id("carol")), false, "person on leave must be left out");
      assert.ok(mondayRound.myPrompt?.promptedAt);
      const carolView = await ok<{ activeRound?: SpaceStandupRoundView }>("chat.standup.get", { conversation }, carol);
      assert.equal(carolView.activeRound?.myPrompt, undefined, "person on leave is not asked");

      // Ada submits her update with a blocker; Bob does not submit yet.
      await ok("chat.standup.submit", {
        conversation,
        round: mondayRound.id,
        answers: [
          { question: "Yesterday?", answer: "Built polls and anonymous surveys" },
          { question: "Today?", answer: "Finish stand-up verification" },
          { question: "Any blockers?", answer: "Waiting on staging DB" },
        ],
      }, ada);

      // Advance clock to 10:00:05 UTC (30 minutes later) -> Bob is reminded ONCE; Ada and Carol are NOT reminded!
      moveTo(Date.parse("2030-01-07T10:00:05.000Z"));
      const bobReminded = await until(async () => {
        const read = await ok<{ activeRound?: SpaceStandupRoundView }>("chat.standup.get", { conversation }, bob);
        return read.activeRound?.myPrompt?.remindedAt;
      }, "Bob reminded once for Monday stand-up");
      assert.ok(bobReminded);
      const adaAfterRemind = await ok<{ activeRound?: SpaceStandupRoundView }>("chat.standup.get", { conversation }, ada);
      assert.equal(adaAfterRemind.activeRound?.myPrompt?.remindedAt, undefined, "respondent is not reminded");

      // Verify Bob's reminder notification count is exactly 1 (never reminded twice) and Carol got 0 stand-up notifications.
      const bobNotifs = await ok<{ notifications: { title: string; body?: string }[] }>("notifications.notification.list", { app: "chat" }, bob);
      const carolNotifs = await ok<{ notifications: { title: string; body?: string }[] }>("notifications.notification.list", { app: "chat" }, carol);
      assert.equal(bobNotifs.notifications.filter((n) => n.title.includes("Stand-up reminder")).length, 1);
      assert.equal(carolNotifs.notifications.filter((n) => n.title.toLowerCase().includes("stand-up")).length, 0);

      // Advance clock to cut-off (10:30:05 UTC) -> compiled digest posted by the space agent!
      moveTo(Date.parse("2030-01-07T10:30:05.000Z"));
      const compiledMonday = await until(async () => {
        const read = await ok<{ recentRounds: SpaceStandupRoundView[] }>("chat.standup.get", { conversation }, ada);
        const found = read.recentRounds.find((r) => r.id === mondayRound.id && r.state === "compiled");
        return found?.messageId ? found : undefined;
      }, "Monday stand-up compiled at cut-off");
      assert.ok(compiledMonday.digest?.includes("Daily stand-up · 2030-01-07"));
      assert.ok(compiledMonday.digest?.includes("Waiting on staging DB"));
      assert.ok(compiledMonday.digest?.includes("Not checked in"));
      assert.equal(compiledMonday.digest?.includes("ANNUAL_LEAVE_PRIVATE_TITLE"), false, "private calendar title must never leak");
      assert.equal(compiledMonday.missing.includes(id("bob")), true);
      assert.equal(compiledMonday.missing.includes(id("carol")), false, "person on leave is never listed as missing");

      // B3 regression (CHAT-004): Mei joining with history mode "none" after Monday's stand-up MUST NOT see the pre-join compiled round.
      await ok("chat.member.add", { conversation, people: [id("mei")], history: { mode: "none" } }, ada);
      const meiStandup = await ok<{ recentRounds: SpaceStandupRoundView[] }>("chat.standup.get", { conversation }, mei);
      assert.equal(meiStandup.recentRounds.some((r) => r.id === mondayRound.id), false, "member with history=none must not see pre-join stand-up rounds");
      await ok("chat.member.remove", { conversation, user: id("mei") }, ada);

      // Tuesday 2030-01-08 is a public holiday ("Founders Day") -> NOTHING happens on the holiday!
      const holidayRun = await ok<{ started: boolean; skipped?: boolean; reason?: string }>("chat.standup.run", {
        conversation, date: "2030-01-08",
      }, ada);
      assert.equal(holidayRun.started, false);
      assert.equal(holidayRun.skipped, true);
      assert.equal(holidayRun.reason, "non_working_day");

      moveTo(Date.parse("2030-01-08T10:00:00.000Z"));
      await wait(250);
      const afterHoliday = await ok<{ recentRounds: SpaceStandupRoundView[] }>("chat.standup.get", { conversation }, ada);
      assert.equal(afterHoliday.recentRounds.some((r) => r.date === "2030-01-08"), false, "no stand-up round on public holiday");

      // Wednesday 2030-01-09 09:30:05 UTC IS a working day -> stand-up runs automatically and includes Carol again!
      moveTo(Date.parse("2030-01-09T09:30:05.000Z"));
      const wednesdayRound = await until(async () => {
        const read = await ok<{ activeRound?: SpaceStandupRoundView }>("chat.standup.get", { conversation }, carol);
        return read.activeRound?.date === "2030-01-09" ? read.activeRound : undefined;
      }, "Wednesday stand-up started automatically after holiday");
      assert.deepEqual([...wednesdayRound.expected].sort(), [id("ada"), id("bob"), id("carol")].sort());
      assert.ok(wednesdayRound.myPrompt?.promptedAt, "Carol is prompted once back from leave");

      // B4 regression (AGH-004): stopping the space agent prevents pending stand-up reminders from firing.
      await ok("chat.agent.stop", { conversation }, ada);
      moveTo(Date.parse("2030-01-09T10:00:05.000Z"));
      await wait(250);
      const carolAfterStop = await ok<{ activeRound?: SpaceStandupRoundView }>("chat.standup.get", { conversation }, carol);
      assert.equal(carolAfterStop.activeRound?.myPrompt?.remindedAt, undefined, "stopped agent must not send stand-up reminders");
    });
  });
}
