import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { standInModels } from "@open-workspace/chat-server/space-agent-testing";
import { toolName } from "@open-workspace/core/capability";
import type { SpaceMeetingView } from "@open-workspace/core/space-meeting";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { homeserver, MATRIX_KEY, spaceAgentFixture } from "./chat-space-agent.testing.ts";
import { installed } from "./server.ts";
import { accountsServer, type Headers } from "./testing.ts";

/*
 * Arranging meetings from a Chat space end-to-end (CA6; requirements-agent-host, AGH-250 to AGH-253; HAT-92 to HAT-95),
 * over HTTP and MCP on BOTH SQLite and PostgreSQL, with the real Identity AX1 AGENT_DELEGATIONS keeper, Calendar,
 * Meet, RTC, Drive, Office, Localization, Chat, and Notifications modules.
 */

interface Message {
  id: string;
  text: string;
  sender: { kind: string; id: string };
  files: { id: string; state: string; shared?: string; name?: string }[];
  meeting?: { title?: string; link?: string; code?: string; start?: string; end?: string; agenda?: string };
  meetingProposal?: SpaceMeetingView;
}

interface CalendarEvent {
  id: string;
  title: string;
  description?: string;
  location?: string;
  createdBy: string;
  attendees: { id: string }[];
  attachments: { type: string; id: string }[];
}

const START_MONDAY = Date.parse("2030-01-07T08:00:00.000Z");

