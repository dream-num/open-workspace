import type { Mention } from "@open-workspace/chat-contracts";
import { expect, test, type Locator, type Page, type Request, type WebSocket } from "@playwright/test";
import { LIVE_ROUTE, readLiveClientMessage } from "../platform/core/src/live.ts";
import { createTimeService, instant } from "../platform/intl/src/time.ts";
import { api, call, closeAccounts, make, PAGE, prepareAccounts, remove, signInAs, visit, workIn } from "./support/accounts";
import { loadAdminConversation } from "./support/admin";
import { clearAttention, openProduct } from "./support/workspace";

/*
 * Chat (M1; docs/requirements-chat.md), on the server with accounts, whose organization has a homeserver: Tuwunel
 * where the pinned release can be fetched and run here, the Matrix stand-in otherwise (tests/support/matrix.mjs). Ada,
 * Grace and Hedy are members; Katherine is made a guest of the organization for the guests' cases. The server of one's
 * own has no homeserver, which is AT-20. Each case makes conversations of its own, named with the time.
 */

interface Conversation { id: string; name: string }
interface Message { id: string; text: string; thread?: string }

const personRef = (id: string, conversation: string) => ({ kind: "person" as const, id, resource: { workspace: "default", type: "chat.conversation", id: conversation } });
const idOf = async (page: Page): Promise<string> => (await (await page.request.get(api("session"))).json()).principal.user.id;
const chatNav = (page: Page) => page.getByRole("navigation", { name: "Chat" });
const timeline = (page: Page) => page.getByRole("log", { name: "Messages" });
const thread = (page: Page) => page.getByRole("complementary", { name: "Thread", exact: true });
// A message the server has, not one still waiting on the device, which is named "Sending" or "Not sent".
const message = (scope: Page | Locator, text: string) => scope.getByRole("article", { name: /^Message from / }).filter({ hasText: text });
async function openConversation(page: Page, conversation: string, route = "") {
  await visit(page, `#/chat/c/${conversation}${route}`);
  await expect(page.getByRole("textbox", { name: "Message", exact: true })).toBeVisible();
}
async function send(page: Page, text: string, field = "Message") {
  const box = page.getByRole("textbox", { name: field, exact: true });
  await box.fill(text);
  await box.press("Enter");
}

const MENTION_DELAY = "notifications.mention.delaySeconds";
const mentionDelayVersion = async (hedy: Page) =>
  (await call<{ key: string; own?: { version: number } }[]>(hedy, "admin.setting.list", { scope: "organization" })).find((setting) => setting.key === MENTION_DELAY)?.own?.version ?? 0;
let accounts: Page[];
let ids: Record<"hedy" | "ada" | "grace" | "katherine", string>;
test.beforeAll(async ({ browser }) => {
  accounts = await prepareAccounts(browser, "Ada Lovelace", "Grace Hopper", "Katherine Johnson");
  const [hedy, ada, grace, katherine] = accounts;
  ids = { hedy: await idOf(hedy), ada: await idOf(ada), grace: await idOf(grace), katherine: await idOf(katherine) };
  // These cases are about what Chat shows and tells, not when a mention's own alert is raised: the organization holds
  // no mention here, so a mention alerts with its message. The delay and its Undo are in tests/mention-delay.spec.ts (MN1).
  await call(hedy, "admin.setting.change", { key: MENTION_DELAY, value: 0, expectedVersion: await mentionDelayVersion(hedy) });
});
test.afterAll(async () => {
  // The organization's own delay is given up again, so that the files after this one meet the default.
  if (accounts?.[0]) await call(accounts[0], "admin.setting.change", { key: MENTION_DELAY, expectedVersion: await mentionDelayVersion(accounts[0]) }).catch(() => {});
  // Katherine leaves as the member she came in as, for the cases of other files.
  if (accounts?.[0] && ids?.katherine) await call(accounts[0], "organization.member.update", { userId: ids.katherine, role: "member" }).catch(() => {});
  await closeAccounts(accounts ?? []);
});

test("AT-20: built-in Chat works out of the box, and disabling Chat shows not set up while files keep working", async ({ page, request }) => {
  const setChatProvider = async (value: "auto" | "none") => {
    const listed = await request.post("/workspace-api/capabilities/admin.setting.list", { data: { scope: "organization" } });
    expect(listed.status()).toBe(200);
    const items = await listed.json() as { key: string; own?: { version: number } }[];
    const version = items.find((entry) => entry.key === "chat.provider")?.own?.version ?? 0;
    const changed = await request.post("/workspace-api/capabilities/admin.setting.change", {
      data: { key: "chat.provider", value, expectedVersion: version },
    });
    expect(changed.status()).toBe(200);
  };

  // Default server without Matrix has built-in Chat ready immediately.
  await openProduct(page, "Chat");
  await expect(chatNav(page)).toBeVisible();

  // Disabling Chat via chat.provider = "none" triggers AT-20 while Drive files keep working.
  await setChatProvider("none");
  try {
    await page.reload();
    await expect(page.getByRole("heading", { name: "Chat isn't set up" })).toBeVisible();
    await expect(page.getByText("An administrator sets one in Admin › Apps › Chat.")).toBeVisible();
    await page.goto("/#/files");
    await expect(page.getByRole("navigation", { name: "Drive" })).toBeVisible();
  } finally {
    await setChatProvider("auto");
  }
});

test("CHAT-174: a group reader list, a direct check and organization control over personal sharing", async () => {
  test.setTimeout(120_000);
  const [hedy, ada, grace] = accounts;
  const room = await call<Conversation>(ada, "chat.conversation.create", { kind: "space", name: "Design review", people: [ids.grace, ids.hedy] });
  const direct = await call<Conversation>(ada, "chat.conversation.create", { kind: "direct", people: [ids.grace] });
  const settings = grace.getByRole("dialog", { name: "Chat settings" });
  const toggle = settings.getByRole("switch", { name: "Read receipts" });
  const openSettings = async () => {
    await grace.getByRole("button", { name: "Chat settings" }).click();
    await expect(toggle).toBeVisible();
  };
  try {
    const post = await call<Message>(ada, "chat.message.send", { conversation: room.id, text: "Who has read this?" });
    await grace.bringToFront();
    await openConversation(grace, room.id);
    await expect.poll(async () => (await call<{ readers: { id: string }[] }>(ada, "chat.receipt.list",
      { conversation: room.id, messages: [post.id] })).readers.map(reader => reader.id)).toContain(ids.grace);
    await ada.bringToFront();
    await openConversation(ada, room.id);
    const own = message(timeline(ada), post.text);
    const count = own.getByRole("button", { name: "Read by 1", exact: true });
    await expect(count).toHaveText("1");
    const bubble = (await own.locator(".ch-bubble").boundingBox())!;
    const badge = (await count.boundingBox())!;
    expect(badge.x + badge.width).toBeLessThanOrEqual(bubble.x + 1);
    expect(badge.y).toBeLessThan(bubble.y + bubble.height);
    await count.click();
    const dialog = ada.getByRole("dialog", { name: "Read by", exact: true });
    const graceRow = dialog.getByRole("button", { name: "Grace Hopper", exact: true });
    await expect(graceRow.locator(".ch-avatar")).toBeVisible();
    let commonRequests = 0;
    const trackCommon = (request: Request) => { if (request.url() === api("capabilities/chat.conversation.common")) commonRequests++; };
    ada.on("request", trackCommon);
    await graceRow.hover();
    const card = dialog.getByRole("dialog", { name: "Grace Hopper" });
    await expect(card).toBeVisible();
    await expect.poll(() => card.evaluate(node => {
      const box = node.getBoundingClientRect();
      return node.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2));
    })).toBe(true);
    const viewChats = card.getByRole("button", { name: "View chats" });
    await expect(viewChats).toBeVisible();
    expect(commonRequests).toBe(0);
    await viewChats.click();
    const shared = card.getByRole("dialog", { name: "Shared chats" });
    const link = shared.getByRole("link", { name: room.name, exact: true }).and(shared.locator(`a[href="#/chat/c/${room.id}"]`));
    const avatar = link.getByTestId("conversation-avatar");
    await expect(avatar).toHaveAttribute("data-mode", "collage");
    await expect(avatar).toHaveAttribute("data-collage-count", "3");
    await expect(avatar.locator(".ch-collage-row")).toHaveCount(2);
    expect(commonRequests).toBe(1);
    ada.off("request", trackCommon);
    await shared.getByRole("button", { name: "Back" }).click();
    await expect(shared).toBeHidden();
    await dialog.getByRole("button", { name: "Close", exact: true }).first().click();

    await hedy.bringToFront();
    await openConversation(hedy, room.id);
    const incoming = message(timeline(hedy), post.text);
    await expect(incoming.locator(".ch-receipt")).toHaveCount(0);
    await incoming.locator("[data-message-content]").hover();
    await incoming.getByRole("button", { name: "More options" }).click();
    await incoming.getByRole("menuitem", { name: "Read by" }).click();
    const readers = hedy.getByRole("dialog", { name: "Read by" });
    await expect(readers.getByText("Grace Hopper")).toBeVisible();
    await expect(readers.getByText("Ada Lovelace")).toHaveCount(0);
    await readers.getByRole("button", { name: "Close" }).click();

    const dm = await call<Message>(ada, "chat.message.send", { conversation: direct.id, text: `Direct receipt ${Date.now()}` });
    await openConversation(ada, direct.id);
    const check = message(timeline(ada), dm.text).getByRole("img", { name: "Read", exact: true });
    await expect(check).toHaveCount(0);
    await grace.bringToFront();
    await openConversation(grace, direct.id);
    await expect.poll(async () => (await call<{ seen: string[] }>(ada, "chat.receipt.list",
      { conversation: direct.id, messages: [dm.id] })).seen).toContain(dm.id);
    await ada.bringToFront();
    await expect(check).toBeVisible({ timeout: 10_000 });
    await expect(check).toHaveCSS("border-radius", "50%");
    await expect(check.locator("svg")).toBeVisible();
    const ring = (await check.boundingBox())!;
    const directBubble = (await message(timeline(ada), dm.text).locator(".ch-bubble").boundingBox())!;
    expect(ring.x + ring.width).toBeLessThanOrEqual(directBubble.x + 1);
    await expect(message(timeline(grace), dm.text).locator(".ch-receipt")).toHaveCount(0);
    await openSettings();
    await expect(toggle).toBeChecked();
    await toggle.click();
    await expect(toggle).not.toBeChecked();
    await settings.getByRole("button", { name: "Close" }).click();
    await ada.bringToFront();
    await expect(check).toHaveCount(0, { timeout: 10_000 });

    await visit(hedy, "#/admin/p/chat.overview");
    const panel = hedy.getByRole("region", { name: "Chat policies" });
    const policy = panel.getByLabel("Read receipts");
    await expect(policy).toHaveValue("personal");
    await policy.selectOption("on");
    await panel.getByRole("button", { name: "Save policies" }).click();
    await expect(panel.getByText("Chat policies saved.")).toBeVisible();
    await openSettings();
    await expect(toggle).toBeChecked();
    await expect(toggle).toBeDisabled();
    await settings.getByRole("button", { name: "Close" }).click();
    await call(hedy, "chat.policy.update", { readReceipts: "off" });
    await openSettings();
    await expect(settings.getByText("Your organization turned off read receipts.")).toBeVisible();
    await expect(toggle).toBeDisabled();
    await expect(toggle).not.toBeChecked();
    await settings.getByRole("button", { name: "Close" }).click();
  } finally {
    await call(hedy, "chat.policy.update", { readReceipts: "personal" });
    await call(grace, "chat.preference.update", { readReceipts: true });
  }
});

test("CHAT-004, CHAT-040: a long space shows text and reactions before visible cards and scrolls back one page at a time", async () => {
  test.setTimeout(120_000);
  const [hedy, , grace, katherine] = accounts;
  const room = await call<Conversation>(katherine, "chat.conversation.create", { kind: "space", name: `Long space ${Date.now()}`, people: [ids.hedy, ids.grace] });
  const name = `Timeline notes ${Date.now()}`;
  const file = await make(katherine, "doc", name);
  const input = { conversation: room.id };
  await call(katherine, "chat.file.grant", { ...input, files: [file], to: "conversation", role: "viewer" });
  const rows: Message[] = [];
  for (let index = 0; index < 54; index++) {
    const attach = index === 4 || index === 5 || index === 52;
    // Keep the bulk posts separate from the media and thread scenarios using the same workspace.
    rows.push(await call<Message>(attach ? katherine : hedy, "chat.message.send", {
      ...input, text: `Timeline row [${index}]`, ...(attach && { files: [file] }),
    }));
  }
  await call(katherine, "chat.reaction.add", { ...input, message: rows[53].id, emoji: "👍" });
  const cards = api("capabilities/chat.message.cards");
  const list = api("capabilities/chat.message.list");
  const batches: string[][] = [];
  const pages: { before?: number; limit: number }[] = [];
  const preview = Promise.withResolvers<void>();
  const history = Promise.withResolvers<void>();
  await grace.route(cards, async route => {
    batches.push(route.request().postDataJSON().messages);
    await preview.promise;
    await route.continue();
  });
  await grace.route(list, async route => {
    const page = route.request().postDataJSON();
    if (page.conversation === room.id) {
      pages.push(page);
      if (page.before) await history.promise;
    }
    await route.continue();
  });
  try {
    await openConversation(grace, room.id);
    const log = timeline(grace);
    const row = (index: number) => message(log, rows[index].text);
    await expect(row(53)).toBeInViewport();
    await expect(row(53).getByRole("button", { name: "👍 1", exact: true })).toBeInViewport();
    await expect(log.getByRole("article")).toHaveCount(50);
    await expect(row(3)).toHaveCount(0);
    await expect(row(52).getByRole("progressbar", { name: "Loading…" })).toBeInViewport();
    await expect.poll(() => batches).toEqual([[rows[52].id]]);
    preview.resolve();
    await expect(row(52).getByRole("group", { name })).toBeVisible();
    await expect(row(53)).toBeInViewport();
    // Simulate a late preview growing after the card and the scrollport have both settled.
    const card = row(52).getByRole("group", { name });
    await card.evaluate(node => { node.style.minHeight = (node.offsetHeight + 180) + "px"; });
    const distance = () => log.evaluate(node => node.scrollHeight - node.scrollTop - node.clientHeight);
    await expect.poll(distance).toBeLessThanOrEqual(1);
    await expect(row(53)).toBeInViewport();
    await card.evaluate(node => { node.style.removeProperty("min-height"); });
    expect(pages).toHaveLength(1);
    await log.evaluate(element => { element.scrollTop = 60; });
    await expect.poll(() => pages.length).toBe(2);
    await expect(row(4).getByRole("group", { name })).toBeVisible();
    await expect(row(5).getByRole("group", { name })).toBeVisible();
    expect(batches).toEqual([[rows[52].id], [rows[4].id, rows[5].id]]);
    await log.evaluate(element => { element.scrollTop = 0; });
    const top = () => row(4).evaluate(element => element.getBoundingClientRect().top);
    const before = await top();
    history.resolve();
    await expect(row(0)).toBeVisible();
    await expect.poll(async () => Math.abs(await top() - before)).toBeLessThan(2);
    expect(pages.map(page => page.limit)).toEqual([50, 50]);
    expect(pages[1].before).toBeTruthy();
    await expect(log.getByRole("button", { name: "Load earlier messages" })).toHaveCount(0);
    // Reload from IndexedDB with a new tail. The old first row falls out of the window.
    await grace.goto("about:blank");
    const added = await call<Message>(katherine, "chat.message.send", { ...input, text: "One new entry" });
    const next = grace.waitForResponse(response => response.url() === list && response.request().postDataJSON().conversation === room.id);
    await openConversation(grace, room.id);
    const delta = await next;
    expect(delta.request().postDataJSON().windowToken).toHaveLength(43);
    expect(delta.request().postDataJSON().knownVersions).toBeUndefined();
    expect((await delta.json()).messages.map((entry: Message) => entry.id)).toEqual([added.id]);
    await expect(message(log, added.text)).toBeInViewport();
    await expect(row(4)).toHaveCount(0);
    await expect(row(53).getByRole("button", { name: "👍 1", exact: true })).toBeVisible();
    await expect(row(52).getByRole("group", { name })).toBeVisible();
    await expect(log.getByRole("article")).toHaveCount(50);
  } finally {
    preview.resolve();
    history.resolve();
    await grace.unroute(cards);
    await grace.unroute(list);
    await remove(katherine, file);
  }
});

test("CHAT-040: a failed card read can be retried without hiding text or restoring a removed attachment", async () => {
  const [, , grace, katherine] = accounts;
  const name = `Delayed file ${Date.now()}`;
  const room = await call<Conversation>(katherine, "chat.conversation.create", { kind: "space", name, people: [ids.grace] });
  const file = await make(katherine, "doc", name);
  const input = { conversation: room.id };
  await call(katherine, "chat.file.grant", { ...input, files: [file], to: "conversation", role: "viewer" });
  const post = await call<Message>(katherine, "chat.message.send", { ...input, text: "The original note", files: [file] });
  const cards = api("capabilities/chat.message.cards");
  const captured = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let attempts = 0;
  await grace.route(cards, async route => {
    if (++attempts === 1) {
      await route.fulfill({ status: 503, json: { code: "unavailable", message: "Card service unavailable." } });
      return;
    }
    const response = await route.fetch();
    captured.resolve();
    await release.promise;
    await route.fulfill({ response });
  });
  try {
    await openConversation(grace, room.id);
    await expect(message(timeline(grace), post.text)).toBeInViewport();
    await grace.getByRole("alert").getByRole("button", { name: "Try again" }).click();
    await captured.promise;
    await call(katherine, "chat.message.remove", { ...input, message: post.id });
    await expect(timeline(grace).getByText("Message removed")).toBeVisible();
    const finished = grace.waitForResponse(cards);
    release.resolve();
    await finished;
    await expect(timeline(grace).getByText("Message removed")).toBeVisible();
    await expect(timeline(grace).getByRole("group", { name })).toHaveCount(0);
    expect(attempts).toBe(2);
  } finally {
    release.resolve();
    await grace.unroute(cards);
    await remove(katherine, file);
  }
});

