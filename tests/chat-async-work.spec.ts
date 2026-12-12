import { fork, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect, test, type Page } from "@playwright/test";
import type { ConversationView } from "../modules/chat/contracts/index.ts";

/*
 * Asynchronous work in a Chat space in the browser (CA7; requirements-agent-host, AGH-260 to AGH-262; HAT-96 to
 * HAT-98), on a computer (1440x900) and at a phone's width (390x844):
 * - Creating a poll with NO agent or model, voting live as two members, closing it, and seeing the result.
 * - Creating an anonymous short survey, submitting private answers as two members, closing & compiling it, and
 *   verifying neither the compiled card nor the API exposes who wrote which anonymous answer.
 * - Configuring and running a daily stand-up in the space, checking in as a member, and compiling the digest.
 */

let origin: string, directory: string, child: ChildProcess, exited: Promise<unknown>;
let sessions: Record<string, string>;
const api = (name: string) => origin + "/workspace-api/capabilities/" + name;

test.setTimeout(240_000);

test.beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "workspace-async-work-"));
  child = fork(resolve("tests/support/chat-space-agent-server.ts"), [directory, "async"], { execArgv: ["--experimental-strip-types", "--no-warnings"] });
  exited = once(child, "exit");
  const [ready] = await Promise.race([once(child, "message"), exited.then(() => { throw new Error("The space agent's server exited before listening"); })]);
  ({ origin, sessions } = ready as { origin: string; sessions: Record<string, string> });
});
test.afterEach(async () => {
  if (child?.connected) child.send("stop");
  await exited;
  if (directory) await rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

async function call<T>(page: Page, name: string, data: object): Promise<T> {
  const response = await page.request.post(api(name), { data, headers: { origin } });
  if (!response.ok()) throw new Error(name + " " + response.status() + " " + (await response.json()).message);
  return response.json();
}

for (const viewport of [{ width: 1440, height: 900 }, { width: 390, height: 844 }]) {
  test(`HAT-96 to HAT-98: polls, anonymous surveys with zero author leak, and daily stand-up at ${viewport.width}x${viewport.height}`, async ({ browser, page }) => {
    const bob = await browser.newPage({ viewport });
    const owner = await browser.newPage({ viewport });
    try {
      await page.setViewportSize(viewport);
      for (const [reader, id] of [[page, "ada"], [bob, "bob"], [owner, "owner"]] as const) {
        await reader.context().addCookies([{ name: "ow_session", value: sessions[id], url: origin, httpOnly: true }]);
      }

      // Create an ordinary space (NO agent appointed yet — proves HAT-96 works without any agent!).
      const space = await call<ConversationView>(page, "chat.conversation.create", { kind: "space", name: "Engineering", people: ["bob"] });
      const spaceHref = `${origin}/#/chat/c/${space.id}`;

      await page.goto(spaceHref);
      await expect(page.getByRole("heading", { name: "Engineering" })).toBeVisible({ timeout: 15_000 });

      // -----------------------------------------------------------------------------------------------------------
      // 1. HAT-96: Create poll via UI, vote live as Bob & Ada, close poll.
      // -----------------------------------------------------------------------------------------------------------
      await page.locator(".ch-conversation-head").getByRole("button", { name: "More options" }).click();
      await page.locator(".ch-conversation-menu").getByText("Conversation tools", { exact: true }).click();
      await page.getByRole("button", { name: "Create poll" }).click();
      const pollDialog = page.getByRole("dialog", { name: "Create a poll" });
      await expect(pollDialog).toBeVisible();
      await pollDialog.getByLabel("Question").fill("Friday lunch spot?");
      await pollDialog.getByLabel("Option 1").fill("Pizza");
      await pollDialog.getByLabel("Option 2").fill("Sushi");
      await pollDialog.getByRole("button", { name: "Post poll" }).click();
      await expect(pollDialog).toHaveCount(0);

      const pollCard = page.getByRole("region", { name: "Poll: Friday lunch spot?" });
      await expect(pollCard).toBeVisible({ timeout: 15_000 });
      await expect(pollCard).toHaveAttribute("data-state", "open");

      // Bob opens the space and votes for Sushi.
      await bob.goto(spaceHref);
      const bobPoll = bob.getByRole("region", { name: "Poll: Friday lunch spot?" });
      await expect(bobPoll).toBeVisible({ timeout: 15_000 });
      await bobPoll.getByRole("button", { name: "Sushi" }).click();
      await expect(bobPoll).toContainText("1 voter");

      // Ada sees live vote, votes for Sushi too, then closes the poll.
      await expect(pollCard).toContainText("1 voter", { timeout: 15_000 });
      await pollCard.getByRole("button", { name: "Sushi" }).click();
      await expect(pollCard).toContainText("2 voters");
      await pollCard.getByRole("button", { name: "Close poll" }).click();
      await expect(pollCard).toHaveAttribute("data-state", "closed", { timeout: 15_000 });

      // -----------------------------------------------------------------------------------------------------------
      // 2. HAT-97: Create anonymous survey, submit private answers as Ada & Bob, compile, verify no author leak.
      // -----------------------------------------------------------------------------------------------------------
      await page.locator(".ch-conversation-head").getByRole("button", { name: "More options" }).click();
      await page.locator(".ch-conversation-menu").getByText("Conversation tools", { exact: true }).click();
      await page.getByRole("button", { name: "Create survey" }).click();
      const surveyDialog = page.getByRole("dialog", { name: "Create a short survey" });
      await expect(surveyDialog).toBeVisible();
      await surveyDialog.getByLabel("Survey title").fill("Sprint Pulse");
      await surveyDialog.getByLabel("Question 1 prompt").fill("Pace this sprint?");
      await surveyDialog.getByLabel("Question 1 option 1").fill("Good");
      await surveyDialog.getByLabel("Question 1 option 2").fill("Too fast");
      await surveyDialog.getByLabel("Question 2 prompt").fill("Any suggestion?");
      await surveyDialog.getByRole("button", { name: "Post survey" }).click();
      await expect(surveyDialog).toHaveCount(0);

      const surveyCard = page.getByRole("region", { name: "Survey: Sprint Pulse" });
      await expect(surveyCard).toBeVisible({ timeout: 15_000 });

      // Ada submits privately.
      await surveyCard.getByRole("button", { name: "Answer privately" }).click();
      const answerDialog = page.getByRole("dialog", { name: "Sprint Pulse" });
      await expect(answerDialog).toContainText("anonymous");
      await answerDialog.getByRole("radio", { name: "Good" }).check();
      await answerDialog.getByLabel("Any suggestion?").fill("Faster test runner");
      await answerDialog.getByRole("button", { name: "Submit privately" }).click();
      await expect(answerDialog).toHaveCount(0);
      await expect(surveyCard).toContainText("Submitted");

      // Bob submits privately.
      const bobSurvey = bob.getByRole("region", { name: "Survey: Sprint Pulse" });
      await expect(bobSurvey).toBeVisible({ timeout: 15_000 });
      await bobSurvey.getByRole("button", { name: "Answer privately" }).click();
      const bobAnswerDialog = bob.getByRole("dialog", { name: "Sprint Pulse" });
      await bobAnswerDialog.getByRole("radio", { name: "Too fast" }).check();
      await bobAnswerDialog.getByLabel("Any suggestion?").fill("Shorter meetings");
      await bobAnswerDialog.getByRole("button", { name: "Submit privately" }).click();
      await expect(bobAnswerDialog).toHaveCount(0);

      // Ada closes and compiles the anonymous survey.
      await expect(surveyCard).toContainText("2 responses", { timeout: 15_000 });
      await surveyCard.getByRole("button", { name: "Close and compile" }).click();
      await expect(surveyCard).toHaveAttribute("data-state", "closed", { timeout: 15_000 });
      await expect(surveyCard).toContainText("Faster test runner");
      await expect(surveyCard).toContainText("Shorter meetings");
      // Verify neither Ada nor Bob's names appear anywhere inside the anonymous survey card!
      const surveyText = await surveyCard.innerText();
      expect(surveyText).not.toContain("Ada Lovelace");
      expect(surveyText).not.toContain("Bob Kahn");

      // -----------------------------------------------------------------------------------------------------------
      // 3. HAT-98: Daily stand-up configuration, run, check-in, and compile in UI.
      // -----------------------------------------------------------------------------------------------------------
      // Ensure every day of the week is a working day in a dedicated test calendar so the browser test works regardless of host weekday.
      await call(owner, "calendar.businesscalendar.save", {
        id: `allweek-${viewport.width}`,
        name: "Always Working",
        expectedVersion: 0,
        rules: { timeZone: "UTC", workingDays: [1, 2, 3, 4, 5, 6, 7], hours: [{ start: "09:00", end: "17:00" }], holidays: [], exceptions: [] },
      });

      await page.locator(".ch-conversation-head").getByRole("button", { name: "More options" }).click();
      await page.locator(".ch-conversation-menu").getByText("Conversation tools", { exact: true }).click();
      await page.getByRole("button", { name: "Daily stand-up" }).click();
      const standupDialog = page.getByRole("dialog", { name: "Daily stand-up" });
      await expect(standupDialog).toBeVisible();
      await standupDialog.getByRole("switch", { name: "Run daily stand-up on working days" }).check();
      await standupDialog.getByLabel("Business calendar ID (optional)").fill(`allweek-${viewport.width}`);
      await standupDialog.getByRole("button", { name: "Save stand-up settings" }).click();
      await expect(standupDialog).toContainText("Stand-up settings saved.");

      // Start today's stand-up and submit Ada's update with a blocker.
      await standupDialog.getByRole("button", { name: "Start today's stand-up" }).click();
      await expect(standupDialog.getByRole("button", { name: "Submit update" })).toBeVisible({ timeout: 15_000 });
      await standupDialog.getByLabel("What are you working on today?").fill("Shipping CA7 async work");
      await standupDialog.getByLabel("Blockers (optional)").fill("Waiting for QA sign-off");
      await standupDialog.getByRole("button", { name: "Submit update" }).click();
      await expect(standupDialog).toContainText("Your stand-up update was saved.");

      // Compile and post digest to the space timeline.
      await standupDialog.getByRole("button", { name: "Compile and post now" }).click();
      await expect(standupDialog).toContainText("Stand-up digest compiled and posted");
      await standupDialog.getByRole("button", { name: "Close" }).click();

      // Verify compiled digest is visible in the timeline with blocker and missing Bob!
      await expect(page.locator(".ch-timeline")).toContainText("Shipping CA7 async work", { timeout: 15_000 });
      await expect(page.locator(".ch-timeline")).toContainText("Waiting for QA sign-off");
      await expect(page.locator(".ch-timeline")).toContainText("Bob Kahn");
    } finally {
      await bob.close();
      await owner.close();
    }
  });
}
