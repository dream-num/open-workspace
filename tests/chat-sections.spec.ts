import { expect, test, type Locator, type Page } from "@playwright/test";
import { api, call, closeAccounts, make, PAGE, prepareAccounts, remove, signInAs, visit, workIn } from "./support/accounts";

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
  await spaceRow.getByRole("button", { name: `Conversation options for ${spaceName}` }).click();
  await expect(spaceRow.getByRole("button", { name: /^(Star|Remove star)$/ })).toHaveCount(0);
  await ada.getByText("Move conversation", { exact: true }).click();
  await ada.locator(".popover-items").getByRole("button", { name: secOne, exact: true }).click();
  await expect(projectSection.locator(`a[href="${spaceHref}"]`)).toBeVisible();
  await expect(nav.getByRole("region", { name: "Spaces" }).locator(`a[href="${spaceHref}"]`)).toHaveCount(0);

  const dmRow = nav.locator(".ch-nav-row").filter({ has: ada.locator(`a[href="${dmHref}"]`) }).first();
  await dmRow.hover();
  await dmRow.getByRole("button", { name: "Conversation options for Grace Hopper" }).click();
  await ada.getByText("Move conversation", { exact: true }).click();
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

// Chat history and application notifications are independent sources of mentions.
const appNotices = api("capabilities/notifications.notification.list");
async function emptyAppMentions(page: Page) {
  await page.route(appNotices, route => route.request().postDataJSON()?.sources
    ? route.fulfill({ json: { notifications: [], unread: 0 } }) : route.fallback());
}

