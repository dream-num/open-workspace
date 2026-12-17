import { expect, test } from "@playwright/test";
import { api, call, closeAccounts, make, prepareAccounts, remove, sessionUserId, visit } from "./support/accounts";

test("Chat apps, Mentions and Drive activity share one alert and open its document in another tab", async ({ browser }) => {
  test.setTimeout(120_000);
  const pages = await prepareAccounts(browser, "Ada Lovelace", "Grace Hopper");
  const [, ada, grace] = pages;
  const id = await make(ada, "doc", "Feed notes " + Date.now());
  const person = await sessionUserId(grace);
  try {
    await call(ada, "drive.access.grant", { id, subject: { kind: "user", id: person }, role: "commenter", notify: true });
    await call(ada, "office.mention.create", { id, person });
    const source = { sources: [{ app: "office", category: "mention" }] };
    const entries = async () => (await call<{ notifications: { id: string; link?: string; readAt?: number }[] }>(grace,
      "notifications.notification.list", source)).notifications.filter(row => row.link?.startsWith(`/#/file/${id}?mentionId=`));
    await expect.poll(entries, { timeout: 30_000 }).toHaveLength(1);
    const [entry] = await entries();
    await visit(grace, "#/chat/mentions");
    const card = grace.locator(`[data-notice="${entry.id}"]`);
    await expect(card).toBeVisible({ timeout: 15_000 });
    const nav = grace.getByRole("navigation", { name: "Chat" });
    for (const app of ["drive", "tasks", "calendar", "approvals", "forms", "flows"]) {
      await expect(nav.locator(`a[href="#/chat/apps/${app}"]`)).toBeVisible();
    }
    await nav.getByRole("button", { name: "Collapse Apps list" }).click();
    await expect(nav.locator('a[href="#/chat/apps/drive"]')).toHaveCount(0);
    await nav.getByRole("button", { name: "Expand Apps list" }).click();
    expect((await entries())[0].readAt).toBeUndefined();
    await nav.locator('a[href="#/chat/apps/drive"]').click();
    await expect(card).toBeVisible();
    await expect.poll(async () => (await entries())[0].readAt).toBeDefined();
    await expect(card).toHaveAttribute("data-unread", "false");
    await expect(card.getByRole("link", { name: /Feed notes/ })).toBeVisible();
    const popup = grace.waitForEvent("popup");
    await card.locator("a.nt-stream-link").click();
    const doc = await popup;
    await expect(doc).toHaveURL(url => url.hash === entry.link!.slice(1));
    await expect(grace).toHaveURL(/#\/chat\/apps\/drive/);
    await expect(doc.getByRole("textbox", { name: "File name" })).toBeVisible({ timeout: 45_000 });
    await doc.close();
    await visit(grace, "#/activity");
    await expect(card).toBeVisible();
    await card.getByRole("button", { name: "Mark as unread" }).click();
    await expect.poll(async () => (await entries())[0].readAt).toBeUndefined();
    await visit(grace, "#/chat/mentions");
    await expect(card).toHaveAttribute("data-unread", "true", { timeout: 15_000 });
  } finally {
    await remove(ada, id);
    await closeAccounts(pages);
  }
});

test("App cards respond to an invitation, complete an editable task and reply to a comment", async ({ browser }) => {
  test.setTimeout(120_000);
  const pages = await prepareAccounts(browser, "Ada Lovelace", "Grace Hopper");
  const [, ada, grace] = pages;
  grace.setDefaultTimeout(15_000);
  const person = await sessionUserId(grace);
  const name = "Review " + Date.now();
  const id = await make(ada, "sheet", name);
  const task = await call<{ id: string }>(ada, "todos.item.create", { title: name, related: [person] });
  const event = await call<{ id: string }>(ada, "calendar.event.create", {
    title: name, time: { kind: "allDay", start: "2030-10-10", end: "2030-10-11" }, attendees: [person],
  });
  try {
    await call(ada, "todos.item.update", { item: task.id, membersCanEdit: true });
    await call(ada, "drive.access.grant", { id, subject: { kind: "user", id: person }, role: "commenter" });
    const { threadId } = await call<{ threadId: string }>(ada, "office.comment.add", {
      id, cell: "A1", text: name, mentions: [{ person }],
    });
    await visit(grace, "#/chat/apps/calendar");
    const card = grace.locator("[data-notice]").filter({ hasText: name }).first();
    const accept = card.getByRole("button", { name: "Yes", exact: true });
    await expect(accept).toBeVisible({ timeout: 12_000 });
    await accept.click();
    await expect(accept).toHaveAttribute("aria-pressed", "true");
    await grace.locator('a[href="#/chat/apps/tasks"]').click();
    await card.getByRole("button", { name: "Mark complete" }).click();
    await expect(card.getByText("Completed", { exact: true })).toBeVisible();
    await grace.locator('a[href="#/chat/apps/drive"]').click();
    await card.getByRole("button", { name: "Reply" }).click();
    await card.getByRole("textbox", { name: "Reply" }).fill("Confirmed");
    await card.getByRole("button", { name: "Reply" }).click();
    await expect(card.getByText("Reply sent")).toBeVisible();
    await card.getByRole("button", { name: "Resolve" }).click();
    await expect(card.getByText("Resolved", { exact: true })).toBeVisible();
    const result = await call<{ threads: { resolved: boolean; comments: { text: string }[] }[] }>(ada, "office.comment.list", { id, threadId });
    expect(result.threads[0].resolved).toBe(true);
    expect(result.threads[0].comments.at(-1)?.text).toBe("Confirmed");
  } finally {
    await call(ada, "calendar.event.delete", { event: event.id });
    await call(ada, "todos.item.delete", { item: task.id });
    await remove(ada, id);
    await closeAccounts(pages);
  }
});

test("Switching services off removes their contributions without disabling the remaining apps", async ({ browser }) => {
  const pages = await prepareAccounts(browser, "Ada Lovelace");
  const [owner, ada] = pages;
  const key = "workspace.servicesOff";
  const settings = async () => (await call<{ key: string; own?: { version: number; value: string[] } }[]>(owner,
    "admin.setting.list", { scope: "organization" })).find(row => row.key === key)?.own;
  const before = await settings();
  try {
    await call(owner, "admin.setting.change", { key, expectedVersion: before?.version ?? 0, value: ["forms", "todos"] });
    await visit(ada, "#/chat/mentions");
    await expect(ada.locator('a[href="#/chat/apps/drive"]')).toBeVisible();
    await expect(ada.locator('a[href="#/chat/apps/forms"], a[href="#/chat/apps/tasks"]')).toHaveCount(0);
    await call(owner, "admin.setting.change", { key, expectedVersion: (await settings())?.version, value: ["notifications"] });
    await visit(ada, "#/chat/mentions");
    await expect(ada.getByRole("navigation", { name: "Chat" })).toBeVisible();
    await expect(ada.locator('a[href^="#/chat/apps/"]')).toHaveCount(0);
    await expect(ada.getByRole("heading", { name: "Mentions", exact: true })).toBeVisible();
  } finally {
    await call(owner, "admin.setting.change", { key, expectedVersion: (await settings())?.version, value: before?.value });
    await closeAccounts(pages);
  }
});

test("Calendar suggests only guests and saves a picked mention from the keyboard", async ({ browser }) => {
  test.setTimeout(90_000);
  const pages = await prepareAccounts(browser, "Ada Lovelace", "Grace Hopper");
  const [, ada, grace] = pages;
  const person = await sessionUserId(grace);
  const title = "Review agenda " + Date.now();
  const event = await call<{ id: string }>(ada, "calendar.event.create", {
    title, time: { kind: "zoned", start: "2030-04-01T10:00", end: "2030-04-01T11:00", timeZone: "UTC" }, attendees: [person],
  });
  try {
    await visit(ada, "#/calendar/week/2030-04-01");
    await ada.getByRole("button", { name: new RegExp(`^${title}, `) }).click({ timeout: 15_000 });
    await ada.getByRole("button", { name: "Edit event" }).click({ timeout: 10_000 });
    const editor = ada.getByRole("textbox", { name: "Add description" });
    await editor.click({ timeout: 10_000 });
    await editor.pressSequentially("Ask @Gr");
    const guests = ada.getByRole("listbox", { name: "Guests" });
    await expect(guests.getByRole("option")).toHaveCount(1);
    await expect(guests).toContainText("Grace Hopper");
    await editor.press("Enter");
    await expect(editor.locator("[data-person]")).toHaveAttribute("data-person", person);
    await ada.getByRole("button", { name: "Save", exact: true }).click({ timeout: 10_000 });
    const listed = () => call<{ notifications: { link?: string }[] }>(grace, "notifications.notification.list", {
      sources: [{ app: "calendar", category: "mention" }],
    });
    await expect.poll(async () => (await listed()).notifications.some(row => row.link === `/#/calendar?event=${event.id}&anchor=1`), { timeout: 25_000 }).toBe(true);
    await visit(grace, `#/calendar?event=${event.id}&anchor=1`);
    await expect(grace.getByRole("dialog", { name: title })).toContainText("@Grace Hopper", { timeout: 15_000 });
  } finally {
    await call(ada, "calendar.event.delete", { event: event.id });
    await closeAccounts(pages);
  }
});

test("An app feed explains a loading error and retries in the reader's language", async ({ browser }) => {
  // Three people sign in and the page opens once for each language.
  test.setTimeout(90_000);
  const pages = await prepareAccounts(browser, "Grace Hopper");
  const [, grace] = pages;
  const version = async () => (await call<{ preferences: { uiLocale: { version: number } } }>(grace,
    "localization.preferences.get")).preferences.uiLocale.version;
  const endpoint = api("capabilities/notifications.notification.list");
  // The feed also reads again by itself when a live event arrives. Refusing until the click keeps the alert in place
  // for it, so that the feed does not recover before the button is used.
  const clicked = () => grace.evaluate(() => "clicked" in document.documentElement.dataset).catch(() => false);
  try {
    await grace.route(endpoint, async route => route.request().postDataJSON()?.sources && !await clicked()
      ? route.fulfill({ status: 503, json: { code: "unavailable" } }) : route.continue());
    for (const [locale, error, retry] of [["en-US", "Couldn’t load notifications.", "Retry"], ["zh-CN", "无法加载通知。", "重试"]]) {
      await call(grace, "localization.preferences.update", { changes: { uiLocale: { value: locale, expectedVersion: await version() } } });
      await visit(grace, "#/chat/apps/drive");
      const alert = grace.getByRole("alert").filter({ hasText: error });
      await expect(alert).toBeVisible({ timeout: 15_000 });
      await grace.evaluate(() => document.addEventListener("click", () => {
        document.documentElement.dataset.clicked = "";
      }, { capture: true, once: true }));
      const response = grace.waitForResponse(r => r.url() === endpoint && r.ok() && r.request().postDataJSON()?.sources);
      await alert.getByRole("button", { name: retry }).click();
      await response;
      await expect(alert).toHaveCount(0);
    }
  } finally {
    await grace.unrouteAll({ behavior: "ignoreErrors" });
    await call(grace, "localization.preferences.reset", { expectedVersions: { uiLocale: await version() } });
    await closeAccounts(pages);
  }
});

test("Chat app filters follow the Chinese catalog and the active interface pack", async ({ browser }) => {
  const pages = await prepareAccounts(browser, "Grace Hopper");
  const [, grace] = pages;
  const version = async () => (await call<{ preferences: { uiLocale: { version: number } } }>(grace,
    "localization.preferences.get")).preferences.uiLocale.version;
  try {
    await call(grace, "localization.preferences.update", { changes: { uiLocale: { value: "zh-CN", expectedVersion: await version() } } });
    for (const pack of ["google", "slack"]) {
      await visit(grace, `?pack=${pack}#/chat/mentions`);
      await expect(grace.locator("html")).toHaveAttribute("lang", "zh-CN");
      await expect(grace.getByRole("heading", { name: "提及", exact: true })).toBeVisible();
      const nav = grace.getByRole("navigation", { name: "Chat" });
      await nav.getByRole("button", { name: "收起应用列表", exact: true }).click();
      await nav.getByRole("button", { name: "展开应用列表", exact: true }).click();
      await expect(nav.getByRole("button", { name: "收起应用列表", exact: true })).toHaveAttribute("aria-expanded", "true");
      const mentions = grace.getByRole("region", { name: "提及", exact: true });
      await expect(mentions.getByLabel("所有应用", { exact: true })).toBeVisible();
      await expect(mentions.getByRole("button", { name: "未读", exact: true })).toBeVisible();
    }
  } finally {
    await call(grace, "localization.preferences.reset", { expectedVersions: { uiLocale: await version() } });
    await closeAccounts(pages);
  }
});