test("CHAT-122: switching back and reloading reuse an authorized timeline until an earlier message changes", async () => {
  const [, , grace, katherine] = accounts;
  const first = await call<Conversation>(katherine, "chat.conversation.create", { kind: "space", name: `First ${Date.now()}`, people: [ids.grace] });
  const second = await call<Conversation>(katherine, "chat.conversation.create", { kind: "space", name: `Second ${Date.now()}`, people: [ids.grace] });
  const original = await call<Message>(katherine, "chat.message.send", { conversation: first.id, text: "Original draft" });
  await call(katherine, "chat.message.send", { conversation: first.id, text: "Keep this preview" });
  await call(katherine, "chat.message.send", { conversation: second.id, text: "Other conversation" });
  await openConversation(grace, first.id);
  await expect(message(timeline(grace), original.text)).toBeVisible();
  const switchTo = (room: Conversation) => chatNav(grace).getByRole("link", { name: room.name }).click();
  const pendingMentions = api("capabilities/notifications.mention.pending");
  const secondNotice = grace.waitForResponse(pendingMentions);
  await switchTo(second);
  await secondNotice;
  await expect(message(timeline(grace), "Other conversation")).toBeVisible();
  const requests: string[] = [];
  let noticeReads = 0;
  const watch = (request: Request) => {
    if (request.url() === pendingMentions) noticeReads++;
    if (request.url() === api("capabilities/chat.message.list") || request.url() === api("capabilities/chat.conversation.get")) {
      if (request.postDataJSON().conversation === first.id) requests.push(request.url().split("/").at(-1)!);
    }
  };
  grace.on("request", watch);
  try {
    const firstNotice = grace.waitForResponse(pendingMentions);
    await switchTo(first);
    await firstNotice;
    await expect(message(timeline(grace), original.text)).toBeVisible();
    await expect(message(timeline(grace), "Other conversation")).toHaveCount(0);
    expect(noticeReads).toBe(1);
    expect(requests).toEqual(["chat.conversation.get"]);
    const catalogs = await grace.evaluate(url => performance.getEntriesByType("resource")
      .map(entry => decodeURIComponent(entry.name)).filter(name => name === url || name.startsWith(url + "?")), api("capabilities"));
    expect(catalogs).not.toContain(api("capabilities"));
    expect(catalogs.filter(url => url.includes("chat.summary.create"))).toHaveLength(0);
    requests.length = 0;
    // A full page load loses the in-memory copy. IndexedDB still needs the reader's current revision.
    await grace.reload();
    await expect(message(timeline(grace), original.text)).toBeVisible();
    expect(requests).not.toContain("chat.message.list");
    await grace.goto("about:blank");
    await call(katherine, "chat.message.edit", { conversation: first.id, message: original.id, text: "Revised offline" });
    const edited = grace.waitForResponse(api("capabilities/chat.message.list"));
    await openConversation(grace, first.id);
    expect((await (await edited).json()).messages.map((entry: Message) => entry.id)).toEqual([original.id]);
    await expect(message(timeline(grace), "Revised offline")).toBeVisible();
    await expect(message(timeline(grace), "Keep this preview")).toBeVisible();
    await expect(message(timeline(grace), original.text)).toHaveCount(0);
    expect(requests).toContain("chat.message.list");
  } finally {
    grace.off("request", watch);
  }
});

test("CHAT-122, CHAT-155: edits and removals during a delayed header survive opening and reloading", async () => {
  const [, , grace, katherine] = accounts;
  const create = (name: string) => call<Conversation>(katherine, "chat.conversation.create", { kind: "space", name, people: [ids.grace] });
  const room = await create(`Delayed ${Date.now()}`);
  const other = await create(`Nearby ${Date.now()}`);
  const conversation = room.id;
  const original = await call<Message>(katherine, "chat.message.send", { conversation, text: "Before correction" });
  const withdrawn = await call<Message>(katherine, "chat.message.send", { conversation, text: "Withdraw this" });
  await call(katherine, "chat.reaction.add", { conversation, message: original.id, emoji: "👍" });
  await openConversation(grace, conversation);
  await expect(message(timeline(grace), original.text)).toBeVisible();
  const switchTo = (target: Conversation) => chatNav(grace).getByRole("link", { name: target.name }).click();
  await switchTo(other);
  await expect(grace.getByRole("heading", { name: other.name })).toBeVisible();
  const header = api("capabilities/chat.conversation.get");
  const release = Promise.withResolvers<void>();
  await grace.route(header, async route => {
    if (route.request().postDataJSON().conversation !== conversation) return route.continue();
    const response = await route.fetch();
    await release.promise;
    await route.fulfill({ response });
  });
  const activity = () => grace.waitForResponse(response => {
    if (response.url() !== api("capabilities/chat.conversation.list")) return false;
    const filter = response.request().postDataJSON();
    return filter?.activityOnly && filter.ids?.includes(conversation);
  });
  try {
    const listed = grace.waitForResponse(response => response.url() === api("capabilities/chat.message.list") &&
      response.request().postDataJSON().conversation === conversation);
    await switchTo(room);
    expect((await (await listed).json()).messages).toEqual([]);
    // Wait for each live event to reach this browser before allowing the stale header through.
    await Promise.all([activity(), call(katherine, "chat.message.edit", { conversation, message: original.id, text: "Corrected entry" })]);
    await Promise.all([activity(), call(katherine, "chat.message.remove", { conversation, message: withdrawn.id })]);
    release.resolve();
    const check = async () => {
      await expect(message(timeline(grace), "Corrected entry")).toBeVisible();
      await expect(message(timeline(grace), original.text)).toHaveCount(0);
      await expect(message(timeline(grace), withdrawn.text)).toHaveCount(0);
    };
    await check();
    await grace.reload();
    await check();
  } finally {
    release.resolve();
    await grace.unroute(header);
  }
});

test("CHAT-122, CHAT-155: timeline storage expires, stays bounded across accounts and clears on sign-out", async ({ page }) => {
  const [, , , katherine] = accounts;
  const room = await call<Conversation>(katherine, "chat.conversation.create", { kind: "space", name: `Storage ${Date.now()}`, people: [ids.grace] });
  await call(katherine, "chat.message.send", { conversation: room.id, text: "Cache this page" });
  await signInAs(page, "Grace Hopper");
  await openConversation(page, room.id);
  const prefix = "open-workspace.chat.timelines.";
  const owner = JSON.stringify(["default", ids.grace]);
  const keys = () => page.evaluate(name => sessionStorage.getItem(name), prefix + owner);
  await expect.poll(keys).toBeTruthy();
  // Fill the origin with snapshots from another account. Only the keys and ages matter to eviction.
  const stored = (seed = false) => page.evaluate(async ({ seed, owner, id }) => {
    const opened = Promise.withResolvers<IDBDatabase>();
    const request = indexedDB.open("open-workspace-chat");
    request.onsuccess = () => opened.resolve(request.result);
    request.onerror = () => opened.reject(request.error);
    const db = await opened.promise;
    const done = Promise.withResolvers<IDBValidKey[]>();
    const tx = db.transaction("timelines", seed ? "readwrite" : "readonly");
    const store = tx.objectStore("timelines");
    if (seed) {
      const now = Date.now();
      store.put({ saved: now - 86_400_000 }, [owner, "expired"]);
      for (let i = 0; i < 50; i++) store.put({ saved: now - 60_000 + i }, ["other", String(i)]);
    }
    const all = store.getAllKeys();
    tx.oncomplete = () => done.resolve(all.result);
    tx.onabort = () => done.reject(tx.error);
    db.close();
    const rows = await done.promise;
    return { count: rows.length, current: rows.some(key => Array.isArray(key) && key[0] === owner && key[1] === id),
      others: rows.filter(key => Array.isArray(key) && key[0] === "other").length };
  }, { seed, owner, id: room.id });
  expect((await stored(true)).count).toBe(52);
  await page.reload();
  await expect(message(timeline(page), "Cache this page")).toBeVisible();
  await expect.poll(() => stored()).toEqual({ count: 50, current: true, others: 49 });
  await signInAs(page, "Ada Lovelace");
  await expect.poll(keys).toBeNull();
  await expect.poll(() => stored()).toEqual({ count: 49, current: false, others: 49 });
});

test("CHAT-122, CHAT-155: a slow direct conversation cannot replace the next room or restore cleared history", async () => {
  const [hedy, , grace] = accounts;
  const direct = await call<Conversation>(hedy, "chat.conversation.create", { kind: "direct", people: [ids.grace] });
  const room = await call<Conversation>(hedy, "chat.conversation.create", { kind: "space", name: `Destination ${Date.now()}`, people: [ids.grace] });
  const text = `Private draft ${Date.now()}`;
  await call(hedy, "chat.message.send", { conversation: direct.id, text });
  await call(hedy, "chat.message.send", { conversation: room.id, text: "Back here" });
  await openConversation(grace, room.id);
  await expect(message(timeline(grace), "Back here")).toBeVisible();
  const dm = chatNav(grace).locator(`a[href="#/chat/c/${direct.id}"]`);
  const url = api("capabilities/chat.conversation.get");
  // Leave the detail request pending until switching away cancels it.
  await grace.route(url, async route => {
    if (route.request().postDataJSON().conversation !== direct.id) await route.continue();
  });
  try {
    const page = grace.waitForRequest(request => request.url() === api("capabilities/chat.message.list") &&
      request.postDataJSON().conversation === direct.id);
    await dm.click();
    await page;
    await expect(grace.getByRole("heading", { name: "Hedy Lamarr" })).toBeVisible();
    await expect(message(timeline(grace), text)).toHaveCount(0);
    const canceled = grace.waitForEvent("requestfailed", request => request.url() === url &&
      request.postDataJSON().conversation === direct.id);
    await chatNav(grace).getByRole("link", { name: room.name }).click();
    await canceled;
    await expect(message(timeline(grace), "Back here")).toBeVisible();
  } finally {
    await grace.unroute(url);
  }
  await dm.click();
  await expect(message(timeline(grace), text)).toBeVisible();
  await grace.goto("about:blank");
  await call(grace, "chat.conversation.clear", { conversation: direct.id });
  await openConversation(grace, direct.id);
  await expect(timeline(grace).getByText("No messages yet")).toBeVisible();
  await expect(message(timeline(grace), text)).toHaveCount(0);
});

test("RT1: a focused timeline renders a live text once and fetches richer replies", async () => {
  const [, ada, grace] = accounts;
  const room = await call<Conversation>(ada, "chat.conversation.create", { kind: "space", name: `Focused ${Date.now()}`, people: [ids.grace] });
  let focused = false;
  let pages = 0;
  const sockets: WebSocket[] = [];
  const sent = ({ payload }: { payload: string | Buffer }) => {
    const frame = readLiveClientMessage(String(payload));
    if ("message" in frame && frame.message.type === "focus") focused = frame.message.view?.subject === room.id;
  };
  const watch = (socket: WebSocket) => {
    if (!socket.url().endsWith(LIVE_ROUTE)) return;
    sockets.push(socket);
    socket.on("framesent", sent);
  };
  const count = (request: Request) => {
    if (request.url() !== api("capabilities/chat.message.list")) return;
    const input = request.postDataJSON();
    if (input.conversation === room.id && input.after !== undefined) pages++;
  };
  grace.on("websocket", watch);
  grace.on("request", count);
  try {
    await grace.bringToFront();
    await openConversation(grace, room.id);
    await expect.poll(() => focused).toBe(true);
    // The initial subscription reconciles the time between opening the page
    // and connecting. Measure the next arrival once this cursor is visible.
    await call(ada, "chat.message.send", { conversation: room.id, text: "Initial synchronization" });
    await expect(message(timeline(grace), "Initial synchronization")).toBeVisible();
    pages = 0;
    const post = await call<Message>(ada, "chat.message.send", { conversation: room.id, text: "Visible on this device" });
    await expect(message(timeline(grace), post.text)).toBeVisible();
    await expect.poll(async () => (await call<{ readers: { id: string }[] }>(ada, "chat.receipt.list",
      { conversation: room.id, messages: [post.id] })).readers.map(reader => reader.id)).toContain(ids.grace);
    expect(pages).toBe(0);
    await call(ada, "chat.message.send", { conversation: room.id, quote: post.id, text: "This reply needs a page" });
    await expect(message(timeline(grace), "This reply needs a page")).toBeVisible();
    expect(pages).toBeGreaterThan(0);
  } finally {
    grace.off("request", count);
    grace.off("websocket", watch);
    for (const socket of sockets) socket.off("framesent", sent);
  }
});

test("RT1: a live message refreshes activity without fetching the room's people again", async () => {
  const [, ada, grace] = accounts;
  const room = await call<Conversation>(ada, "chat.conversation.create", { kind: "space", name: `Activity ${Date.now()}`, people: [ids.grace] });
  await openConversation(grace, room.id);
  await expect(chatNav(grace).getByRole("link", { name: room.name })).toBeVisible();
  const activity = grace.waitForResponse(response => {
    if (response.url() !== api("capabilities/chat.conversation.list")) return false;
    const filter = response.request().postDataJSON();
    return filter?.activityOnly && filter.ids?.includes(room.id);
  });
  await call(ada, "chat.message.send", { conversation: room.id, text: "Incoming live preview" });
  await expect(message(timeline(grace), "Incoming live preview")).toBeVisible();
  const rows = await (await activity).json() as { id: string; people?: unknown }[];
  const updated = rows.find(row => row.id === room.id);
  expect(updated).toBeDefined();
  expect(updated).not.toHaveProperty("people");
});

test("CHAT-014: quote in reply stays in the selected timeline and follows edits and removal", async () => {
  const [, ada, grace] = accounts;
  const room = await call<Conversation>(ada, "chat.conversation.create", { kind: "space", name: `Quotes ${Date.now()}`, people: [ids.grace] });
  const original = await call<Message>(ada, "chat.message.send", { conversation: room.id, text: "First agenda" });
  await openConversation(grace, room.id);
  const source = timeline(grace).locator(`[id="message-${original.id}"]`);
  async function quote(row: Locator) {
    await row.locator("[data-message-content]").hover();
    await row.getByRole("button", { name: "Quote in reply" }).click();
  }
  await quote(source);
  await grace.reload();
  await expect(grace.getByRole("button", { name: "Remove quote" })).toBeVisible();
  await expect(grace.locator(".ch-draft-quote")).toContainText("First agenda");
  await send(grace, "Noted for tomorrow.");
  const reply = message(timeline(grace), "Noted for tomorrow.");
  await expect(reply.getByRole("link", { name: /First agenda/ })).toHaveAttribute("href", new RegExp(original.id + "$"));
  await expect(thread(grace)).toHaveCount(0);
  await call(ada, "chat.message.edit", { conversation: room.id, message: original.id, text: "Updated agenda" });
  await expect(reply.getByRole("link", { name: /Updated agenda/ })).toBeVisible();
  await source.locator("[data-message-content]").hover();
  await source.getByRole("button", { name: "Reply in thread" }).click();
  const pane = thread(grace);
  await send(grace, "Inside this thread", "Reply in thread");
  await quote(message(pane, "Inside this thread"));
  await send(grace, "Only in the thread", "Reply in thread");
  await expect(message(pane, "Only in the thread").getByRole("link", { name: /Inside this thread/ })).toBeVisible();
  await expect(timeline(grace).getByText("Only in the thread", { exact: true })).toHaveCount(0);
  await call(ada, "chat.message.remove", { conversation: room.id, message: original.id });
  await expect(reply.getByText("Quoted message unavailable")).toBeVisible();
});

test("GAT-24: confirming an input-method candidate keeps the Chat draft until the next Enter", async () => {
  const [, ada, grace] = accounts;
  const room = await call<Conversation>(ada, "chat.conversation.create", { kind: "space", name: `Composition ${Date.now()}`, people: [ids.grace] });
  await openConversation(ada, room.id);
  const box = ada.getByRole("textbox", { name: "Message", exact: true });
  await box.focus();
  const input = await ada.context().newCDPSession(ada);
  try {
    const recipientMessages = async () => (await call<{ messages: Message[] }>(grace, "chat.message.list", { conversation: room.id })).messages.map(m => m.text);
    const delivered = await recipientMessages();
    for (const [candidate, committed] of [["にほん", "日本"], ["zhongwen", "中文"], ["한", "한국어"]]) {
      await input.send("Input.imeSetComposition", { text: candidate, selectionStart: candidate.length, selectionEnd: candidate.length });
      await expect(box).toHaveValue(candidate);
      await input.send("Input.insertText", { text: committed });
      // The input method may finish composition before its confirming Enter, which still reports key code 229.
      const confirming = { key: "Enter", code: "Enter", windowsVirtualKeyCode: 229, nativeVirtualKeyCode: 229 };
      await input.send("Input.dispatchKeyEvent", { ...confirming, type: "rawKeyDown" });
      await input.send("Input.dispatchKeyEvent", { ...confirming, type: "keyUp" });
      await expect(box).toHaveValue(committed);
      expect(await recipientMessages()).toEqual(delivered);
      await box.press("Enter");
      await expect(message(timeline(ada), committed)).toBeVisible();
      delivered.push(committed);
      await expect.poll(recipientMessages).toEqual(delivered);
    }
  } finally {
    await input.detach();
  }
});

