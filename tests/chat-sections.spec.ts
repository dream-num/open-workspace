import { expect, test, type Locator, type Page } from "@playwright/test";
import { api, call, closeAccounts, prepareAccounts, visit } from "./support/accounts";

/*
 * Personal custom Chat sidebar sections (Google Chat / Slack model):
 *   - Empty "Apps come later" placeholder is hidden
 *   - Create, rename, reorder, collapse/expand, and delete personal custom sections
 *   - Mix direct messages and spaces inside one custom section via menu and drag-and-drop
 *   - Collapsed custom sections show unread badge counts and persist across reloads
 *   - Sections are strictly personal (other members do not see them)
 */

interface Conversation { id: string; name: string }

const idOf = async (page: Page): Promise<string> => (await (await page.request.get(api("session"))).json()).principal.user.id;
const chatNav = (page: Page) => page.getByRole("navigation", { name: "Chat" });

// An ended ephemeral conversation can have the same participant and display name.
const directRow = (home: Locator, dm: Conversation) =>
  home.getByRole("link", { name: /Grace Hopper/ }).and(home.locator(`a[href="#/chat/c/${dm.id}?pane=home"]`));

let accounts: Page[];
let ids: Record<"hedy" | "ada" | "grace", string>;

test.beforeAll(async ({ browser }) => {
  accounts = await prepareAccounts(browser, "Ada Lovelace", "Grace Hopper");
  const [hedy, ada, grace] = accounts;
  ids = { hedy: await idOf(hedy), ada: await idOf(ada), grace: await idOf(grace) };
});

test.afterAll(async () => {
  await closeAccounts(accounts ?? []);
});

