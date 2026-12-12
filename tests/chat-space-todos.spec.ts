import { fork, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect, test, type Page } from "@playwright/test";
import type { ChatMessage, ConversationView } from "../modules/chat/contracts/index.ts";

/*
 * To-dos in a Chat space as members see them (CA4; requirements-agent-host, HAT-84 to HAT-86), on a computer and at a
 * phone's width. The server is tests/support/chat-space-agent-server.ts in "todos" mode, with real Todos, real AX1
 * appointments, and the stand-in models module. What a program sees is apps/api/src/chat-space-todos.test.ts.
 */

let origin: string, directory: string, child: ChildProcess, exited: Promise<unknown>;
let sessions: Record<string, string>;
const api = (name: string) => origin + "/workspace-api/capabilities/" + name;

const DAY = 86_400_000;
function nextUtcWeekdayAt(base: number, utcWeekday: number, hour: number): number {
  const date = new Date(base);
  date.setUTCHours(hour, 0, 0, 0);
  if (date.getTime() <= base) date.setUTCDate(date.getUTCDate() + 1);
  while (date.getUTCDay() !== utcWeekday) date.setUTCDate(date.getUTCDate() + 1);
  return date.getTime();
}

test.setTimeout(240_000);

test.beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "workspace-space-todos-"));
  child = fork(resolve("tests/support/chat-space-agent-server.ts"), [directory, "todos"], { execArgv: ["--experimental-strip-types", "--no-warnings"] });
  exited = once(child, "exit");
  const [ready] = await Promise.race([once(child, "message"), exited.then(() => { throw new Error("The space todos server exited before listening"); })]);
  ({ origin, sessions } = ready as { origin: string; sessions: Record<string, string> });
});
test.afterEach(async () => {
  if (child?.connected) child.send("stop");
  await exited;
  if (directory) await rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

async function command(input: object | "holdReminder" | "releaseReminder") {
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
  test(`HAT-84, HAT-85, HAT-86: space task board, commitment proposal, thread reminder card, and owner-only completion at ${viewport.width}x${viewport.height}`, async ({ browser, page }) => {
    const bob = await browser.newPage({ viewport });
    const grace = await browser.newPage({ viewport });
    try {
      await page.setViewportSize(viewport);
      for (const [reader, id] of [[page, "ada"], [bob, "bob"], [grace, "grace"]] as const) {
        await reader.context().addCookies([{ name: "ow_session", value: sessions[id], url: origin, httpOnly: true }]);
      }

      // Anchor server clock on a Wednesday 10:00 UTC so "Friday" is deterministically two days away.
      const wednesday = nextUtcWeekdayAt(Date.now(), 3, 10);
      const friday = new Date(wednesday + 2 * DAY).toISOString().slice(0, 10);
      const fridayMorning = Date.parse(`${friday}T09:00:05.000Z`);
      await command({ until: wednesday });

      const space = await call<ConversationView>(page, "chat.conversation.create", { kind: "space", name: "Sales", people: ["grace", "bob"] });
      const href = origin + "/#/chat/c/" + space.id;

      // AGH-231: Before any agent is appointed, Grace opens Tasks and adds a space task by hand.
      await grace.goto(href);
      await grace.locator(".ch-conversation-head").getByRole("button", { name: "More options" }).click();
      await grace.locator(".ch-conversation-menu").getByText("Conversation tools", { exact: true }).click();
      await grace.getByRole("region", { name: "Sales" }).getByRole("button", { name: "Tasks", exact: true }).click();
      const gracePanel = grace.getByRole("complementary", { name: "Tasks" });
      await expect(gracePanel).toBeVisible();
      await gracePanel.getByLabel("Add a space task").fill("Prepare renewal deck");
      await gracePanel.getByRole("button", { name: "Add", exact: true }).click();
      await expect(gracePanel.getByText("Prepare renewal deck")).toBeVisible();

      // Bob opens Tasks too and sees Grace's task, with a disabled complete ring because Grace owns it.
      await bob.goto(href);
      await bob.locator(".ch-conversation-head").getByRole("button", { name: "More options" }).click();
      await bob.locator(".ch-conversation-menu").getByText("Conversation tools", { exact: true }).click();
      await bob.getByRole("region", { name: "Sales" }).getByRole("button", { name: "Tasks", exact: true }).click();
      const bobPanel = bob.getByRole("complementary", { name: "Tasks" });
      await expect(bobPanel.getByText("Prepare renewal deck")).toBeVisible();
      await expect(bobPanel.getByRole("button", { name: "Mark Prepare renewal deck done" })).toBeDisabled();

      // HAT-84 (AGH-230): Ada appoints Mochi with the todos duty in managed mode; Bob writes a commitment.
      await call(page, "chat.agent.appoint", { conversation: space.id, duties: ["todos"] });
      await call(page, "chat.agent.mode.set", { conversation: space.id, mode: "managed" });
      const commitment = await call<ChatMessage>(bob, "chat.message.send", { conversation: space.id, text: "I'll send the quote on Friday" });

      // Bob receives a private pending proposal; Grace sees nothing of it until Bob confirms.
      const pending = bobPanel.getByRole("region", { name: "Pending task proposals" });
      await expect(pending).toBeVisible({ timeout: 15_000 });
      await expect(pending.getByText("Only visible to you")).toBeVisible();
      await expect(pending.getByText(/send the quote/i)).toBeVisible();
      await expect(pending.getByText(friday)).toBeVisible();
      await expect(gracePanel.getByRole("region", { name: "Pending task proposals" })).toHaveCount(0);
      await expect(gracePanel.getByText(/send the quote/i)).toHaveCount(0);
      await test.info().attach(`space-tasks-pending-${viewport.width}`, { body: await bob.screenshot(), contentType: "image/png" });

      // Bob confirms -> live on both Bob's and Grace's space task boards.
      await pending.getByRole("button", { name: "Confirm" }).click();
      await expect(pending).toHaveCount(0);
      await expect(bobPanel.getByText(/send the quote/i)).toBeVisible();
      await expect(gracePanel.getByText(/send the quote/i)).toBeVisible({ timeout: 15_000 });
      await expect(gracePanel.getByRole("button", { name: /Mark .*send the quote.* done/i })).toBeDisabled();

      // HAT-85 & HAT-86 (AGH-232, AGH-234): Advance clock to Friday 09:00 -> reminder card appears in the thread.
      await command("holdReminder");
      await command({ until: fridayMorning });
      const threadHref = `${origin}/#/chat/c/${space.id}/t/${commitment.id}`;
      await grace.goto(threadHref);
      await bob.goto(threadHref);

      // Both readers see the posted text before the worker records the task card. Keep the thread open.
      for (const reader of [bob, grace]) {
        await expect(reader.getByRole("log", { name: "Replies" }).getByText(/Reminder for/)).toBeVisible({ timeout: 15_000 });
        await expect(reader.locator(".ch-todo-reminder")).toHaveCount(0);
      }
      await command("releaseReminder");

      const graceReminder = grace.locator(".ch-todo-reminder").first();
      await expect(graceReminder).toBeVisible({ timeout: 15_000 });
      await expect(graceReminder.getByText(/send the quote/i)).toBeVisible();
      await expect(graceReminder.getByRole("button", { name: "Mark done" })).toHaveCount(0);

      const bobReminder = bob.locator(".ch-todo-reminder").first();
      await expect(bobReminder).toBeVisible({ timeout: 15_000 });
      await expect(bobReminder.getByRole("button", { name: "Mark done" })).toBeVisible();
      await test.info().attach(`space-todo-reminder-${viewport.width}`, { body: await bob.screenshot(), contentType: "image/png" });

      // Bob clicks "Mark done" on the reminder card -> transitions to Done and updates Tasks in Chat and Calendar.
      await bobReminder.getByRole("button", { name: "Mark done" }).click();
      await expect(bobReminder.getByText("Done")).toBeVisible({ timeout: 15_000 });
      await expect(bobReminder.getByRole("button", { name: "Mark done" })).toHaveCount(0);

      // Returning to the space restores the Tasks panel, now showing the completed item.
      await bob.goto(href);
      const bobPanelAgain = bob.getByRole("complementary", { name: "Tasks" });
      await expect(bobPanelAgain).toBeVisible({ timeout: 15_000 });
      const doneToggle = bobPanelAgain.getByRole("button", { name: "Completed (1)" });
      await expect(doneToggle).toBeVisible({ timeout: 15_000 });
      await doneToggle.click();
      await expect(bobPanelAgain.getByText(/send the quote/i)).toBeVisible();

      // Calendar's Tasks app shows the same shared space list with the completed item (AGH-231, HAT-86).
      await bob.goto(origin + "/#/calendar/tasks");
      await expect(bob.getByRole("heading", { name: "Sales", exact: true })).toBeVisible({ timeout: 15_000 });
      const salesCard = bob.locator("section.cal-card", { has: bob.getByRole("heading", { name: "Sales", exact: true }) });
      await expect(salesCard.getByText("Prepare renewal deck")).toBeVisible();
      await expect(salesCard.getByRole("button", { name: /Completed \(1\)/ })).toBeVisible();
    } finally {
      await bob.close();
      await grace.close();
    }
  });
}
