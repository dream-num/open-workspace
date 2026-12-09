import { fork, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect, test, type Page } from "@playwright/test";
import type { ChatMessage, ConversationView } from "../modules/chat/contracts/index.ts";

/*
 * Public answers of a space's agent as members see them (CA2; requirements-agent-host, HAT-75 and HAT-78), on a
 * computer and at a phone's width. The server is tests/support/chat-space-agent-server.ts with its stand-in run giving
 * the public answer through Chat from a stand-in of Knowledge's answers. What a program sees of HAT-75 to HAT-78 and
 * HAT-18 is apps/api/src/chat-space-answers.test.ts.
 */

let origin: string, directory: string, child: ChildProcess, exited: Promise<unknown>;
let sessions: Record<string, string>;
const api = (name: string) => origin + "/workspace-api/capabilities/" + name;

test.setTimeout(240_000);

test.beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "workspace-space-answers-"));
  child = fork(resolve("tests/support/chat-space-agent-server.ts"), [directory, "answers"], { execArgv: ["--experimental-strip-types", "--no-warnings"] });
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
  test(`HAT-75 and HAT-78: the agent answers in the thread with a file card, an answer is disputed and corrected, and a resolved thread becomes a frequent question at ${viewport.width}x${viewport.height}`, async ({ browser, page }) => {
    const bob = await browser.newPage({ viewport });
    try {
      await page.setViewportSize(viewport);
      for (const [reader, id] of [[page, "ada"], [bob, "bob"]] as const) {
        await reader.context().addCookies([{ name: "ow_session", value: sessions[id], url: origin, httpOnly: true }]);
      }
      const space = await call<ConversationView>(page, "chat.conversation.create", { kind: "space", name: "Sales", people: ["grace", "bob"] });
      const href = origin + "/#/chat/c/" + space.id;
      const refund = await call<{ id: string }>(page, "drive.folder.create", { name: "Refund policy" });
      for (const person of ["grace", "bob"]) await call(page, "drive.access.grant", { id: refund.id, subject: { kind: "user", id: person }, role: "viewer" });
      await command({ files: { refund: refund.id, board: "none" } });
      await call(page, "chat.message.send", { conversation: space.id, text: "Our policy", files: [refund.id] });
      await call(page, "chat.agent.appoint", { conversation: space.id, duties: ["answering"] });

      // HAT-75. Bob mentions the agent in the composer and reads its answer in the thread, with the file as a card.
      await bob.goto(href);
      const composer = bob.getByRole("textbox", { name: "Message" }).first();
      await composer.click();
      await composer.pressSequentially("@Moc");
      await bob.getByRole("option", { name: /Mochi/ }).click();
      await composer.pressSequentially("what is the refund window?");
      await composer.press("Enter");
      const question = bob.locator(".ch-message").filter({ hasText: "what is the refund window?" }).last();
      const replyLink = question.getByRole("link", { name: /1 reply/ });
      await expect(replyLink).toBeVisible({ timeout: 30_000 });
      const dismissBanner = bob.locator('[data-testid="attention-card"] .nt-at-card-close').first();
      if (await dismissBanner.isVisible().catch(() => false)) await dismissBanner.click();
      await replyLink.focus();
      await replyLink.press("Enter");
      const thread = bob.locator(".ch-thread");
      const answer = thread.locator(".ch-message").filter({ hasText: "Refunds are accepted within 30 days." });
      await expect(answer).toBeVisible();
      await expect(answer.locator(".ch-agent-mark")).toHaveText("AI");
      await expect(answer.getByRole("group", { name: "Refund policy" })).toBeVisible();
      await test.info().attach(`space-answer-${viewport.width}`, { body: await bob.screenshot(), contentType: "image/png" });

      // HAT-78. Bob marks it wrong: it shows disputed; Ada, a manager, marks it corrected.
      await answer.getByRole("button", { name: "Wrong" }).click();
      await expect(answer.getByRole("status").filter({ hasText: "Disputed" })).toBeVisible();
      const [asked] = (await call<{ messages: ChatMessage[] }>(bob, "chat.message.list", { conversation: space.id })).messages.filter((message) => message.text.includes("refund window")).slice(-1);
      await page.goto(`${href}/t/${asked.id}`);
      const managed = page.locator(".ch-thread .ch-message").filter({ hasText: "Refunds are accepted within 30 days." });
      await expect(managed.getByRole("status").filter({ hasText: "Disputed" })).toBeVisible();
      await managed.getByRole("button", { name: "Mark corrected" }).click();
      await expect(managed.getByRole("status").filter({ hasText: "Disputed" })).toHaveCount(0);

      // The thread is resolved by whoever started it; the agent proposes it, and Ada accepts it in the agent's settings.
      await bob.getByRole("button", { name: "Resolve" }).click();
      await expect(bob.locator(".ch-thread").getByRole("status").filter({ hasText: "Resolved" })).toBeVisible();
      await page.goto(href);
      await page.getByRole("button", { name: /^Mochi, this space’s agent/ }).click();
      const about = page.getByRole("dialog", { name: "About this agent" });
      const faq = about.getByRole("region", { name: "Frequent questions" });
      await expect(faq).toContainText("what is the refund window?");
      await expect(faq).toContainText("Proposed");
      await faq.getByRole("button", { name: "Accept" }).click();
      await expect(faq).not.toContainText("Proposed");
      // A manager edits its words on the page (AGH-214).
      await faq.getByRole("button", { name: "Edit" }).click();
      await faq.getByLabel("Answer").fill("Refunds are accepted within 30 days of purchase.");
      await faq.getByRole("button", { name: "Save" }).click();
      await expect(faq).toContainText("Refunds are accepted within 30 days of purchase.");
      await expect(faq.getByLabel("Answer")).toHaveCount(0);
      await test.info().attach(`space-faq-${viewport.width}`, { body: await page.screenshot(), contentType: "image/png" });
    } finally {
      await bob.close();
    }
  });
}
