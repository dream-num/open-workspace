import { fork, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect, test, type Page } from "@playwright/test";
import type { ChatMessage, ConversationView } from "../modules/chat/contracts/index.ts";
import type { ChatTaskState } from "../platform/core/src/mention-task.ts";
import { mentionTaskCapabilities } from "../platform/core/src/mention.ts";

let origin: string, directory: string, child: ChildProcess, exited: Promise<unknown>;
let sessions: Record<string, string>;
const api = (name: string) => origin + "/workspace-api/capabilities/" + name;

test.beforeAll(async () => {
  test.setTimeout(120_000);
  directory = await mkdtemp(join(tmpdir(), "workspace-chat-apps-"));
  child = fork(resolve("tests/support/chat-apps-server.ts"), [directory], { execArgv: ["--experimental-strip-types"] });
  exited = once(child, "exit");
  const [ready] = await Promise.race([once(child, "message"), exited.then(() => { throw new Error("Chat fixture exited before listening"); })]);
  ({ origin, sessions } = ready);
});
test.afterAll(async () => {
  if (child?.connected) child.send("stop");
  await exited;
  if (directory) await rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

async function command(input: object) {
  const answer = once(child, "message");
  child.send(input);
  return (await answer)[0];
}
async function call<T>(page: Page, name: string, data: object): Promise<T> {
  const response = await page.request.post(api(name), { data, headers: { origin } });
  expect(response.ok(), name + " " + response.status()).toBe(true);
  return response.json();
}

const states: Record<ChatTaskState, string> = {
  queued: "Queued", running: "Running", waiting_for_input: "Waiting for input", completed: "Completed", failed: "Failed", cancelled: "Cancelled",
};

for (const viewport of [{ width: 1440, height: 900 }, { width: 390, height: 844 }]) {
  test(`AGP-AT-08, CHAT-102 and CHAT-103: a mentioned app's task at ${viewport.width}x${viewport.height}`, async ({ browser, page }, info) => {
    test.setTimeout(120_000);
    const grace = await browser.newPage({ viewport });
    try {
      await page.setViewportSize(viewport);
      for (const [reader, id] of [[page, "ada"], [grace, "grace"]] as const) {
        await reader.context().addCookies([{ name: "ow_session", value: sessions[id], url: origin, httpOnly: true }]);
      }
      const room = await call<ConversationView>(page, "chat.conversation.create", { kind: "space", name: "Team planning", people: ["grace"] });
      const { task } = await command({ conversation: room.id });
      const href = origin + "/#/chat/c/" + room.id;
      await grace.goto(href);
      await grace.getByRole("textbox", { name: "Message", exact: true }).fill("@");
      const memberPicker = grace.getByRole("listbox", { name: "Mention someone" });
      await expect(memberPicker.getByRole("option", { name: /Ada Lovelace/ })).toBeVisible();
      await expect(memberPicker.getByText("Apps", { exact: true })).toHaveCount(0);
      const outsidePictures: string[] = [];
      await page.route("https://poll.example/icon.png", route => { outsidePictures.push(route.request().url()); return route.abort(); });
      await page.goto(href);
      const field = page.getByRole("textbox", { name: "Message", exact: true });
      await field.fill("@");
      const picker = page.getByRole("listbox", { name: "Mention someone" });
      await expect(picker.locator(".ch-mention-heading")).toHaveText(["People", "Apps"]);
      await expect(picker.getByRole("option", { name: /Grace Hopper/ })).toBeVisible();
      const disabled = picker.getByRole("option", { name: /Meeting notes/ });
      await expect(disabled).toBeDisabled();
      await expect(disabled).toContainText(/No model is (configured|enabled)/);
      await field.fill("@Meeting");
      await field.press("Enter");
      await expect(field).toHaveValue("@Meeting");
      await expect(disabled).toBeDisabled();
      await field.fill("@");
      const poll = picker.getByRole("option", { name: /Poll Create a poll in Chat/ });
      await expect(poll).toHaveCSS("height", "44px");
      await expect(poll.locator(".ch-avatar")).toHaveCSS("width", "32px");
      expect((await picker.boundingBox())?.width).toBe((await field.boundingBox())?.width);
      await field.fill("@po");
      if (viewport.width === 390) await poll.click();
      else await field.press("Enter");
      await expect(field).toHaveValue("@Poll ");
      await field.press("End");
      await field.pressSequentially("Find a day for our next review.");
      const sent = page.waitForResponse(api("chat.message.send"));
      await field.press("Enter");
      const response = await sent;
      expect(response.ok()).toBe(true);
      const root: ChatMessage = await response.json();
      expect(root.mentions).toEqual([{ start: 0, length: 5, ref: { kind: "connector", id: "poll",
        resource: { workspace: "default", type: "chat.conversation", id: room.id }, anchor: { kind: "message", id: root.id } } }]);
      const thread = href + "/t/" + root.id;
      const details = origin + "/#/chat/" + room.id + "/task/" + task;
      const list = () => call<{ messages: ChatMessage[] }>(page, "chat.message.list", { conversation: room.id, thread: root.id });
      await expect.poll(async () => (await list()).messages.find(message => message.task?.task === task)?.task?.state).toBe("waiting_for_input");

      // Until Automation's reader projection and answer capability land, only their responses are supplied here.
      let state: ChatTaskState = "waiting_for_input", waiting: "grant" | "input" = "grant";
      const question = viewport.width === 1440 ? "Share the poll results with the team?" : "Which day should the poll suggest?";
      const ask = { id: "confirm-share", question };
      const result = "<b>Three people chose Thursday.</b>";
      const resource = { workspace: "default", type: "drive.file", id: "Planning notes" };
      const grantUrl = "/#/authorize?client_id=poll&authorization_details=" + encodeURIComponent(JSON.stringify([
        { type: "open_workspace_grant", actions: ["chat.message.get", "chat.message.send"], resource: { kind: "chat.message", id: root.id } },
      ]));
      for (const reader of [page, grace]) {
        await reader.route(api(mentionTaskCapabilities.get), async (route) => {
          expect(route.request().postDataJSON().id).toBe(task);
          const visible = { id: task, conversation: room.id, thread: root.id, state };
          const own = reader === page;
          await route.fulfill({ json: own ? {
            ...visible, author: "ada", canCancel: ["queued", "running", "waiting_for_input"].includes(state),
            ...(state === "waiting_for_input" ? { waitReason: waiting, ...(waiting === "grant" ? { grantUrl } : viewport.width === 1440 ? { ask } : { question }) } : {}),
            ...(state === "completed" ? { read: [resource], answer: result } : {}),
          } : visible });
        });
      }
      await page.goto(thread);
      const status = page.getByRole("group", { name: "Task status" });
      await expect(status.getByRole("link", { name: "Review access" })).toHaveAttribute("href", /authorize\?/);
      if (viewport.width === 1440) await page.screenshot({ path: info.outputPath("grant-message.png") });
      await grace.goto(thread);
      await expect(grace.getByRole("log", { name: "Replies" })).toBeVisible();
      await expect(grace.getByRole("link", { name: "Review access" })).toHaveCount(0);
      await expect(grace.getByRole("button", { name: "Cancel task" })).toHaveCount(0);

      for (const next of ["queued", "running", "waiting_for_input"] as const) {
        await command({ task, state: next });
        state = next;
        waiting = "input";
        await page.reload();
        await expect(status.getByRole("status")).toHaveText(states[next]);
        await grace.reload();
        await expect(grace.getByRole("group", { name: "Task status" }).getByRole("status")).toHaveText(states[next]);
      }
      await status.getByRole("link", { name: "Open task" }).click();
      await expect(page).toHaveURL(details);
      await expect(page.getByText(question, { exact: true })).toBeVisible();
      await page.route(api(mentionTaskCapabilities.answer), async route => {
        expect(route.request().postDataJSON()).toEqual(viewport.width === 1440
          ? { id: task, ask: ask.id, allow: true } : { id: task, answer: "Thursday" });
        await command({ task, state: "completed" });
        state = "completed";
        await route.fulfill({ json: { id: task } });
      });
      if (viewport.width === 1440) {
        await expect(page.getByRole("button", { name: "Decline" })).toBeVisible();
        await page.getByRole("button", { name: "Allow", exact: true }).click();
      } else {
        await page.getByRole("textbox", { name: "Your answer" }).fill("Thursday");
        await page.getByRole("button", { name: "Send answer" }).click();
      }
      await expect(page.getByText(result, { exact: true })).toBeVisible();
      await expect(page.getByText(resource.id, { exact: true })).toBeVisible();
      await expect(page.locator("b").filter({ hasText: "Three people" })).toHaveCount(0);
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(viewport.width + 1);
      if (viewport.width === 1440) await page.screenshot({ path: info.outputPath("task-view.png") });
      await grace.goto(details);
      await expect(grace.getByText("Completed", { exact: true })).toBeVisible();
      await expect(grace.getByText(resource.id)).toHaveCount(0);
      await expect(grace.getByText(result)).toHaveCount(0);

      await page.goto(thread);
      const post = page.getByRole("article", { name: /^Message from Poll/ }).filter({ hasText: "https://poll.example/results" });
      const badge = post.getByText("App", { exact: true });
      for (const [property, value] of Object.entries({ width: "31px", height: "12px", "font-size": "12px", "font-weight": "500",
        "line-height": "12px", color: "rgb(68, 71, 70)", "background-color": "rgb(225, 227, 225)", "border-radius": "4px", padding: "0px 4px" })) {
        await expect(badge).toHaveCSS(property, value);
      }
      await expect(post.getByText("<b>Poll results</b> https://poll.example/results", { exact: true })).toBeVisible();
      await expect(post.locator("img, .ch-text b, .ch-text a")).toHaveCount(0);
      // A completed mention stays completed. Exercise failure and cancellation on two fresh mentions.
      await page.unroute(api(mentionTaskCapabilities.get));
      async function another() {
        const seed = await command({ conversation: room.id });
        const message = await call<ChatMessage>(page, "chat.message.send", { conversation: room.id, text: "@Poll", mentions: [{
          ref: { kind: "connector", id: "poll", resource: { workspace: "default", type: "chat.conversation", id: room.id } }, start: 0, length: 5,
        }] });
        const replies = () => call<{ messages: ChatMessage[] }>(page, "chat.message.list", { conversation: room.id, thread: message.id });
        await expect.poll(async () => (await replies()).messages.some(entry => entry.task?.task === seed.task)).toBe(true);
        return { task: seed.task, thread: message.id, replies };
      }
      const failed = await another();
      await command({ task: failed.task, state: "failed" });
      await page.goto(href + "/t/" + failed.thread);
      await expect(status.getByRole("status")).toHaveText("Failed");
      await expect(status.getByRole("button", { name: "Cancel task" })).toHaveCount(0);
      const active = await another();
      await command({ task: active.task, state: "running" });
      await page.goto(href + "/t/" + active.thread);
      if (viewport.width === 390) {
        await page.route(api(mentionTaskCapabilities.get), async route => {
          const latest = (await active.replies()).messages.find(entry => entry.task?.task === active.task)!.task!;
          await route.fulfill({ json: { id: active.task, conversation: room.id, thread: active.thread, state: latest.state, author: "ada", canCancel: latest.canCancel } });
        });
        await status.getByRole("link", { name: "Open task" }).click();
      }
      const cancelled = page.waitForResponse(api(mentionTaskCapabilities.cancel));
      await status.getByRole("button", { name: "Cancel task" }).click();
      expect((await (await cancelled).json()).state).toBe("cancelled");
      await expect.poll(async () => (await active.replies()).messages.find(message => message.task?.task === active.task)?.task?.state).toBe("cancelled");
      await page.reload();
      await expect(status.getByRole("status")).toHaveText("Cancelled");
      await expect(status.getByRole("button", { name: "Cancel task" })).toHaveCount(0);
      expect(outsidePictures).toEqual([]);
    } finally { await grace.close(); }
  });
}