for (const engine of ["sqlite", "postgres"] as const) {
  test(`${engine}: CA6 arranges a meeting across two time zones without reading event titles, confirms once, reminds and posts card without ringing, and posts minutes back (HAT-92 to HAT-95)`, {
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
    const fixture = spaceAgentFixture({ models: models.port, agentsChangeFiles: true });
    const server = await accountsServer(t, {
      WORKSPACE_MODULES: "localization,organization,authorization,admin,files,drive,exchange,office,features,calendar,rtc,meet,chat,notifications,spaceagentfixture",
      WORKSPACE_TESTING: "1",
      WORKSPACE_WORKER: "embedded",
      WORKSPACE_WORKER_INTERVAL: "50",
      WORKSPACE_EXCHANGE_UNIT_RUNTIME: "in-process",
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
      // Reset clock to Monday 08:00 UTC at the start of each channel test.
      moveTo(START_MONDAY);
      const id = (name: string) => `${name}-${channel}-ca6`;
      const ttl = 30 * 86_400_000;
      const session = (name: string) => server.person(id(name), "member", "default", ttl);
      const ada = await session("ada");
      const bob = await session("bob");
      const carol = await session("carol");
      const dana = await session("dana");
      const mei = await session("mei");
      const outsider = await session("outsider");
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

      // Configure two time zones via Calendar working hours: Ada & Bob in America/New_York, Carol & Dana in Europe/London.
      // Mon-Fri 09:00-17:00 in each zone -> common working window is 14:00-17:00 UTC.
      for (const [who, timeZone] of [[ada, "America/New_York"], [bob, "America/New_York"], [carol, "Europe/London"], [dana, "Europe/London"]] as const) {
        await ok("calendar.workinghours.save", {
          expectedVersion: 0,
          rules: { timeZone, workingDays: [1, 2, 3, 4, 5], hours: [{ start: "09:00", end: "17:00" }], holidays: [], exceptions: [] },
        }, who);
      }

      // Put private titled busy events on Ada's and Carol's calendars on Monday to prove free/busy privacy (HAT-92).
      const secretTitle = "CONFIDENTIAL_BOARD_COMPENSATION_REVIEW";
      await ok("calendar.event.create", {
        title: secretTitle,
        visibility: "private",
        time: { kind: "instant", start: "2030-01-07T14:00:00.000Z", end: "2030-01-07T15:00:00.000Z" },
      }, ada);
      await ok("calendar.event.create", {
        title: "PERSONAL_DOCTOR_VISIT",
        visibility: "private",
        time: { kind: "instant", start: "2030-01-07T15:00:00.000Z", end: "2030-01-07T15:30:00.000Z" },
      }, carol);

      // Create the space and appoint Ada's agent with the "meetings" duty.
      const conversation = (await ok<{ id: string }>("chat.conversation.create", {
        kind: "space", name: `Launch ${channel}`, people: [id("bob"), id("carol"), id("dana")],
      }, ada)).id;
      await ok("chat.agent.appoint", { conversation, duties: ["answering", "meetings"] }, ada);

      // Start a thread discussing the topic.
      const root = await ok<Message>("chat.message.send", {
        conversation, text: "We need to finalize Q4 pricing tiers and assign launch owners.",
      }, ada);

      // Non-member cannot propose meetings in the space.
      await refused("chat.meeting.propose", { conversation, thread: root.id }, outsider);

      // HAT-92: Propose 30 minutes this week for all 4 members across 2 time zones.
      const proposed = await ok<{ meeting: SpaceMeetingView; message: string }>("chat.meeting.propose", {
        conversation, thread: root.id, title: "Q4 Launch Sync", durationMinutes: 30,
        people: [id("ada"), id("bob"), id("carol"), id("dana")],
        from: "2030-01-07T08:00:00.000Z", to: "2030-01-11T23:59:00.000Z",
      }, ada);
      assert.equal(proposed.meeting.state, "proposed");
      assert.equal(proposed.meeting.slots.length, 3);
      // Monday 14:00-15:00 Ada busy, 15:00-15:30 Carol busy -> first slot is 15:30-16:00 UTC (10:30 NY / 15:30 London).
      assert.equal(proposed.meeting.slots[0].start, "2030-01-07T15:30:00.000Z");
      assert.equal(proposed.meeting.slots[0].end, "2030-01-07T16:00:00.000Z");
      // Privacy: neither private event title appears in the proposal, agenda, or poll message.
      const serialized = JSON.stringify(proposed);
      assert.ok(!serialized.includes(secretTitle), "private event title leaked");
      assert.ok(!serialized.includes("PERSONAL_DOCTOR_VISIT"), "private event title leaked");

      // Poll message carries meetingProposal and members can vote.
      const voted = await ok<{ meeting: SpaceMeetingView }>("chat.meeting.vote", {
        conversation, meeting: proposed.meeting.id, slot: 0,
      }, bob);
      assert.deepEqual(voted.meeting.slots[0].votes, [id("bob")]);

      // Unconfirmed proposal created NO Calendar event for Bob/Carol/Dana.
      const beforeConfirm = await ok<{ occurrences: { title: string }[] }>("calendar.event.list", {
        from: "2030-01-07T00:00:00.000Z", to: "2030-01-12T00:00:00.000Z", timeZone: "UTC",
      }, bob);
      assert.equal(beforeConfirm.occurrences.some((o) => o.title === "Q4 Launch Sync"), false);

      // Non-asker (Bob) cannot confirm the proposal.
      await refused("chat.meeting.confirm", { conversation, meeting: proposed.meeting.id, slot: 0 }, bob);

      // HAT-93: Asker (Ada) confirms slot 0 -> creates 1 Calendar event as Ada's with Meet link, agenda, guests, and thread link.
      const confirmed = await ok<{ meeting: SpaceMeetingView }>("chat.meeting.confirm", {
        conversation, meeting: proposed.meeting.id, slot: 0, minutesShare: "viewer",
      }, ada);
      assert.equal(confirmed.meeting.state, "scheduled");
      assert.ok(confirmed.meeting.calendarEventId);
      assert.ok(confirmed.meeting.meetId);
      assert.ok(confirmed.meeting.meetLink?.startsWith("#/meet/"));

      // Repeating confirm for the same slot is idempotent (same event, invitations sent once).
      const confirmedAgain = await ok<{ meeting: SpaceMeetingView }>("chat.meeting.confirm", {
        conversation, meeting: proposed.meeting.id, slot: 0,
      }, ada);
      assert.equal(confirmedAgain.meeting.calendarEventId, confirmed.meeting.calendarEventId);
      assert.equal(confirmedAgain.meeting.meetId, confirmed.meeting.meetId);

      // Verify the Calendar event has Ada as creator, guests Bob/Carol/Dana, Meet link, agenda, and Chat thread link.
      const event = await ok<CalendarEvent>("calendar.event.get", { event: confirmed.meeting.calendarEventId! }, ada);
      assert.equal(event.createdBy, id("ada"));
      assert.equal(event.title, "Q4 Launch Sync");
      assert.equal(event.location, confirmed.meeting.meetLink);
      assert.ok(event.description?.includes("Q4 pricing tiers"));
      assert.deepEqual(event.attendees.map((a) => a.id).sort(), [id("bob"), id("carol"), id("dana")].sort());
      assert.ok(event.attachments.some((a) => a.type === "meet.meeting" && a.id === confirmed.meeting.meetId));
      assert.ok(event.attachments.some((a) => a.type === "chat.conversation" && a.id === conversation));
      assert.ok(event.attachments.some((a) => a.type === "chat.message" && a.id === root.id));

      // Verify Meet meeting exists and NOBODY was rung (HAT-94).
      const meetView = await ok<{ meeting: { id: string; code: string; link: string } }>("meet.meeting.get", { meeting: confirmed.meeting.meetId! }, bob);
      assert.equal(meetView.meeting.link, confirmed.meeting.meetLink);
      assert.equal((await ok<{ calls: unknown[] }>("rtc.call.list", {}, bob)).calls.length, 0);
      assert.equal((await ok<{ calls: unknown[] }>("meet.session.list", { meeting: confirmed.meeting.meetId! }, bob)).calls.length, 0);

      // HAT-94: Advance clock to 10 minutes before start (15:20 UTC) -> reminder posted in thread.
      moveTo(Date.parse("2030-01-07T15:20:05.000Z"));
      const remindedMsg = await until(async () => {
        const page = await ok<{ messages: Message[] }>("chat.message.list", { conversation, thread: root.id }, bob);
        return page.messages.find((m) => m.sender.kind === "app" && m.text.includes("10 minutes"));
      }, "thread meeting reminder");
      assert.ok(remindedMsg.text.includes("Q4 Launch Sync"));

      // Advance clock to start time (15:30 UTC) -> rich meeting card posted in thread; still nobody rung!
      moveTo(Date.parse("2030-01-07T15:30:05.000Z"));
      const startMsg = await until(async () => {
        const page = await ok<{ messages: Message[] }>("chat.message.list", { conversation, thread: root.id }, bob);
        return page.messages.find((m) => m.sender.kind === "app" && m.meeting?.link === confirmed.meeting.meetLink);
      }, "start-time meeting card");
      assert.equal(startMsg.meeting?.title, "Q4 Launch Sync");
      assert.equal(startMsg.meeting?.start, "2030-01-07T15:30:00.000Z");
      assert.ok(startMsg.meeting?.agenda?.includes("Q4 pricing tiers"));
      assert.equal((await ok<{ calls: unknown[] }>("rtc.call.list", {}, bob)).calls.length, 0);
      assert.equal((await ok<{ calls: unknown[] }>("meet.session.list", { meeting: confirmed.meeting.meetId! }, bob)).calls.length, 0);

      // HAT-95 / HAT-61: Meeting ends and minutes are posted back to the originating thread once as a shared Drive card.
      const postedMinutes = await ok<{ meeting: SpaceMeetingView; message: string; file?: string }>("chat.meeting.minutes.post", {
        conversation,
        meeting: confirmed.meeting.id,
        decisions: ["Ship Q4 pricing tiers on December 15."],
        actionItems: [{ text: "Publish updated pricing sheet", owner: "Bob", dueDate: "2030-01-10" }],
      }, ada);
      assert.equal(postedMinutes.meeting.state, "completed");
      assert.ok(postedMinutes.file, "minutes Drive document created and shared");

      // Delivering / calling post minutes again is idempotent (posts nothing twice).
      const postedAgain = await ok<{ message: string; file?: string }>("chat.meeting.minutes.post", {
        conversation, meeting: confirmed.meeting.id, decisions: ["Duplicate"],
      }, ada);
      assert.equal(postedAgain.message, postedMinutes.message);

      // Bob reads the thread and opens the minutes card as viewer; Mei joins and can open it; Bob leaves and can no longer open it!
      const bobThread = await ok<{ messages: Message[] }>("chat.message.list", { conversation, thread: root.id }, bob);
      const minutesMsgs = bobThread.messages.filter((m) => m.files.some((f) => f.id === postedMinutes.file));
      assert.equal(minutesMsgs.length, 1);
      assert.deepEqual(minutesMsgs[0].files.map((f) => [f.state, f.shared]), [["ok", "viewer"]]);
      const bobDoc = await server.capability("office.doc.read", { id: postedMinutes.file! }, bob);
      assert.equal(bobDoc.status, 200);
      assert.ok(String(bobDoc.body).includes("Ship Q4 pricing tiers on December 15."));

      // Mei joins the space -> Mei can open the minutes document.
      await ok("chat.member.add", { conversation, people: [id("mei")] }, ada);
      const meiDoc = await server.capability("office.doc.read", { id: postedMinutes.file! }, mei);
      assert.equal(meiDoc.status, 200);

      // Bob leaves the space -> Bob can no longer open the minutes document.
      await ok("chat.conversation.leave", { conversation }, bob);
      const bobDocAfterLeave = await server.capability("office.doc.read", { id: postedMinutes.file! }, bob);
      assert.equal(bobDocAfterLeave.status >= 400, true, "Bob should lose access to minutes after leaving the space");
    });
  });
}
