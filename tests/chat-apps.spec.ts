import { expect, test, type Page } from "@playwright/test";
import type { ChatAuthor, ChatConnector, ChatMessage, ChatTaskState, ConversationView, ThreadTask } from "@open-workspace/chat-contracts";
import { api, call, closeAccounts, prepareAccounts, visit } from "./support/accounts";

const capability = (name: string) => api(`capabilities/${name}`);
const picture = "https://chat-app.example.invalid/icon.png";
const poll: ChatConnector = { id: "poll", kind: "agent", name: "Poll", description: "Create a poll in Chat" };
const apps: ChatConnector[] = [poll, {
  id: "meeting-notes", kind: "mcp", name: "Meeting notes",
  description: "Find notes from meetings and share the decisions, action items and follow-up questions with your team in this conversation.",
}];
const author: ChatAuthor = { kind: "app", id: poll.id, name: poll.name };
const posted = "The poll is open. Which day works best for the team?";
let accounts: Page[];
let ada: Page;
let grace: Page;
let room: ConversationView;
let root: ChatMessage;
let reply: ChatMessage;

test.beforeAll(async ({ browser }) => {
  accounts = await prepareAccounts(browser, "Ada Lovelace", "Grace Hopper");
  [, ada, grace] = accounts;
  const { principal } = await (await grace.request.get(api("session"))).json();
  room = await call(ada, "chat.conversation.create", { kind: "space", name: "Team planning", people: [principal.user.id] });
  root = await call(ada, "chat.message.send", { conversation: room.id, text: "Let's pick a day for our next review." });
  reply = await call(ada, "chat.message.send", { conversation: room.id, thread: root.id, text: posted });
});
test.afterAll(async () => { await closeAccounts(accounts ?? []); });
test.afterEach(async () => { for (const page of [ada, grace]) await page.unrouteAll({ behavior: "wait" }); });

const roomRoute = () => `#/chat/c/${room.id}`;
const threadRoute = () => roomRoute() + `/t/${root.id}`;

// Project only the fields supplied by MENTION_TASKS admission and CHAT_POSTS onto a real conversation and reply.
async function offerApps(page: Page) {
  await page.route(capability("chat.conversation.get"), async (route) => {
    const response = await route.fetch();
    const view: ConversationView = await response.json();
    await route.fulfill({ response, json: { ...view, mentionableConnectors: apps.map((app) => ({ ...app, picture })) } });
  });
}
async function appReply(page: Page, project: () => Partial<ChatMessage> = () => ({})) {
  const asApp = (message: ChatMessage) => message.id === reply.id
    ? { ...message, sender: { ...author, picture }, ...project() } : message;
  await page.route(capability("chat.message.list"), async (route) => {
    const response = await route.fetch();
    const list = await response.json();
    await route.fulfill({ response, json: { ...list, messages: list.messages.map(asApp) } });
  });
  await page.route(capability("chat.message.get"), async (route) => {
    const response = await route.fetch();
    await route.fulfill({ response, json: asApp(await response.json()) });
  });
}

