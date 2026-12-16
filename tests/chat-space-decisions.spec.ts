import { fork, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect, test, type Page } from "@playwright/test";
import type { ChatMessage, ConversationView } from "../modules/chat/contracts/index.ts";

/*
 * A space's decision log as its members see it (CA5; requirements-agent-host, HAT-91; the owner's answer of
 * 2026-12-04, item 10), on a computer and at a phone's width: the agent posts the log as a card like a Drive file's,
 * with its cover and "Can edit", and a member who was given nothing by name opens it from the card. The server is
 * tests/support/chat-space-agent-server.ts with Office and the models module's stand-in. Two decisions, a person's
 * edit and review are proven with Office in apps/api/src/chat-space-decisions.test.ts.
 */

let origin: string, directory: string, child: ChildProcess, exited: Promise<unknown>;
let sessions: Record<string, string>;
const api = (name: string) => origin + "/workspace-api/capabilities/" + name;

test.setTimeout(240_000);

test.beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "workspace-space-decisions-"));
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
  test(`HAT-91: the agent posts the decision log as a card members can edit, and a member opens it at ${viewport.width}x${viewport.height}`, async ({ browser, page }) => {
    const bob = await browser.newPage({ viewport });
    try {
      await page.setViewportSize(viewport);
      for (const [reader, id] of [[page, "ada"], [bob, "bob"]] as const) {
        await reader.context().addCookies([{ name: "ow_session", value: sessions[id], url: origin, httpOnly: true }]);
      }
      const space = await call<ConversationView>(page, "chat.conversation.create", { kind: "space", name: "Sales", people: ["grace", "bob"] });
      const href = origin + "/#/chat/c/" + space.id;
      await call(page, "chat.agent.appoint", { conversation: space.id, duties: ["summaries"] });
      await call(page, "chat.agent.mode.set", { conversation: space.id, mode: "managed" });
      await command({ allow: "chat.agent.decision", conversation: space.id });

      const root = await call<ChatMessage>(bob, "chat.message.send", { conversation: space.id, text: "Which price for renewals?" });
      await call(page, "chat.message.send", { conversation: space.id, thread: root.id, text: "We decided on a 5 percent increase" });
      await call(bob, "chat.thread.resolve", { conversation: space.id, thread: root.id });

      await bob.goto(href);
      const card = bob.getByRole("group", { name: "Decision log · Sales" });
      await expect(card).toBeVisible({ timeout: 30_000 });
      await expect(card.getByText(/You can edit|Can edit/)).toBeVisible();
      const message = bob.locator(".ch-message").filter({ has: card });
      await expect(message.locator(".ch-agent-mark")).toHaveText("AI");
      await test.info().attach(`space-decision-log-${viewport.width}`, { body: await bob.screenshot(), contentType: "image/png" });

      // Bob was given nothing by name: the card opens the log for him, through the conversation.
      const opening = bob.waitForEvent("popup");
      await card.getByRole("link", { name: "Decision log · Sales", exact: true }).click();
      const editor = await opening;
      await expect(bob).toHaveURL(href);
      await expect(editor).toHaveURL(/#\/file\//);
      const fileId = decodeURIComponent(new URL(editor.url()).hash.replace(/^#\/file\/([^?]+).*$/, "$1"));
      const nameField = editor.getByLabel("File name");
      await expect(nameField).toHaveValue("Decision log · Sales", { timeout: 30_000 });
      await expect(nameField).toBeEditable();
      await expect(editor.locator("canvas").first()).toBeVisible({ timeout: 30_000 });
      const content = await call<string>(bob, "office.doc.read", { id: fileId });
      expect(content).toContain("We decided on a 5 percent increase");
      await test.info().attach(`space-decision-log-open-${viewport.width}`, { body: await editor.screenshot(), contentType: "image/png" });
      await editor.close();
    } finally {
      await bob.close();
    }
  });
}
