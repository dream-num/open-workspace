import { fork, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect, test, type Browser, type Page } from "@playwright/test";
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

test("CHAT-022, CHAT-045: space tools share the Tasks split and restore it after expansion", async ({ page }) => {
  await page.context().addCookies([{ name: "ow_session", value: sessions.ada, url: origin, httpOnly: true }]);
  const space = await call<ConversationView>(page, "chat.conversation.create", { kind: "space", name: "Product review", people: ["grace", "bob"] });
  const root = await call<ChatMessage>(page, "chat.message.send", { conversation: space.id, text: "Can we share the new designs?" });
  await call(page, "chat.message.send", { conversation: space.id, thread: root.id, text: "Ready for review" });
  await call(page, "chat.message.pin", { conversation: space.id, message: root.id });
  await page.goto(origin + "/#/chat/c/" + space.id);
  const room = page.getByRole("region", { name: space.name, exact: true });
  const tool = (name: string) => room.locator(".ch-conversation-head").getByRole("button", { name, exact: true });
  const side = room.locator(".ch-side");
  const main = room.locator(".ch-main");
  const width = async (element: typeof room) => element.evaluate(node => node.getBoundingClientRect().width);
  for (const name of ["Tasks", "View members", "Shared files", "View all threads", "Board"]) {
    await tool(name).click();
    await expect(tool(name)).toHaveAttribute("aria-pressed", "true");
    await expect(side).toBeVisible();
    expect(await width(side)).toBeCloseTo(await width(room) / 2, 0);
    expect(await width(main)).toBeCloseTo(await width(side), 0);
  }
  const sections = side.locator("details");
  await expect(sections).toHaveCount(2);
  const columns = () => sections.evaluateAll(nodes => nodes[0].getBoundingClientRect().top === nodes[1].getBoundingClientRect().top);
  expect(await columns()).toBe(false);
  const expand = tool("Expand panel");
  const restore = tool("Restore panel");
  const icon = await expand.locator("svg path").getAttribute("d");
  await expand.click();
  await expect(restore).toHaveAttribute("aria-expanded", "true");
  await expect(restore.locator("svg path")).not.toHaveAttribute("d", icon!);
  await expect(main).toBeHidden();
  expect(await width(side)).toBeCloseTo(await width(room), 0);
  expect(await columns()).toBe(true);
  await tool("View all threads").click();
  expect(await width(side)).toBeCloseTo(await width(room), 0);
  await restore.click();
  await expect(expand).toHaveAttribute("aria-expanded", "false");
  await expect(expand.locator("svg path")).toHaveAttribute("d", icon!);
  expect(await width(side)).toBeCloseTo(await width(main), 0);
  await side.getByRole("link", { name: /Can we share/ }).click();
  const thread = room.locator(".ch-thread");
  await expect(thread).toContainText("Ready for review");
  expect(await width(thread)).toBeCloseTo(await width(main), 0);

  await page.setViewportSize({ width: 390, height: 844 });
  await thread.getByRole("link", { name: "Close thread" }).click();
  await expect(side).toBeVisible();
  await expect(expand).toBeHidden();
  expect(await width(side)).toBeCloseTo(await width(room), 0);
  expect(await side.locator("ul").evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true);
});