test("CAT-01 and CAT-21: two members follow a thread live, in order, and a phone's width keeps the timeline's place", async () => {
  test.setTimeout(180_000);
  const [, ada, grace] = accounts;
  const name = `Launch ${Date.now()}`;
  // Ada makes the space from New chat, as in Google Chat.
  await visit(ada, "#/chat");
  await chatNav(ada).getByRole("button", { name: "New chat" }).click();
  await ada.getByRole("button", { name: "Create a space" }).click();
  const dialog = ada.getByRole("dialog", { name: "Create a space" });
  await dialog.getByLabel("Space name").fill(name);
  await dialog.getByRole("textbox", { name: "Add people by name or email" }).fill("Grace");
  await dialog.getByRole("option", { name: /Grace Hopper/ }).click();
  await dialog.getByRole("button", { name: "Create" }).click();
  await expect(ada.getByRole("heading", { name, exact: true })).toBeVisible();
  const header = ada.locator(".ch-conversation-head");
  const backHome = header.getByRole("link", { name: "Back to Home" });
  await expect(header).toHaveCSS("height", "65px");
  await expect(header.getByRole("heading", { name, exact: true })).toHaveCSS("font-size", "22px");
  const tile = header.locator(".ch-avatar.space");
  await expect(tile).toHaveCSS("width", "32px");
  await expect(tile).toHaveCSS("height", "32px");
  await expect(tile).toHaveCSS("border-radius", "8px");
  await expect(tile).toHaveCSS("background-color", "rgb(240, 244, 249)");
  await backHome.focus();
  await expect(backHome).toBeFocused();
  const room = /#\/chat\/c\/([^/]+)/.exec(ada.url())![1];
  // The media tests can already have used half of Ada's per-minute send allowance on this shard.
  for (let index = 0; index < 15; index++) await call(grace, "chat.message.send", { conversation: room, text: `Earlier ${index}` });
  await send(ada, "Ship on Friday?");
  await expect(message(timeline(ada), "Ship on Friday?")).toBeVisible();

  // Grace sees it live, opens the thread beside the timeline and answers; each sees the other's replies in order.
  await openConversation(grace, room);
  await expect(message(timeline(grace), "Ship on Friday?")).toBeVisible();
  const root = message(timeline(grace), "Ship on Friday?");
  const otherRoot = message(timeline(ada), "Ship on Friday?");
  const ownBubble = otherRoot.locator(".ch-bubble");
  const receivedBubble = root.locator(".ch-bubble");
  await expect(ownBubble).toHaveCSS("border-end-end-radius", "4px");
  await expect(receivedBubble).toHaveCSS("border-end-start-radius", "4px");
  expect((await ownBubble.boundingBox())!.x).toBeGreaterThan((await receivedBubble.boundingBox())!.x);
  await root.focus();
  const like = root.getByRole("button", { name: "React with 👍" });
  await like.press("Enter");
  await expect(otherRoot.getByRole("button", { name: "👍 1" })).toBeVisible();
  await expect(like).toHaveAttribute("aria-pressed", "true");
  await like.press("Space");
  await expect(otherRoot.getByRole("button", { name: "👍 1" })).toHaveCount(0);
  await expect(root.getByRole("link", { name: "Reply", exact: true })).toHaveCount(0);
  await root.getByRole("button", { name: "Reply in thread" }).press("Enter");
  await expect(thread(grace)).toBeVisible();
  await send(grace, "Yes, after the review", "Reply in thread");
  await expect(message(thread(grace), "Yes, after the review")).toBeVisible();
  const replyLink = otherRoot.getByRole("link", { name: /1 reply/ });
  await expect(replyLink).toBeVisible();
  // The new reply notification can cover the link while Ada is reading the timeline.
  await replyLink.press("Enter");
  await expect(message(thread(ada), "Yes, after the review")).toBeVisible();
  await send(ada, "Review is Thursday", "Reply in thread");
  await expect(message(thread(grace), "Review is Thursday")).toBeVisible();
  await send(grace, "Then Friday it is", "Reply in thread");
  for (const page of [ada, grace]) {
    await expect(thread(page).getByRole("article")).toHaveText([/Ship on Friday\?/, /Yes, after the review/, /Review is Thursday/, /Then Friday it is/]);
  }

  const graceFollowing = thread(grace).getByRole("button", { name: "Following", exact: true });
  await expect(thread(grace).getByRole("heading", { name: "Thread" })).toHaveCSS("font-size", "22px");
  await expect(thread(grace).getByRole("heading", { name: "Thread" })).toHaveCSS("line-height", "24px");
  await expect(graceFollowing).toHaveCSS("width", "107px");
  await expect(graceFollowing).toHaveCSS("height", "24px");
  await expect(graceFollowing).toHaveCSS("border-radius", "12px");
  await expect(graceFollowing).toHaveCSS("background-color", "rgb(194, 231, 255)");
  expect(await graceFollowing.evaluate(el => {
    const r = el.getBoundingClientRect();
    return el.contains(document.elementFromPoint(r.x + r.width / 2, r.top - 3))
      && el.contains(document.elementFromPoint(r.x + r.width / 2, r.bottom + 3));
  })).toBe(true);
  await graceFollowing.focus();
  await graceFollowing.press("Space");
  await expect(thread(grace).getByRole("button", { name: "Follow", exact: true })).toHaveAttribute("aria-pressed", "false");
  await expect(thread(ada).getByRole("button", { name: "Following", exact: true })).toHaveAttribute("aria-pressed", "true");
  await grace.reload();
  const follow = thread(grace).getByRole("button", { name: "Follow", exact: true });
  await expect(follow).toHaveAttribute("aria-pressed", "false");
  await follow.click();
  await expect(graceFollowing).toHaveAttribute("aria-pressed", "true");

  // On a phone's width the thread is a view of its own; going back finds the timeline where it was (CAT-21).
  for (let index = 0; index < 25; index++) await call(grace, "chat.message.send", { conversation: room, text: `Later ${index}` });
  await grace.setViewportSize({ width: 390, height: 800 });
  await openConversation(grace, room);
  const log = timeline(grace);
  const replies = message(log, "Ship on Friday?").getByRole("link", { name: /3 replies/ });
  // Keep the link away from the edges so the click itself does not scroll the timeline.
  await replies.evaluate(link => link.scrollIntoView({ block: "center" }));
  await expect(replies).toBeInViewport({ ratio: 1 });
  const before = await log.evaluate((element) => element.scrollTop);
  expect(before).toBeLessThan(await log.evaluate((element) => element.scrollHeight - element.clientHeight - 100));
  await replies.click();
  await expect(thread(grace)).toBeVisible();
  await expect(thread(grace).getByRole("heading", { name: "Thread" })).toHaveCSS("font-size", "16px");
  await expect(graceFollowing).toHaveCSS("height", "32px");
  await thread(grace).getByRole("link", { name: "Close thread" }).click();
  await expect(thread(grace)).toHaveCount(0);
  expect(Math.abs(await log.evaluate((element) => element.scrollTop) - before)).toBeLessThan(5);
  const phoneHeader = grace.locator(".ch-conversation-head");
  const phoneTitle = phoneHeader.getByRole("heading", { name, exact: true });
  for (const width of [390, 320]) {
    await grace.setViewportSize({ width, height: 844 });
    await expect(phoneTitle).toBeVisible();
    expect(await phoneTitle.evaluate(el => el.clientWidth)).toBeGreaterThan(150);
    const controls = phoneHeader.getByRole("button").or(phoneHeader.getByRole("link"));
    for (const control of await controls.all()) {
      expect(await control.evaluate(el => {
        const r = el.getBoundingClientRect();
        return el.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2));
      })).toBe(true);
    }
    expect(await grace.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
  }
  await expect(phoneTitle).toHaveCSS("font-size", "18px");
  const more = phoneHeader.getByRole("button", { name: "More options" });
  await more.click();
  await expect(phoneHeader.getByRole("button", { name: "View members" })).toBeVisible();
  await grace.keyboard.press("Escape");
  await expect(more).toBeFocused();
  await backHome.focus();
  await backHome.press("Enter");
  await expect(ada.getByRole("heading", { name: "Today", exact: true })).toBeVisible();
  await grace.setViewportSize({ width: 1440, height: 900 });
});

test("CAT-03: two signed-in devices are cut off within five seconds when their room membership ends", async ({ browser }) => {
  const [, ada, grace] = accounts;
  const other = await prepareAccounts(browser, "Grace Hopper");
  const second = other[1];
  try {
    const room = await call<Conversation>(ada, "chat.conversation.create", { kind: "space", name: "Cutoff " + Date.now(), people: [ids.grace] });
    const previous = "Before removal " + room.id;
    await call(ada, "chat.message.send", { conversation: room.id, text: previous });
    const devices = [grace, second];
    await Promise.all(devices.map(async page => {
      await openConversation(page, room.id);
      await expect(message(timeline(page), previous)).toBeVisible();
    }));
    const started = performance.now();
    await call(ada, "chat.member.remove", { conversation: room.id, user: ids.grace });
    const after = "After removal " + room.id;
    await call(ada, "chat.message.send", { conversation: room.id, text: after });
    await Promise.all(devices.map(async page => {
      await expect(page.getByRole("heading", { name: "You can't open this conversation" })).toBeVisible({ timeout: Math.max(1, 5000 - (performance.now() - started)) });
      expect(performance.now() - started).toBeLessThan(5000);
      const denied = await page.request.post(api("capabilities/chat.message.list"), { data: { conversation: room.id } });
      expect(denied.status()).toBe(404);
      await expect(page.getByText(after, { exact: true })).toHaveCount(0);
    }));
    // Sign in from a new device after removal. Its freshly issued session has the same room boundary.
    const fresh = await prepareAccounts(browser, "Grace Hopper");
    try {
      const denied = await fresh[1].request.post(api("capabilities/chat.message.list"), { data: { conversation: room.id } });
      expect(denied.status()).toBe(404);
    } finally {
      await closeAccounts(fresh);
    }
  } finally {
    await closeAccounts(other);
  }
});

test("CAT-10, CAT-11 and CAT-12: a mention on a reply with a workbook leads to the reply, the workbook, and back to the thread", async () => {
  test.setTimeout(240_000);
  const [, ada, grace] = accounts;
  const stamp = Date.now();
  const room = await call<Conversation>(ada, "chat.conversation.create", { kind: "space", name: `Budget ${stamp}`, people: [ids.grace] });
  const book = await make(ada, "sheet", `Q3 budget ${stamp}`);
  const root = await call<Message>(ada, "chat.message.send", { conversation: room.id, text: "Budget review" });
  await call(ada, "chat.file.grant", { conversation: room.id, files: [book], to: "conversation", role: "editor" });
  const reply = await call<Message>(ada, "chat.message.send", {
    conversation: room.id, thread: root.id, text: `@Grace Hopper the workbook ${stamp}`, files: [book], mentions: [{ ref: personRef(ids.grace, room.id), start: 0, length: 13 }],
  });
  // The notification names the reply; opening it shows the conversation, the thread and that reply (CAT-10).
  const told = async () => (await call<{ conversation: string; thread?: string; message: string }[]>(grace, "chat.notification.list")).find((entry) => entry.message === reply.id);
  await expect.poll(async () => { const found = await told(); return found && [found.conversation, found.thread]; }).toEqual([room.id, root.id]);
  await visit(grace, "#/chat/mentions");
  await grace.getByRole("link", { name: new RegExp(`the workbook ${stamp}`) }).click();
  await expect(thread(grace)).toBeVisible();
  const shown = message(thread(grace), `the workbook ${stamp}`);
  await expect(shown).toBeVisible();
  await expect(shown.getByRole("group", { name: `Q3 budget ${stamp}` })).toBeVisible();

  // Opening a workbook leaves the thread and its unsent reply in place (CAT-12).
  await thread(grace).getByRole("textbox", { name: "Reply in thread" }).fill("Looking now");
  const opening = grace.waitForEvent("popup");
  await shown.getByRole("link", { name: `Q3 budget ${stamp}`, exact: true }).click();
  const workbook = await opening;
  await expect(workbook).toHaveURL(new RegExp(`#/file/${book}\\?from=`));
  await expect(thread(grace).getByRole("textbox", { name: "Reply in thread" })).toHaveValue("Looking now");

  // The workbook still links back to the original thread after a reload (CAT-11).
  await workbook.reload();
  await expect(workbook.getByRole("textbox", { name: "File name" })).toHaveValue(`Q3 budget ${stamp}`);
  await workbook.getByRole("link", { name: "Back to thread" }).click();
  await expect(message(thread(workbook), `the workbook ${stamp}`)).toBeVisible();
  await workbook.close();
  await expect(thread(grace)).toBeVisible();
  await expect(shown).toBeVisible();
  await thread(grace).getByRole("textbox", { name: "Reply in thread" }).fill("Numbers look right");
  await thread(grace).getByRole("textbox", { name: "Reply in thread" }).press("Enter");
  const replies = await call<{ messages: Message[] }>(ada, "chat.message.list", { conversation: room.id, thread: root.id });
  await expect.poll(async () => (await call<{ messages: Message[] }>(ada, "chat.message.list", { conversation: room.id, thread: root.id })).messages.map((entry) => entry.text))
    .toContain("Numbers look right");
  expect(replies.messages[0].thread).toBe(root.id);
  await remove(ada, book);
});

test("CAT-13 and CAT-14: unread replies of two threads stay apart, and the launcher counts the conversation once", async () => {
  test.setTimeout(180_000);
  const [, ada, grace] = accounts;
  const room = await call<Conversation>(ada, "chat.conversation.create", { kind: "space", name: `Threads ${Date.now()}`, people: [ids.grace] });
  const first = await call<Message>(ada, "chat.message.send", { conversation: room.id, text: "Topic one" });
  const second = await call<Message>(ada, "chat.message.send", { conversation: room.id, text: "Topic two" });
  for (const root of [first, second]) {
    await call(grace, "chat.thread.follow", { conversation: room.id, thread: root.id, following: true });
    await call(ada, "chat.message.send", { conversation: room.id, thread: root.id, text: `A reply to ${root.text}` });
  }
  // Grace reads the main timeline: the replies stay unread, and the launcher counts the conversation once (CAT-14).
  await openConversation(grace, room.id);
  await expect(message(timeline(grace), "Topic one").getByLabel("1 unread reply")).toBeVisible();
  await expect(message(timeline(grace), "Topic two").getByLabel("1 unread reply")).toBeVisible();
  const row = chatNav(grace).locator(".ch-nav-row").filter({ has: grace.getByRole("link", { name: new RegExp(room.name) }) });
  const dot = row.getByRole("button", { name: "2 threads with unread replies" });
  await grace.bringToFront();
  await dot.hover();
  await expect(grace.getByRole("tooltip")).toHaveText("2 threads with unread replies");
  await dot.click();
  const browser = grace.getByRole("dialog", { name: `Threads in ${room.name}` });
  for (const name of ["Following", "Unread"]) {
    await expect(browser.getByRole("button", { name, exact: true })).toHaveAttribute("aria-pressed", "true");
  }
  await expect(browser.getByRole("link")).toHaveCount(2);
  await expect(browser.getByRole("link").first()).toContainText(second.text);
  await grace.keyboard.press("Escape");
  await grace.locator(".popover.apps").getByRole("button", { name: "Apps", exact: true }).click();
  const unread = await call<{ conversations: number }>(grace, "chat.unread.get");
  await expect(grace.locator(".apps-card").getByRole("link", { name: /Chat/ }).getByLabel(`${unread.conversations} unread`)).toBeVisible();
  await grace.keyboard.press("Escape");
  // Opening one thread leaves the other unread, and the thread badge stays (CAT-13).
  await message(timeline(grace), "Topic one").getByRole("link", { name: /1 reply/ }).click();
  await expect(message(thread(grace), "A reply to Topic one")).toBeVisible();
  const remaining = row.getByRole("button", { name: "1 thread with unread replies" });
  await expect(remaining).toBeVisible();
  await expect(message(timeline(grace), "Topic two").getByLabel("1 unread reply")).toBeVisible();
  await expect(message(timeline(grace), "Topic one").getByLabel("1 unread reply")).toHaveCount(0);
  await remaining.click();
  await expect(browser.getByRole("link")).toHaveCount(1);
  await browser.getByRole("link", { name: /Topic two/ }).click();
  await expect(message(thread(grace), "A reply to Topic two")).toBeVisible();
  await expect(remaining).toHaveCount(0);
});