test("personal custom sidebar sections mix DMs and spaces, persist across reloads, stay private, and omit empty Apps placeholder", async () => {
  const [, ada, grace] = accounts;
  const tag = Date.now().toString(36);
  const spaceName = `Launch ${tag}`;
  const secOne = `Projects ${tag}`;
  const secTwo = `Clients ${tag}`;
  const secTwoRenamed = `VIP ${tag}`;

  const dm = await call(ada, "chat.conversation.create", { kind: "direct", people: [ids.grace] }) as Conversation;
  const space = await call(ada, "chat.conversation.create", { kind: "space", name: spaceName, people: [ids.grace] }) as Conversation;
  // Clear any leftover sections from an interrupted prior run so ordering assertions are deterministic.
  for (const existing of (await call(ada, "chat.section.list", {})) as { id: string }[]) {
    await call(ada, "chat.section.delete", { section: existing.id });
  }

  await visit(ada, "#/chat");
  const nav = chatNav(ada);
  await expect(nav).toBeVisible();
  await expect(nav.getByText("Apps come later")).toHaveCount(0);

  // Create two custom sections from the sidebar.
  await nav.getByRole("button", { name: "Create new section" }).click();
  await ada.getByLabel("Section name").fill(secOne);
  await ada.getByRole("button", { name: "Create", exact: true }).click();
  const projectSection = nav.getByRole("region", { name: secOne });
  await expect(projectSection).toBeVisible();

  await nav.getByRole("button", { name: "Create new section" }).click();
  await ada.getByLabel("Section name").fill(secTwo);
  await ada.getByRole("button", { name: "Create", exact: true }).click();
  await expect(nav.getByRole("region", { name: secTwo })).toBeVisible();

  const dmHref = `#/chat/c/${dm.id}`;
  const spaceHref = `#/chat/c/${space.id}`;

  // Move both the Space AND the DM with Grace into `secOne` (mixed placement).
  const spaceRow = nav.locator(".ch-nav-row").filter({ has: ada.locator(`a[href="${spaceHref}"]`) }).first();
  await spaceRow.hover();
  await spaceRow.getByRole("button", { name: `Move ${spaceName}` }).click();
  await ada.locator(".popover-items").getByRole("button", { name: secOne, exact: true }).click();
  await expect(projectSection.locator(`a[href="${spaceHref}"]`)).toBeVisible();
  await expect(nav.getByRole("region", { name: "Spaces" }).locator(`a[href="${spaceHref}"]`)).toHaveCount(0);

  const dmRow = nav.locator(".ch-nav-row").filter({ has: ada.locator(`a[href="${dmHref}"]`) }).first();
  await dmRow.hover();
  await dmRow.getByRole("button", { name: "Move Grace Hopper" }).click();
  await ada.locator(".popover-items").getByRole("button", { name: secOne, exact: true }).click();
  await expect(projectSection.locator(`a[href="${dmHref}"]`)).toBeVisible();
  await expect(nav.getByRole("region", { name: "Direct messages" }).locator(`a[href="${dmHref}"]`)).toHaveCount(0);

  // Grace sends a message in the space, Ada collapses `secOne`, and sees the unread count on the collapsed section header.
  await call(grace, "chat.message.send", { conversation: space.id, text: `Status update ${tag}` });
  await expect(projectSection.locator(`a[href="${spaceHref}"] .ch-badge`)).toBeVisible({ timeout: 10_000 });
  await projectSection.locator(".ch-section-toggle").click();
  await expect(projectSection.locator(`a[href="${spaceHref}"]`)).toHaveCount(0);
  await expect(projectSection.locator(".ch-section-head .ch-badge")).toBeVisible();

  // Rename `secTwo` and move it above `secOne`.
  const clientSection = nav.getByRole("region", { name: secTwo });
  await clientSection.locator(".ch-section-head").hover();
  await clientSection.getByRole("button", { name: `Section options for ${secTwo}` }).click();
  await ada.getByRole("button", { name: "Rename section" }).click();
  await ada.getByLabel("Section name").fill(secTwoRenamed);
  await ada.getByRole("button", { name: "Save", exact: true }).click();
  const vipSection = nav.getByRole("region", { name: secTwoRenamed });
  await expect(vipSection).toBeVisible();

  await vipSection.locator(".ch-section-head").hover();
  await vipSection.getByRole("button", { name: `Section options for ${secTwoRenamed}` }).click();
  await ada.getByRole("button", { name: "Move section up" }).click();

  // Reload Ada's page and verify order, rename, collapse state, and mixed assignments all persisted on the server.
  await ada.reload();
  const customHeaders = nav.locator(".ch-section-custom .ch-section-title");
  await expect(customHeaders).toHaveText([secTwoRenamed, secOne]);
  await expect(nav.getByRole("region", { name: secOne }).locator(".ch-section-toggle")).toHaveAttribute("aria-expanded", "false");

  // Re-expand `secOne` and drag the Space into `secTwoRenamed` (desktop drag-and-drop).
  const secOneReloaded = nav.getByRole("region", { name: secOne });
  await secOneReloaded.locator(".ch-section-toggle").click();
  await expect(secOneReloaded.locator(`a[href="${spaceHref}"]`)).toBeVisible();
  const draggableSpaceRow = secOneReloaded.locator(".ch-nav-row").filter({ has: ada.locator(`a[href="${spaceHref}"]`) }).first();
  const vipAfterReload = nav.getByRole("region", { name: secTwoRenamed });
  await draggableSpaceRow.dragTo(vipAfterReload);
  await expect(vipAfterReload.locator(`a[href="${spaceHref}"]`)).toBeVisible();
  await expect(secOneReloaded.locator(`a[href="${spaceHref}"]`)).toHaveCount(0);

  // Grace does not see Ada's personal sections.
  await visit(grace, "#/chat");
  await expect(chatNav(grace).getByRole("region", { name: secOne })).toHaveCount(0);
  await expect(chatNav(grace).getByRole("region", { name: secTwoRenamed })).toHaveCount(0);

  // Deleting `secOne` and `secTwoRenamed` returns both Grace's DM and the Space to their default sections without deleting them.
  await secOneReloaded.locator(".ch-section-head").hover();
  await secOneReloaded.getByRole("button", { name: `Section options for ${secOne}` }).click();
  await ada.getByRole("button", { name: "Delete section" }).click();
  await expect(nav.getByRole("region", { name: secOne })).toHaveCount(0);
  await expect(nav.getByRole("region", { name: "Direct messages" }).locator(`a[href="${dmHref}"]`)).toBeVisible();

  await vipAfterReload.locator(".ch-section-head").hover();
  await vipAfterReload.getByRole("button", { name: `Section options for ${secTwoRenamed}` }).click();
  await ada.getByRole("button", { name: "Delete section" }).click();
  await expect(nav.getByRole("region", { name: secTwoRenamed })).toHaveCount(0);
  await expect(nav.getByRole("region", { name: "Spaces" }).locator(`a[href="${spaceHref}"]`)).toBeVisible();

  // Verify DM id is still valid.
  expect(dm.id).toBeTruthy();
});

