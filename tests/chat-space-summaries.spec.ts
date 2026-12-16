import { fork, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect, test, type Page } from "@playwright/test";
import type { ChatMessage, ConversationView } from "../modules/chat/contracts/index.ts";

/*
 * A space agent's summaries as members see them (CA5; requirements-agent-host, HAT-88), on a computer and at a phone's
 * width. The server is tests/support/chat-space-agent-server.ts with the models module's stand-in, which quotes each
 * message it is given. What a program sees is apps/api/src/chat-space-summaries.test.ts.
 */

let origin: string, directory: string, child: ChildProcess, exited: Promise<unknown>;
let sessions: Record<string, string>;
const api = (name: string) => origin + "/workspace-api/capabilities/" + name;

test.setTimeout(240_000);

test.beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "workspace-space-summaries-"));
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
  test(`HAT-88: a reader catches up on their unread messages at the unread line, for them alone, with links at ${viewport.width}x${viewport.height}`, async ({ browser, page }) => {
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
      // The use turned off: the offer at the unread line is shown disabled with the reason.
      await call(bob, "chat.read.mark", { conversation: space.id });
      await call(grace, "chat.message.send", { conversation: space.id, text: "Morning, all" });
      await command({ use: "chat.catchUp", off: "Catch-up in Chat is turned off by an administrator." });
      await bob.goto(href);
      await expect(bob.getByRole("button", { name: "Summarize unread" })).toBeDisabled();
      await expect(bob.getByText("Catch-up in Chat is turned off by an administrator.")).toBeVisible();
      await bob.goto(origin + "/#/chat");
      await command({ use: "chat.catchUp" });

      // Opening the space read it; then Grace writes what Bob has not read.
      await call(bob, "chat.read.mark", { conversation: space.id });
      const sent: ChatMessage[] = [];
      for (const text of ["The quote goes out on Friday", "Pricing stays as agreed", "Who reviews the contract?"]) sent.push(await call<ChatMessage>(grace, "chat.message.send", { conversation: space.id, text }));
      await bob.goto(href + (viewport.width === 1440 ? "?pane=home" : ""));
      await expect(bob.locator(".ch-unread-line")).toBeVisible();
      await bob.getByRole("button", { name: "Summarize unread" }).click();
      const card = bob.getByRole("region", { name: "Catch-up" });
      await expect(card).toBeVisible();
      await expect(card.getByText("Only visible to you")).toBeVisible();
      await expect(card.getByText("From 3 unread messages")).toBeVisible();
      await expect(card.getByRole("listitem")).toHaveCount(3);
      await expect(card.getByRole("listitem").first()).toContainText("The quote goes out on Friday");
      await expect(card.getByRole("link", { name: "Message 1" }).first()).toHaveAttribute("href", new RegExp(sent[0].id));
      await test.info().attach(`space-catch-up-${viewport.width}`, { body: await bob.screenshot(), contentType: "image/png" });
      await card.getByRole("link", { name: "Message 1" }).first().click();
      await expect(bob.locator(".ch-main .highlighted")).toContainText(sent[0].text);
      if (viewport.width === 1440) await expect(bob.getByRole("region", { name: "Home", exact: true })).toBeVisible();

      // Grace, who wrote them, has nothing unread and sees no catch-up; nothing was posted in the space.
      await grace.goto(href);
      await expect(grace.getByText("Who reviews the contract?")).toBeVisible();
      await expect(grace.getByRole("region", { name: "Catch-up" })).toHaveCount(0);
      const listed = (await call<{ messages: ChatMessage[] }>(page, "chat.message.list", { conversation: space.id })).messages;
      expect(listed.some((message) => message.sender.kind === "app")).toBe(false);

      // Closed, the card is gone; the summary was never kept.
      await card.getByRole("button", { name: "Close" }).click();
      await expect(card).toHaveCount(0);
    } finally {
      await bob.close();
      await grace.close();
    }
  });
}