test("PEO-002: hovering task assignees and space members opens the person card inside the viewport", async ({ browser, page }) => {
  const grace = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  try {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.context().addCookies([{ name: "ow_session", value: sessions.ada, url: origin, httpOnly: true }]);
    await grace.context().addCookies([{ name: "ow_session", value: sessions.grace, url: origin, httpOnly: true }]);

    const space = await call<ConversationView>(page, "chat.conversation.create", { kind: "space", name: "Launch room", people: ["grace", "bob"] });
    const board = await call<{ list: string }>(grace, "chat.todos.board", { conversation: space.id });
    await call(grace, "todos.item.create", { list: board.list, title: "Confirm store rollout" });
    await call(page, "todos.item.create", { list: board.list, title: "Review launch checklist" });

    await page.goto(origin + "/#/chat/c/" + space.id);
    const room = page.getByRole("region", { name: space.name, exact: true });
    const tool = (name: string) => room.locator(".ch-conversation-head").getByRole("button", { name, exact: true });
    const popup = page.locator(".pc-popup");

    async function expectPopupInViewport(viewportWidth: number, viewportHeight: number) {
      await expect(popup.locator(".pc-card")).toBeVisible({ timeout: 5_000 });
      const box = (await popup.boundingBox())!;
      expect(box.width).toBeGreaterThan(200);
      expect(box.height).toBeGreaterThan(80);
      expect(box.x).toBeGreaterThanOrEqual(0);
      expect(box.y).toBeGreaterThanOrEqual(0);
      expect(box.x + box.width).toBeLessThanOrEqual(viewportWidth);
      expect(box.y + box.height).toBeLessThanOrEqual(viewportHeight);
    }

    // 1. Space Tasks panel: hovering both another member's assignee pill and one's own opens PersonCard.
    await tool("Tasks").click();
    const tasksPanel = page.getByRole("complementary", { name: "Tasks" });
    await expect(tasksPanel.getByText("Confirm store rollout")).toBeVisible();
    const graceRow = tasksPanel.locator(".ch-task-row").filter({ hasText: "Confirm store rollout" });
    await graceRow.locator(".ch-task-person .pc-trigger").hover();
    await expectPopupInViewport(1440, 900);
    await expect(popup).toContainText("Grace Hopper");
    await expect(popup).toContainText("grace@example.test");
    expect(await popup.locator(".pc-facts").evaluate(node => parseFloat(getComputedStyle(node).marginTop))).toBeGreaterThan(0);
    await test.info().attach("tasks-assignee-hover-card", { body: await page.screenshot({ animations: "disabled" }), contentType: "image/png" });

    await page.mouse.move(10, 10);
    await expect(popup).toHaveCount(0);

    const adaRow = tasksPanel.locator(".ch-task-row").filter({ hasText: "Review launch checklist" });
    await adaRow.locator(".ch-task-person .pc-trigger").hover();
    await expectPopupInViewport(1440, 900);
    await expect(popup).toContainText("Ada Lovelace");
    await expect(popup).toContainText("ada@example.test");
    await page.mouse.move(10, 10);
    await expect(popup).toHaveCount(0);

    // 2. Members side panel: hovering a member row opens PersonCard in both split and expanded layouts.
    await tool("View members").click();
    const membersPanel = page.getByRole("complementary", { name: "People" });
    await expect(membersPanel.getByText("Bob Kahn")).toBeVisible();
    await membersPanel.locator(".ch-person").filter({ hasText: "Bob Kahn" }).locator(".pc-trigger").hover();
    await expectPopupInViewport(1440, 900);
    await expect(popup).toContainText("Bob Kahn");
    await expect(popup).toContainText("bob@example.test");
    await test.info().attach("members-panel-hover-card", { body: await page.screenshot({ animations: "disabled" }), contentType: "image/png" });
    await page.mouse.move(10, 10);
    await expect(popup).toHaveCount(0);

    await tool("Expand panel").click();
    await membersPanel.locator(".ch-person").filter({ hasText: "Grace Hopper" }).locator(".pc-trigger").hover();
    await expectPopupInViewport(1440, 900);
    await expect(popup).toContainText("Grace Hopper");
    await expect(popup).toContainText("grace@example.test");
    expect(await membersPanel.locator(":scope > ul").evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true);
    await page.mouse.move(10, 10);
    await expect(popup).toHaveCount(0);
    await tool("Restore panel").click();

    // 3. Manage members dialog: hovering a member opens PersonCard without clipping, and opening does not auto-pop a card.
    await membersPanel.getByRole("button", { name: "Manage members" }).click();
    const manageDialog = page.getByRole("dialog", { name: /^Members/ });
    await expect(manageDialog.getByText("Bob Kahn")).toBeVisible();
    await expect(popup).toHaveCount(0);
    await manageDialog.locator(".ch-members > li").filter({ hasText: "Bob Kahn" }).locator(".pc-trigger").hover();
    await expectPopupInViewport(1440, 900);
    await expect(popup).toContainText("Bob Kahn");
    await expect(popup).toContainText("bob@example.test");
    await test.info().attach("manage-members-hover-card", { body: await page.screenshot({ animations: "disabled" }), contentType: "image/png" });
    await page.mouse.move(10, 10);
    await expect(popup).toHaveCount(0);
    await manageDialog.getByRole("button", { name: "Done" }).click();
    await expect(manageDialog).toHaveCount(0);

    // 4. Phone width: tapping a member row and a task assignee opens PersonCard cleanly inside 390x844.
    await page.setViewportSize({ width: 390, height: 844 });
    await membersPanel.locator(".ch-person").filter({ hasText: "Grace Hopper" }).locator(".pc-trigger").click();
    await expectPopupInViewport(390, 844);
    await expect(popup).toContainText("Grace Hopper");
    await page.keyboard.press("Escape");
    await expect(popup).toHaveCount(0);

    await membersPanel.getByRole("button", { name: "Close" }).click();
    await tool("Tasks").click();
    await graceRow.locator(".ch-task-person .pc-trigger").click();
    await expectPopupInViewport(390, 844);
    await expect(popup).toContainText("Grace Hopper");
    await page.keyboard.press("Escape");
    await expect(popup).toHaveCount(0);
  } finally {
    await grace.close();
  }
});