for (const viewport of [{ width: 1440, height: 900 }, { width: 390, height: 844 }]) {
  test(`PEO-004: pick an app and read its post at ${viewport.width}x${viewport.height}`, async () => {
    await ada.setViewportSize(viewport);
    const pictures: string[] = [];
    await ada.route(picture, async (route) => { pictures.push(route.request().url()); await route.abort(); });
    await visit(ada, roomRoute());
    const field = ada.getByRole("textbox", { name: "Message", exact: true });
    await field.fill("@");
    const picker = ada.getByRole("listbox", { name: "Mention someone" });
    await expect(picker.getByRole("option", { name: /Grace Hopper/ })).toBeVisible();
    await expect(picker.getByText("Apps", { exact: true })).toHaveCount(0);

    await offerApps(ada);
    await visit(ada, roomRoute());
    await field.fill("@");
    await expect(picker.locator(".ch-mention-heading")).toHaveText(["People", "Apps"]);
    const option = picker.getByRole("option", { name: /Poll Create a poll in Chat/ });
    await expect(option).toBeVisible();
    await expect(option).toHaveCSS("height", "44px");
    await expect(option.locator(".ch-avatar")).toHaveCSS("width", "32px");
    await expect(picker.getByText("App", { exact: true })).toHaveCount(0);
    expect((await picker.boundingBox())?.width).toBe((await field.boundingBox())?.width);
    const detail = picker.getByText(apps[1].description);
    await expect(detail).toHaveCSS("white-space", "nowrap");
    await expect(detail).toHaveCSS("text-overflow", "ellipsis");
    if (viewport.width === 390) expect(await detail.evaluate((element) => element.scrollWidth > element.clientWidth)).toBe(true);

    if (viewport.width === 390) {
      await field.fill("@po");
      await expect(option).toHaveAttribute("aria-selected", "true");
      await option.click();
    } else {
      await field.press("ArrowDown");
      await expect(picker.getByRole("option", { name: "Everyone" })).toHaveAttribute("aria-selected", "true");
      await field.press("ArrowDown");
      await expect(option).toHaveAttribute("aria-selected", "true");
      await field.press("Enter");
    }
    await expect(field).toHaveValue("@Poll ");
    // The real send refuses this connector until the handler exists. Observe the draft and echo its accepted shape.
    await ada.route(capability("chat.message.send"), async (route) => {
      const draft = route.request().postDataJSON();
      await route.fulfill({ json: { ...root, id: draft.id, text: draft.text, mentions: draft.mentions } });
    });
    const sending = ada.waitForRequest(capability("chat.message.send"));
    await field.press("Enter");
    expect((await sending).postDataJSON().mentions).toEqual([{
      ref: { kind: "connector", id: poll.id, resource: { workspace: "default", type: "chat.conversation", id: room.id } }, start: 0, length: 5,
    }]);

    const text = "<b>Poll results</b> https://chat-app.example.invalid/icon.png";
    await appReply(ada, () => ({ text }));
    await visit(ada, threadRoute());
    const post = ada.getByRole("log", { name: "Replies" }).getByRole("article", { name: /^Message from Poll/ });
    const label = post.getByText("App", { exact: true });
    await expect(label).toBeVisible();
    await expect(label).toHaveCSS("width", "31px");
    await expect(label).toHaveCSS("height", "12px");
    await expect(label).toHaveCSS("font-size", "12px");
    await expect(label).toHaveCSS("font-weight", "500");
    await expect(label).toHaveCSS("line-height", "12px");
    await expect(label).toHaveCSS("color", "rgb(68, 71, 70)");
    await expect(label).toHaveCSS("background-color", "rgb(225, 227, 225)");
    await expect(label).toHaveCSS("border-radius", "4px");
    await expect(label).toHaveCSS("padding", "0px 4px");
    await expect(post.getByText(text, { exact: true })).toBeVisible();
    await expect(post.locator("img, .ch-text b, .ch-text a")).toHaveCount(0);
    expect(pictures).toEqual([]);
  });
}

const states: Record<ChatTaskState, string> = {
  queued: "Queued", running: "Running", waiting_for_input: "Waiting for input", completed: "Completed", failed: "Failed", cancelled: "Cancelled",
};

for (const requester of [true, false]) {
  test(`CHAT-102: all six states for the ${requester ? "requester" : "other member"}`, async () => {
    const page = requester ? ada : grace;
    let task: ThreadTask = { task: "poll-task", state: "queued", requester: root.sender.id, canCancel: true };
    await appReply(page, () => ({ task, text: "" }));
    const status = page.getByRole("group", { name: "Task status" });
    const cancel = status.getByRole("button", { name: "Cancel task" });
    for (const [state, label] of Object.entries(states)) {
      const active = ["queued", "running", "waiting_for_input"].includes(state);
      task = { ...task, state: state as ChatTaskState, canCancel: active };
      await visit(page, threadRoute());
      await expect(status.getByRole("status")).toHaveText(label);
      await expect(cancel).toHaveCount(requester && active ? 1 : 0);
    }
    if (requester) {
      task = { ...task, state: "running", canCancel: false };
      await visit(page, threadRoute());
      await expect(status.getByRole("status")).toHaveText("Running");
      await expect(cancel).toHaveCount(0);
      task.canCancel = true;
      await visit(page, threadRoute());
      await page.route(capability("workspace.task.cancel"), async (route) => {
        expect(route.request().postDataJSON()).toEqual({ id: task.task });
        task = { ...task, state: "cancelled", canCancel: false };
        await route.fulfill({ json: { id: task.task, state: "cancelled" } });
      });
      await cancel.click();
      await expect(status.getByRole("status")).toHaveText("Cancelled");
      await expect(cancel).toHaveCount(0);
    }
  });
}