test("a compact drawer keeps shortcuts, hidden unread counts and the open conversation reachable", async ({}, info) => {
  test.setTimeout(90_000);
  const [hedy, ada] = accounts;
  const groups: string[] = [];
  const get = api("capabilities/chat.conversation.get");
  let gate = Promise.withResolvers<void>();
  try {
    for (let i = 0; i < 8; i++) {
      const group = await call<Conversation>(ada, "chat.conversation.create", { kind: "group", people: [ids.grace, ids.hedy] });
      groups.push(group.id);
      await call(ada, "chat.message.send", { conversation: group.id, text: "Update " + i });
    }
    await hedy.setViewportSize({ width: 1280, height: 600 });
    for (const pack of ["google", "slack"]) {
      await visit(hedy, "?pack=" + pack + "#/chat");
      const direct = chatNav(hedy).locator('[data-section="direct"]');
      const rows = direct.locator(".ch-nav-item");
      const oldest = '.ch-row[href="#/chat/c/' + groups[0] + '?pane=home"]';
      await expect(hedy.locator(oldest)).toBeVisible();
      await expect(rows).toHaveCount(5);
      const more = direct.getByRole("button", { name: /Show more/ });
      await expect(more.locator(".ch-badge").last()).toBeVisible();
      await more.click();
      await expect(direct.locator('[href="#/chat/c/' + groups[0] + '"]')).toBeVisible();
      for (const shortcut of ["Home", "Mentions", "Starred"]) {
        await expect(chatNav(hedy).getByRole("link", { name: shortcut, exact: true })).toHaveCSS("height", "40px");
      }
      await direct.getByRole("button", { name: "Show less" }).click();
      await expect(chatNav(hedy).getByRole("link", { name: "Home", exact: true })).toBeInViewport({ ratio: 1 });
      await expect(rows).toHaveCount(5);
      gate = Promise.withResolvers<void>();
      await hedy.route(get, async route => { await gate.promise; await route.continue(); });
      await hedy.locator(oldest).click();
      const timeline = hedy.getByRole("log", { name: "Messages" });
      const loading = timeline.getByRole("status").filter({ hasText: "Loading" });
      await expect(hedy.locator(".ch-conversation-head")).toBeVisible();
      await expect(loading).toBeVisible();
      await info.attach(pack + " conversation loading", { body: await hedy.screenshot(), contentType: "image/png" });
      const panel = await timeline.boundingBox();
      const spinner = await loading.locator("svg").boundingBox();
      expect(Math.abs(spinner!.x + spinner!.width / 2 - panel!.x - panel!.width / 2)).toBeLessThan(2);
      expect(Math.abs(spinner!.y + spinner!.height / 2 - panel!.y - panel!.height / 2)).toBeLessThan(24);
      await expect(chatNav(hedy).getByRole("link", { name: "Home", exact: true })).toHaveAttribute("aria-current", "page");
      await expect(direct.locator('[href="#/chat/c/' + groups[0] + '"]')).toBeVisible();
      gate.resolve();
      await expect(timeline.getByText("Update 0", { exact: true })).toBeVisible();
      await hedy.unroute(get);
      if (pack === "slack") {
        await call(hedy, "chat.message.send", { conversation: groups[0], text: "Acknowledged" });
        const bubble = hedy.locator(".ch-message.own .ch-receipt-line .ch-bubble").filter({ hasText: "Acknowledged" });
        await expect(bubble).toBeVisible();
        expect((await bubble.boundingBox())!.x).toBeLessThan(panel!.x + panel!.width / 2);
        await bubble.hover();
        await expect(hedy.locator(".ch-message.own .ch-actions")).toBeVisible();
      }
    }
  } finally {
    gate.resolve();
    await hedy.unroute(get);
    await hedy.goto("about:blank");
    for (const conversation of groups) {
      for (const page of accounts) await call(page, "chat.conversation.leave", { conversation });
    }
  }
});