test("CAL-013, CHAT-145: composer and message actions respect personal, direct, group and space scope", async ({ page, browser }) => {
  await checkTaskActions(page, browser, false);
});

test.describe("phone task actions", () => {
  test.use({ hasTouch: true, viewport: { width: 390, height: 844 } });
  test("CAL-013, CHAT-145: create and long-press in personal, direct, group and space chats", async ({ page, browser }) => {
    await checkTaskActions(page, browser, true);
  });
});

async function checkTaskActions(page: Page, browser: Browser, phone: boolean) {
  const other = await browser.newPage();
  try {
    for (const [reader, person] of [[page, "ada"], [other, "bob"]] as const) {
      await reader.context().addCookies([{ name: "ow_session", value: sessions[person], url: origin, httpOnly: true }]);
    }
    const capture = async (name: string) => test.info().attach((phone ? "phone-" : "") + name, { body: await page.screenshot({ animations: "disabled" }), contentType: "image/png" });
    const tasks = async (actor: Page) => (await call<{ items: { id: string; title: string; list: string }[] }>(actor, "todos.item.list", {})).items;
    for (const kind of ["self", "direct", "group", "space"] as const) {
      const shared = kind === "space";
      const conversation = kind === "self"
        ? await call<ConversationView>(page, "chat.conversation.self", {})
        : await call<ConversationView>(page, "chat.conversation.create", {
          kind, people: kind === "direct" ? ["bob"] : ["bob", "grace"], ...(shared && { name: "Design review" }),
        });
      const room = conversation.id;
      const text = "Review the " + kind + " notes";
      const message = await call<ChatMessage>(kind === "self" ? page : other, "chat.message.send", { conversation: room, text });
      await page.goto(origin + "/#/chat/c/" + room);
      const row = page.locator(`[data-message="${message.id}"]`);
      await expect(row).toBeVisible();
      const draft = page.getByRole("textbox", { name: "Message", exact: true });
      await draft.fill("Keep my draft");
      const add = page.locator(".ch-plus .popover-trigger");
      if (phone) await add.tap();
      else await add.click();
      const create = page.getByRole("button", { name: "Create task", exact: true });
      await expect(create).toBeVisible();
      await capture(kind + "-01-menu");
      await create.click();
      const form = page.locator(".ch-tasks-form");
      const submit = form.getByRole("button", { name: "Add", exact: true });
      await expect(submit).toBeDisabled();
      await expect(form.getByLabel("Assign to a member")).toHaveCount(shared ? 1 : 0);
      const title = "Plan the " + kind + " review";
      await form.getByLabel(shared ? "Add a space task" : "Title", { exact: true }).fill(title);
      await form.getByLabel("Details").fill("Check the delivery dates");
      await form.getByLabel("Due date").fill("2031-07-31");
      await capture(kind + "-02-create");
      await submit.click();
      await expect(form).toHaveCount(0);
      await expect(draft).toHaveValue("Keep my draft");
      if (shared) {
        await expect(page.locator(".ch-task-row", { hasText: title })).toBeVisible();
        await page.locator(".ch-tasks").getByRole("button", { name: "Close", exact: true }).click();
      }
      const created = (await tasks(page)).find(item => item.title === title)!;
      expect(created.list).toBe(shared ? "space:" + room : "primary:ada");
      expect((await tasks(other)).some(item => item.id === created.id)).toBe(shared);
      await expect(page.locator(".ch-message", { hasText: title })).toHaveCount(0);
      if (phone) {
        const box = (await row.locator(".ch-bubble").boundingBox())!;
        await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
        await page.mouse.down();
        await page.waitForTimeout(550);
        await page.mouse.up();
      } else {
        await row.locator("[data-message-content]").hover();
        await row.getByRole("button", { name: "More options", exact: true }).click();
      }
      const convert = phone
        ? page.getByTestId("chat-message-sheet").getByRole("button", { name: "Add to Tasks" })
        : row.getByTestId("chat-more-menu").getByRole("menuitem", { name: "Add to Tasks" });
      await expect(convert).toBeVisible();
      await capture(kind + "-03-message");
      const saved = page.waitForResponse(api("chat.message.to.task"));
      await convert.click();
      expect((await saved).ok()).toBe(true);
      const personal = (await tasks(page)).find(item => item.title === text)!;
      expect(personal.list).toBe("primary:ada");
      expect((await tasks(other)).some(item => item.id === personal.id)).toBe(false);
      await page.goto(origin + "/#/tasks");
      const mine = page.getByRole("region", { name: "My Tasks", exact: true });
      await expect(mine.getByText(title, { exact: true })).toBeVisible();
      const link = mine.locator(`[data-task-id="${personal.id}"]`).getByRole("link");
      await expect(link).toHaveAttribute("href", "#/chat/c/" + encodeURIComponent(room) + "/m/" + encodeURIComponent(message.id));
      await link.scrollIntoViewIfNeeded();
      await expect(link).not.toHaveText("Chat message");
      await capture(kind + "-04-tasks");
      await link.click();
      await expect(row).toBeVisible();
      await capture(kind + "-05-return");
    }
  } finally {
    await other.close();
  }
}