test("CHAT-031: the drawer and Home mark a direct conversation or one Home thread read in place", async ({}, info) => {
  const [, ada, grace] = accounts;
  const { id: conversation } = await call<Conversation>(ada, "chat.conversation.create", { kind: "direct", people: [ids.grace] });
  const send = (text: string, thread?: string) => call<Message>(ada, "chat.message.send", { conversation, text, thread });
  const topic = await send(`Review ${Date.now()}`);
  await call(grace, "chat.thread.follow", { conversation, thread: topic.id, following: true });
  await send("Initial reply", topic.id);
  await call(grace, "chat.read.mark", { conversation });
  await visit(grace, "#/chat");
  const row = chatNav(grace).locator(".ch-nav-row").filter({ has: grace.locator(`a[href="#/chat/c/${conversation}"]`) });
  const dot = row.getByRole("button", { name: "1 thread with unread replies" });
  await expect(dot).toBeVisible();
  await dot.click({ button: "right" });
  await expect(row.getByRole("button", { name: "Pin", exact: true })).toBeVisible();
  await expect(row.getByRole("button", { name: /^(Star|Remove star)$/ })).toHaveCount(0);
  await info.attach("Home drawer menu", { body: await row.locator(".popover-items").screenshot({ animations: "disabled" }), contentType: "image/png" });
  await row.getByRole("button", { name: "Mark all as read" }).click();
  await expect(dot).toHaveCount(0);
  await send("Another reply", topic.id);
  await expect(dot).toBeVisible();
  const home = grace.getByRole("region", { name: "Home", exact: true });
  const reply = home.locator(`a[href^="#/chat/c/${conversation}/t/${topic.id}"]`);
  await expect(reply).toContainText("Another reply");
  const topicRow = reply.locator("..");
  await grace.bringToFront();
  await reply.click({ button: "right" });
  await expect(home.locator(".popover.open")).toHaveCount(0);
  await grace.keyboard.press("Escape");
  await reply.hover();
  const read = topicRow.getByRole("button", { name: "Mark as read", exact: true });
  await expect(read).toBeVisible();
  await info.attach("Home thread actions", { body: await topicRow.screenshot(), contentType: "image/png" });
  await read.click();
  await expect(dot).toHaveCount(0);
  await topicRow.getByRole("button", { name: "Mark as unread" }).click();
  await expect(dot).toBeVisible();
  await send("Latest reply", topic.id);
  const last = await send(`Action items ${Date.now()}`);
  const main = home.getByRole("link").filter({ hasText: last.text });
  await main.hover();
  const mainRow = main.locator("..");
  await mainRow.getByRole("button", { name: "Mark as read", exact: true }).click();
  await expect(dot).toBeVisible();
  await expect(reply).toHaveClass(/unread/);
  // Unfollowing hides the drawer dot, but the unread row on Home still belongs to this conversation.
  await call(grace, "chat.thread.follow", { conversation, thread: topic.id, following: false });
  await expect(dot).toHaveCount(0);
  await expect(reply).toHaveClass(/unread/);
  await mainRow.getByRole("button", { name: /Conversation options/ }).click();
  await expect(home.getByRole("button", { name: "Mark all as read" })).toBeVisible();
  await expect(mainRow.getByRole("button", { name: "Open chat in a pop-up" })).toBeVisible();
  await expect(mainRow.getByText("Move conversation", { exact: true })).toBeVisible();
  await info.attach("Home conversation menu", { body: await mainRow.locator(".popover-items").screenshot({ animations: "disabled" }), contentType: "image/png" });
  await mainRow.locator("summary").filter({ hasText: /^Mute/ }).click();
  await mainRow.getByRole("button", { name: "30 minutes" }).click();
  const resume = mainRow.getByRole("button", { name: /Resume notifications/ });
  await expect(resume).toBeVisible();
  await resume.click();
  await expect(mainRow.locator("summary").filter({ hasText: /^Mute/ })).toBeVisible();
  await home.getByRole("button", { name: "Mark all as read" }).click();
  await expect(row.locator(".ch-badge, .ch-dot")).toHaveCount(0);
  await expect(reply).toContainText("Latest reply");
  await expect(reply).not.toHaveClass(/unread/);
  await expect(grace).toHaveURL(/#\/chat$/);
});

test("CHAT-155: private direct controls hide, block, unblock and delete only my history", async ({}, info) => {
  const [, ada, grace] = accounts;
  const { id: conversation } = await call<Conversation>(ada, "chat.conversation.create", { kind: "direct", people: [ids.grace] });
  const original = `Before hiding ${Date.now()}`;
  const post = (text: string) => call(ada, "chat.message.send", { conversation, text });
  await post(original);
  await visit(grace, "#/chat");
  const row = chatNav(grace).locator(".ch-nav-row").filter({ has: grace.locator(`a[href="#/chat/c/${conversation}"]`) });
  const options = async (item: Locator) => {
    await item.hover();
    await item.getByRole("button", { name: /Conversation options/ }).click();
  };
  const home = grace.getByRole("region", { name: "Home", exact: true });
  const main = home.getByRole("link").filter({ hasText: original });
  await options(main.locator(".."));
  await main.locator("..").getByRole("button", { name: "Hide conversation" }).click();
  await expect(row).toHaveCount(0);
  await expect(main).toHaveCount(0);
  await post("Welcome back");
  await expect(row).toBeVisible();
  await openConversation(grace, conversation);
  await expect(message(timeline(grace), original)).toBeVisible();
  const dialog = grace.getByRole("dialog", { name: /^(Block Ada|Delete this conversation)/ });
  const action = (name: string) => row.getByRole("button", { name, exact: true });
  await options(row);
  await info.attach("Home DM menu", { body: await row.locator(".popover-items").screenshot({ animations: "disabled" }), contentType: "image/png" });
  await action("Block").click();
  await expect(dialog).toContainText("direct messages");
  await info.attach("Home DM block", { body: await dialog.screenshot({ animations: "disabled" }), contentType: "image/png" });
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await expect(grace.getByRole("textbox", { name: "Message", exact: true })).toBeVisible();
  await options(row);
  await action("Block").click();
  try {
    await dialog.getByRole("button", { name: "Block", exact: true }).click();
    await expect(grace.getByText(/You blocked Ada/)).toBeVisible();
    const shared = await call<Conversation>(ada, "chat.conversation.create", { kind: "space", name: `Shared ${Date.now()}`, people: [ids.grace] });
    const hiddenPost = `Hidden in the space ${Date.now()}`;
    const sharedPost = await call<Message>(ada, "chat.message.send", { conversation: shared.id, text: hiddenPost });
    await openConversation(grace, shared.id);
    const hidden = timeline(grace).locator(`[data-message="${sharedPost.id}"]`);
    await expect(hidden).toContainText("Message from a blocked person");
    await expect(timeline(grace).getByRole("button", { name: "Show message" })).toHaveCount(1);
    await expect(timeline(grace)).not.toContainText(hiddenPost);
    await hidden.getByRole("button", { name: "Show message" }).click();
    await expect(message(timeline(grace), hiddenPost)).toBeVisible();
    await row.getByRole("link").click();
    await grace.getByRole("button", { name: "Unblock", exact: true }).click();
    await expect(grace.getByRole("textbox", { name: "Message", exact: true })).toBeVisible();
  } finally {
    await call(grace, "chat.preference.update", { conversation, blocked: false });
  }
  await options(row);
  await action("Delete conversation").click();
  await expect(dialog).toContainText("permanently");
  await info.attach("Home DM delete", { body: await dialog.screenshot({ animations: "disabled" }), contentType: "image/png" });
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await expect(message(timeline(grace), original)).toBeVisible();
  await options(row);
  await action("Delete conversation").click();
  await dialog.getByRole("button", { name: "Delete", exact: true }).click();
  await expect(row).toHaveCount(0);
  await post("New history");
  await expect(row).toBeVisible();
  await row.getByRole("link").click();
  await expect(message(timeline(grace), "New history")).toBeVisible();
  await expect(message(timeline(grace), original)).toHaveCount(0);
  await openConversation(ada, conversation);
  await expect(message(timeline(ada), original)).toBeVisible();
});

test("CHAT-032: direct notifications offer On and Off, and ignoring preserves the choice", async ({ page }) => {
  const [, ada, grace] = accounts;
  const { id } = await call<Conversation>(ada, "chat.conversation.create", { kind: "direct", people: [ids.grace] });
  const original = await call<{ notify: string; muted: boolean }>(ada, "chat.conversation.get", { conversation: id });
  await signInAs(page, "Ada Lovelace");
  await workIn(page);
  try {
    await call(page, "chat.preference.update", { conversation: id, notify: "default", muted: false });
    await openConversation(page, id);
    const menu = page.locator(".ch-conversation-menu");
    await menu.locator(".popover-trigger").click();
    await expect(menu.getByRole("radio")).toHaveCount(2);
    await expect(menu.getByRole("radio", { name: "On", exact: true })).toBeChecked();
    await menu.getByRole("radio", { name: "Off", exact: true }).check();
    await expect(menu.locator(".ch-notify")).toHaveAttribute("aria-busy", "false");
    await visit(page, "#/chat");
    const direct = chatNav(page).locator('[data-section="direct"]');
    await direct.locator(".ch-section-head").hover();
    await direct.getByRole("button", { name: "Section options for Direct messages" }).click();
    await direct.getByRole("button", { name: "Show all", exact: true }).click();
    const row = direct.locator(".ch-nav-row").filter({ has: page.locator(`a[href="#/chat/c/${id}"]`) });
    const home = page.locator(`a.ch-row[href="#/chat/c/${id}?pane=home"]`);
    const silent = await call<Message>(grace, "chat.message.send", { conversation: id, text: "Still in Home with notifications off" });
    await expect(home).toContainText("Still in Home");
    expect((await call<{ message: string }[]>(page, "chat.notification.list")).some(entry => entry.message === silent.id)).toBe(false);
    await expect(row.getByRole("link")).toHaveClass(/unread/);
    await row.click({ button: "right" });
    await row.locator("summary").filter({ hasText: /^Notifications/ }).click();
    await expect(row.getByRole("radio")).toHaveCount(2);
    const off = row.getByRole("radio", { name: "Off", exact: true });
    await expect(off).toBeChecked();
    await row.getByRole("button", { name: "Ignore conversation" }).click();
    await expect(row.getByRole("link")).toHaveAttribute("data-ignored", "true");
    await expect(home).toHaveCount(0);
    await page.reload();
    await expect(row.getByRole("link")).not.toHaveClass(/unread/);
    await row.click({ button: "right" });
    await row.locator("summary").filter({ hasText: /^Notifications/ }).click();
    await expect(off).toBeDisabled();
    await row.getByRole("button", { name: "Stop ignoring" }).click();
    await expect(home).toContainText("Still in Home");
    await expect(off).toBeEnabled();
    await expect(off).toBeChecked();
    await row.getByRole("radio", { name: "On", exact: true }).check();
    await expect(row.locator(".ch-notify")).toHaveAttribute("aria-busy", "false");
    await expect.poll(() => call(page, "chat.conversation.get", { conversation: id })).toMatchObject({ muted: false, notify: "all" });
  } finally {
    await call(ada, "chat.preference.update", { conversation: id, notify: original.notify, muted: original.muted });
  }
});

test("CHAT-031: ignored spaces stay quiet in the drawer and only followed topics appear on Home", async () => {
  const [, ada, grace] = accounts;
  const create = (name: string) => call<Conversation>(ada, "chat.conversation.create", { kind: "space", name, people: [ids.grace] });
  const room = await create("Workshop planning");
  const other = await create("Team news");
  const post = (text: string, thread?: string) => call<Message>(grace, "chat.message.send", { conversation: room.id, thread, text });
  try {
    await post("Initial agenda");
    await visit(ada, "#/chat");
    const spaces = chatNav(ada).locator('[data-section="spaces"]');
    const link = spaces.locator(`a[href="#/chat/c/${room.id}"]`);
    const rows = spaces.locator(".ch-nav-item").filter({ hasText: /Workshop planning|Team news/ });
    const home = ada.locator(`a.ch-row[href^="#/chat/c/${room.id}"]`);
    await expect(home).toContainText("Initial agenda");
    await expect(rows.first()).toContainText(room.name);
    await link.click({ button: "right" });
    await spaces.locator("summary").filter({ hasText: /^Notifications/ }).click();
    await spaces.getByRole("button", { name: "Ignore conversation" }).click();
    await expect(link).toHaveAttribute("data-ignored", "true");
    await ada.keyboard.press("Escape");
    await expect(home).toHaveCount(0);
    const unreadOnly = spaces.getByRole("switch");
    await unreadOnly.click();
    await expect(link).toHaveCount(0);
    const skipped = await post("Unfollowed agenda");
    await post("Not following this reply", skipped.id);
    const root = await post("Review the agenda");
    await call(ada, "chat.thread.follow", { conversation: room.id, thread: root.id, following: true });
    await post("Following this reply", root.id);
    await expect(home).toContainText("Review the agenda");
    const mention = await call<Message>(grace, "chat.message.send", {
      conversation: room.id, text: "@Ada Lovelace please confirm", mentions: [{ ref: personRef(ids.ada, room.id), start: 0, length: 13 }],
    });
    await expect(link.locator(".ch-badge.mention")).toBeVisible();
    expect((await call<{ message: string }[]>(ada, "chat.notification.list")).some(entry => entry.message === mention.id)).toBe(false);
    await expect(link.locator(".ch-badge:not(.mention), .ch-dot")).toHaveCount(0);
    await expect(link).not.toHaveClass(/unread/);
    await unreadOnly.click();
    await expect(rows.first()).toContainText(other.name);
    await expect(home).toHaveCount(1);
    await expect(home).toHaveAttribute("href", new RegExp(`/t/${root.id}`));
    await expect(home).not.toContainText("please confirm");
    await ada.locator(".ch-list-head").getByRole("switch").check();
    await expect(home).toHaveClass(/unread/);
    await home.click();
    await expect(thread(ada)).toContainText("Following this reply");
    await visit(ada, "#/chat");
    await expect(home).toContainText("Review the agenda");
    await call(ada, "chat.thread.follow", { conversation: room.id, thread: root.id, following: false });
    await expect(home).toHaveCount(0);
    await link.click({ button: "right" });
    await spaces.locator("summary").filter({ hasText: /^Notifications/ }).click();
    await spaces.getByRole("button", { name: "Stop ignoring" }).click();
    await expect(home).toHaveCount(3);
    await expect(home.filter({ hasText: "please confirm" })).toHaveCount(1);
    await expect(rows.first()).toContainText(room.name);
  } finally {
    for (const conversation of [room.id, other.id]) await call(ada, "chat.conversation.delete", { conversation });
  }
});

test("group header offers threads and files, groups its menu and saves notification preferences", async () => {
  const [, ada] = accounts;
  const group = await call<Conversation>(ada, "chat.conversation.create", { kind: "group", people: [ids.grace, ids.katherine] });
  await openConversation(ada, group.id);
  const header = ada.locator(".ch-conversation-head");
  const more = header.getByRole("button", { name: "More options" });
  const formatting = ada.getByRole("button", { name: "Formatting options", exact: true });
  await expect(formatting).toHaveText("");
  await ada.bringToFront();
  // An incoming notification can move the composer out from under the pointer during the tooltip delay.
  await expect(async () => {
    await formatting.hover();
    await expect(ada.getByRole("tooltip", { name: "Formatting options" })).toBeVisible({ timeout: 1000 });
  }).toPass({ timeout: 5000 });
  await formatting.click();
  await expect(ada.getByRole("toolbar", { name: "Formatting options" })).toBeVisible();
  await formatting.click();
  await expect(header.getByRole("link", { name: /Search/i })).toHaveCount(0);
  const sharedFiles = header.getByRole("button", { name: "Shared files", exact: true });
  await expect(sharedFiles).toHaveText("");
  await expect(sharedFiles).toHaveAttribute("title", "Shared files");
  await sharedFiles.click();
  const filesPanel = ada.getByRole("complementary", { name: "Shared files", exact: true });
  await expect(filesPanel).toBeVisible();
  await filesPanel.getByRole("button", { name: "Close" }).click();
  await expect(ada.locator(".ch-bar").getByRole("button", { name: /Do not disturb/ })).toHaveCount(0);
  const threads = header.getByRole("button", { name: "View all threads", exact: true });
  await expect(threads).toHaveAttribute("title", "View all threads");
  await expect(threads).toHaveAttribute("aria-pressed", "false");
  const icon = threads.locator("svg path");
  const outline = await icon.getAttribute("d");
  await threads.click();
  await expect(threads).toHaveAttribute("aria-pressed", "true");
  await expect(icon).not.toHaveAttribute("d", outline!);
  await ada.getByRole("complementary", { name: "Threads", exact: true }).getByRole("button", { name: "Close" }).click();
  await expect(threads).toHaveAttribute("aria-pressed", "false");
  await expect(icon).toHaveAttribute("d", outline!);
  await more.click();
  const menu = header.locator(".ch-conversation-menu");
  const star = menu.getByRole("button", { name: "Star", exact: true });
  const pin = menu.getByRole("button", { name: "Pin conversation", exact: true });
  await expect(star).toHaveAttribute("aria-pressed", "false");
  await star.click();
  await expect(menu.getByRole("button", { name: "Remove star" })).toHaveAttribute("aria-pressed", "true");
  await expect(pin).toHaveAttribute("aria-pressed", "false");
  await pin.click();
  await expect(menu.getByRole("button", { name: "Unpin conversation" })).toHaveAttribute("aria-pressed", "true");
  await ada.reload();
  await more.click();
  await menu.getByRole("button", { name: "Unpin conversation" }).click();
  await menu.getByRole("button", { name: "Remove star" }).click();
  await expect(pin).toHaveAttribute("aria-pressed", "false");
  await expect(star).toHaveAttribute("aria-pressed", "false");
  const settings = menu.getByRole("group", { name: "Conversation notifications" });
  await expect(settings).toBeVisible();
  const notificationBox = await settings.boundingBox();
  const starBox = await star.boundingBox();
  const pinBox = await pin.boundingBox();
  expect(starBox!.y).toBeGreaterThanOrEqual(notificationBox!.y + notificationBox!.height);
  expect(pinBox!.y).toBeGreaterThanOrEqual(starBox!.y + starBox!.height);
  await expect(menu.locator("details")).toHaveCount(0);
  await expect(menu.locator(".ch-menu-group:last-child > button")).toHaveText(["Leave group chat"]);
  await expect(menu.getByRole("button", { name: "View members" })).toHaveCount(0);
  await expect(settings.getByRole("button", { name: /minute|hour|Pause/ })).toHaveCount(0);
  await settings.getByRole("radio", { name: "All", exact: true }).check();
  await expect(settings).toHaveAttribute("aria-busy", "false");
  await settings.getByRole("button", { name: "Ignore conversation", exact: true }).click();
  await expect(settings).toHaveAttribute("aria-busy", "false");
  await ada.reload();
  await more.click();
  await expect(settings.getByRole("radio", { name: "All" })).toBeChecked();
  await settings.getByRole("button", { name: "Stop ignoring" }).click();
  await expect(settings).toHaveAttribute("aria-busy", "false");
  await expect(settings.getByRole("radio", { name: "All" })).toBeEnabled();
  await settings.getByRole("radio", { name: "Off" }).check();
  await expect(settings).toHaveAttribute("aria-busy", "false");
  await ada.reload();
  await more.click();
  await expect(settings.getByRole("radio", { name: "Off" })).toBeChecked();
  await expect(settings).toContainText("Nothing. Mentions are still marked.");
  await expect(ada.getByRole("dialog", { name: "Conversation notifications" })).toHaveCount(0);
  await settings.getByRole("radio", { name: "Default" }).check();
  await expect(settings).toHaveAttribute("aria-busy", "false");
  // Pauses set by older clients remain reversible without exposing a new duration picker.
  await call(ada, "chat.preference.update", { conversation: group.id, conversationPausedUntil: Date.now() + 3_600_000 });
  await ada.reload();
  await more.click();
  await expect(settings.getByRole("status")).toContainText("Paused until");
  await settings.getByRole("button", { name: "Resume notifications" }).click();
  await expect(settings).toHaveAttribute("aria-busy", "false");
  await expect(settings.getByRole("button", { name: "Ignore conversation" })).toBeVisible();
  await ada.keyboard.press("Escape");
});

test("CHAT-032: Do not disturb opens outside the account menu, counts down and expires across Chat", async ({ page }) => {
  await signInAs(page, "Ada Lovelace");
  await workIn(page);
  await page.clock.install();
  const account = page.locator(".ch-bar .account > .popover-trigger");
  const entry = page.locator(".ch-quiet-menu");
  const dialog = page.getByRole("dialog", { name: "Do not disturb", exact: true });
  const preferences = () => call<{ pausedUntil: number | null }>(page, "chat.preference.update");
  const initial = await preferences();
  try {
    await visit(page, "#/chat");
    const second = await page.context().newPage();
    await visit(second, "#/chat");
    await second.locator(".ch-bar .account > .popover-trigger").click();
    const otherEntry = second.locator(".ch-quiet-menu");
    await expect(otherEntry).toHaveText("Do not disturb");
    await account.click();
    await expect(entry.getByRole("button")).toHaveCount(1);
    await expect(entry.getByRole("radio")).toHaveCount(0);
    await entry.getByRole("button").press("Enter");
    await expect(entry).toBeHidden();
    await expect(dialog.getByRole("radio")).toHaveCount(7);
    for (const label of ["30 minutes", "1 hour", "2 hours", "4 hours", "8 hours", "24 hours"]) {
      await expect(dialog.getByText(label, { exact: true })).toBeVisible();
    }
    await expect(dialog.getByText(/^Until .*\d:\d\d/)).toHaveCount(6);
    await dialog.getByRole("radio", { name: /Until a specific time/ }).check();
    await dialog.getByRole("button", { name: "Turn on" }).click();
    await expect(dialog.getByRole("alert")).toContainText("valid future time");
    await dialog.getByLabel(/End time/).fill("2000-01-01T10:00");
    await dialog.getByRole("button", { name: "Turn on" }).click();
    await expect(dialog.getByRole("alert")).toContainText("valid future time");
    await dialog.getByRole("radio", { name: /^30 minutes/ }).check();
    await dialog.getByRole("button", { name: "Turn on" }).click();
    await expect(dialog).toBeHidden();
    await expect(account.locator(".ch-account-moon")).toBeVisible();
    await expect(otherEntry).toContainText("About 30 min left");
    await second.close();
    const saved = (await preferences()).pausedUntil;
    expect(saved).toBeGreaterThan(Date.now() + 29 * 60_000);
    await page.reload();
    await expect(account).toHaveAccessibleName(/Do not disturb is on/);
    await account.click();
    await expect(entry).toContainText("About 30 min left");
    await page.clock.fastForward(5 * 60_000);
    await expect(entry).toContainText("About 25 min left");
    // The second row of search must leave the account panel and its close button reachable on phones.
    await page.keyboard.press("Escape");
    await page.setViewportSize({ width: 390, height: 844 });
    await account.click();
    await page.locator(".ch-bar .account-close").click();
    await expect(entry).toBeHidden();
    await account.click();
    await entry.getByRole("button").click();
    await dialog.getByRole("radio", { name: /^2 hours/ }).check();
    await dialog.getByRole("button", { name: "Cancel" }).click();
    expect((await preferences()).pausedUntil).toBe(saved);
    await page.clock.fastForward(25 * 60_000);
    await expect(account.locator(".ch-account-moon")).toHaveCount(0);
    await account.click();
    await expect(entry.getByRole("button", { name: "Do not disturb", exact: true })).toBeVisible();
  } finally {
    await call(page, "chat.preference.update", { pausedUntil: initial.pausedUntil });
  }
});

test("CHAT-032: a custom Chat pause respects the reader's zone and can be ended early in Chinese", async () => {
  const [, , grace] = accounts;
  const preferences = () => call<{ context: { timeZone: string }; preferences: { uiLocale: { version: number; own?: string } } }>(grace, "localization.preferences.get");
  const before = await preferences();
  const previous = (await call<{ pausedUntil: number | null }>(grace, "chat.preference.update")).pausedUntil;
  const account = grace.locator(".ch-bar .account > .popover-trigger");
  const entry = grace.locator(".ch-quiet-menu");
  const dialog = grace.getByRole("dialog", { name: "免打扰", exact: true });
  try {
    await call(grace, "localization.preferences.update", { changes: { uiLocale: { value: "zh-CN", expectedVersion: before.preferences.uiLocale.version } } });
    await visit(grace, "#/chat");
    await account.click();
    await entry.getByRole("button").click();
    await dialog.getByRole("radio", { name: "指定结束时间" }).check();
    const end = dialog.getByLabel(/^结束时间/);
    await end.fill("2000-01-01T10:00");
    await dialog.getByRole("button", { name: "开启" }).click();
    await expect(dialog.getByRole("alert")).toContainText("未来时间");
    const deadline = (Math.floor(Date.now() / 60_000) + 90) * 60_000;
    await end.fill(createTimeService().toLocal(instant(deadline), before.context.timeZone).slice(0, 16));
    await dialog.getByRole("button", { name: "开启" }).click();
    await expect(dialog).toBeHidden();
    expect((await call<{ pausedUntil: number }>(grace, "chat.preference.update")).pausedUntil).toBe(deadline);
    await account.click();
    await expect(entry).toContainText(/还剩约 1 小时 \d+ 分钟/);
    await entry.getByRole("button").click();
    await dialog.getByRole("radio", { name: /^2 小时/ }).check();
    await dialog.getByRole("button", { name: "更新" }).click();
    await expect(dialog).toBeHidden();
    await account.click();
    await expect(entry).toContainText("还剩约 2 小时");
    await entry.getByRole("button").click();
    await dialog.getByRole("button", { name: "恢复通知" }).click();
    await expect(dialog).toBeHidden();
    expect((await call<{ pausedUntil: number | null }>(grace, "chat.preference.update")).pausedUntil).toBeNull();
    await expect(account.locator(".ch-account-moon")).toHaveCount(0);
  } finally {
    await call(grace, "chat.preference.update", { pausedUntil: previous });
    const version = (await preferences()).preferences.uiLocale.version;
    if (before.preferences.uiLocale.own) await call(grace, "localization.preferences.update", { changes: { uiLocale: { value: before.preferences.uiLocale.own, expectedVersion: version } } });
    else await call(grace, "localization.preferences.reset", { expectedVersions: { uiLocale: version } });
  }
});

test("an employee filters Chat threads still awaiting their reply", async () => {
  const [, ada, grace] = accounts;
  const dm = await call<Conversation>(ada, "chat.conversation.create", { kind: "direct", people: [ids.grace] });
  const title = "Confirm this version " + Date.now();
  await call(ada, "chat.message.send", { conversation: dm.id, text: title });
  await openConversation(grace, dm.id);
  const threads = grace.locator(".ch-conversation-head").getByRole("button", { name: "View all threads", exact: true });
  await threads.click();
  const panel = grace.getByRole("complementary", { name: "Threads", exact: true });
  await panel.getByRole("tab", { name: "Awaiting my reply" }).click();
  await expect(panel.getByText(title, { exact: true })).toBeVisible();
  await send(grace, "This version is ready.");
  await expect(panel.getByText(title, { exact: true })).toHaveCount(0);

  const root = message(timeline(grace), title);
  await root.focus();
  await root.getByRole("button", { name: "Reply in thread" }).press("Enter");
  await expect(thread(grace)).toBeVisible();
  await expect(threads).toHaveAttribute("aria-pressed", "false");
  await threads.click();
  await expect(thread(grace)).toHaveCount(0);
  await expect(panel).toBeVisible();
  await expect(threads).toHaveAttribute("aria-pressed", "true");
});

test("CHAT-010, CHAT-174: outgoing bubbles keep their place through sending, retry and receipt", async () => {
  const [, ada] = accounts;
  // Earlier thread notifications can cover the retry button on the last message.
  await clearAttention(ada.request, PAGE);
  const sendUrl = api("capabilities/chat.message.send");
  async function checkSend(scope: Locator, text: string, diameter: number, field = "Message") {
    const release = Promise.withResolvers<void>();
    const ids: string[] = [];
    await ada.route(sendUrl, async route => {
      ids.push(route.request().postDataJSON().id);
      if (ids.length === 1) {
        await route.fulfill({ status: 503, json: { code: "unavailable", message: "Temporarily unavailable" } });
        return;
      }
      await release.promise;
      await route.continue();
    });
    try {
      await send(ada, text, field);
      const failed = scope.getByRole("article", { name: "Not sent" }).filter({ hasText: text });
      const retry = failed.getByRole("button", { name: "Try again" });
      await expect(retry.locator("svg")).toBeVisible();
      await expect(failed).not.toContainText(/Not sent|Try again/);
      const slot = await retry.boundingBox();
      await retry.hover();
      await expect(ada.getByRole("tooltip")).toHaveText("Try again");
      if (field === "Message") await retry.click();
      else await retry.press("Enter");
      const row = scope.getByRole("article", { name: "Sending…" }).filter({ hasText: text });
      const bubble = row.locator(".ch-bubble");
      await expect(bubble).toBeVisible();
      await expect(row).toHaveClass(/\bown\b/);
      await expect(row).not.toContainText("Sending…");
      await expect(row.locator("[data-receipt], [role=toolbar]")).toHaveCount(0);
      const spinner = row.locator(".ch-receipt-line .ch-receipt .ch-spin");
      await expect(spinner).toBeVisible();
      await expect(spinner).toHaveCSS("animation-name", "ch-spin");
      expect(await row.locator(".ch-receipt").boundingBox()).toEqual(slot);
      const before = (await bubble.boundingBox())!;
      // A rotating square's bounding box grows at an angle. Measure the ring before the transform.
      const ring = (locator: Locator) => locator.evaluate((node: HTMLElement) => {
        const box = node.getBoundingClientRect();
        return { width: node.offsetWidth, height: node.offsetHeight, x: box.x + box.width / 2, y: box.y + box.height / 2 };
      });
      const marker = await ring(spinner);
      expect(marker).toMatchObject({ width: diameter, height: diameter });
      expect(marker.x + marker.width / 2).toBeLessThanOrEqual(before.x);
      release.resolve();
      const sent = message(scope, text);
      const receipt = sent.locator("[data-receipt] .ch-receipt-ring");
      await expect(receipt).toBeVisible();
      const id = await sent.getAttribute("data-message");
      expect(ids).toEqual([id, id]);
      const confirmed = await ring(receipt);
      expect(marker.width).toBe(confirmed.width);
      expect(marker.height).toBe(confirmed.height);
      expect(marker.x).toBeCloseTo(confirmed.x, 0);
      expect(marker.y).toBeCloseTo(confirmed.y, 0);
      await expect(scope.locator(".ch-bubble").filter({ hasText: text })).toHaveCount(1);
      await expect(sent.locator(".ch-spin")).toHaveCount(0);
      const after = (await sent.locator(".ch-bubble").boundingBox())!;
      expect(after.x).toBeCloseTo(before.x, 0);
      expect(after.width).toBeCloseTo(before.width, 0);
    } finally {
      release.resolve();
      await ada.unroute(sendUrl);
    }
  }
  const direct = await call<Conversation>(ada, "chat.conversation.create", { kind: "direct", people: [ids.grace] });
  await openConversation(ada, direct.id);
  await checkSend(timeline(ada), `Direct update ${Date.now()}`, 16);
  const group = await call<Conversation>(ada, "chat.conversation.create", { kind: "group", people: [ids.grace, ids.hedy] });
  await openConversation(ada, group.id);
  const topic = `Group update ${Date.now()}`;
  await checkSend(timeline(ada), topic, 20);
  const root = message(timeline(ada), topic);
  await root.focus();
  await root.getByRole("button", { name: "Reply in thread" }).press("Enter");
  await checkSend(thread(ada), "Thread update", 20, "Reply in thread");
});

test("CAT-04: a message written offline is sent once the connection returns, and arrives once", async () => {
  test.setTimeout(120_000);
  const [, ada, grace] = accounts;
  const room = await call<Conversation>(ada, "chat.conversation.create", { kind: "direct", people: [ids.grace] });
  await openConversation(ada, room.id);
  const text = `Written on the train ${Date.now()}`;
  await ada.context().setOffline(true);
  await send(ada, text);
  const failed = timeline(ada).getByRole("article", { name: "Not sent" });
  await expect(failed.locator(".ch-bubble")).toHaveText(text);
  await expect(failed.getByRole("button", { name: "Try again" })).toBeVisible();
  await expect(failed.locator(".ch-spin")).toHaveCount(0);
  await ada.context().setOffline(false);
  await expect(message(timeline(ada), text)).toBeVisible();
  await expect(timeline(ada).getByRole("article", { name: "Not sent" })).toHaveCount(0);
  const page = await call<{ messages: Message[] }>(grace, "chat.message.list", { conversation: room.id, limit: 200 });
  expect(page.messages.filter((entry) => entry.text === text)).toHaveLength(1);
});

test("CAT-04: confirmed timeline and thread messages clear ambiguous send failures", async () => {
  const [, ada, grace] = accounts;
  const room = await call<Conversation>(ada, "chat.conversation.create", { kind: "space", name: `Confirmed sends ${Date.now()}`, people: [ids.grace] });
  await openConversation(ada, room.id);
  const sendUrl = api("capabilities/chat.message.send");
  const listUrl = api("capabilities/chat.message.list");
  const rootText = "A send that finishes before the browser gets its response";
  const replyText = "A reply that reaches the authorized timeline after a timeout";
  let sends = 0;
  let releaseResponse!: () => void;
  const responseGate = new Promise<void>(resolve => { releaseResponse = resolve; });
  let releaseList!: () => void;
  const listGate = new Promise<void>(resolve => { releaseList = resolve; });
  await ada.route(sendUrl, async route => {
    const written = await route.fetch();
    expect(written.ok()).toBeTruthy();
    sends++;
    if (sends === 1) await responseGate;
    await route.fulfill({ status: 503, json: { code: "unavailable", message: "The message server did not answer before the deadline." } });
  });
  try {
    await send(ada, rootText);
    const root = message(timeline(ada), rootText);
    await expect(root).toBeVisible();
    await expect(timeline(ada).getByRole("article", { name: /Sending/ })).toHaveCount(0);
    const responded = ada.waitForResponse(sendUrl);
    releaseResponse();
    await responded;
    await expect(timeline(ada).getByRole("article", { name: "Not sent" })).toHaveCount(0);
    await root.locator("[data-message-content]").hover();
    await root.getByRole("button", { name: "Reply in thread" }).click();
    await expect(message(thread(ada), rootText)).toBeVisible();
    await ada.route(listUrl, async route => {
      if (route.request().postDataJSON().thread) await listGate;
      await route.continue();
    });
    await send(ada, replyText, "Reply in thread");
    await expect(thread(ada).getByRole("article", { name: "Not sent" })).toBeVisible();
    releaseList();
    await expect(message(thread(ada), replyText)).toBeVisible();
    await expect(thread(ada).getByRole("article", { name: "Not sent" })).toHaveCount(0);
    await ada.reload();
    await expect(message(thread(ada), replyText)).toBeVisible();
    expect(sends).toBe(2);
    const roots = await call<{ messages: Message[] }>(grace, "chat.message.list", { conversation: room.id });
    expect(roots.messages.filter(entry => entry.text === rootText)).toHaveLength(1);
    const replies = await call<{ messages: Message[] }>(grace, "chat.message.list", { conversation: room.id, thread: roots.messages.find(entry => entry.text === rootText)!.id });
    expect(replies.messages.filter(entry => entry.text === replyText)).toHaveLength(1);
  } finally {
    releaseResponse();
    releaseList();
    await ada.unroute(sendUrl);
    await ada.unroute(listUrl);
  }
});

test("CAT-15 to CAT-18: a card is restricted to who may open it, granted to the conversation, uploaded into Drive, and taken away", async () => {
  test.setTimeout(240_000);
  const [, ada, grace, katherine] = accounts;
  const stamp = Date.now();
  const room = await call<Conversation>(ada, "chat.conversation.create", { kind: "space", name: `Files ${stamp}`, people: [ids.grace, ids.katherine] });
  const notes = await make(ada, "doc", `Notes ${stamp}`);
  const attach = async (name: string) => {
    await ada.getByRole("button", { name: "Add", exact: true }).click();
    await ada.getByRole("button", { name: "Add from Drive" }).click();
    await ada.getByRole("dialog", { name: "Add from Drive" }).getByRole("option", { name }).click();
    await ada.getByRole("dialog", { name: "Add from Drive" }).getByRole("button", { name: "Insert" }).click();
  };
  // Ada adds the document from Drive; before it goes she is told who cannot open it, and sends it without sharing.
  await openConversation(ada, room.id);
  await attach(`Notes ${stamp}`);
  await send(ada, "Please read");
  let check = ada.getByRole("dialog", { name: "Some people can't open these files" });
  await expect(check).toContainText("2 people can't open");
  await check.getByRole("radio", { name: "Don't share" }).check();
  await check.getByRole("button", { name: "Send without sharing" }).click();
  // Grace sees the card restricted, with nothing of the file, not even its name (CAT-15).
  await openConversation(grace, room.id);
  await expect(message(timeline(grace), "Please read").getByRole("group", { name: "You don't have access" })).toBeVisible();
  await expect(timeline(grace)).not.toContainText(`Notes ${stamp}`);

  // Sent again and shared with the conversation, the card opens for its members, and for no one who leaves (CAT-16).
  await attach(`Notes ${stamp}`);
  await send(ada, "Now you can");
  check = ada.getByRole("dialog", { name: "Some people can't open these files" });
  await check.getByRole("radio", { name: /Share with this conversation/ }).check();
  await check.getByRole("button", { name: "Share and send" }).click();
  await expect(message(timeline(grace), "Now you can").getByRole("group", { name: `Notes ${stamp}` })).toBeVisible();
  expect((await katherine.request.get(api(`files/${notes}/content`))).ok()).toBe(true);
  await call(katherine, "chat.conversation.leave", { conversation: room.id });
  expect((await katherine.request.get(api(`files/${notes}/content`))).status()).toBe(404);

  // A file from the computer and a pasted screenshot both go into Ada's Drive, in the space's folder, as cards (CAT-17).
  await ada.locator("input[type=file]").setInputFiles({ name: `plan-${stamp}.txt`, mimeType: "text/plain", buffer: Buffer.from("the plan") });
  await expect(ada.getByText(`plan-${stamp}.txt`)).toBeVisible();
  await ada.getByRole("textbox", { name: "Message", exact: true }).evaluate((field) => {
    const bytes = Uint8Array.from(atob("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=="), (char) => char.charCodeAt(0));
    const data = new DataTransfer();
    data.items.add(new File([bytes], "", { type: "image/png" }));
    field.dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }));
  });
  await expect(ada.locator(".ch-attached")).toContainText("Pasted image");
  await expect(ada.locator(".ch-attached")).not.toContainText("Uploading");
  await send(ada, "Two more");
  check = ada.getByRole("dialog", { name: "Some people can't open these files" });
  await check.getByRole("radio", { name: /Share with this conversation/ }).check();
  await check.getByRole("button", { name: "Share and send" }).click();
  await expect(message(timeline(ada), "Two more").getByRole("group")).toHaveCount(2);
  const { folder } = await call<{ folder: string }>(ada, "chat.upload.prepare", { conversation: room.id });
  const drive = await (await ada.request.get(api("files"))).json() as { id: string; name: string; parentId: string | null }[];
  expect(drive.filter((file) => file.parentId === folder).map((file) => file.name))
    .toEqual(expect.arrayContaining([`plan-${stamp}.txt`, expect.stringMatching(/^Pasted image/)]));
  const kept = drive.find((file) => file.id === folder)!;
  expect([kept.name, drive.find((file) => file.id === kept.parentId)?.name]).toEqual([`Files ${stamp}`, "Chat"]);
  await expect(message(timeline(grace), "Two more").getByRole("img", { name: /Pasted image/ })).toBeVisible();

  // Independent requests from Grace's first upload must keep one room folder, including the parent Chat folder.
  const prepared = await Promise.all(Array.from({ length: 8 }, () => call<{ folder: string }>(grace, "chat.upload.prepare", { conversation: room.id })));
  expect(new Set(prepared.map((result) => result.folder)).size).toBe(1);
  const personal = await (await grace.request.get(api("files"))).json() as typeof drive;
  const graceFolder = personal.find((file) => file.id === prepared[0].folder)!;
  expect(personal.filter((file) => file.name === "Chat" && file.parentId === null)).toHaveLength(1);
  expect(personal.filter((file) => file.name === room.name && file.parentId === graceFolder.parentId)).toHaveLength(1);

  // Taken away in Drive: the card turns restricted, and the file does not open (CAT-18).
  await call(ada, "drive.access.revoke", { id: notes, subject: { kind: "chat.conversation", id: room.id } });
  await openConversation(grace, room.id);
  await expect(message(timeline(grace), "Now you can").getByRole("group", { name: "You don't have access" })).toBeVisible();
  await visit(grace, `#/file/${notes}`);
  await expect(grace.getByRole("heading", { name: "File unavailable" })).toBeVisible();
  await remove(ada, notes);
});