test("CHAT-011: an empty Mentions list explains where mentions appear", async ({}, info) => {
  const [, ada] = accounts;
  const size = ada.viewportSize()!;
  const mentions = api("capabilities/chat.mention.list");
  await ada.route(mentions, route => route.fulfill({ json: [] }));
  try {
    await visit(ada, "#/chat/mentions");
    const panel = ada.getByRole("region", { name: "Mentions" });
    await expect(panel.getByRole("heading", { name: "No mentions yet" })).toBeVisible();
    await expect(panel.getByText(/When someone @mentions you/)).toBeVisible();
    await expect(panel.locator(".atmo-hairline-svg")).toBeVisible();
    await info.attach("Mentions", { body: await ada.screenshot(), contentType: "image/png" });
    await ada.setViewportSize({ width: 390, height: 844 });
    await expect(panel.getByRole("heading", { name: "No mentions yet" })).toBeInViewport();

    await ada.route(mentions, route => route.fulfill({ status: 503, json: { error: "unavailable" } }));
    await visit(ada, "#/chat/mentions");
    await expect(panel.getByRole("alert")).toBeVisible();
    await expect(panel.getByRole("heading", { name: "No mentions yet" })).toHaveCount(0);
  } finally {
    await ada.unroute(mentions);
    await ada.setViewportSize(size);
  }
});

test("CHAT-010, CHAT-020, CHAT-031: Home keeps its list while reading and replying in the right pane", async ({}, info) => {
  const [, ada, grace] = accounts;
  const size = ada.viewportSize()!;
  const name = "Design review " + Date.now();
  const space = await call<Conversation>(ada, "chat.conversation.create", { kind: "space", name, people: [ids.grace] });
  try {
    const dm = await call<Conversation>(ada, "chat.conversation.create", { kind: "direct", people: [ids.grace] });
    await call(grace, "chat.message.send", { conversation: dm.id, text: "Review the draft" });
    await call(grace, "chat.message.send", { conversation: space.id, text: "Ready to share?" });
    await visit(ada, "#/chat");
    const home = ada.getByRole("region", { name: "Home", exact: true });
    const row = home.getByRole("link", { name });
    const field = ada.getByRole("textbox", { name: "Message", exact: true });
    const panel = ada.locator(".ch-conversation");
    const toggle = home.getByRole("button", { name: "Split pane" });
    const unread = home.getByRole("switch", { name: "Unread" });
    await expect(toggle).toHaveAttribute("aria-pressed", "true");
    await expect(ada.getByRole("heading", { name: "Select a conversation" })).toBeVisible();
    await expect(ada.locator(".ch-selection .atmo-hairline-svg")).toBeVisible();
    await expect(row).toBeVisible();
    await info.attach("Home", { body: await ada.screenshot(), contentType: "image/png" });
    await row.click();
    await expect(row).toHaveAttribute("aria-current", "true");
    await expect(panel.getByRole("heading", { name })).toBeVisible();
    const list = await home.boundingBox();
    expect((await panel.boundingBox())!.x).toBeGreaterThanOrEqual(list!.x + list!.width);
    await field.fill("Ready for review");
    await field.press("Enter");
    await expect(panel.getByRole("article").filter({ hasText: "Ready for review" })).toBeVisible();
    await info.attach("Home conversation", { body: await ada.screenshot(), contentType: "image/png" });

    const root = panel.getByRole("article").filter({ hasText: "Ready to share?" });
    await root.focus();
    await root.getByRole("button", { name: "More options" }).press("Enter");
    await root.getByRole("menuitem", { name: "Reply in thread" }).press("Enter");
    const thread = panel.getByRole("complementary", { name: "Thread" });
    await expect(thread).toBeVisible();
    await expect(row).toBeVisible();
    await thread.getByRole("link", { name: "Close thread" }).click();
    await expect(thread).toHaveCount(0);
    await expect(row).toHaveAttribute("aria-current", "true");

    await unread.check();
    await home.getByRole("link", { name: /Review the draft/ }).click();
    await expect(panel.getByRole("heading", { name: "Grace Hopper" })).toBeVisible();
    await expect(unread).toBeChecked();
    await unread.uncheck();
    await field.fill("Unsent reply");
    await ada.setViewportSize({ width: 920, height: 800 });
    await expect(home).toBeHidden();
    await expect(panel.getByRole("link", { name: "Back to Home" })).toBeVisible();
    await ada.setViewportSize(size);
    await expect(directRow(home, dm)).toHaveAttribute("aria-current", "true");
    await panel.getByRole("link", { name: "Expand conversation" }).click();
    await expect(home).toHaveCount(0);
    await expect(field).toHaveText("Unsent reply");
    await field.fill("");
    await ada.goBack();
    await panel.getByRole("link", { name: "Close conversation" }).click();
    await expect(ada.getByRole("heading", { name: "Select a conversation" })).toBeVisible();
    await expect(home.locator("[aria-current]")).toHaveCount(0);

    await toggle.click();
    await ada.reload();
    await expect(toggle).toHaveAttribute("aria-pressed", "false");
    await row.click();
    await expect(panel).toBeVisible();
    await expect(home).toHaveCount(0);
    await chatNav(ada).getByRole("link", { name: "Home", exact: true }).click();
    await toggle.click();
    await expect(toggle).toHaveAttribute("aria-pressed", "true");

    await ada.setViewportSize({ width: 390, height: 844 });
    await expect(toggle).toBeHidden();
    await row.click();
    await expect(home).toBeHidden();
    await panel.getByRole("link", { name: "Back to Home" }).click();
    await expect(row).toBeVisible();
  } finally {
    await ada.setViewportSize(size);
    await call(ada, "chat.conversation.delete", { conversation: space.id });
  }
});