test("CAL-013, CHAT-145: source names return to the exact Chat reply or direct message", async ({ page }) => {
  await page.context().addCookies([{ name: "ow_session", value: sessions.ada, url: origin, httpOnly: true }]);
  const space = await call<ConversationView>(page, "chat.conversation.create", { kind: "space", name: "Product review", people: ["grace", "bob"] });
  const direct = await call<ConversationView>(page, "chat.conversation.create", { kind: "direct", people: ["grace"] });
  const root = await call<ChatMessage>(page, "chat.message.send", { conversation: space.id, text: "Launch checklist" });
  const reply = await call<ChatMessage>(page, "chat.message.send", { conversation: space.id, thread: root.id, text: "Review the new landing page" });
  const note = await call<ChatMessage>(page, "chat.message.send", { conversation: direct.id, text: "Send the revised proposal" });
  await page.goto(origin + "/#/chat/c/" + space.id + "/t/" + root.id);
  const row = page.locator(`.ch-thread [data-message="${reply.id}"]`);
  await row.locator("[data-message-content]").hover();
  await row.getByRole("button", { name: "More options", exact: true }).click();
  const saved = page.waitForResponse(api("chat.message.to.task"));
  await row.getByTestId("chat-more-menu").getByRole("menuitem", { name: "Add to Tasks" }).click();
  expect((await saved).ok()).toBe(true);
  await call(page, "chat.message.to.task", { conversation: direct.id, message: note.id });
  await call(page, "todos.item.create", { title: "Weekly notes" });
  await page.goto(origin + "/#/tasks");
  const room = page.getByRole("link", { name: space.name, exact: true });
  const person = page.getByRole("link", { name: "Grace Hopper", exact: true });
  await expect(room).toHaveAttribute("href", `#/chat/c/${space.id}/t/${root.id}/m/${reply.id}`);
  await expect(person).toHaveAttribute("href", `#/chat/c/${direct.id}/m/${note.id}`);
  await expect(page.locator(".cal-todo-row", { hasText: "Weekly notes" }).getByRole("link")).toHaveCount(0);
  await expect(page.locator(".cal-todo-notes-preview")).toHaveCount(0);
  await room.click();
  await expect(page.locator(`.ch-thread [data-message="${reply.id}"]`)).toContainText(reply.text);
  await test.info().attach("thread-return", { body: await page.screenshot({ animations: "disabled" }), contentType: "image/png" });
  await page.goBack();
  await person.click();
  await expect(page.locator(`[data-message="${note.id}"]`)).toContainText(note.text);
});