test("CAT-19 and CAT-20: back from a file to a removed message, a removed thread, and a conversation one left", async () => {
  test.setTimeout(180_000);
  const [, ada, grace] = accounts;
  const room = await call<Conversation>(ada, "chat.conversation.create", { kind: "space", name: `Gone ${Date.now()}`, people: [ids.grace] });
  const root = await call<Message>(ada, "chat.message.send", { conversation: room.id, text: "The root" });
  const card = await call<Message>(ada, "chat.message.send", { conversation: room.id, thread: root.id, text: "The card" });
  const back = `#/chat/c/${room.id}/t/${root.id}/m/${card.id}`;
  // The message with the card is removed: Back to thread opens the surviving thread (CAT-20).
  await call(ada, "chat.message.remove", { conversation: room.id, message: card.id });
  await visit(grace, back);
  await expect(thread(grace)).toBeVisible();
  await expect(grace.getByRole("status").filter({ hasText: "That message was removed." })).toBeVisible();
  // Then the thread's root: the conversation, with the reason.
  await call(ada, "chat.message.remove", { conversation: room.id, message: root.id });
  await visit(grace, back);
  await expect(grace.getByRole("status").filter({ hasText: "The message that started the thread was removed." })).toBeVisible();
  await expect(thread(grace)).toHaveCount(0);
  // Removed from the conversation while the file was open, Back to thread shows the conversation's restricted state (CAT-19).
  await call(ada, "chat.member.remove", { conversation: room.id, user: ids.grace });
  await visit(grace, back);
  await expect(grace.getByRole("heading", { name: "You can't open this conversation" })).toBeVisible();
  await expect(grace.getByText("The root")).toHaveCount(0);
});

test("CAT-25: a message is edited and removed in the page, and the thread under a removed root stays readable", async () => {
  test.setTimeout(120_000);
  const [, ada, grace] = accounts;
  const room = await call<Conversation>(ada, "chat.conversation.create", { kind: "space", name: `Edits ${Date.now()}`, people: [ids.grace] });
  await openConversation(ada, room.id);
  await send(ada, "Frist draft");
  const mine = message(timeline(ada), "Frist draft");
  await mine.locator("[data-message-content]").hover();
  await mine.getByRole("button", { name: "Edit" }).click();
  await ada.getByRole("textbox", { name: "Message", exact: true }).fill("*First* draft");
  await ada.getByRole("textbox", { name: "Message", exact: true }).press("ControlOrMeta+Enter");
  const edited = message(timeline(ada), "First draft");
  await expect(edited.getByText("Edited")).toBeVisible();
  await expect(edited.locator("strong")).toHaveText("First");
  const root = (await call<{ messages: Message[] }>(ada, "chat.message.list", { conversation: room.id })).messages.find((entry) => entry.text === "*First* draft")!;
  await call(grace, "chat.message.send", { conversation: room.id, thread: root.id, text: "Under the draft" });
  await edited.locator("[data-message-content]").hover();
  await edited.getByRole("button", { name: "More options" }).click();
  await edited.getByRole("menuitem", { name: "Delete", exact: true }).click();
  await expect(timeline(ada).getByText("Message removed")).toBeVisible();
  await openConversation(grace, room.id);
  await timeline(grace).getByRole("link", { name: /1 reply/ }).click();
  await expect(message(thread(grace), "Under the draft")).toBeVisible();
});

