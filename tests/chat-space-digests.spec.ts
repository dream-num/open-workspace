import { fork, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect, test, type Page } from "@playwright/test";
import type { ChatMessage, ConversationView } from "../modules/chat/contracts/index.ts";

/*
 * A space agent's digest as its members see it (CA5; requirements-agent-host, HAT-89), on a computer and at a phone's
 * width: a manager sets it in "About this agent", a member asks for theirs in private and reads it there, and posted in
 * managed mode it is a message of the agent in the timeline. The server is tests/support/chat-space-agent-server.ts
 * with the models module's stand-in; the spec moves its clock to 09:00. What a program sees is
 * apps/api/src/chat-space-summaries.test.ts.
 */

let origin: string, directory: string, child: ChildProcess, exited: Promise<unknown>;
let sessions: Record<string, string>;
const api = (name: string) => origin + "/workspace-api/capabilities/" + name;

test.setTimeout(240_000);

test.beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "workspace-space-digests-"));
  child = fork(resolve("tests/support/chat-space-agent-server.ts"), [directory, "summaries"], { execArgv: ["--experimental-strip-types", "--no-warnings"] });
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
  test(`HAT-89: a manager sets the daily digest, Bob reads his own in private, and in managed mode it is posted at ${viewport.width}x${viewport.height}`, async ({ browser, page }) => {
    const bob = await browser.newPage({ viewport });
    const grace = await browser.newPage({ viewport });
    try {
      await page.setViewportSize(viewport);
      for (const [reader, id] of [[page, "ada"], [bob, "bob"], [grace, "grace"]] as const) {
        await reader.context().addCookies([{ name: "ow_session", value: sessions[id], url: origin, httpOnly: true }]);
      }
      const space = await call<ConversationView>(page, "chat.conversation.create", { kind: "space", name: "Sales", people: ["grace", "bob"] });
      const href = origin + "/#/chat/c/" + space.id;
      await call(page, "chat.agent.appoint", { conversation: space.id, duties: ["answering", "summaries"] });

      // Ada sets a daily digest to be posted; the agent acts only when mentioned, so it goes in private for now.
      await page.goto(href);
      await page.getByRole("button", { name: /^Mochi, this space’s agent/ }).click();
      const about = page.getByRole("dialog", { name: "About this agent" });
      const digest = about.getByRole("region", { name: "Digest" });
      await digest.getByLabel("How often").selectOption("daily");
      await digest.getByRole("radio", { name: "Posted in the space (needs managed mode)" }).check();
      await expect(digest.getByRole("note")).toContainText("posted only while managed mode is on");
      await test.info().attach(`space-digest-settings-${viewport.width}`, { body: await page.screenshot(), contentType: "image/png" });

      // Bob asks for his in private; he cannot change how often.
      await bob.goto(href);
      await bob.getByRole("button", { name: /^Mochi, this space’s agent/ }).click();
      const his = bob.getByRole("dialog", { name: "About this agent" }).getByRole("region", { name: "Digest" });
      await expect(his.getByText("A daily digest is set for this space.")).toBeVisible();
      await expect(his.getByLabel("How often")).toHaveCount(0);
      await his.getByRole("checkbox", { name: /Send me the digest in private/ }).check();
      await expect(his.getByRole("checkbox", { name: /Send me the digest in private/ })).toBeChecked();

      await call<ChatMessage>(grace, "chat.message.send", { conversation: space.id, text: "We decided to ship on Friday" });
      await call<ChatMessage>(grace, "chat.message.send", { conversation: space.id, text: "Who reviews the contract?" });
      const { next } = await call<{ next: number }>(page, "chat.digest.get", { conversation: space.id });
      await command({ until: next });
      await expect.poll(async () => (await call<{ mine: unknown[] }>(bob, "chat.digest.get", { conversation: space.id })).mine.length, { timeout: 30_000 }).toBe(1);
      await bob.reload();
      await bob.getByRole("button", { name: /^Mochi, this space’s agent/ }).click();
      const mine = bob.getByRole("dialog", { name: "About this agent" }).getByRole("group", { name: /^Your digest · / });
      await expect(mine).toBeVisible();
      await expect(mine.getByText("Only visible to you")).toBeVisible();
      await expect(mine).toContainText("We decided to ship on Friday");
      await expect(mine.getByRole("link", { name: "Open the thread" }).first()).toBeVisible();
      await test.info().attach(`space-digest-private-${viewport.width}`, { body: await bob.screenshot(), contentType: "image/png" });
      if (viewport.width === 1440) {
        await bob.goto(href + "?pane=home");
        await bob.reload();
        await bob.setViewportSize({ width: 800, height: 800 });
        await bob.getByRole("button", { name: /^Mochi, this space’s agent/ }).click();
        await mine.getByRole("link", { name: "Open the thread" }).first().click();
        await expect(mine).toBeHidden();
        await bob.setViewportSize(viewport);
        await expect(bob.getByRole("region", { name: "Home", exact: true })).toBeVisible();
        await expect(bob.getByRole("complementary", { name: "Thread", exact: true })).toBeVisible();
      }
      // Outside managed mode nothing was posted.
      expect((await call<{ messages: ChatMessage[] }>(page, "chat.message.list", { conversation: space.id })).messages.some((message) => message.sender.kind === "app")).toBe(false);

      // In managed mode, the next day's digest is posted in the space as the agent's message.
      await call(page, "chat.agent.mode.set", { conversation: space.id, mode: "managed" });
      await call<ChatMessage>(grace, "chat.message.send", { conversation: space.id, text: "We decided the launch date" });
      const after = await call<{ next: number }>(page, "chat.digest.get", { conversation: space.id });
      await command({ until: after.next });
      await grace.goto(href);
      const posted = grace.locator(".ch-message").filter({ hasText: "Daily digest" });
      await expect(posted).toBeVisible({ timeout: 30_000 });
      await expect(posted.locator(".ch-agent-mark")).toHaveText("AI");
      await expect(posted).toContainText("We decided the launch date");
      await test.info().attach(`space-digest-posted-${viewport.width}`, { body: await grace.screenshot(), contentType: "image/png" });
    } finally {
      await bob.close();
      await grace.close();
    }
  });
}