test("AGH-231: only the assignee can accept a private assignment from its task card", async ({ browser, page }) => {
  const bob = await browser.newPage();
  const grace = await browser.newPage();
  try {
    for (const [reader, id] of [[page, "ada"], [bob, "bob"], [grace, "grace"]] as const) {
      await reader.context().addCookies([{ name: "ow_session", value: sessions[id], url: origin, httpOnly: true }]);
    }
    const { preferences } = await call<{ preferences: { uiLocale: { version: number } } }>(bob, "localization.preferences.get", {});
    await call(bob, "localization.preferences.update", { changes: { uiLocale: { value: "zh-CN", expectedVersion: preferences.uiLocale.version } } });
    const space = await call<ConversationView>(page, "chat.conversation.create", { kind: "space", name: "Support", people: ["grace", "bob"] });
    const { list } = await call<{ list: string }>(page, "chat.todos.board", { conversation: space.id });
    const { id } = await call<{ id: string }>(page, "todos.item.create", { list, title: "Review onboarding", proposed: true });
    await call(page, "todos.item.assign", { item: id, to: "bob" });
    const href = origin + "/#/chat/c/" + space.id;
    await page.goto(href);
    await page.locator(".ch-conversation-head").getByRole("button", { name: "Tasks", exact: true }).click();
    const send = page.getByRole("button", { name: "Send task card and mention the assignee" });
    await send.click();
    const card = page.getByRole("region", { name: "Task: Review onboarding" });
    await expect(card).toContainText("Pending acceptance");
    await expect(card.getByRole("button", { name: "Add to My Tasks" })).toHaveCount(0);
    await grace.goto(href);
    await expect(grace.locator('.ch-message [data-state="restricted"]')).toBeVisible();
    await expect(grace.locator(".ch-message")).not.toContainText("Review onboarding");
    await test.info().attach("task-restricted", { body: await grace.screenshot({ animations: "disabled" }), contentType: "image/png" });

    await bob.goto(href);
    const invitation = bob.getByRole("region", { name: "任务：Review onboarding" });
    await expect(invitation).toContainText("添加后，你将成为这项任务的负责人。");
    const accept = invitation.getByRole("button", { name: "添加到我的任务" });
    await test.info().attach("task-invitation-zh", { body: await bob.screenshot({ animations: "disabled" }), contentType: "image/png" });
    await bob.route(api("todos.item.confirm"), route => route.abort(), { times: 1 });
    await accept.click();
    await expect(invitation.getByRole("alert")).toHaveText("任务更新失败，请重试。");
    await test.info().attach("task-card-zh", { body: await bob.screenshot({ animations: "disabled" }), contentType: "image/png" });
    await accept.click();
    await expect(invitation).toContainText("已在我的任务中");
    await test.info().attach("task-accepted-zh", { body: await bob.screenshot({ animations: "disabled" }), contentType: "image/png" });
    await expect(card.locator(".ch-chip")).toHaveText("Open");
    await expect(grace.getByRole("region", { name: "Task: Review onboarding" })).toBeVisible();
    const task = await call<{ owner: { id: string }; list: string }>(bob, "todos.item.get", { item: id });
    expect(task.owner.id).toBe("bob");
    expect(task.list).toBe(list);
    const message = await invitation.evaluate(element => element.closest("[data-message]")!.getAttribute("data-message"));
    await bob.goto(origin + "/#/tasks");
    const source = bob.getByRole("region", { name: "我的任务", exact: true }).getByRole("link", { name: "Support" });
    await expect(source).toHaveAttribute("href", "#/chat/c/" + space.id + "/m/" + message);
    await source.click();
    await expect(invitation).toBeVisible();

    // Declining returns the open task to its original owner on the shared board (CAL-012).
    const second = await call<{ id: string }>(page, "todos.item.create", { list, title: "Review the release notes", proposed: true });
    await call(page, "todos.item.assign", { item: second.id, to: "bob" });
    const visibleToGrace = async () => (await call<{ items: { id: string; owner: { id: string } }[] }>(grace, "chat.todos.board", { conversation: space.id }))
      .items.find(item => item.id === second.id);
    expect(await visibleToGrace()).toBeUndefined();
    await bob.locator(".ch-conversation-head").getByRole("button", { name: "任务", exact: true }).click();
    await bob.getByRole("button", { name: "忽略", exact: true }).click();
    await expect.poll(async () => (await visibleToGrace())?.owner.id).toBe("ada");
    await test.info().attach("task-declined-zh", { body: await bob.screenshot({ animations: "disabled" }), contentType: "image/png" });
  } finally {
    await grace.close();
    await bob.close();
  }
});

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
      // Model the truncated preview of a large space. Bob is still in the full member list.
      await grace.route(api("chat.conversation.get"), async route => {
        const response = await route.fetch();
        const view: ConversationView = await response.json();
        await route.fulfill({ response, json: { ...view, people: view.people.filter(person => person.id !== "bob") } });
      });
      await grace.goto(href);
      const composer = grace.getByRole("textbox", { name: "Message", exact: true });
      await composer.fill("Unsent notes");
      await grace.getByRole("region", { name: "Sales" }).getByRole("button", { name: "Tasks", exact: true }).click();
      const gracePanel = grace.getByRole("complementary", { name: "Tasks" });
      await expect(gracePanel).toBeVisible();
      await gracePanel.getByRole("button", { name: "Add a space task" }).click();
      await gracePanel.getByLabel("Add a space task").fill("Prepare renewal deck");
      await gracePanel.getByRole("button", { name: "Add", exact: true }).click();
      await expect(gracePanel.getByText("Prepare renewal deck")).toBeVisible();

      // Bob opens Tasks too and sees Grace's task, with a disabled complete ring because Grace owns it.
      await bob.goto(href);
      await bob.getByRole("region", { name: "Sales" }).getByRole("button", { name: "Tasks", exact: true }).click();
      const bobPanel = bob.getByRole("complementary", { name: "Tasks" });
      await expect(bobPanel.getByText("Prepare renewal deck")).toBeVisible();
      await expect(bobPanel.getByRole("button", { name: "Mark Prepare renewal deck done" })).toBeDisabled();

      // Hand-off stays in Sales after acceptance. Only the owner can delete. Posting a card leaves the draft alone.
      const board = (conversation: string) => call<{ items: { title: string }[]; pending: { title: string }[] }>(page, "chat.todos.board", { conversation });
      await gracePanel.getByRole("button", { name: "Add a space task" }).click();
      await gracePanel.getByLabel("Add a space task").fill("Private until accepted");
      await gracePanel.getByLabel("Assign to a member").selectOption("bob");
      await grace.route(api("todos.item.assign"), route => route.abort(), { times: 1 });
      await gracePanel.getByRole("button", { name: "Add", exact: true }).click();
      await expect(gracePanel.getByRole("alert")).toBeVisible();
      const failed = await board(space.id);
      expect([...failed.items, ...failed.pending].map(item => item.title)).not.toContain("Private until accepted");
      await gracePanel.getByRole("button", { name: "Dismiss", exact: true }).click();
      await expect(gracePanel.getByText("Private until accepted")).toHaveCount(0);
      await gracePanel.getByRole("button", { name: "Add a space task" }).click();
      await gracePanel.getByLabel("Add a space task").fill("Check contract terms");
      await gracePanel.getByLabel("Details").fill("Review delivery dates");
      await gracePanel.getByLabel("Due date").fill(friday);
      await gracePanel.getByLabel("Assign to a member").selectOption("bob");
      await expect(gracePanel.getByText(/Private while pending/)).toBeVisible();
      await test.info().attach(`task-assign-${viewport.width}`, { body: await grace.screenshot({ animations: "disabled" }), contentType: "image/png" });
      const assigning = grace.waitForRequest(api("todos.item.assign"));
      const release = Promise.withResolvers<void>();
      await grace.route(api("todos.item.assign"), async route => {
        await release.promise;
        await route.continue();
      }, { times: 1 });
      try {
        await gracePanel.getByRole("button", { name: "Add", exact: true }).click();
        await assigning;
        const during = await board(space.id);
        expect([...during.items, ...during.pending].map(item => item.title)).not.toContain("Check contract terms");
      } finally {
        release.resolve();
      }
      await expect(gracePanel.getByText(/Waiting for Bob/)).toBeVisible();
      const before = await board(space.id);
      expect([...before.items, ...before.pending].map(item => item.title)).not.toContain("Check contract terms");
      await bobPanel.getByRole("button", { name: "Confirm", exact: true }).click();
      const row = gracePanel.locator(".ch-task-row").filter({ hasText: "Check contract terms" });
      await expect(row.getByRole("button", { name: "Bob Kahn" })).toBeVisible();
      await expect(row.getByRole("button", { name: "Delete task" })).toHaveCount(0);
      expect((await board(space.id)).items.map(item => item.title)).toContain("Check contract terms");
      const other = await call<ConversationView>(page, "chat.conversation.create", { kind: "space", name: "Support", people: ["grace", "bob"] });
      expect((await board(other.id)).items).toHaveLength(0);
      await row.hover();
      await test.info().attach(`shared-tasks-${viewport.width}`, { body: await grace.screenshot({ animations: "disabled" }), contentType: "image/png" });
      await row.getByRole("button", { name: "Send task card and mention the assignee" }).click();
      const posted = grace.getByRole("region", { name: "Task: Check contract terms" });
      await expect(posted).toBeVisible();
      await expect(posted.locator('.ch-mention[data-user="bob"]')).toContainText("@Bob Kahn");
      await expect(posted.locator("time")).toHaveAttribute("dateTime", friday);
      await expect(composer).toHaveValue("Unsent notes");
      const taskId = await posted.getAttribute("data-todo");
      await expect(posted.getByRole("link", { name: "Open task" })).toHaveAttribute("href", origin + "/#/tasks/item/" + taskId);
      await page.goto(href);
      const sharedCard = page.getByRole("region", { name: "Task: Check contract terms" });
      await expect(sharedCard.getByRole("button", { name: "Add to My Tasks" })).toBeVisible();
      await test.info().attach(`shared-task-card-${viewport.width}`, { body: await page.screenshot({ animations: "disabled" }), contentType: "image/png" });
      await sharedCard.getByRole("button", { name: "Add to My Tasks" }).click();
      await expect(sharedCard.getByRole("status")).toHaveText("In My Tasks");
      await page.reload();
      await expect(sharedCard.getByRole("status")).toHaveText("In My Tasks");
      const cardMessage = await sharedCard.evaluate(element => element.closest("[data-message]")!.getAttribute("data-message"));
      await sharedCard.getByRole("button", { name: "Remove from My Tasks" }).click();
      await expect(sharedCard.getByRole("button", { name: "Add to My Tasks" })).toBeEnabled();
      await sharedCard.getByRole("button", { name: "Add to My Tasks" }).click();
      await expect(sharedCard.getByRole("status")).toHaveText("In My Tasks");
      await page.goto(origin + "/#/tasks");
      const followed = page.getByRole("region", { name: "My Tasks", exact: true }).locator(".cal-todo-row").filter({ hasText: "Check contract terms" });
      await expect(followed).toHaveAttribute("data-task-id", taskId!);
      await expect(followed.getByRole("button", { name: "Mark completed: Check contract terms" })).toBeDisabled();
      const back = followed.getByRole("link", { name: "Sales", exact: true });
      await expect(back).toHaveText("Sales");
      await expect(back).toHaveAttribute("href", "#/chat/c/" + space.id + "/m/" + cardMessage);
      await test.info().attach(`tasks-followed-${viewport.width}`, { body: await page.screenshot({ animations: "disabled" }), contentType: "image/png" });
      await back.locator("svg").click();
      await expect(sharedCard).toBeVisible();
      if (viewport.width > 600) {
        const week = origin + "/#/calendar/week/" + friday;
        const due = page.getByRole("button", { name: /^Due: Check contract terms,/ });
        await page.goto(week);
        await page.locator(".cal-view-btn").click();
        const toggle = page.getByRole("menuitemcheckbox", { name: "Tasks I follow" });
        await expect(toggle).toHaveAttribute("aria-checked", "false");
        await test.info().attach("calendar-before", { body: await page.screenshot({ animations: "disabled" }), contentType: "image/png" });
        await expect(due).toHaveCount(0);
        await toggle.click();
        await expect(due).toBeVisible();
        await page.reload();
        await expect(due).toBeVisible();
        await test.info().attach("calendar-after", { body: await page.screenshot({ animations: "disabled" }), contentType: "image/png" });
        await page.locator(".cal-view-btn").click();
        await toggle.click();
        await expect(due).toHaveCount(0);
      }
      await page.goto(origin + "/#/tasks");
      await followed.hover();
      await followed.getByRole("button", { name: "Task options", exact: true }).click();
      await followed.getByRole("menuitem", { name: "Remove from My Tasks" }).click();
      await expect(followed).toHaveCount(0);
      await expect(page.getByRole("region", { name: "Sales", exact: true }).locator('[data-task-id="' + taskId + '"]')).toBeVisible();
      if (viewport.width < 600) await grace.locator(".ch-conversation-head").getByRole("button", { name: "Tasks", exact: true }).click();
      // Completing the original item in the standalone Tasks app updates the other member's space board.
      await bobPanel.getByRole("link", { name: "Open in Tasks" }).click();
      await expect(bob).toHaveURL(origin + "/#/tasks");
      if (viewport.width > 600) {
        await bob.goto(origin + "/#/calendar/week/" + friday);
        await expect(bob.getByRole("button", { name: /^Due: Check contract terms,/ })).toBeVisible();
        await bob.goto(origin + "/#/tasks");
      }
      const mine = bob.getByRole("region", { name: "My Tasks", exact: true });
      await expect(mine.getByText("Check contract terms")).toBeVisible();
      await expect(mine.getByText("Prepare renewal deck")).toHaveCount(0);
      const personal = mine.locator(".cal-todo-row").filter({ hasText: "Check contract terms" });
      const shared = bob.getByRole("region", { name: "Sales", exact: true }).locator(".cal-todo-row").filter({ hasText: "Check contract terms" });
      await expect(personal).toHaveAttribute("data-task-id", (await shared.getAttribute("data-task-id"))!);
      await expect(personal).toHaveAttribute("draggable", "false");
      await expect(personal.getByRole("link", { name: "Sales" })).toHaveAttribute("href", "#/chat/c/" + space.id);
      await personal.getByRole("button", { name: "Mark completed: Check contract terms" }).click();
      await expect(row).toHaveCount(0);
      await expect(posted).toContainText("Done");
      const options = mine.getByRole("button", { name: "List options" });
      await options.click();
      await expect(mine.getByRole("menuitem", { name: "Delete all completed tasks" })).toBeDisabled();
      await options.click();
      await mine.getByRole("button", { name: /Completed \(1\)/ }).click();
      await personal.getByRole("button", { name: "Mark uncompleted: Check contract terms" }).click();
      await expect(row).toBeVisible();
      await personal.getByRole("link", { name: "Sales" }).click();
      await bob.locator(".ch-conversation-head").getByRole("button", { name: "Tasks", exact: true }).click();
      await bobPanel.locator(".ch-task-row").filter({ hasText: "Check contract terms" }).getByRole("button", { name: "Delete task" }).click();
      await bob.getByRole("dialog").getByRole("button", { name: "Delete task" }).click();
      await expect(row).toHaveCount(0);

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

      if (viewport.width === 1440) {
        await bob.goto(href + "?pane=home");
        // Let the desktop Home preview close Tasks before the narrow view can toggle it again.
        await expect(bob.getByRole("region", { name: "Home", exact: true })).toBeVisible();
        await expect(bobPanel).toBeHidden();
        await bob.setViewportSize({ width: 800, height: 800 });
        const tasks = bob.locator(".ch-conversation-head").getByRole("button", { name: "Tasks", exact: true });
        await tasks.click();
        await pending.getByRole("link", { name: "Source message" }).click();
        await expect(bobPanel).toBeHidden();
        await expect(bob.locator(`[id="message-${commitment.id}"].highlighted`)).toBeInViewport();
        await bob.setViewportSize(viewport);
        await expect(bob.getByRole("region", { name: "Home", exact: true })).toBeVisible();
        await bob.goto(href);
        await tasks.click();
      }

      // Bob confirms -> live on both Bob's and Grace's space task boards.
      await pending.getByRole("button", { name: "Confirm" }).click();
      await expect(pending).toHaveCount(0);
      await expect(bobPanel.getByText(/send the quote/i)).toBeVisible();
      await expect(gracePanel.getByText(/send the quote/i)).toBeVisible({ timeout: 15_000 });
      await expect(gracePanel.getByRole("button", { name: /Mark .*send the quote.* done/i })).toBeDisabled();
      if (viewport.width === 1440) {
        await grace.goto(href + "?pane=home");
        await expect(grace.getByRole("region", { name: "Home", exact: true })).toBeVisible();
        await expect(gracePanel).toBeHidden();
        await grace.setViewportSize({ width: 800, height: 800 });
        await grace.locator(".ch-conversation-head").getByRole("button", { name: "Tasks", exact: true }).click();
        await gracePanel.getByRole("link", { name: "Thread", exact: true }).click();
        await expect(gracePanel).toBeHidden();
        await expect(grace.locator(`[id="message-${commitment.id}"].highlighted`)).toBeInViewport();
        await grace.setViewportSize(viewport);
        await expect(grace.getByRole("region", { name: "Home", exact: true })).toBeVisible();
      }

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
      await test.info().attach(`tasks-${viewport.width}`, { body: await bob.screenshot({ animations: "disabled" }), contentType: "image/png" });

      // The Calendar route shows the same shared space list with the completed item (AGH-231, HAT-86).
      await bob.goto(origin + "/#/calendar/tasks");
      await expect(bob.getByRole("heading", { name: "Sales", exact: true })).toBeVisible({ timeout: 15_000 });
      const salesCard = bob.locator("section.cal-card", { has: bob.getByRole("heading", { name: "Sales", exact: true }) });
      await expect(salesCard.getByRole("link", { name: "Sales" })).toHaveAttribute("href", "#/chat/c/" + space.id);
      await expect(salesCard.getByText("Prepare renewal deck")).toBeVisible();
      await expect(salesCard.getByRole("button", { name: /Completed \(1\)/ })).toBeVisible();
    } finally {
      await bob.close();
      await grace.close();
    }
  });
}
