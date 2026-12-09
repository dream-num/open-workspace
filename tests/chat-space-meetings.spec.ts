import { fork, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect, test, type Page } from "@playwright/test";
import type { ChatMessage, ConversationView } from "../modules/chat/contracts/index.ts";

/*
 * Arranging meetings from a Chat space in the browser (CA6; requirements-agent-host, AGH-250 to AGH-253; HAT-92 to
 * HAT-95), on a computer (1440x900) and at a phone's width (390x844):
 * - Proposing candidate slots from members' free/busy schedules and working hours across two time zones,
 * - Voting on a slot as another member,
 * - Confirming the chosen slot as the asker to book the Calendar event and Meet link,
 * - Seeing the reminder, the rich start-time meeting card with Join Meet link, and the shared minutes card in the thread.
 */

let origin: string, directory: string, child: ChildProcess, exited: Promise<unknown>;
let sessions: Record<string, string>;
const api = (name: string) => origin + "/workspace-api/capabilities/" + name;

test.setTimeout(240_000);

test.beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "workspace-space-meetings-"));
  child = fork(resolve("tests/support/chat-space-agent-server.ts"), [directory, "meetings"], { execArgv: ["--experimental-strip-types", "--no-warnings"] });
  exited = once(child, "exit");
  const [ready] = await Promise.race([once(child, "message"), exited.then(() => { throw new Error("The space agent's server exited before listening"); })]);
  ({ origin, sessions } = ready as { origin: string; sessions: Record<string, string> });
});
test.afterEach(async () => {
  if (child?.connected) child.send("stop");
  await exited;
  if (directory) await rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

async function command(input: object) {
  const answer = once(child, "message");
  child.send(input);
  const [body] = await answer as [{ error?: string }];
  expect(body.error).toBeUndefined();
}
async function call<T>(page: Page, name: string, data: object): Promise<T> {
  const response = await page.request.post(api(name), { data, headers: { origin } });
  if (!response.ok()) throw new Error(name + " " + response.status() + " " + (await response.json()).message);
  return response.json();
}

for (const viewport of [{ width: 1440, height: 900 }, { width: 390, height: 844 }]) {
  test(`HAT-92 to HAT-95: propose slots, vote, confirm, and see reminder, meeting card, and minutes card at ${viewport.width}x${viewport.height}`, async ({ browser, page }) => {
    const bob = await browser.newPage({ viewport });
    const grace = await browser.newPage({ viewport });
    try {
      await page.setViewportSize(viewport);
      for (const [reader, id] of [[page, "ada"], [bob, "bob"], [grace, "grace"]] as const) {
        await reader.context().addCookies([{ name: "ow_session", value: sessions[id], url: origin, httpOnly: true }]);
      }

      // Configure working hours in two time zones (NY & London) so overlap is 14:00-17:00 UTC.
      for (const [reader, timeZone] of [[page, "America/New_York"], [bob, "America/New_York"], [grace, "Europe/London"]] as const) {
        await call(reader, "calendar.workinghours.save", {
          expectedVersion: 0,
          rules: { timeZone, workingDays: [1, 2, 3, 4, 5], hours: [{ start: "09:00", end: "17:00" }], holidays: [], exceptions: [] },
        });
      }

      const space = await call<ConversationView>(page, "chat.conversation.create", { kind: "space", name: "Launch", people: ["bob", "grace"] });
      await call(page, "chat.agent.appoint", { conversation: space.id, duties: ["answering", "meetings"] });
      const root = await call<ChatMessage>(page, "chat.message.send", { conversation: space.id, text: "Let's finalize Q4 pricing tiers." });
      const threadHref = `${origin}/#/chat/c/${space.id}/t/${root.id}`;

      // Ada opens the thread, clicks "Arrange meeting", fills title, and clicks "Find times".
      await page.goto(threadHref);
      const threadAside = page.getByRole("complementary", { name: "Thread" });
      await expect(threadAside).toBeVisible();
      await threadAside.getByRole("button", { name: "Arrange meeting" }).click();
      const dialog = page.getByRole("dialog", { name: "Arrange a meeting" });
      await expect(dialog).toBeVisible();
      await dialog.getByLabel("Meeting title").fill("Q4 launch sync");
      await dialog.getByRole("button", { name: "Find times" }).click();
      await expect(dialog).toHaveCount(0);

      // Both Ada and Bob see the live time-slot poll card in the thread with 3 candidate times.
      const poll = threadAside.getByRole("region", { name: "Meeting time poll for Q4 launch sync" });
      await expect(poll).toBeVisible({ timeout: 15_000 });
      await expect(poll.locator(".ch-meeting-slot")).toHaveCount(3);
      await test.info().attach(`space-meeting-poll-${viewport.width}`, { body: await page.screenshot(), contentType: "image/png" });

      // Bob opens the same thread and votes on the first slot; he does NOT see Confirm (only the asker confirms).
      await bob.goto(threadHref);
      const bobThread = bob.getByRole("complementary", { name: "Thread" });
      const bobPoll = bobThread.getByRole("region", { name: "Meeting time poll for Q4 launch sync" });
      await expect(bobPoll).toBeVisible({ timeout: 15_000 });
      await expect(bobPoll.getByRole("button", { name: "Confirm" })).toHaveCount(0);
      await bobPoll.locator(".ch-meeting-slot").first().getByRole("button", { name: "Vote" }).click();
      await expect(bobPoll.locator(".ch-meeting-slot").first().getByRole("button", { name: "Voted" })).toBeVisible();

      // Ada confirms the first slot in person -> status becomes Scheduled with a direct Join link.
      await poll.locator(".ch-meeting-slot").first().getByRole("button", { name: "Confirm" }).click();
      await expect(poll).toHaveAttribute("data-state", "scheduled", { timeout: 15_000 });
      await expect(poll.getByRole("link", { name: "Join" })).toBeVisible();

      // Fetch the scheduled meeting so we know its exact start instant, then advance the clock to trigger reminder + start card.
      const listed = await call<{ meetings: { id: string; slots: { start: string }[]; chosenSlot: number }[] }>(page, "chat.meeting.list", { conversation: space.id, thread: root.id });
      const scheduled = listed.meetings[0]!;
      const startMs = Date.parse(scheduled.slots[scheduled.chosenSlot].start);

      // Advance to reminder time (10 minutes before start).
      await command({ until: startMs - 10 * 60_000 });
      await expect.poll(async () => {
        const pageData = await call<{ messages: ChatMessage[] }>(bob, "chat.message.list", { conversation: space.id, thread: root.id });
        return pageData.messages.some((m) => m.text.includes("10 minutes"));
      }, { timeout: 20_000 }).toBe(true);

      // Advance to start time -> rich meeting card with Join link appears in the thread.
      await command({ until: startMs });
      await expect.poll(async () => {
        const pageData = await call<{ messages: ChatMessage[] }>(bob, "chat.message.list", { conversation: space.id, thread: root.id });
        return pageData.messages.some((m) => Boolean(m.meeting?.link));
      }, { timeout: 20_000 }).toBe(true);

      // Post minutes back to the thread -> Drive minutes card appears with "Can view".
      await call(page, "chat.meeting.minutes.post", {
        conversation: space.id,
        meeting: scheduled.id,
        decisions: ["Ship Q4 pricing tiers on December 15."],
        actionItems: [{ text: "Publish pricing sheet", owner: "Bob" }],
      });

      // Reload Bob's thread view and verify the rich meeting card + shared minutes Drive card are visible!
      await bob.reload();
      await expect(bobThread.getByRole("group", { name: "Meeting" }).first()).toBeVisible({ timeout: 15_000 });
      await expect(bobThread.getByRole("group", { name: "Meeting" }).first().getByRole("link", { name: "Join" })).toBeVisible();
      await expect(bobThread.getByRole("group", { name: /Minutes · Q4 launch sync/ })).toBeVisible();
      await expect(bobThread.getByText(/You can view|Can view/)).toBeVisible();
      await test.info().attach(`space-meeting-card-and-minutes-${viewport.width}`, { body: await bob.screenshot(), contentType: "image/png" });
    } finally {
      await bob.close();
      await grace.close();
    }
  });
}