test("CHAT-020, CHAT-031, CHAT-070: search follows the conversation pane through filters, results and Back", async ({}, info) => {
  const [, ada] = accounts;
  const size = ada.viewportSize()!;
  const word = `panesearch${Date.now()}`;
  const name = `Review ${word}`;
  const space = await call<Conversation>(ada, "chat.conversation.create", { kind: "space", name, people: [] });
  try {
    await call(ada, "chat.message.send", { conversation: space.id, text: word });
    await visit(ada, "#/chat");
    const home = ada.getByRole("region", { name: "Home", exact: true });
    const row = home.getByRole("link", { name });
    const search = ada.getByRole("region", { name: "Search results" });
    const words = search.getByRole("textbox", { name: "Words" });
    const result = search.getByRole("link", { name: new RegExp(word) });
    const openSearch = ada.getByRole("link", { name: "Search in this conversation" });
    await row.click();
    await openSearch.click();
    await expect(row).toHaveAttribute("aria-current", "true");
    await expect(search.getByRole("combobox", { name: "In", exact: true })).toHaveValue(space.id);
    await words.fill(word);
    await words.press("Enter");
    await expect(result).toBeVisible();
    const text = search.getByRole("button", { name: "Text", exact: true });
    await text.click();
    await expect(ada).toHaveURL(/type=text/);
    // The URL changes before React replaces the previous results pane.
    await expect(text).toHaveAttribute("aria-pressed", "true");
    await expect(result).toBeVisible();
    const list = await home.boundingBox();
    const pane = await search.boundingBox();
    expect(pane!.x - list!.x - list!.width).toBe(16);
    expect(pane!.width).toBe(list!.width);
    await info.attach("Search beside Home", { body: await ada.screenshot(), contentType: "image/png" });
    await result.click();
    await expect(openSearch).toBeVisible();
    await expect(row).toHaveAttribute("aria-current", "true");
    await ada.goBack();
    await expect(words).toHaveValue(word);
    await expect(row).toBeVisible();
    await ada.setViewportSize({ width: 390, height: 844 });
    await expect(home).toBeHidden();
    await expect(result).toBeVisible();
    await ada.setViewportSize(size);
    await expect(row).toBeVisible();
    const global = ada.getByRole("searchbox", { name: "Search in chat" });
    await global.fill(word);
    await global.press("Enter");
    await expect(search.getByRole("combobox", { name: "In", exact: true })).toHaveValue("");
    await expect(result).toBeVisible();
    await expect(row).toBeVisible();
  } finally {
    await ada.setViewportSize(size);
    await call(ada, "chat.conversation.delete", { conversation: space.id });
  }
});