test("CHAT-011: an empty Mentions list explains where mentions appear", async ({}, info) => {
  const [, ada] = accounts;
  const size = ada.viewportSize()!;
  const mentions = api("capabilities/chat.mention.list");
  await ada.route(mentions, route => route.fulfill({ json: [] }));
  await emptyAppMentions(ada);
  try {
    await visit(ada, "#/chat/mentions");
    const panel = ada.getByRole("region", { name: "Mentions" });
    await expect(panel.getByRole("heading", { name: "No mentions yet" })).toBeVisible({ timeout: 15_000 });
    await expect(panel.getByText(/When someone @mentions you/)).toBeVisible();
    await expect(panel.locator(".atmo-hairline-svg")).toBeVisible();
    await info.attach("Mentions", { body: await ada.screenshot(), contentType: "image/png" });
    await ada.setViewportSize({ width: 390, height: 844 });
    await expect(panel.getByRole("heading", { name: "No mentions yet" })).toBeInViewport();

    await ada.route(mentions, route => route.fulfill({ status: 503, json: { error: "unavailable" } }));
    await visit(ada, "#/chat/mentions");
    await expect(panel.getByRole("alert")).toBeVisible({ timeout: 15_000 });
    await expect(panel.getByRole("heading", { name: "No mentions yet" })).toHaveCount(0);
  } finally {
    await ada.unroute(mentions);
    await ada.unroute(appNotices);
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
    const filter = home.getByRole("button", { name: "Thread", exact: true });
    const toggleSplit = async (enabled: boolean) => {
      await ada.getByRole("button", { name: "Chat settings" }).click();
      const settings = ada.getByRole("dialog", { name: "Chat settings" });
      const split = settings.getByRole("switch", { name: "Split pane" });
      await expect(split).toHaveAttribute("aria-checked", String(!enabled));
      await split.click();
      await expect(split).toHaveAttribute("aria-checked", String(enabled));
      await settings.getByRole("button", { name: "Close", exact: true }).click();
    };
    const unread = home.getByRole("switch", { name: "Unread" });
    await expect(home.getByRole("button", { name: "Split pane" })).toHaveCount(0);
    await expect(filter).toHaveAttribute("aria-pressed", "false");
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
    await root.getByRole("button", { name: "Reply in thread" }).press("Enter");
    const thread = panel.getByRole("complementary", { name: "Thread" });
    await expect(thread).toBeVisible();
    await expect(row).toBeVisible();
    await ada.setViewportSize({ width: 390, height: 844 });
    await thread.getByRole("button", { name: "Call options" }).click();
    await ada.getByRole("button", { name: "Send a Meet link" }).click();
    await thread.getByRole("button", { name: "Remove meeting" }).click();
    await ada.setViewportSize(size);
    await thread.getByRole("link", { name: "Back to main chat: " + name }).click();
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

    await toggleSplit(false);
    await ada.reload();
    await expect(ada.locator(".ch-selection")).toHaveCount(0);
    await row.click();
    await expect(panel).toBeVisible();
    await expect(home).toHaveCount(0);
    await chatNav(ada).getByRole("link", { name: "Home", exact: true }).click();
    await toggleSplit(true);
    await expect(ada.locator(".ch-selection")).toBeVisible();

    await ada.setViewportSize({ width: 390, height: 844 });
    await expect(filter).toBeVisible();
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
    expect(list!.width / (list!.width + pane!.width)).toBeCloseTo(0.46, 2);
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
    await ada.getByRole("button", { name: "Search all conversations" }).click();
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

test("CHAT-014: following a quote keeps the Home list beside the original message or reply", async ({}, info) => {
  const [, ada, grace] = accounts;
  const space = await call<Conversation>(ada, "chat.conversation.create", { kind: "space", name: "Home quotes", people: [ids.grace] });
  const list = api("capabilities/chat.message.list");
  try {
    const root = await call<{ id: string }>(grace, "chat.message.send", { conversation: space.id, text: "First agenda" });
    await call(ada, "chat.message.send", { conversation: space.id, text: "Noted", quote: root.id });
    const reply = await call<{ id: string }>(grace, "chat.message.send", { conversation: space.id, thread: root.id, text: "Second item" });
    await call(ada, "chat.message.send", { conversation: space.id, thread: root.id, text: "Agreed", quote: reply.id });

    await visit(ada, "#/chat");
    const home = ada.getByRole("region", { name: "Home", exact: true });
    const main = home.locator(`a[href="#/chat/c/${space.id}?pane=home"]`);
    const topic = home.locator(`a[href^="#/chat/c/${space.id}/t/${root.id}"]`);
    // Keep the quoted original outside the first page without sending a full page of filler.
    await ada.route(list, route => route.continue({ postData: JSON.stringify({ ...route.request().postDataJSON(), limit: 1 }) }), { times: 1 });
    await main.click();
    const timeline = ada.getByRole("log", { name: "Messages" });
    await expect(timeline.getByRole("button", { name: "Load earlier messages" })).toBeVisible();
    await info.attach("Home before following a quote", { body: await ada.screenshot(), contentType: "image/png" });
    await timeline.getByRole("link", { name: /First agenda/ }).click();
    await expect(timeline.locator(`[id="message-${root.id}"].highlighted`)).toBeInViewport();
    await expect(main).toBeVisible();
    await expect(main).toHaveAttribute("aria-current", "true");
    await info.attach("Home at the quoted message", { body: await ada.screenshot(), contentType: "image/png" });

    await topic.click();
    const thread = ada.getByRole("complementary", { name: "Thread" });
    await thread.getByRole("link", { name: /Second item/ }).click();
    await expect(thread.locator(`[id="message-${reply.id}"].highlighted`)).toBeInViewport();
    await expect(topic).toBeVisible();
    await expect(topic).toHaveAttribute("aria-current", "true");
  } finally {
    await ada.unroute(list);
    await call(ada, "chat.conversation.delete", { conversation: space.id });
  }
});

test("CHAT-013, CHAT-031: Home follows a forwarded reply and a pin without expanding the conversation", async () => {
  const [, ada, grace] = accounts;
  const size = ada.viewportSize()!;
  const room = await call<Conversation>(ada, "chat.conversation.create", { kind: "space", name: "Original discussion", people: [ids.grace] });
  const destination = await call<Conversation>(ada, "chat.conversation.create", { kind: "space", name: "Forwarded discussion", people: [ids.grace] });
  try {
    const root = await call<{ id: string }>(ada, "chat.message.send", { conversation: room.id, text: "Review dates" });
    const reply = await call<{ id: string }>(grace, "chat.message.send", { conversation: room.id, thread: root.id, text: "Friday afternoon" });
    const forward = { conversation: room.id, message: reply.id, recipients: [{ recipient: { kind: "conversation", id: destination.id } }] };
    const { preview } = await call<{ preview: string }>(ada, "chat.forward.preview", forward);
    await call(ada, "chat.message.forward", { ...forward, preview, operation: reply.id });
    await call(ada, "chat.message.pin", { conversation: room.id, message: root.id });
    await visit(ada, "#/chat");
    const home = ada.getByRole("region", { name: "Home", exact: true });
    await home.locator(`a[href="#/chat/c/${destination.id}?pane=home"]`).click();
    await ada.getByRole("link", { name: "Open original message" }).click();
    const thread = ada.getByRole("complementary", { name: "Thread", exact: true });
    await expect(thread.locator(".highlighted")).toContainText("Friday afternoon");
    await expect(home).toBeVisible();
    await thread.getByRole("link", { name: "Back to main chat: Original discussion" }).click();

    // Narrowing an open Home pane reveals the conversation tools and hides the list.
    await ada.setViewportSize({ width: 800, height: 800 });
    await ada.getByRole("button", { name: "Board", exact: true }).click();
    await ada.getByRole("complementary", { name: "Pinned messages" }).getByRole("link", { name: /Review dates/ }).click();
    await expect(ada.locator(".ch-main .highlighted")).toContainText("Review dates");
    await ada.setViewportSize(size);
    await expect(home).toBeVisible();
  } finally {
    await ada.setViewportSize(size);
    await call(ada, "chat.conversation.delete", { conversation: destination.id });
    await call(ada, "chat.conversation.delete", { conversation: room.id });
  }
});

test("CHAT-043, CHAT-134: message cards and Drive return links keep the originating Home pane", async () => {
  const [, ada] = accounts;
  const room = await call<Conversation>(ada, "chat.conversation.create", { kind: "space", name: "Linked messages", people: [] });
  const folder = await make(ada, "folder", "Project materials");
  try {
    const root = await call<{ id: string }>(ada, "chat.message.send", { conversation: room.id, text: "Original plan" });
    const path = `/chat/c/${room.id}`;
    const links = await call<{ id: string }>(ada, "chat.message.send", {
      conversation: room.id, text: `${PAGE}/#${path}/m/${root.id} ${PAGE}/#/drive/folder/${folder}`,
    });
    await visit(ada, `#${path}?pane=home`);
    const cards = ada.getByTestId("resource-card");
    const drive = cards.getByRole("link", { name: "Project materials", exact: true });
    const folderHref = (pane: string) => `#/drive/folder/${folder}?from=${encodeURIComponent(path + "/m/" + links.id + pane)}&back=conversation`;
    await expect(drive).toHaveAttribute("href", folderHref("?pane=home"));
    await cards.getByRole("link", { name: "Original plan", exact: true }).click();
    await expect(ada.locator(".ch-main .highlighted")).toContainText("Original plan");
    await expect(ada.getByRole("region", { name: "Home", exact: true })).toBeVisible();
    await ada.getByRole("link", { name: "Expand conversation" }).click();
    await expect(ada.getByRole("region", { name: "Home", exact: true })).toHaveCount(0);
    await expect(drive).toHaveAttribute("href", folderHref(""));
  } finally {
    await call(ada, "chat.conversation.delete", { conversation: room.id });
    await remove(ada, folder);
  }
});

test("CHAT-020, CHAT-031: Home groups topics by latest reply and keeps both filters while returning to chat", async ({}, info) => {
  const [, ada, grace] = accounts;
  const size = ada.viewportSize()!;
  const space = await call<Conversation>(ada, "chat.conversation.create", { kind: "space", name: "Home topics", people: [ids.grace] });
  const send = (page: Page, text: string, thread?: string) => call<{ id: string }>(page, "chat.message.send", { conversation: space.id, thread, text });
  const endpoint = api("capabilities/chat.conversation.list");
  try {
    const first = await send(ada, "Review the agenda");
    const second = await send(grace, "Confirm the room");
    await send(grace, "Main timeline update");
    await send(ada, "Room booked", second.id);
    await send(grace, "Old answer", first.id);
    await send(grace, "Agenda confirmed", first.id);
    // Simulate a new day since the last main message. Thread activity stays on the server clock.
    await ada.route(endpoint, async route => {
      const response = await route.fetch();
      const json = await response.json();
      const room = json.find((row: Conversation) => row.id === space.id);
      if (room?.last) room.last.sentAt -= 86_400_000;
      await route.fulfill({ response, json });
    });
    await ada.setViewportSize({ width: 1280, height: 360 });
    await ada.bringToFront();
    await visit(ada, "#/chat");
    const home = ada.getByRole("region", { name: "Home", exact: true });
    const today = home.getByRole("heading", { name: "Today" });
    const feed = home.locator(".ch-home-feed");
    const rows = home.locator(`a[href^="#/chat/c/${space.id}/t/"]`);
    const main = home.locator(`a[href="#/chat/c/${space.id}?pane=home"]`);
    const filter = home.getByRole("button", { name: "Thread", exact: true });
    const unread = home.getByRole("switch", { name: "Unread" });
    await expect(rows).toHaveCount(2);
    await expect(rows.first()).toContainText("Review the agenda");
    await expect(rows.first()).toContainText("Agenda confirmed");
    await expect(rows.first()).not.toContainText("Old answer");
    await expect(rows.last()).toContainText("Room booked");
    await expect(home.getByRole("list", { name: "Earlier" })).toContainText("Main timeline update");
    const y = (await today.boundingBox())!.y;
    await feed.evaluate(element => { element.scrollTop = element.scrollHeight; });
    expect(await feed.evaluate(element => element.scrollTop)).toBeGreaterThan(0);
    expect((await today.boundingBox())!.y).toBe(y);
    await expect(filter).toBeInViewport();
    await ada.setViewportSize(size);
    await filter.click();
    await expect(main).toHaveCount(0);
    await unread.check();
    await expect(rows).toHaveCount(1);
    await expect(rows.first()).toContainText("Agenda confirmed");
    await unread.uncheck();
    await rows.first().click();
    const thread = ada.getByRole("complementary", { name: "Thread" });
    await expect(thread).toContainText("Review the agenda");
    await expect(thread).toContainText("Old answer");
    await expect(thread).toContainText("Agenda confirmed");
    await expect(home.locator("a[aria-current]")).toHaveCount(1);
    await expect(rows.first()).toHaveAttribute("aria-current", "true");
    await expect(rows.first()).not.toHaveClass(/unread/);
    await expect(ada.locator(".ch-conversation-head")).toHaveCount(0);
    await info.attach("Home thread", { body: await ada.screenshot(), contentType: "image/png" });
    await thread.getByRole("link", { name: "Back to main chat: Home topics" }).click();
    await expect(thread).toHaveCount(0);
    await expect(filter).toHaveAttribute("aria-pressed", "true");
    await expect(ada.locator(".ch-main")).toContainText("Main timeline update");
    await filter.click();
    await expect(main).toHaveAttribute("aria-current", "true");
  } finally {
    await ada.unroute(endpoint);
    await ada.setViewportSize(size);
    await call(ada, "chat.conversation.delete", { conversation: space.id });
  }
});

test("CHAT-162: Home hides expired main messages and thread previews without a cleanup event", async ({ page }) => {
  const [, ada] = accounts;
  const space = await call<Conversation>(ada, "chat.conversation.create", { kind: "space", name: "Private review", people: [], historyEnabled: false });
  try {
    const send = (text: string, thread?: string) => call<{ id: string; expiresAt?: number }>(ada, "chat.message.send", { conversation: space.id, text, thread });
    const root = await send("Temporary agenda");
    const reply = await send("Temporary answer", root.id);
    const last = await send("Temporary update");
    expect(reply.expiresAt).toBeDefined();
    expect(last.expiresAt).toBeDefined();
    await signInAs(page, "Ada Lovelace");
    await workIn(page);
    await page.clock.install();
    await visit(page, "#/chat");
    const home = page.getByRole("region", { name: "Home", exact: true });
    await expect(home).toContainText("Temporary answer");
    await expect(home).toContainText("Temporary update");
    // Advance only the browser. A refetch still returns the same page from the server.
    const refreshed = page.waitForResponse(api("capabilities/chat.thread.list"));
    await page.clock.fastForward(Math.max(last.expiresAt!, reply.expiresAt!) - Date.now() + 1000);
    await refreshed;
    await expect(home).not.toContainText(/Temporary (agenda|answer|update)/);
    await expect(home).toContainText(space.name);
  } finally {
    await call(ada, "chat.conversation.delete", { conversation: space.id });
  }
});

test("CHAT-020, CHAT-031: Home resizes beside a thread in both interface packs", async ({}, info) => {
  const [, ada, grace] = accounts;
  const size = ada.viewportSize()!;
  const space = await call<Conversation>(ada, "chat.conversation.create", { kind: "space", name: "Layout review", people: [ids.grace] });
  const home = ada.getByRole("region", { name: "Home", exact: true });
  const divider = ada.getByRole("separator", { name: /Resize Home list/ });
  const thread = ada.getByRole("complementary", { name: "Thread", exact: true });
  const width = (element: Locator) => element.evaluate(node => node.getBoundingClientRect().width);
  const opacity = () => divider.evaluate(node => getComputedStyle(node, "::before").opacity);
  try {
    const root = await call<{ id: string }>(grace, "chat.message.send", { conversation: space.id, text: "Which layout?" });
    await call(ada, "chat.message.send", { conversation: space.id, thread: root.id, text: "The second one" });
    await ada.setViewportSize({ width: 1440, height: 900 });
    for (const pack of ["google", "slack"]) {
      await visit(ada, "?pack=" + pack + "#/chat");
      if (pack === "slack") await expect(ada.getByTestId("slack-topbar")).toBeVisible();
      await home.getByRole("button", { name: "Thread", exact: true }).click();
      await home.getByRole("link", { name: /Which layout/ }).click();
      await expect(thread).toContainText("The second one");
      const header = thread.locator("header");
      const controlsAligned = () => header.evaluate(element => {
        const center = (selector: string) => {
          const box = element.querySelector(selector)!.getBoundingClientRect();
          return box.y + box.height / 2;
        };
        return [".ch-expand", ".ch-close"].every(button => Math.abs(center(button) - center("h2")) < 2);
      });
      await expect.poll(controlsAligned).toBe(true);
      const initial = await width(home);
      expect(initial / (initial + await width(thread))).toBeCloseTo(0.46, 2);
      const handle = (await divider.boundingBox())!;
      expect(handle.width).toBe(16);
      const x = handle.x + handle.width / 2;
      const y = handle.y + handle.height / 2;
      await ada.mouse.move(30, 30);
      await expect.poll(opacity).toBe("0");
      await divider.hover();
      await expect.poll(opacity).not.toBe("0");
      await info.attach(pack + " Home divider", { body: await ada.screenshot(), contentType: "image/png" });
      await ada.mouse.down();
      await ada.mouse.move(x - 80, y, { steps: 5 });
      await ada.mouse.up();
      await expect.poll(() => width(home)).toBeCloseTo(initial - 80, 0);
      await expect(thread).toBeVisible();
      await ada.reload();
      await expect(thread).toContainText("The second one");
      await expect.poll(() => width(home)).toBeCloseTo(initial - 80, 0);
      await divider.press("ArrowRight");
      await expect.poll(() => width(home)).toBeCloseTo(initial - 64, 0);
      await divider.press("Home");
      await expect.poll(() => width(home)).toBe(320);
      await divider.press("End");
      await expect.poll(() => width(thread)).toBeCloseTo(360, 0);
      await expect.poll(controlsAligned).toBe(true);
      await divider.dblclick();
      await expect.poll(() => width(home)).toBeCloseTo(initial, 0);
      await ada.setViewportSize({ width: 920, height: 800 });
      await expect(divider).toBeHidden();
      await expect(thread).toBeVisible();
      await ada.setViewportSize({ width: 1440, height: 900 });
      await expect.poll(() => width(home)).toBeCloseTo(initial, 0);
    }
  } finally {
    await ada.setViewportSize(size);
    await call(ada, "chat.conversation.delete", { conversation: space.id });
    await visit(ada, "#/chat");
  }
});

test("CHAT-031: expanded panels keep covered messages unread until the timeline is visible", async () => {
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
    await expect(panel.getByRole("link", { name: "Search in this conversation" })).toBeVisible();
    await expect(panel.getByRole("link", { name: "Close conversation" })).toBeVisible();
    await expect(panel.getByRole("button", { name: "Shared files", exact: true })).toHaveCount(0);
    await panel.getByRole("link", { name: "Expand conversation" }).click();
    await panel.getByRole("button", { name: "Shared files", exact: true }).click();
    await panel.getByRole("button", { name: "Expand panel" }).click();
    const files = panel.getByRole("complementary", { name: "Shared files" });
    await expect(files).toBeVisible();
    const main = panel.locator(".ch-main");
    await expect(main).toHaveAttribute("inert", "");
    await main.locator('[role="textbox"], textarea').first().evaluate(element => element.focus());
    expect(await main.evaluate(element => element.contains(document.activeElement))).toBe(false);
    const text = "A message behind Shared files";
    await call(grace, "chat.message.send", { conversation: space.id, text });
    await expect(main).toContainText(text);
    await expect(chatNav(ada).getByRole("link", { name }).locator(".ch-badge")).toHaveText("1");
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
    await expect(entry.getByRole("menuitem").first()).toBeFocused();
    await entry.getByRole("menuitem", { name: "Pin to board" }).press("Enter");
    const pins = panel.getByRole("complementary", { name: "Pinned messages" });
    await pins.getByRole("link", { name: new RegExp(text) }).click();
    await expect(pins).toHaveCount(0);
    await expect(entry).toBeInViewport();
    await expect(home).toHaveCount(0);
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
    await expect(home.getByRole("heading", { name: "今天" })).toBeVisible();
    await expect(home.getByRole("button", { name: "话题" })).toBeVisible();
    await expect(home.getByRole("button", { name: "分栏模式" })).toHaveCount(0);
    await directRow(home, dm).click();
    await expect(ada.getByRole("link", { name: "展开对话" })).toHaveAttribute("href", "#/chat/c/" + dm.id);
    await ada.getByRole("link", { name: "关闭对话" }).click();
    await expect(ada.getByRole("heading", { name: "选择对话" })).toBeVisible();
    await expect(ada.getByText("从左侧列表选择对话，即可在这里查看和回复消息。")).toBeVisible();
    await ada.route(mentions, route => route.fulfill({ json: [] }));
    await emptyAppMentions(ada);
    await visit(ada, "#/chat/mentions");
    await expect(ada.getByRole("heading", { name: "暂无提及" })).toBeVisible({ timeout: 15_000 });
  } finally {
    await ada.unroute(mentions);
    await ada.unroute(appNotices);
    await call(ada, "localization.preferences.reset", { expectedVersions: { uiLocale: (await locale()).version } });
  }
});

test("CHAT-010, CHAT-014, CHAT-070: one draft across surfaces, shared pins and scoped search", async ({}, info) => {
  const [, ada, grace] = accounts;
  const space = await call<Conversation>(ada, "chat.conversation.create", { kind: "space", name: "Release planning", people: [ids.grace] });
  const entry = await call<{ id: string }>(grace, "chat.message.send", { conversation: space.id, text: "Can we move the design review to Thursday?" });
  await call(ada, "chat.message.send", { conversation: space.id, text: "Thursday works. I will update the calendar." });
  await call(grace, "chat.message.send", { conversation: space.id, thread: entry.id, text: "Thanks, the room is free at three." });
  await call(ada, "chat.message.pin", { conversation: space.id, message: entry.id });
  const capture = async (name: string) => info.attach(name, { body: await ada.screenshot({ animations: "disabled" }), contentType: "image/png" });
  try {
    await visit(ada, "#/chat");
    await ada.bringToFront();
    const home = ada.getByRole("region", { name: "Home", exact: true });
    await home.locator(`a[href="#/chat/c/${space.id}?pane=home"]`).click();
    const panel = ada.locator(".ch-conversation");
    const header = panel.locator(".ch-conversation-head");
    const field = panel.getByRole("textbox", { name: "Message", exact: true });
    await expect(field).toBeVisible();
    await expect(header.getByRole("button", { name: "Call options" })).toBeVisible();
    await expect(header.getByRole("button", { name: "More options" })).toHaveCount(0);
    await capture("split");
    await panel.locator(".ch-plus .popover-trigger").click();
    await expect(panel.locator(".ch-plus .popover-items")).toBeVisible();
    for (const name of ["Create task", "Create poll", "Create survey"]) {
      await expect(panel.locator(".ch-plus").getByRole("button", { name })).toBeVisible();
    }
    await expect(panel.locator(".ch-plus .popover-items")).not.toContainText(/Daily stand-up/);
    await ada.keyboard.press("Escape");
    await header.getByRole("link", { name: "Expand conversation" }).click();
    await header.getByRole("button", { name: "More options" }).click();
    const menu = header.locator(".ch-conversation-menu");
    await expect(menu.getByRole("button", { name: "Manage conversation" })).toBeVisible();
    await expect(menu.locator(".ch-menu-label")).toHaveCount(0);
    for (const name of ["View members", "Add people", "Open chat in a pop-up", "Search in this conversation", "Daily stand-up", "Clear my chat history", "Tasks", "Create poll", "Create survey"]) {
      await expect(menu.getByRole("button", { name })).toHaveCount(0);
    }
    await capture("menu");
    await ada.keyboard.press("Escape");
    // A notification can reserve the bottom corner. The composer must still fit its own column.
    const main = panel.locator(".ch-main");
    await main.evaluate(node => node.style.setProperty("--ow-attention-width", "400px"));
    await expect(main.locator(".ch-plus .popover-trigger")).toBeInViewport({ ratio: 1 });
    await main.locator(".ch-plus .popover-trigger").click();
    await expect(main.getByRole("button", { name: "Create poll" })).toBeVisible();
    await ada.keyboard.press("Escape");
    await main.evaluate(node => node.style.removeProperty("--ow-attention-width"));
    const search = ada.getByRole("searchbox", { name: "Search in chat" });
    await header.getByRole("button", { name: "View all threads", exact: true }).click();
    await expect(header.getByRole("button", { name: "View all threads", exact: true })).toHaveText("Threads");
    const side = panel.locator(".ch-side");
    await expect(side.getByText(/Can we move/)).toBeVisible();
    const filters = await side.getByRole("tab").first().boundingBox();
    const title = await side.locator("header").boundingBox();
    expect(filters!.y - title!.y - title!.height).toBeGreaterThan(0);
    await capture("threads");
    await header.getByRole("button", { name: "View members" }).click();
    await expect(side.getByText("Grace Hopper")).toBeVisible();
    await expect(side.getByRole("button", { name: "Add people" })).toBeEnabled();
    await side.getByRole("button", { name: "Manage members" }).click();
    await expect(ada.getByRole("dialog", { name: /Members/ })).toBeVisible();
    await ada.keyboard.press("Escape");
    await header.getByRole("button", { name: "Board", exact: true }).click();
    await expect(side.getByText(/Can we move/)).toBeVisible();
    await side.getByRole("button", { name: "Add resources" }).click();
    const url = side.getByRole("textbox");
    await url.fill("invalid");
    await side.getByRole("button", { name: "Share and pin" }).click();
    await expect(side.getByRole("alert")).toContainText("http");
    await url.fill("https://example.org/review");
    await side.getByRole("button", { name: "Share and pin" }).click();
    await expect(side.locator(".ch-resource a")).toHaveAttribute("href", "https://example.org/review");
    await expect(side.getByRole("alert")).toHaveCount(0);
    await capture("board");
    const pins = () => call<{ pins: unknown[] }>(grace, "chat.pin.list", { conversation: space.id });
    expect((await pins()).pins).toHaveLength(2);
    await side.locator(".ch-pin-row").filter({ hasText: "example.org" }).getByRole("button", { name: "Unpin" }).click();
    await expect.poll(async () => (await pins()).pins.length).toBe(1);
    await side.getByRole("button", { name: "Close", exact: true }).click();
    await field.fill("See you on Thursday.");
    await header.getByRole("button", { name: "Open chat in a pop-up" }).click();
    const popup = ada.getByRole("region", { name: "Pop-up chat" });
    await expect(popup.getByRole("textbox", { name: "Message", exact: true })).toHaveText("See you on Thursday.");
    await expect(home).toBeVisible();
    await capture("popup");
    await popup.getByRole("button", { name: "Minimize chat" }).click();
    await popup.getByTitle("Restore chat").click();
    await popup.getByRole("link", { name: "Expand conversation" }).click();
    await expect(popup).toHaveCount(0);
    await expect(field).toHaveText("See you on Thursday.");
    await field.press("Enter");
    await expect(panel.getByRole("article").filter({ hasText: "See you on Thursday." })).toBeVisible();
    await search.fill("Thursday");
    await search.press("Enter");
    await expect(ada).toHaveURL(new RegExp("conversation=" + space.id));
    await expect(ada.getByRole("list", { name: "Search results" }).getByRole("link")).toHaveCount(3);
    await capture("search");
    await ada.getByRole("button", { name: "Search all conversations" }).click();
    await search.press("Enter");
    await expect(ada).not.toHaveURL(/conversation=/);
    const row = chatNav(ada).locator(".ch-nav-row").filter({ has: ada.locator(`a[href="#/chat/c/${space.id}"]`) });
    await row.hover();
    await row.getByRole("button", { name: "Open chat in a pop-up" }).click();
    await expect(popup.getByRole("heading", { name: "Release planning" })).toBeVisible();
    await popup.getByRole("button", { name: "Close conversation" }).click();
    await expect(popup).toHaveCount(0);
  } finally {
    await call(ada, "chat.conversation.delete", { conversation: space.id });
  }
});

test("drawer groups resize, float, reorder and accept conversations without changing their type", async () => {
  const [, ada] = accounts;
  const created: string[] = [];
  try {
    for (const name of ["Design", "Planning", "Feedback"]) {
      const space = await call<Conversation>(ada, "chat.conversation.create", { kind: "space", name, people: [ids.grace] });
      created.push(space.id);
    }
    await visit(ada, "#/chat");
    const nav = chatNav(ada);
    const spaces = nav.locator('[data-section="spaces"]');
    const direct = nav.locator('[data-section="direct"]');
    const grip = spaces.getByRole("slider");
    await grip.scrollIntoViewIfNeeded();
    const box = (await grip.boundingBox())!;
    await ada.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await ada.mouse.down();
    await ada.mouse.move(box.x + box.width / 2, 0, { steps: 5 });
    await ada.mouse.up();
    await expect(grip).toHaveAttribute("aria-valuenow", "1");
    await grip.press("ArrowDown");
    await expect(grip).toHaveAttribute("aria-valuenow", "2");
    await spaces.getByRole("button", { name: /Show more/ }).click();
    const list = spaces.locator(".floating");
    await expect(list.getByRole("button", { name: "Show less" })).toBeVisible();
    await ada.keyboard.press("Escape");
    await spaces.locator(".ch-section-toggle").click();
    await expect(grip).toHaveCount(0);
    await spaces.locator(".ch-section-title").click();
    await expect(list).toBeVisible();
    await list.getByRole("button", { name: "Show less" }).click();
    await expect(spaces.locator(".ch-nav-row")).toHaveCount(0);
    await spaces.locator(".ch-section-toggle").click();
    const unread = spaces.getByRole("switch");
    await unread.click();
    await expect(unread).toBeChecked();
    await unread.click();
    await spaces.locator(".ch-section-title").dragTo(direct.locator(".ch-section-title"));
    await expect(nav.locator('[data-section="spaces"] ~ [data-section="direct"]')).toBeVisible();
    const href = await spaces.locator(".ch-nav-row").first().getByRole("link").getAttribute("href");
    const row = spaces.locator(".ch-nav-row").filter({ has: ada.locator(`a[href="${href}"]`) });
    await row.click({ button: "right" });
    await row.locator("summary").filter({ hasText: /^Notifications/ }).click();
    const notifications = row.getByRole("group", { name: "Conversation notifications" });
    await expect(notifications.getByRole("radio", { name: "Default" })).toBeVisible();
    await expect(notifications.getByRole("button", { name: /minute|hour|Pause/ })).toHaveCount(0);
    await notifications.getByRole("button", { name: "Ignore conversation", exact: true }).click();
    await expect(row).toHaveCount(0);
    await spaces.getByRole("button", { name: /Show more/ }).click();
    await expect(row.getByRole("link")).toHaveAttribute("data-ignored", "true");
    await row.click({ button: "right" });
    await row.locator("summary").filter({ hasText: /^Notifications/ }).click();
    await notifications.getByRole("button", { name: "Stop ignoring" }).click();
    await expect(row.getByRole("link")).not.toHaveAttribute("data-ignored", "true");
    await ada.keyboard.press("Escape");
    await list.getByRole("button", { name: "Show less" }).click();
    await row.dragTo(direct.locator(".ch-section-title"));
    const moved = direct.locator(`a[href="${href}"]`);
    await expect(moved).toHaveAttribute("data-kind", "space");
    await ada.reload();
    await expect(moved).toBeVisible();
    await expect(grip).toHaveAttribute("aria-valuenow", "2");
    await expect(nav.locator('[data-section="spaces"] ~ [data-section="direct"]')).toBeVisible();
    await moved.dragTo(spaces.locator(".ch-section-title"));
    await expect(moved).toHaveCount(0);
  } finally {
    for (const conversation of created) await call(ada, "chat.conversation.delete", { conversation });
  }
});

test("CHAT-014, CHAT-041: pinning a suggested Drive file uses the original message and preserves its access", async () => {
  const [, ada, grace] = accounts;
  const space = await call<Conversation>(ada, "chat.conversation.create", { kind: "space", name: "Planning files", people: [ids.grace] });
  const name = "Roadmap " + Date.now();
  const file = await make(ada, "sheet", name);
  try {
    await call(ada, "chat.file.grant", { conversation: space.id, files: [file], to: "conversation", role: "viewer" });
    const message = await call<{ id: string }>(ada, "chat.message.send", { conversation: space.id, text: "Please review", files: [file] });
    await visit(ada, "#/chat/c/" + space.id);
    await ada.getByRole("button", { name: "Board", exact: true }).click();
    const board = ada.getByRole("complementary", { name: "Pinned messages" });
    await board.getByRole("button", { name }).click();
    await expect(board.locator(".ch-resource")).toContainText(name);
    // An older pin must keep its file even when it drops out of the recent shared files page.
    await ada.route(api("capabilities/chat.file.list"), route => route.fulfill({ json: [] }));
    await ada.reload();
    await ada.getByRole("button", { name: "Board", exact: true }).click();
    await expect(board.locator(".ch-resource")).toContainText(name);
    await ada.unroute(api("capabilities/chat.file.list"));
    const { pins } = await call<{ pins: { message: string }[] }>(grace, "chat.pin.list", { conversation: space.id });
    expect(pins.map(pin => pin.message)).toEqual([message.id]);
    expect((await call<{ role: string }>(grace, "drive.access.explain", { id: file })).role).toBe("viewer");
    await board.getByRole("button", { name: "Unpin" }).click();
    await expect(board.getByRole("button", { name })).toBeVisible();
  } finally {
    await call(ada, "chat.conversation.delete", { conversation: space.id });
    await remove(ada, file);
  }
});

test("CHAT-020, AGH-230, AGH-260: composer tools expand Home and keep personal tasks private in both packs", async () => {
  test.setTimeout(120_000);
  const [, ada, grace] = accounts;
  const size = ada.viewportSize()!;
  const dm = await call<Conversation>(ada, "chat.conversation.create", { kind: "direct", people: [ids.grace] });
  const self = await call<Conversation>(ada, "chat.conversation.self", {});
  const group = await call<Conversation>(ada, "chat.conversation.create", { kind: "group", people: [ids.grace, ids.hedy] });
  const space = await call<Conversation>(ada, "chat.conversation.create", { kind: "space", name: "Conference planning", people: [ids.grace] });
  const home = ada.getByRole("region", { name: "Home", exact: true });
  const main = ada.locator(".ch-main");
  const thread = ada.locator(".ch-thread");
  const tasks = ada.locator(".ch-tasks");
  const tools = async (surface: Locator, activities: boolean) => {
    const menu = surface.locator(".ch-plus");
    await menu.locator(".popover-trigger").click();
    await expect(menu.getByRole("button", { name: "Create task" })).toBeVisible();
    for (const name of ["Create poll", "Create survey"]) {
      await expect(menu.getByRole("button", { name })).toHaveCount(activities ? 1 : 0);
    }
    return menu;
  };
  const items = async (person: Page) => (await call<{ items: { id: string; title: string }[] }>(person, "todos.item.list", {})).items;
  const created: string[] = [];
  const messages = async () => (await call<{ messages: { id: string }[] }>(grace, "chat.message.list", { conversation: dm.id })).messages.map(item => item.id);
  try {
    await ada.setViewportSize({ width: 1440, height: 900 });
    await ada.bringToFront();
    const root = await call<{ id: string }>(grace, "chat.message.send", { conversation: space.id, text: "Who can prepare the slides?" });
    await call(ada, "chat.message.send", { conversation: space.id, thread: root.id, text: "I can do it." });
    await call(grace, "chat.message.send", { conversation: group.id, text: "Choose a time for the rehearsal." });
    await call(grace, "chat.message.send", { conversation: dm.id, text: "Have you seen the agenda?" });
    const before = await messages();
    for (const pack of ["google", "slack"]) {
      const capture = async (name: string) => test.info().attach(name + "-" + pack, { body: await ada.screenshot({ animations: "disabled" }), contentType: "image/png" });
      const open = (room: Conversation) => visit(ada, "?pack=" + pack + "#/chat/c/" + room.id);
      const preview = async (room: Conversation) => {
        await visit(ada, "?pack=" + pack + "#/chat");
        await home.locator(`a[href="#/chat/c/${room.id}?pane=home"]`).click();
      };
      await preview(space);
      if (pack === "slack") await expect(ada.getByTestId("slack-topbar")).toBeVisible();
      await main.getByRole("textbox", { name: "Message", exact: true }).fill("Agenda draft");
      await (await tools(main, true)).getByText("Create task").click();
      await expect(home).toHaveCount(0);
      await expect(tasks.getByLabel("Assign to a member")).toBeVisible();
      await capture("home-space");
      await expect(main.getByRole("textbox", { name: "Message", exact: true })).toHaveText("Agenda draft");
      await ada.goBack();
      await expect(home).toBeVisible();
      await expect(tasks).toHaveCount(0);
      await home.locator(`a[href*="/t/${root.id}"]`).click();
      // The shorter reply menu would fit below the trigger, in the space reserved by the notification.
      await thread.evaluate(node => node.style.setProperty("--ow-attention-height", "180px"));
      const replyTools = await tools(thread, false);
      await expect.poll(() => replyTools.evaluate(node =>
        node.querySelector(".popover-items")!.getBoundingClientRect().bottom <= node.getBoundingClientRect().top)).toBe(true);
      await replyTools.getByText("Create task").click();
      await expect(thread).toHaveCount(0);
      await expect(tasks.getByLabel("Add a space task")).toBeVisible();
      await capture("home-thread");
      await preview(group);
      await (await tools(main, true)).getByText("Create poll").click();
      await expect(ada.getByRole("complementary", { name: "Create a poll" })).toBeVisible();
      await expect(home).toHaveCount(0);
      await ada.locator(".ch-conversation-head").getByRole("button", { name: "Open chat in a pop-up" }).click();
      const popup = ada.getByRole("region", { name: "Pop-up chat" });
      await (await tools(popup, true)).getByText("Create survey").click();
      const survey = ada.getByRole("complementary", { name: "Create a short survey" });
      await expect(survey).toBeVisible();
      await expect(popup).toHaveCount(0);
      // A notification can cover the submit button even after scrolling the form to its end.
      await survey.evaluate(node => node.style.setProperty("--ow-attention-height", "180px"));
      const post = survey.getByRole("button", { name: "Post survey" });
      await post.scrollIntoViewIfNeeded();
      await expect.poll(() => post.evaluate(node => window.innerHeight - node.getBoundingClientRect().bottom)).toBeGreaterThanOrEqual(180);
      await ada.locator(".ch-conversation-head").getByRole("button", { name: "Open chat in a pop-up" }).click();
      await (await tools(popup, true)).getByText("Create task").click();
      await expect(popup).toHaveCount(0);
      await expect(tasks).toContainText("My Tasks");
      await capture("popup-group");
      await open(self);
      await (await tools(main, false)).getByText("Create task").click();
      await expect(tasks.getByLabel("Title")).toBeVisible();
      await preview(dm);
      await (await tools(main, false)).getByText("Create task").click();
      await expect(home).toHaveCount(0);
      await expect(tasks.getByLabel("Assign to a member")).toHaveCount(0);
      const title = "Review the agenda in " + pack;
      const add = tasks.getByRole("button", { name: "Add", exact: true });
      await expect(add).toBeDisabled();
      await tasks.getByLabel("Title").fill(title);
      await ada.route(api("capabilities/todos.item.create"), route => route.abort(), { times: 1 });
      await add.click();
      await expect(tasks.getByRole("alert")).toBeVisible();
      await expect(tasks.getByLabel("Title")).toHaveValue(title);
      await capture("home-retry");
      await add.click();
      await expect(tasks).toHaveCount(0);
      const mine = (await items(ada)).filter(item => item.title === title);
      expect(mine).toHaveLength(1);
      created.push(mine[0].id);
      expect((await items(grace)).map(item => item.id)).not.toContain(mine[0].id);
      expect(await messages()).toEqual(before);
    }
  } finally {
    await ada.setViewportSize(size);
    for (const item of created) await call(ada, "todos.item.delete", { item });
    for (const person of accounts) await call(person, "chat.conversation.leave", { conversation: group.id });
    await call(ada, "chat.conversation.delete", { conversation: space.id });
  }
});