test("CAT-26 and CAT-30 to CAT-33: guests in a space that allows them, what they may not do, and guests turned off", async () => {
  test.setTimeout(300_000);
  const [hedy, ada, grace, katherine] = accounts;
  await call(hedy, "organization.member.update", { userId: ids.katherine, role: "guest" });
  // Hedy administers the organization; each setting is changed against the version she read.
  const set = async (key: string, value: unknown) => {
    const current = (await call<{ key: string; own?: { version: number } }[]>(hedy, "admin.setting.list", { scope: "organization" })).find((entry) => entry.key === key)?.own?.version ?? 0;
    await call(hedy, "admin.setting.change", { key, ...(value === undefined ? {} : { value }), expectedVersion: current });
  };
  const sheet = await make(ada, "sheet", `Rates ${Date.now()}`);
  try {
    // The largest history is 50, and guests are given none, locked (CAT-26).
    await set("chat.history.maxCount", 50);
    await set("chat.history.guestMode", "none");
    await set("chat.history.guestLocked", true);
    const name = `Partners ${Date.now()}`;
    const room = await call<Conversation>(ada, "chat.conversation.create", { kind: "space", name, people: [ids.grace], allowsGuests: true });
    await call(ada, "chat.message.send", { conversation: room.id, text: "Before the guest" });
    await openConversation(ada, room.id);
    const members = ada.locator(".ch-conversation-head").getByRole("button", { name: "View members" });
    await members.click();
    await ada.getByRole("button", { name: "Add people" }).click();
    const add = ada.getByRole("dialog", { name: "Add people" });
    await add.getByRole("textbox", { name: "Add people by name or email" }).fill("Katherine");
    await add.getByRole("option", { name: /Katherine Johnson/ }).click();
    await expect(add.getByRole("radio")).toHaveCount(1);
    await expect(add.getByText("No earlier messages")).toBeVisible();
    await add.getByRole("button", { name: "Add", exact: true }).click();
    await expect(add).toHaveCount(0);
    if (await members.getAttribute("aria-pressed") !== "true") await members.click();
    await ada.getByRole("button", { name: "Add people" }).click();
    await add.getByRole("textbox", { name: "Add people by name or email" }).fill("Hedy");
    await add.getByRole("option", { name: /Hedy Lamarr/ }).click();
    await expect(add.getByRole("spinbutton", { name: "Number of messages" })).toHaveAttribute("max", "50");
    await add.getByRole("button", { name: "Cancel" }).click();
    await members.click();

    // The guest sees the space marked External, posts and replies (CAT-30).
    await openConversation(katherine, room.id);
    await expect(katherine.getByText("This conversation includes people outside your organization.")).toBeVisible();
    await expect(message(timeline(katherine), "Before the guest")).toHaveCount(0);
    await send(katherine, "Hello from outside");
    await expect(message(timeline(ada), "Hello from outside").getByText("External")).toBeVisible();
    const posted = (await call<{ messages: Message[] }>(katherine, "chat.message.list", { conversation: room.id })).messages.find((entry) => entry.text === "Hello from outside")!;
    await call(katherine, "chat.message.send", { conversation: room.id, thread: posted.id, text: "And a reply" });

    // Each thing a guest may not do is refused with the reason (CAT-31).
    const people = katherine.locator(".ch-conversation-head").getByRole("button", { name: "View members" });
    await people.click();
    await expect(katherine.getByRole("button", { name: "Add people" })).toBeDisabled();
    await expect(katherine.getByRole("button", { name: "Add people" })).toHaveAttribute("title", "Guests can't do this.");
    const refused = async (id: string, input: object) => {
      const answer = await katherine.request.post(api(`capabilities/${id}`), { data: input });
      expect(answer.status()).toBe(403);
      return (await answer.json()).message as string;
    };
    expect(await refused("chat.member.add", { conversation: room.id, people: [ids.hedy] })).toBe("Guests can't add people.");
    expect(await refused("chat.conversation.update", { conversation: room.id, name: "Ours" })).toBe("Guests can't rename a space.");
    expect(await refused("chat.message.send", { conversation: room.id, text: "@all hi", everyone: true })).toBe("Guests can't mention everyone.");
    const view = await call<{ may: Record<string, { allowed: boolean; reason?: string }> }>(katherine, "chat.conversation.get", { conversation: room.id });
    expect([view.may.enableApps, view.may.startTask]).toEqual([
      { allowed: false, reason: "Guests can't add apps.", why: "guest" }, { allowed: false, reason: "Guests can't start agent tasks.", why: "guest" }]);
    await people.click();
    await katherine.locator(".ch-conversation-head").getByRole("button", { name: "More options" }).click();
    await katherine.locator(".ch-conversation-menu").getByText("Manage conversation", { exact: true }).click();
    await expect(katherine.getByRole("button", { name: "Apps & integrations" })).toBeDisabled();
    await katherine.keyboard.press("Escape");

    // A member sends a file: the External warning shows before the grant, and the guest gets no more than viewing (CAT-32).
    await ada.getByRole("button", { name: "Add", exact: true }).click();
    await ada.getByRole("button", { name: "Add from Drive" }).click();
    await ada.getByRole("dialog", { name: "Add from Drive" }).getByRole("option", { name: /Rates/ }).click();
    await ada.getByRole("dialog", { name: "Add from Drive" }).getByRole("button", { name: "Insert" }).click();
    await send(ada, "Our rates");
    const warning = ada.getByRole("dialog", { name: "Sharing with people outside your organization" });
    await expect(warning.getByRole("alert")).toContainText("people outside your organization");
    await warning.getByRole("radio", { name: /Share with this conversation/ }).check();
    await warning.getByRole("combobox", { name: "Access" }).selectOption("editor");
    await warning.getByRole("button", { name: "Share and send" }).click();
    await expect(message(timeline(ada), "Our rates").getByRole("group", { name: /Rates/ })).toBeVisible();
    const explained = await call<{ role: string }>(katherine, "drive.access.explain", { id: sheet });
    expect(explained.role).toBe("viewer");
    expect((await call<{ role: string }>(grace, "drive.access.explain", { id: sheet })).role).toBe("editor");

    // Guests turned off: the guest loses Chat at once; the members keep the conversation (CAT-33).
    await set("chat.guests.allowed", false);
    expect((await katherine.request.post(api("capabilities/chat.message.list"), { data: { conversation: room.id } })).status()).toBe(403);
    await visit(katherine, `#/chat/c/${room.id}`);
    await expect(katherine.getByRole("heading", { name: "You can't open this conversation" })).toBeVisible();
    await openConversation(grace, room.id);
    await expect(message(timeline(grace), "Hello from outside")).toBeVisible();
  } finally {
    for (const key of ["chat.guests.allowed", "chat.history.maxCount", "chat.history.guestMode", "chat.history.guestLocked"]) await set(key, undefined).catch(() => {});
    await call(hedy, "organization.member.update", { userId: ids.katherine, role: "member" }).catch(() => {});
    await remove(ada, sheet);
  }
});

test("CAT-40: search finds what the reader may read, opens it in its thread, and Back keeps the query", async () => {
  test.setTimeout(120_000);
  const [, ada, grace] = accounts;
  const word = `zephyr${Date.now()}`;
  const room = await call<Conversation>(ada, "chat.conversation.create", { kind: "space", name: `Search ${word}`, people: [ids.grace] });
  const root = await call<Message>(ada, "chat.message.send", { conversation: room.id, text: `Plan ${word}` });
  await call(ada, "chat.message.send", { conversation: room.id, thread: root.id, text: `Reply ${word}` });
  const hidden = await call<Conversation>(ada, "chat.conversation.create", { kind: "space", name: `Private ${word}`, people: [] });
  await call(ada, "chat.message.send", { conversation: hidden.id, text: `Secret ${word}` });
  await visit(grace, "#/chat");
  await grace.getByRole("searchbox", { name: "Search in chat" }).fill(word);
  await grace.getByRole("searchbox", { name: "Search in chat" }).press("Enter");
  const results = grace.getByRole("list", { name: "Search results" });
  await expect(results.getByRole("link")).toHaveCount(2);
  await expect(results).not.toContainText("Secret");
  await results.getByRole("link", { name: /Reply/ }).click();
  await expect(message(thread(grace), `Reply ${word}`)).toBeVisible();
  await grace.goBack();
  await expect(grace.getByRole("textbox", { name: "Words" })).toHaveValue(word);
  await expect(results.getByRole("link")).toHaveCount(2);
});