test("CHAT-031: Home keeps covered messages unread until the timeline is visible", async () => {
  const [, ada, grace] = accounts;
  const name = "Reading position " + Date.now();
  const space = await call<Conversation>(ada, "chat.conversation.create", { kind: "space", name, people: [ids.grace] });
  const unread = async () => (await call<{ unread: number }>(ada, "chat.conversation.get", { conversation: space.id })).unread;
  try {
    await visit(ada, "#/chat");
    await ada.bringToFront();
    const home = ada.getByRole("region", { name: "Home", exact: true });
    await home.getByRole("link", { name }).click();
    const panel = ada.locator(".ch-conversation");
    const field = panel.getByRole("textbox", { name: "Message", exact: true });
    await expect(field).toBeVisible();
    await expect(panel.getByRole("log").getByRole("status")).toHaveCount(0);
    await panel.getByRole("button", { name: "Shared files", exact: true }).click();
    const files = panel.getByRole("complementary", { name: "Shared files" });
    await expect(files).toBeVisible();
    const main = panel.locator(".ch-main");
    await expect(main).toHaveAttribute("inert", "");
    await main.locator('[role="textbox"]:visible, textarea:visible').evaluate(element => element.focus());
    expect(await main.evaluate(element => element.contains(document.activeElement))).toBe(false);
    const text = "A message behind Shared files";
    await call(grace, "chat.message.send", { conversation: space.id, text });
    await expect(main).toContainText(text);
    await expect(home.getByRole("link", { name }).locator(".ch-badge")).toHaveText("1");
    // Keep the panel open past both the normal and busy receipt delays.
    await expect(ada.waitForRequest(api("capabilities/chat.read.mark"), { timeout: 1000 })).rejects.toThrow(/Timeout/);
    expect(await unread()).toBe(1);
    await files.getByRole("button", { name: "Close", exact: true }).click();
    await expect(field).toBeVisible();
    const entry = panel.getByRole("article").filter({ hasText: text });
    await expect(entry).toBeVisible();
    await expect.poll(unread).toBe(0);

    await entry.focus();
    await entry.getByRole("button", { name: "More options" }).press("Enter");
    await entry.getByRole("menuitem", { name: "Pin to board" }).press("Enter");
    const pins = panel.getByRole("complementary", { name: "Pinned messages" });
    await pins.getByRole("link", { name: new RegExp(text) }).click();
    await expect(pins).toHaveCount(0);
    await expect(entry).toBeInViewport();
    await expect(home).toBeVisible();
  } finally {
    await call(ada, "chat.conversation.delete", { conversation: space.id });
  }
});

test("Chat Home and Mentions explain the empty views in Simplified Chinese", async () => {
  const [, ada] = accounts;
  const mentions = api("capabilities/chat.mention.list");
  const dm = await call<Conversation>(ada, "chat.conversation.create", { kind: "direct", people: [ids.grace] });
  const locale = async () => (await call<{ preferences: { uiLocale: { version: number } } }>(ada, "localization.preferences.get")).preferences.uiLocale;
  await call(ada, "localization.preferences.update", { changes: { uiLocale: { value: "zh-CN", expectedVersion: (await locale()).version } } });
  try {
    await visit(ada, "#/chat");
    const home = ada.getByRole("region", { name: "首页", exact: true });
    await expect(home.getByRole("button", { name: "分栏模式" })).toBeVisible();
    await directRow(home, dm).click();
    await expect(ada.getByRole("link", { name: "展开对话" })).toHaveAttribute("href", "#/chat/c/" + dm.id);
    await ada.getByRole("link", { name: "关闭对话" }).click();
    await expect(ada.getByRole("heading", { name: "选择对话" })).toBeVisible();
    await expect(ada.getByText("从左侧列表选择对话，即可在这里查看和回复消息。")).toBeVisible();
    await ada.route(mentions, route => route.fulfill({ json: [] }));
    await visit(ada, "#/chat/mentions");
    await expect(ada.getByRole("heading", { name: "暂无提及" })).toBeVisible();
  } finally {
    await ada.unroute(mentions);
    await call(ada, "localization.preferences.reset", { expectedVersions: { uiLocale: (await locale()).version } });
  }
});