test("RTC-014: Chat call options stage a real Meet link and render an illustrated invitation", async ({}, info) => {
  const [, ada, grace] = accounts;
  const room = await call<Conversation>(ada, "chat.conversation.create", { kind: "direct", people: [ids.grace] });
  await openConversation(ada, room.id);
  await openConversation(grace, room.id);
  const options = ada.getByRole("button", { name: "Call options" });
  await options.click();
  const menu = ada.getByRole("dialog", { name: "Call options" });
  await expect(menu.getByRole("button")).toHaveText(["Call Grace Hopper", "Send a Meet link", "Start a huddle"]);
  await info.attach("Chat call options", { body: await menu.screenshot({ animations: "disabled" }), contentType: "image/png" });
  await menu.getByRole("button", { name: "Send a Meet link" }).click();
  await ada.getByRole("button", { name: "Remove meeting" }).click();
  await expect(ada.getByRole("button", { name: "Send message", exact: true })).toBeDisabled();
  await ada.getByRole("button", { name: "Add", exact: true }).click();
  await expect(ada.getByRole("button", { name: "Add a video meeting card" })).toHaveCount(0);
  await ada.keyboard.press("Escape");
  await options.click();
  await menu.getByRole("button", { name: "Send a Meet link" }).click();
  const createUrl = api("capabilities/meet.meeting.create");
  const release = Promise.withResolvers<void>();
  const box = ada.getByRole("textbox", { name: "Message", exact: true });
  await ada.route(createUrl, async route => {
    await release.promise;
    await route.continue();
  }, { times: 1 });
  const created = ada.waitForResponse(createUrl);
  try {
    const creating = ada.waitForRequest(createUrl);
    await ada.getByRole("button", { name: "Send message", exact: true }).click();
    await creating;
    await box.fill("My next message");
  } finally { release.resolve(); }
  const { meeting } = await (await created).json();
  const card = timeline(grace).getByRole("link", { name: "Join video meeting" }).last();
  await expect(card).toHaveAttribute("href", `#/meet/${meeting.code}`);
  await expect(card.locator(".ch-meet-art svg")).toBeVisible();
  await expect(box).toHaveValue("My next message");
  await info.attach("Chat meeting invitation", { body: await card.screenshot(), contentType: "image/png" });
  await card.click();
  await expect(grace.getByRole("button", { name: "Join now" })).toBeVisible();
  const link = "https://meet.google.com/abc-defg-hij";
  await send(ada, link);
  const pasted = timeline(ada).getByRole("link", { name: "Join video meeting" }).last();
  await expect(pasted).toHaveAttribute("href", link);
  await expect(pasted).toHaveAttribute("rel", "noopener noreferrer");
  const size = ada.viewportSize()!;
  try {
    await ada.setViewportSize({ width: 390, height: 844 });
    await options.click();
    await expect(menu.getByRole("button", { name: "Start a huddle" })).toBeInViewport();
    expect(await ada.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await ada.keyboard.press("Escape");
    await expect(pasted).toBeInViewport();
    const invitations = timeline(ada).getByRole("link", { name: "Join video meeting" });
    await expect(invitations.first()).toHaveCSS("width", "316px");
    await expect(pasted).toHaveCSS("width", "316px");
    await info.attach("Mobile Meet invitation", { body: await ada.screenshot(), contentType: "image/png" });
  } finally { await ada.setViewportSize(size); }
});

test("RTC-008, RTC-014: a silent huddle is joinable from Chat navigation, header and card", async ({}, info) => {
  test.setTimeout(120_000);
  const [, ada, grace] = accounts;
  const room = await call<Conversation>(ada, "chat.conversation.create", { kind: "space", name: `Design ${Date.now()}`, people: [ids.grace] });
  await openConversation(ada, room.id);
  await openConversation(grace, room.id);
  await ada.getByRole("button", { name: "Call options" }).click();
  const started = ada.waitForResponse(api("capabilities/chat.call.start"));
  const opened = ada.context().waitForEvent("page");
  await ada.getByRole("button", { name: "Start a huddle" }).click();
  const id = (await (await started).json()).call.id;
  try {
    const floating = await opened;
    await expect(floating.getByTestId("floating-call")).toBeVisible();
    await floating.getByRole("button", { name: /^Private agent tools/ }).click();
    await expect(floating.getByRole("button", { name: /listen to my microphone/ })).toBeInViewport();
    await floating.close();
    const card = timeline(grace).getByRole("group", { name: "Huddle" });
    await expect(card).toContainText("Started a huddle");
    const join = card.getByRole("link", { name: "Join" });
    await expect(join).toHaveAttribute("href", `#/meet/call/${id}`);
    const header = grace.getByRole("button", { name: "Join huddle", exact: true });
    const nav = chatNav(grace).getByRole("button", { name: `Join huddle in ${room.name}` });
    await expect(nav).toBeVisible();
    await expect(header).toBeVisible();
    await expect(grace.getByRole("alertdialog")).toHaveCount(0);
    await send(ada, "The discussion is open");
    await openConversation(grace, room.id);
    await expect(nav).toBeVisible();
    await info.attach("Chat huddle", { body: await grace.screenshot(), contentType: "image/png" });
    for (const entry of [join, header, nav]) {
      const popup = grace.context().waitForEvent("page");
      await entry.click();
      const window = await popup;
      await expect(window.locator("[data-participant]")).toHaveCount(2);
      await window.getByRole("button", { name: "Leave call" }).click();
      await expect.poll(() => window.isClosed()).toBe(true);
      await expect(grace.locator(".mc-window")).toHaveCount(0);
    }
    await call(ada, "rtc.call.end", { call: id });
    await expect(card).toContainText("Huddle ended");
    await expect(join).toHaveCount(0);
    await expect(header).toHaveCount(0);
    await expect(nav).toHaveCount(0);
  } finally {
    await call(ada, "rtc.call.end", { call: id }).catch(() => {});
    await ada.goto("about:blank");
  }
});

test("RTC-014: a call started from a direct message shows one card to both, and the card follows the call", async () => {
  test.setTimeout(120_000);
  const [, ada, grace] = accounts;
  const room = await call<Conversation>(ada, "chat.conversation.create", { kind: "direct", people: [ids.grace] });
  await openConversation(grace, room.id);
  await openConversation(ada, room.id);
  const start = ada.getByRole("button", { name: "Start a call" });
  // The entry sits with the header's other icon buttons, at their size.
  await expect(start).toHaveCSS("width", "40px");
  await expect(start).toHaveCSS("height", "40px");
  const address = ada.url();
  const started = ada.waitForResponse(api("capabilities/chat.call.start"));
  const opened = ada.context().waitForEvent("page");
  await start.click();
  const callId = (await (await started).json()).call.id;
  const floating = await opened;
  await expect(floating.getByRole("button", { name: "Leave call" })).toBeVisible();
  await expect(ada.locator(".mc-window")).toBeHidden();
  await expect(ada).toHaveURL(address);
  // The card is found by its call: the conversation may hold cards of earlier calls.
  const card = timeline(grace).locator(`[id="message-call-${callId}"]`);
  await expect(card).toHaveRole("group");
  await expect(card).toHaveAccessibleName("Call");
  // The card as Google Chat draws one: who and when above it, the state and Join inside (docs/ui/chat.md).
  await expect(card).toContainText("Ada Lovelace");
  await expect(card).toContainText("Call started");
  const box = card.locator(".ch-call-card");
  await expect(box).toHaveCSS("height", "56px");
  await expect(box).toHaveCSS("padding", "12px 16px");
  await expect(box).toHaveCSS("border-top-width", "2px");
  await expect(box).toHaveCSS("border-radius", "20px");
  const join = card.getByRole("link", { name: "Join" });
  await expect(join).toHaveAttribute("href", `#/meet/call/${callId}`);
  await expect(join).toHaveCSS("height", "28px");
  await expect(join).toHaveCSS("border-radius", "14px");
  // Declined on another of her devices: the card says so without a reload, and no longer offers to join.
  await call(grace, "rtc.call.answer", { call: callId, accept: false });
  await expect(card).toContainText("Call declined");
  await expect(card.getByRole("link")).toHaveCount(0);
  await expect(card).toHaveCount(1);
  // The caller stays in the conversation and sees the window close on decline.
  await expect.poll(() => floating.isClosed()).toBe(true);
  await expect(ada.locator(".mc-window")).toHaveCount(0);
  await expect(timeline(ada).locator(`[id="message-call-${callId}"]`)).toContainText("Call declined");
  // On a phone's width the card stays inside the page.
  await grace.setViewportSize({ width: 390, height: 844 });
  await expect(card).toBeInViewport();
  expect(await grace.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await grace.setViewportSize({ width: 1440, height: 900 });
});

test("RTC-014, RTC-063, RTC-064: Chat keeps one call across picture-in-picture, the conversation, the dock and Meet", async ({}, info) => {
  test.setTimeout(120_000);
  const [, ada, grace] = accounts;
  const room = await call<Conversation>(ada, "chat.conversation.create", { kind: "direct", people: [ids.grace] });
  await openConversation(grace, room.id);
  await visit(ada, `#/chat/c/${room.id}?pane=home`);
  const composer = ada.getByRole("textbox", { name: "Message", exact: true });
  await composer.fill("Unsent during call");
  const address = ada.url();
  const joins: Request[] = [];
  const countJoin = (request: Request) => { if (request.url() === api("capabilities/rtc.call.join")) joins.push(request); };
  ada.on("request", countJoin);
  const opened = ada.context().waitForEvent("page");
  // A slow server must not cost the click its activation. Only release the request once Chrome has opened the window.
  await ada.route(api("capabilities/chat.call.start"), async route => {
    const floating = await opened;
    await expect(floating.getByRole("status")).toHaveText("Joining…");
    await route.continue();
  }, { times: 1 });
  const started = ada.waitForResponse(api("capabilities/chat.call.start"));
  await ada.getByRole("button", { name: "Start a call" }).click();
  const id = (await (await started).json()).call.id;
  try {
    const floating = await opened;
    const stage = floating.getByTestId("floating-call");
    await expect(stage).toBeVisible();
    await expect(stage).toHaveCSS("display", "flex");
    await expect(stage).toContainText("Ringing");
    await expect(stage).toContainText("Grace Hopper");
    await expect(stage.getByRole("button", { name: /^Private agent tools/ })).toBeInViewport();
    await expect(ada.locator(".mc-window")).toBeHidden();
    await expect(composer).toHaveText("Unsent during call");
    await floating.setViewportSize({ width: 340, height: 280 });
    await expect(stage.getByRole("button", { name: "Leave call" })).toBeInViewport();
    await info.attach("Chat picture-in-picture", { body: await floating.screenshot(), contentType: "image/png" });
    await floating.close();
    const window = ada.getByRole("region", { name: "Your call" });
    await expect(window.getByRole("button", { name: "Minimize call" })).toBeVisible();
    await expect(ada).toHaveURL(address);
    const home = await ada.getByRole("region", { name: "Home", exact: true }).boundingBox();
    const box = await window.boundingBox();
    expect(box!.x).toBeGreaterThan(home!.x + home!.width);
    expect(box!.y + box!.height).toBeLessThan((await composer.boundingBox())!.y);
    await expect(composer).toHaveText("Unsent during call");
    const otherAddress = grace.url();
    // Browser without Document Picture-in-Picture.
    await grace.evaluate(() => { Object.defineProperty(globalThis, "documentPictureInPicture", { value: undefined, configurable: true }); });
    await timeline(grace).locator(`[id="message-call-${id}"]`).getByRole("link", { name: "Join" }).click();
    const other = grace.getByRole("region", { name: "Your call" });
    await expect(other.getByRole("button", { name: "Leave call" })).toBeVisible();
    await expect(grace).toHaveURL(otherAddress);
    await expect(window.getByTestId("tile")).toHaveCount(2);
    await info.attach("Call beside Home", { body: await ada.screenshot(), contentType: "image/png" });
    await window.getByRole("button", { name: "Minimize call" }).click();
    await expect(ada.getByTestId("mini-call")).toBeVisible();
    const reopened = ada.context().waitForEvent("page");
    await timeline(ada).locator(`[id="message-call-${id}"]`).getByRole("link", { name: "Join" }).click();
    const again = await reopened;
    await expect(again.locator("[data-participant]")).toHaveCount(2);
    await again.getByRole("button", { name: "Back to tab" }).click();
    await window.getByRole("link", { name: "Open full call" }).click();
    await expect(ada).toHaveURL(new RegExp(`#/meet/call/${id}$`));
    await expect(ada.getByRole("button", { name: "More options", exact: true })).toBeVisible();
    expect(joins).toHaveLength(1);
    await other.getByRole("button", { name: "Leave call" }).click();
    await expect(other).toHaveCount(0);
    await expect(grace).toHaveURL(otherAddress);
  } finally {
    ada.off("request", countJoin);
    await call(ada, "rtc.call.end", { call: id }).catch(() => {});
    await ada.goto("about:blank");
  }
});

test("RTC-014: a failed Chat start closes its pending picture-in-picture and keeps the conversation", async () => {
  const [, ada] = accounts;
  const room = await call<Conversation>(ada, "chat.conversation.create", { kind: "direct", people: [ids.grace] });
  await openConversation(ada, room.id);
  const address = ada.url();
  const opened = ada.context().waitForEvent("page");
  await ada.route(api("capabilities/chat.call.start"), async route => {
    await opened;
    await route.abort();
  }, { times: 1 });
  const start = ada.getByRole("button", { name: "Start a call" });
  await start.click();
  const floating = await opened;
  await expect.poll(() => floating.isClosed()).toBe(true);
  await expect(ada).toHaveURL(address);
  await expect(ada.locator(".ch-error")).toBeVisible();
  await expect(start).toBeEnabled();
});

test("RTC-007, RTC-058: phones open Meet and desktop Chat accepts in picture-in-picture in Simplified Chinese", async () => {
  const [, ada, grace] = accounts;
  const size = ada.viewportSize()!;
  const room = await call<Conversation>(ada, "chat.conversation.create", { kind: "direct", people: [ids.grace] });
  const locale = async () => (await call<{ preferences: { uiLocale: { version: number } } }>(grace, "localization.preferences.get")).preferences.uiLocale;
  await call(grace, "localization.preferences.update", { changes: { uiLocale: { value: "zh-CN", expectedVersion: (await locale()).version } } });
  try {
    await visit(grace, `#/chat/c/${room.id}`);
    const address = grace.url();
    const start = grace.getByRole("button", { name: "发起通话" });
    await expect(start).toBeVisible();
    await grace.getByRole("button", { name: "通话选项" }).click();
    await expect(grace.getByRole("button", { name: "发起即时语音讨论" })).toBeVisible();
    await expect(grace.getByRole("button", { name: "发送 Meet 链接" })).toBeVisible();
    await grace.keyboard.press("Escape");
    await ada.setViewportSize({ width: 390, height: 844 });
    await openConversation(ada, room.id);
    await ada.getByRole("button", { name: "Start a call" }).click();
    await expect(ada).toHaveURL(/#\/meet\/call\/[\w-]+/);
    const opened = grace.context().waitForEvent("page");
    await grace.getByRole("button", { name: "接听", exact: true }).click();
    const floating = await opened;
    await expect(floating.getByRole("button", { name: "返回标签页" })).toBeVisible();
    await expect(grace.locator(".mc-window")).toBeHidden();
    await expect(grace).toHaveURL(address);
    await start.click();
    await expect(grace.getByTestId("chat-toast")).toHaveText("你已在通话中");
    await grace.evaluate(() => { location.hash = "#/files"; });
    await expect(grace.locator(".mc-window")).toHaveCount(0);
    await expect(grace.getByTestId("mini-call")).toHaveCount(0);
    await floating.getByRole("button", { name: "退出通话" }).click();
    await expect.poll(() => floating.isClosed()).toBe(true);
  } finally {
    const id = ada.url().split("#/meet/call/")[1];
    if (id) await call(ada, "rtc.call.end", { call: id }).catch(() => {});
    await ada.setViewportSize(size);
    await call(grace, "localization.preferences.reset", { expectedVersions: { uiLocale: (await locale()).version } });
  }
});

test("RAT-01: where the organization turned calls off, a conversation's call button stays, disabled with the reason, and text goes on", async () => {
  const [hedy, ada] = accounts;
  const room = await call<Conversation>(ada, "chat.conversation.create", { kind: "direct", people: [ids.grace] });
  // Hedy administers the organization; calls are a service of its own that she turns off.
  await call(hedy, "workspace.module.turn", { module: "rtc", on: false });
  try {
    await openConversation(ada, room.id);
    const start = ada.getByRole("button", { name: "Start a call" });
    await expect(start).toBeDisabled();
    await expect(start).toHaveAccessibleDescription("Your organization has turned calls off. An administrator can turn Calls on in Admin › Apps.");
    const text = `Calls are off ${Date.now()}`;
    await send(ada, text);
    await expect(message(timeline(ada), text)).toBeVisible();
  } finally {
    await call(hedy, "workspace.module.turn", { module: "rtc", on: true });
  }
  // On again, the button starts calls again.
  await openConversation(ada, room.id);
  const start = ada.getByRole("button", { name: "Start a call" });
  await expect(start).toBeEnabled();
  await start.hover();
  await expect(ada.getByRole("tooltip")).toHaveText("Start a call");
});

test("CAT-42: Admin shows the message server and the conversations with their members, never their text", async () => {
  test.setTimeout(120_000);
  const [hedy, ada] = accounts;
  const secret = `Confidential ${Date.now()}`;
  const room = await call<Conversation>(ada, "chat.conversation.create", { kind: "space", name: `Audit ${Date.now()}`, people: [ids.grace] });
  await call(ada, "chat.message.send", { conversation: room.id, text: secret });
  await visit(hedy, "#/admin/p/chat.overview");
  await expect(hedy.getByRole("heading", { name: "Chat", exact: true })).toBeVisible();
  await hedy.getByRole("tab", { name: "Chat service" }).click();
  await expect(hedy.getByText("Running")).toBeVisible();
  await hedy.getByRole("tab", { name: "Conversations" }).click();
  const row = hedy.getByRole("table", { name: "Conversations" }).getByRole("row", { name: new RegExp(room.name) });
  await loadAdminConversation(hedy, row);
  await expect(row).toBeVisible();
  await row.getByText("View members").click();
  await expect(row).toContainText("Grace Hopper");
  await expect(hedy.getByText(secret)).toHaveCount(0);
});

test("Chat's capabilities answer over HTTP and to MCP clients, and its events reach the live channel", async () => {
  const [, ada, grace] = accounts;
  const room = await call<Conversation>(ada, "chat.conversation.create", { kind: "group", people: [ids.grace, ids.hedy] });
  const rpc = async (page: Page, method: string, params: object) => (await (await page.request.post(api("mcp?toolsets=chat"), {
    headers: { Accept: "application/json, text/event-stream" }, data: { jsonrpc: "2.0", id: 1, method, params },
  })).json()).result;
  const tool = async (page: Page, name: string, input: object) => {
    const answer = await rpc(page, "tools/call", { name, arguments: input }) as { isError?: boolean; content: { text: string }[] };
    expect(answer.isError, answer.content[0].text).toBeFalsy();
    return JSON.parse(answer.content[0].text);
  };
  // A program posts in the conversation over MCP; the members read it over HTTP, and the page is told of it live.
  await openConversation(grace, room.id);
  const sent = await tool(ada, "chat_message_send", { conversation: room.id, text: "From a program", id: `program-${Date.now()}` });
  expect(sent.text).toBe("From a program");
  await expect(message(timeline(grace), "From a program")).toBeVisible();
  const listed = await call<{ messages: Message[]; timelineRevision?: string }>(grace, "chat.message.list", { conversation: room.id });
  expect(listed.messages.map((entry) => entry.text)).toContain("From a program");
  expect(listed.timelineRevision).toBeTruthy();
  const validated = await tool(grace, "chat_conversation_get", { conversation: room.id, checkTimeline: true });
  expect(validated.timelineRevision).toBe(listed.timelineRevision);
  const sync = { conversation: room.id, deferCards: true, knownVersions: [] };
  const initial = await call<{ versions: string[] }>(grace, "chat.message.list", sync);
  const unchanged = await tool(grace, "chat_message_list", { ...sync, knownVersions: initial.versions });
  expect(unchanged.messages).toEqual([]);
  expect(unchanged.versions).toEqual(initial.versions);
  const compact = await tool(grace, "chat_message_list", { conversation: room.id, deferCards: true, windowToken: "" });
  expect(compact.windowToken).toHaveLength(43);
  const cached = await call<{ messages: Message[]; reuse: number[] }>(grace, "chat.message.list", {
    conversation: room.id, deferCards: true, windowToken: compact.windowToken,
  });
  expect(cached.messages).toEqual([]);
  expect(cached.reuse).toEqual(compact.messages.map((_: Message, i: number) => i));
  expect(await tool(grace, "chat_message_cards", { conversation: room.id, messages: [sent.id] })).toEqual([{ id: sent.id, files: [] }]);
  const names: string[] = [];
  for (let cursor: string | undefined, first = true; first || cursor; first = false) {
    const page = await rpc(ada, "tools/list", cursor ? { cursor } : {}) as { tools: { name: string }[]; nextCursor?: string };
    names.push(...page.tools.map((entry) => entry.name));
    cursor = page.nextCursor;
  }
  expect(names).toEqual(expect.arrayContaining(["chat_conversation_list", "chat_message_send", "chat_message_search", "chat_read_mark", "chat_unread_get"]));
  // Administering Chat is for people in Admin and the command line, not for assistants.
  expect(names).not.toContain("chat_admin_overview_get");
  expect((await tool(grace, "chat_unread_get", {})).conversations).toBeGreaterThanOrEqual(0);
});

test("the composer emoji button toggles its picker and Escape restores keyboard focus", async () => {
  const [, ada] = accounts;
  const room = await call<Conversation>(ada, "chat.conversation.create", { kind: "space", name: `Emoji ${Date.now()}`, people: [ids.grace] });
  await openConversation(ada, room.id);
  const trigger = ada.getByRole("button", { name: "Add emoji", exact: true });
  await trigger.click();
  await expect(trigger).toHaveAttribute("aria-expanded", "true");
  await trigger.click();
  await expect(trigger).toHaveAttribute("aria-expanded", "false");
  await trigger.press("Enter");
  await ada.keyboard.press("Escape");
  await expect(trigger).toHaveAttribute("aria-expanded", "false");
  await expect(trigger).toBeFocused();
});

test("CHAT-010: Enter continues a formatted draft, exits an empty item and sends a plain message", async () => {
  const [, ada] = accounts;
  const room = await call<Conversation>(ada, "chat.conversation.create", { kind: "space", name: `Lists ${Date.now()}`, people: [ids.grace] });
  await openConversation(ada, room.id);
  const box = ada.getByRole("textbox", { name: "Message", exact: true });
  const formatting = ada.getByRole("button", { name: "Formatting options" });
  await formatting.click();
  await expect(box).toBeFocused();
  await box.fill("Plan");
  await box.press("Enter");
  await expect(box).toHaveValue("Plan\n");
  await ada.getByRole("button", { name: "Numbered list" }).click();
  await ada.keyboard.insertText("Design");
  await box.press("Enter");
  await ada.keyboard.insertText("Test");
  await box.press("Enter");
  await expect(box).toHaveText("Plan\n1. Design\n2. Test\n3. ");
  await box.press("Enter");
  await ada.getByRole("button", { name: "Bulleted list" }).click();
  await ada.keyboard.insertText("Review");
  await box.press("Enter");
  await ada.keyboard.insertText("Ship");
  await box.press("Enter");
  await box.press("Enter");
  await ada.keyboard.insertText("Done");
  await expect(box).toHaveText("Plan\n1. Design\n2. Test\n• Review\n• Ship\nDone");
  await test.info().attach("Formatted draft", { body: await ada.locator(".ch-field").screenshot(), contentType: "image/png" });
  await expect(message(timeline(ada), "Plan")).toHaveCount(0);
  await box.press("ControlOrMeta+Enter");
  const sent = message(timeline(ada), "Plan");
  await expect(sent.locator("ol li")).toHaveText(["Design", "Test"]);
  await expect(sent.locator("ul li")).toHaveText(["Review", "Ship"]);
  await formatting.click();
  await box.fill("Plain");
  await box.press("Shift+Enter");
  await ada.keyboard.insertText("text");
  await box.press("Enter");
  await expect(message(timeline(ada), "Plain text")).toBeVisible();

  await box.fill("- Follow up");
  await box.press("Enter");
  await expect(box).toHaveText("• Follow up\n• ");
  await box.press("ControlOrMeta+z");
  await expect(box).toHaveText("• Follow up");
  await box.press("ControlOrMeta+Enter");
  await expect(message(timeline(ada), "Follow up").locator("li")).toHaveText("Follow up");
});

test("CHAT-010: quotes, colored underlines, links and code blocks reach the reader", async () => {
  const [, ada, grace] = accounts;
  const room = await call<Conversation>(ada, "chat.conversation.create", { kind: "space", name: `Marks ${Date.now()}`, people: [ids.grace] });
  await openConversation(ada, room.id);
  const box = ada.getByRole("textbox", { name: "Message", exact: true });
  const tool = (name: string) => ada.getByRole("toolbar", { name: "Formatting options" }).getByRole("button", { name, exact: true });
  await box.fill("Review");
  await box.press("ControlOrMeta+a");
  await box.press("ControlOrMeta+u");
  await tool("Text color").click();
  await tool("Blue").click();
  await expect(box.locator("u [data-chat-color=blue]")).toHaveText("Review");
  await tool("Block quote").click();
  await box.press("ArrowRight");
  await box.press("Enter");
  await box.press("Enter");
  await expect(box.locator("u")).toHaveText("Review");
  await tool("Insert link").click();
  const dialog = ada.getByRole("dialog", { name: "Insert link" });
  await dialog.getByRole("textbox", { name: "Text to display" }).fill("Guide");
  await dialog.getByRole("textbox", { name: /Web address/ }).fill("javascript:void(0)");
  await expect(dialog.getByRole("button", { name: "Insert" })).toBeDisabled();
  await dialog.getByRole("textbox", { name: /Web address/ }).fill("https://example.com/guide");
  await dialog.getByRole("button", { name: "Insert" }).click();
  await box.press("ControlOrMeta+a");
  await box.press("ControlOrMeta+k");
  await expect(dialog.getByRole("button", { name: "Insert" })).toBeDisabled();
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await box.press("ControlOrMeta+a");
  await box.press("ArrowRight");
  await box.press("Enter");
  await tool("Code block").click();
  await ada.keyboard.insertText("- literal");
  await box.press("Enter");
  await ada.keyboard.insertText("*literal*");
  await box.press("ControlOrMeta+Enter");
  await openConversation(grace, room.id);
  const sent = message(timeline(grace), "Review");
  const colored = sent.locator("blockquote u [data-chat-color=blue]");
  await expect(colored).toHaveText("Review");
  await expect(colored).toHaveCSS("color", "rgb(33, 150, 243)");
  await expect(sent.getByRole("link", { name: "Guide", exact: true })).toHaveAttribute("href", "https://example.com/guide");
  await expect(sent.locator("pre code")).toHaveText("- literal\n*literal*");
});

test("CHAT-010: keyboard formatting styles the selected words inline, edits a message and carries into a thread reply", async () => {
  const [, ada, grace] = accounts;
  const room = await call<Conversation>(ada, "chat.conversation.create", { kind: "space", name: `Formatting ${Date.now()}`, people: [ids.grace] });
  await openConversation(ada, room.id);
  const box = ada.getByRole("textbox", { name: "Message", exact: true });
  await expect(ada.getByRole("region", { name: "Message preview" })).toHaveCount(0);
  await box.fill("请检查明天的清单");
  await box.press("ControlOrMeta+a");
  await box.press("ArrowLeft");
  await box.press("ArrowRight");
  await box.press("Shift+ArrowRight");
  await box.press("Shift+ArrowRight");
  await box.press("ControlOrMeta+b");
  await expect(box.locator("strong")).toHaveText("检查");
  await box.press("ControlOrMeta+Enter");
  await openConversation(grace, room.id);
  await expect(message(timeline(grace), "请检查明天的清单").locator("strong")).toHaveText("检查");

  await box.fill("Reviewing");
  await box.press("ControlOrMeta+a");
  await box.press("ArrowLeft");
  for (let key = 0; key < 6; key++) await box.press("Shift+ArrowRight");
  await ada.getByRole("toolbar", { name: "Formatting options" }).getByRole("button", { name: "Bold", exact: true }).click();
  await expect(box.locator("strong")).toHaveText("Review");
  await box.press("ControlOrMeta+Enter");
  await expect(message(timeline(grace), "Reviewing").locator("strong")).toHaveText("Review");

  await box.fill("Review soon");
  for (let key = 0; key < 4; key++) await box.press("Shift+ArrowLeft");
  await box.press("ControlOrMeta+b");
  await expect(box.locator("strong")).toHaveText("soon");
  const bold = ada.getByRole("toolbar", { name: "Formatting options" }).getByRole("button", { name: "Bold", exact: true });
  await expect(bold).toHaveAttribute("aria-keyshortcuts", "Control+B Meta+B");
  await bold.click();
  await expect(box).toHaveValue("Review soon");
  await expect(box).toBeFocused();
  await expect(box.locator("strong")).toHaveCount(0);
  await box.press("ControlOrMeta+i");
  await expect(box.locator("em")).toHaveText("soon");
  await box.press("ControlOrMeta+Enter");

  await openConversation(grace, room.id);
  await expect(message(timeline(grace), "Review soon").locator("em")).toHaveText("soon");
  const sent = message(timeline(ada), "Review soon");
  await sent.locator("[data-message-content]").hover();
  await sent.getByRole("button", { name: "Edit", exact: true }).click();
  await box.press("ControlOrMeta+a");
  await box.press("Backspace");
  await ada.keyboard.insertText("Review today");
  for (let key = 0; key < 5; key++) await box.press("Shift+ArrowLeft");
  await box.press("ControlOrMeta+b");
  await box.press("ControlOrMeta+Enter");
  const edited = message(timeline(grace), "Review today");
  await expect(edited.locator("strong")).toHaveText("today");
  await edited.locator("[data-message-content]").hover();
  await edited.getByRole("button", { name: "Reply in thread" }).click();
  const reply = thread(grace).getByRole("textbox", { name: "Reply in thread", exact: true });
  await reply.fill("Needs review");
  await reply.press("ControlOrMeta+a");
  await reply.press("ControlOrMeta+i");
  await expect(reply.locator("em")).toHaveText("Needs review");
  await reply.press("ControlOrMeta+Enter");
  await expect(message(thread(grace), "Needs review").locator("em")).toHaveText("Needs review");
});

test("CHAT-011: only mentions chosen in the composer survive drafting, formatting, copying text and editing", async () => {
  const [hedy, ada, grace] = accounts;
  const room = await call<Conversation>(ada, "chat.conversation.create", { kind: "space", name: `References ${Date.now()}`, people: [ids.grace, ids.hedy] });
  await openConversation(ada, room.id);
  const box = ada.getByRole("textbox", { name: "Message", exact: true });
  const pick = async (query: string, name: string) => {
    await box.press("End");
    await ada.keyboard.insertText(`@${query}`);
    await ada.getByRole("option", { name: new RegExp(name) }).click();
    await expect(box).toBeFocused();
  };
  const select = (start: number, end = start) => box.evaluate((element: HTMLTextAreaElement, selected) => {
    element.focus();
    element.setSelectionRange(selected.start, selected.end);
  }, { start, end });
  type Stored = Message & { mentions: Mention[]; everyone: boolean };
  const find = async (text: string) => (await call<{ messages: Stored[] }>(ada, "chat.message.list", { conversation: room.id })).messages.find((entry) => entry.text === text);
  const notifications = async (reader: Page, id: string) => (await call<{ message: string; reason: string }[]>(reader, "chat.notification.list")).filter((entry) => entry.message === id);
  const name = "@Grace Hopper";
  const literal = `🎉 ${name} @all `;
  await box.fill(literal);
  await pick("Gra", "Grace Hopper");
  await pick("Gra", "Grace Hopper");
  await openConversation(ada, room.id);
  const twice = literal + name + " " + name + " ";
  // The animated glyph occupies one field position. Stored mention offsets still use its full UTF-16 length.
  const displayed = (value: string) => value.replace("🎉", "\u3000");
  await expect(ada.locator(".ch-draft-art .ch-motion")).toHaveText("🎉");
  await expect(box).toHaveValue(displayed(twice));
  const first = literal.length;
  const fieldStart = displayed(literal).length;
  // Insert marks around one picked name. The literal name before it stays unlinked.
  await select(fieldStart, fieldStart + name.length);
  await ada.getByRole("button", { name: "Formatting options" }).click();
  await ada.getByRole("button", { name: "Bold", exact: true }).click();
  const marked = literal + "*" + name + "* " + name + " ";
  await expect(box.locator("strong")).toHaveText(name);
  // Refuse this send on the actual API, then send the returned draft successfully.
  await ada.route("**/capabilities/chat.message.send", async (route) => {
    await route.continue({ postData: JSON.stringify({ ...route.request().postDataJSON(), conversation: "unavailable-room" }) });
  }, { times: 1 });
  await ada.getByRole("button", { name: "Send message", exact: true }).click();
  await expect(box.locator("strong")).toHaveText(name);
  await expect(ada.locator(".ch-composer").getByRole("alert")).toBeVisible();
  await ada.getByRole("button", { name: "Send message", exact: true }).click();
  await expect.poll(() => find(marked)).toMatchObject({ everyone: false, mentions: [
    { ref: personRef(ids.grace, room.id), start: first + 1, length: name.length }, { ref: personRef(ids.grace, room.id), start: marked.lastIndexOf(name), length: name.length },
  ] });
  const sent = (await find(marked))!;
  await expect.poll(() => notifications(grace, sent.id)).toHaveLength(1);
  expect(await notifications(hedy, sent.id)).toEqual([]);

  // Editing an existing message restores its original positions, and cancelling returns to the separate unsent draft.
  await box.fill("Queued ");
  await pick("Gra", "Grace Hopper");
  const mine = timeline(ada).locator(`article[data-message="${sent.id}"]`);
  await mine.locator("[data-message-content]").hover();
  await mine.getByRole("button", { name: "Edit", exact: true }).click();
  await expect(box.locator("strong")).toHaveText(name);
  await box.press("Escape");
  await expect(box).toHaveValue("Queued " + name + " ");
  await mine.locator("[data-message-content]").hover();
  await mine.getByRole("button", { name: "Edit", exact: true }).click();
  await expect(box.locator("strong")).toHaveText(name);
  const selectName = async (index: number) => box.locator(".ch-mention").nth(index).evaluate(element => {
    const selection = window.getSelection()!;
    selection.setBaseAndExtent(element.firstChild!, 0, element.firstChild!, element.textContent!.length);
  });
  await box.focus();
  await selectName(1);
  await ada.context().grantPermissions(["clipboard-read", "clipboard-write"], { origin: new URL(ada.url()).origin });
  await ada.evaluate((value) => navigator.clipboard.writeText(value), name);
  await box.press("ControlOrMeta+v");
  await expect(box.locator("strong")).toHaveText(name);
  await selectName(0);
  await box.press("Backspace");
  await ada.keyboard.insertText(name);
  await ada.getByRole("button", { name: "Save", exact: true }).click();
  await expect.poll(() => find(marked)).toMatchObject({ id: sent.id, mentions: [], everyone: false });
  await expect(box).toHaveJSProperty("tagName", "TEXTAREA");
  await expect(box).toHaveValue("Queued " + name + " ");
  await ada.getByRole("button", { name: "Send message", exact: true }).click();
  await expect.poll(() => find("Queued " + name + " ")).toMatchObject({ mentions: [{ ref: personRef(ids.grace, room.id), start: 7, length: name.length }] });

  await box.fill("Attention ");
  await pick("all", "Everyone");
  await ada.getByRole("button", { name: "Send message", exact: true }).click();
  await expect.poll(() => find("Attention @all ")).toMatchObject({ everyone: true, mentions: [] });
  const broadcast = (await find("Attention @all "))!;
  await expect.poll(() => notifications(hedy, broadcast.id)).toHaveLength(1);
});

test("CHAT-011: undoing and redoing ordinary text keeps the chosen mention in the sent and edited message", async () => {
  const [, ada, grace] = accounts;
  const room = await call<Conversation>(ada, "chat.conversation.create", { kind: "space", name: `Undo ${Date.now()}`, people: [ids.grace] });
  await openConversation(ada, room.id);
  const box = ada.getByRole("textbox", { name: "Message", exact: true });
  const name = "@Grace Hopper ";
  await box.fill("@Gra");
  await ada.getByRole("option", { name: /Grace Hopper/ }).click();
  await expect(box).toHaveValue(name);
  await box.press("End");
  await box.press("x");
  await expect(box).toHaveValue(name + "x");
  await box.press("ControlOrMeta+z");
  await expect(box).toHaveValue(name);
  await ada.getByRole("button", { name: "Send message", exact: true }).click();
  const expected = [{ ref: personRef(ids.grace, room.id), start: 0, length: 13 }];
  type Stored = Message & { mentions: typeof expected };
  const stored = async () => (await call<{ messages: Stored[] }>(ada, "chat.message.list", { conversation: room.id })).messages.find((entry) => entry.text.startsWith(name));
  await expect.poll(stored).toMatchObject({ text: name, mentions: expected });
  const mineId = (await stored())!.id;
  const mine = timeline(ada).locator(`article[data-message="${mineId}"]`);
  await mine.locator("[data-message-content]").hover();
  await mine.getByRole("button", { name: "Edit", exact: true }).click();
  await box.press("End");
  await box.press("y");
  await box.press("ControlOrMeta+z");
  await expect(box).toHaveValue(name);
  await box.press("ControlOrMeta+Shift+z");
  await expect(box).toHaveValue(name + "y");
  await ada.getByRole("button", { name: "Save", exact: true }).click();
  await expect.poll(stored).toMatchObject({ text: name + "y", mentions: expected });
  const notifications = await call<{ message: string }[]>(grace, "chat.notification.list");
  expect(notifications.filter((entry) => entry.message === mineId)).toHaveLength(1);
});

/**
 * Translation offered as the server would offer it once a translator serves Chat (A5): the real status of the person's
 * automatic translation, with `message` ready. The running workspace has no translator of its own, so these cases stand
 * one in at the page's two calls; settings, members and edits are the real ones.
 */
async function offerTranslation(page: Page, change: (status: Record<string, unknown>) => Record<string, unknown> = (status) => status) {
  await page.route(api("capabilities/translation.status.get"), async (route) => {
    const response = await route.fetch();
    const status = await response.json();
    await route.fulfill({ response, json: change({ ...status, message: { state: "ready" } }) });
  });
}
const withdrawTranslation = (page: Page) => Promise.all([page.unroute(api("capabilities/translation.status.get")), page.unroute(api("capabilities/translation.message.translate"))]);

test("A3 and CAT-44: a reader translates one message by hand, sees its original again, and an edit clears it", async () => {
  const [, ada, grace] = accounts;
  const room = await call<Conversation>(ada, "chat.conversation.create",
    { kind: "space", name: "Translation " + Date.now(), people: [ids.grace] });
  const original = "Les cellules sont prêtes.";
  const posted = await call<Message>(ada, "chat.message.send", { conversation: room.id, text: original });
  let requests = 0;
  await offerTranslation(grace);
  await grace.route(api("capabilities/translation.message.translate"), async (route) => {
    requests++;
    expect(route.request().postDataJSON()).toEqual({ conversation: room.id, message: posted.id, to: "en-US" });
    if (requests === 1) await route.fulfill({ status: 503, json: { code: "unavailable", message: "Translator unavailable" } });
    else await route.fulfill({ json: { conversation: room.id, message: posted.id, to: "en-US", text: "The cells are ready.", from: "fr" } });
  });
  try {
    await openConversation(grace, room.id);
    await openConversation(ada, room.id);
    const item = grace.locator(`#message-${posted.id}`);
    await expect(item).toContainText(original);
    await item.focus();
    await item.getByRole("toolbar", { name: "Message actions" }).getByRole("button", { name: "More options" }).click();
    const translate = item.getByRole("menuitem", { name: "Translate", exact: true });
    await expect(translate).toBeVisible();
    expect(requests).toBe(0);
    await translate.click();
    await expect(item.getByRole("alert")).toHaveText("Translator unavailable");
    await item.focus();
    await item.getByRole("toolbar", { name: "Message actions" }).getByRole("button", { name: "More options" }).click();
    await item.getByRole("menuitem", { name: "Translate", exact: true }).click();
    // The translation shows in place of the text, with the control that names the original's language.
    await expect(item).toContainText("The cells are ready.");
    await expect(item).not.toContainText(original);
    const toggle = item.getByRole("button", { name: "View original (French)" });
    await expect(toggle).toHaveCSS("height", "24px");
    await expect(toggle).toHaveCSS("font-size", "11px");
    await expect(toggle).toHaveCSS("border-radius", "4px");
    await item.focus();
    await item.getByRole("toolbar", { name: "Message actions" }).getByRole("button", { name: "More options" }).click();
    await expect(item.getByRole("menuitem", { name: "Translate", exact: true })).toHaveCount(0);
    await grace.keyboard.press("Escape");
    await expect(message(timeline(ada), original)).not.toContainText("The cells are ready.");
    await toggle.click();
    await expect(item).toContainText(original);
    await item.getByRole("button", { name: "Show translation" }).click();
    await expect(item).toContainText("The cells are ready.");
    await call(ada, "chat.message.edit", { conversation: room.id, message: posted.id, text: "Le tableau est prêt." });
    await expect(item).toContainText("Le tableau est prêt.");
    await expect(item.getByRole("button", { name: /View original/ })).toHaveCount(0);
    await item.focus();
    await item.getByRole("toolbar", { name: "Message actions" }).getByRole("button", { name: "More options" }).click();
    await expect(item.getByRole("menuitem", { name: "Translate", exact: true })).toBeVisible();
    expect(requests).toBe(2);
  } finally {
    await withdrawTranslation(grace);
  }
});

test("CAT-44 and CAT-45: with automatic translation on, another's message shows in the reader's language; a reader who left it off, the list and the sender see it as written", async () => {
  const [hedy, ada, grace] = accounts;
  const name = "Automatic " + Date.now();
  const room = await call<Conversation>(ada, "chat.conversation.create", { kind: "space", name, people: [ids.grace, ids.hedy] });
  const original = "Les cellules sont prêtes pour la démonstration.";
  const posted = await call<Message>(ada, "chat.message.send", { conversation: room.id, text: original });
  const english = await call<Message>(ada, "chat.message.send", { conversation: room.id, text: "The demo starts at noon." });
  const translations: Record<string, string> = { [original]: "The cells are ready for the demo.", "Le tableau est prêt pour la réunion.": "The board is ready for the meeting." };
  const asked: string[][] = [];
  await offerTranslation(grace);
  await offerTranslation(hedy);
  await grace.route(api("capabilities/translation.message.translate"), async (route) => {
    const input = route.request().postDataJSON() as { conversation: string; messages: string[]; to: string };
    asked.push(input.messages);
    const answers = await Promise.all(input.messages.map(async (id) => {
      const found = await call<Message>(grace, "chat.message.get", { conversation: input.conversation, message: id });
      return translations[found.text] ? { message: id, state: "translated", from: "fr", text: translations[found.text], mentions: [] }
        : { message: id, state: "original", from: "en", why: "same_language" };
    }));
    await route.fulfill({ json: { conversation: input.conversation, to: input.to, messages: answers } });
  });
  const automatic = async (value: boolean | null) => {
    const { automatic: state } = await call<{ automatic: { version: number } }>(grace, "translation.status.get");
    await call(grace, "translation.automatic.set", { value, expectedVersion: state.version });
  };
  try {
    await automatic(null);
    await openConversation(grace, room.id);
    // Off until the person turns it on, in Chat settings › Message & Media (docs/ui/chat.md, "Settings").
    await expect(grace.locator(`#message-${posted.id}`)).toContainText(original);
    await grace.getByRole("button", { name: "Chat settings" }).click();
    const settings = grace.getByRole("dialog", { name: "Chat settings" });
    await expect(settings).toHaveCSS("border-radius", "28px");
    await expect(settings.getByRole("link", { name: "Message & Media" })).toHaveCSS("height", "56px");
    const toggle = settings.getByRole("switch", { name: "Automatic translation" });
    await expect(toggle).toHaveAttribute("aria-checked", "false");
    await expect(toggle).toHaveCSS("width", "39px");
    await toggle.click();
    await expect(toggle).toHaveAttribute("aria-checked", "true");
    await expect(settings).toContainText("Set by you.");
    await settings.getByRole("button", { name: "Close" }).click();

    const item = grace.locator(`#message-${posted.id}`);
    await expect(item).toContainText("The cells are ready for the demo.");
    await expect(item.getByRole("button", { name: "View original (French)" })).toBeVisible();
    await expect(grace.locator(`#message-${english.id}`)).toContainText("The demo starts at noon.");
    await expect(grace.locator(`#message-${english.id}`).getByRole("button", { name: /View original/ })).toHaveCount(0);
    expect(asked.flat()).toEqual(expect.arrayContaining([posted.id, english.id]));
    await item.getByRole("button", { name: "View original (French)" }).click();
    await expect(item).toContainText(original);
    await item.getByRole("button", { name: "Show translation" }).click();
    await expect(item).toContainText("The cells are ready for the demo.");

    // Hedy left it off: she reads the message as written, and the sender reads it as written.
    await openConversation(hedy, room.id);
    await expect(hedy.locator(`#message-${posted.id}`)).toContainText(original);
    await expect(hedy.locator(`#message-${posted.id}`).getByRole("button", { name: /View original/ })).toHaveCount(0);
    await openConversation(ada, room.id);
    await expect(ada.locator(`#message-${posted.id}`)).toContainText(original);

    // An edit replaces the translation.
    await call(ada, "chat.message.edit", { conversation: room.id, message: posted.id, text: "Le tableau est prêt pour la réunion." });
    await expect(item).toContainText("The board is ready for the meeting.");

    // The preview in the list stays as written.
    await visit(grace, "#/chat");
    await expect(grace.locator("a.ch-row").filter({ hasText: name })).toContainText("The demo starts at noon.");
  } finally {
    await automatic(null).catch(() => {});
    await withdrawTranslation(grace);
    await withdrawTranslation(hedy);
  }
});

test("CAT-45: a switch an organization locked is disabled with the reason", async () => {
  const [, , grace] = accounts;
  await offerTranslation(grace, (status) => ({ ...status, automatic: { value: false, level: "organization", locked: { level: "organization", reason: "Not for client conversations" }, version: 0 } }));
  try {
    await visit(grace, "#/chat");
    await grace.getByRole("button", { name: "Chat settings" }).click();
    const settings = grace.getByRole("dialog", { name: "Chat settings" });
    await expect(settings.getByRole("switch", { name: "Automatic translation" })).toBeDisabled();
    await expect(settings).toContainText("Locked by your organization: Not for client conversations");
  } finally {
    await withdrawTranslation(grace);
  }
});

test("CAT-46: without a translator no message offers Translate message and Chat has no automatic translation", async () => {
  const [, ada, grace] = accounts;
  const room = await call<Conversation>(ada, "chat.conversation.create", { kind: "space", name: "No translator " + Date.now(), people: [ids.grace] });
  const posted = await call<Message>(ada, "chat.message.send", { conversation: room.id, text: "Les cellules sont prêtes." });
  await offerTranslation(grace, (status) => ({ ...status, message: { state: "not_configured", reason: "No translator is configured." } }));
  try {
    await openConversation(grace, room.id);
    const item = grace.locator(`#message-${posted.id}`);
    await item.locator("[data-message-content]").hover();
    await expect(item.getByRole("toolbar", { name: "Message actions" })).toBeVisible();
    await item.getByRole("button", { name: "More options" }).click();
    await expect(item.getByRole("menuitem", { name: "Translate", exact: true })).toHaveCount(0);
    await grace.keyboard.press("Escape");
    await grace.getByRole("button", { name: "Chat settings" }).click();
    const settings = grace.getByRole("dialog", { name: "Chat settings" });
    await expect(settings.getByRole("switch", { name: "Read receipts" })).toBeVisible();
    await expect(settings.getByRole("switch", { name: "Automatic translation" })).toHaveCount(0);
    await settings.getByRole("button", { name: "Close" }).click();
  } finally {
    await withdrawTranslation(grace);
  }
});

test("WAT-28: the responsible employee reviews a scheduled announcement and the space identifies its organization agent", async () => {
  const [admin, reviewer, reader] = accounts;
  const { account } = await call<{ account: { id: string; version: number } }>(admin, "identity.serviceaccount.create", {
    name: "Atlas", purpose: "Announce the weekly internal briefing", responsible: ids.grace,
  });
  const room = await call<Conversation>(admin, "chat.conversation.create", { kind: "space", name: `All hands ${Date.now()}`, people: [ids.ada, ids.grace] });
  let flow: { id: string; draftRevision: number } | undefined;
  try {
    await call(admin, "chat.announcement.publisher", { account: account.id, conversation: room.id, enabled: true });
    const text = "The weekly internal briefing starts at nine.";
    flow = await call(admin, "automation.flow.create", { definition: {
      document: { dsl: "1.0.0", namespace: "default", name: "weekly-announcement", version: "1.0.0", title: "Weekly announcement" },
      schedule: { after: "P7D" },
      do: [{ announcement: { call: "automation.announcement.review:1@default", with: { conversation: room.id, text } } }],
    } });
    await call(admin, "automation.flow.turnon", { id: flow.id, revision: flow.draftRevision, serviceAccount: account.id, taskOwner: ids.ada });
    await openConversation(reader, room.id);
    await expect(message(timeline(reader), text)).toHaveCount(0);
    await visit(reviewer, "#/flows/activity");
    const decision = reviewer.getByRole("region", { name: "Waiting for your approval" }).getByRole("listitem").filter({ hasText: text });
    await expect(decision).toContainText(room.name);
    await decision.getByRole("button", { name: "Approve" }).click();
    const posted = message(timeline(reader), text);
    await expect(posted).toContainText("Atlas");
    await expect(posted).toContainText("Organization’s agent");
    await expect(posted).toHaveCount(1);
  } finally {
    if (flow) await call(admin, "automation.flow.delete", { id: flow.id });
    await call(admin, "chat.conversation.delete", { conversation: room.id });
    await call(admin, "identity.serviceaccount.update", { id: account.id, expectedVersion: account.version, responsible: ids.hedy, state: "disabled" });
  }
});
