import { expect, test, type Locator, type Page } from "@playwright/test";
import { api, call, closeAccounts, make, prepareAccounts, remove, visit } from "./support/accounts";
import { loadAdminConversation } from "./support/admin";

/*
 * The conversation with oneself (BRG-012) and the recipient picker every app shares (BRG-011), as people see them in
 * Chat on the server with accounts, whose organization has the Matrix stand-in as its homeserver (see chat.spec.ts).
 * Ada and Grace are members. Each case names what it makes with the time, since the server is shared within a shard
 * and a person keeps one conversation with themselves across cases.
 */

interface Conversation { id: string; name: string; kind: string }
interface Message { id: string; text: string }

const chatNav = (page: Page) => page.getByRole("navigation", { name: "Chat" });
const timeline = (page: Page) => page.getByRole("log", { name: "Messages" });
const message = (scope: Page | Locator, text: string) => scope.getByRole("article", { name: /^Message from / }).filter({ hasText: text });

/** Opens New chat's menu, from the drawer, which a phone's width keeps closed until the main menu opens it. */
async function newChat(page: Page) {
  const nav = chatNav(page);
  // Chat is ready once its drawer is in the page, drawn or not (a closed one is hidden, which a role query skips);
  // only then does it say whether it is open.
  await expect(page.locator("nav.ch-drawer")).toBeAttached();
  const button = nav.getByRole("button", { name: "New chat" });
  if (page.viewportSize()!.width < 900 && !await button.isVisible()) await page.getByRole("button", { name: "Main menu" }).click();
  await button.click();
}

let accounts: Page[];
test.beforeAll(async ({ browser }) => {
  accounts = await prepareAccounts(browser, "Ada Lovelace", "Grace Hopper");
});
test.afterAll(async () => { await closeAccounts(accounts ?? []); });

test("BRG-012: a person writes to themselves, finds it first in the list, replies and searches in it, and nobody else reads it", async () => {
  test.setTimeout(180_000);
  const [, ada, grace] = accounts;
  await ada.setViewportSize({ width: 1440, height: 900 });
  const word = `ledger${Date.now()}`;
  // Another conversation with later activity, which the list still shows after one's own.
  const space = await call<Conversation>(ada, "chat.conversation.create", { kind: "space", name: `Later ${word}`, people: [] });

  await visit(ada, "#/chat");
  await newChat(ada);
  await ada.getByRole("button", { name: "Message yourself" }).click();
  const heading = ada.getByRole("heading", { name: "Ada Lovelace (you)", exact: true });
  await expect(heading).toBeVisible();
  await expect(ada.locator(".ch-conversation-head")).toContainText("Only you can see this conversation");
  const members = ada.locator(".ch-conversation-head").getByRole("button", { name: "View members" });
  await expect(ada.getByRole("button", { name: "Add people" })).toHaveCount(0);
  await members.click();
  await expect(ada.getByRole("button", { name: "Add people" })).toBeDisabled();
  await members.click();
  // The address holds the id as a path segment, encoded: one's own conversation's id has a colon.
  const own = decodeURIComponent(/#\/chat\/c\/([^/?]+)/.exec(ada.url())![1]);

  const box = ada.getByRole("textbox", { name: "Message", exact: true });
  await box.fill(`Check the numbers ${word}`);
  await box.press("Enter");
  await expect(message(timeline(ada), `Check the numbers ${word}`)).toBeVisible();
  await call(ada, "chat.message.send", { conversation: space.id, text: "Activity after the note" });
  await visit(ada, "#/chat");
  // Listed first among direct messages once it holds anything.
  await expect(chatNav(ada).getByRole("region", { name: "Direct messages" }).locator(".ch-nav-item").first()).toContainText("Ada Lovelace (you)");

  // Replying works as in any conversation.
  const sent = (await call<{ messages: Message[] }>(ada, "chat.message.list", { conversation: own })).messages.find((entry) => entry.text.includes(word))!;
  await call(ada, "chat.message.send", { conversation: own, thread: sent.id, text: `And the forecast ${word}` });
  await visit(ada, `#/chat/c/${encodeURIComponent(own)}`);
  await expect(message(timeline(ada), `Check the numbers ${word}`).getByRole("link", { name: /1 reply/ })).toBeVisible();

  // Search finds it for Ada...
  await ada.getByRole("searchbox", { name: "Search in chat" }).fill(word);
  await ada.getByRole("searchbox", { name: "Search in chat" }).press("Enter");
  await expect(ada.getByRole("list", { name: "Search results" }).getByRole("link")).toHaveCount(2);

  // ...and for nobody else; Grace cannot open it by its address either.
  await visit(grace, "#/chat");
  await grace.getByRole("searchbox", { name: "Search in chat" }).fill(word);
  await grace.getByRole("searchbox", { name: "Search in chat" }).press("Enter");
  await expect(grace.getByRole("list", { name: "Search results" }).getByRole("link")).toHaveCount(0);
  expect((await grace.request.post(api("capabilities/chat.conversation.get"), { data: { conversation: own } })).status()).toBe(404);
  await visit(grace, `#/chat/c/${encodeURIComponent(own)}`);
  await expect(grace.getByRole("textbox", { name: "Message", exact: true })).toHaveCount(0);
  await expect(chatNav(grace)).not.toContainText("Ada Lovelace (you)");

  // On a phone's width the conversation keeps its name and the composer.
  await ada.setViewportSize({ width: 390, height: 844 });
  await visit(ada, `#/chat/c/${encodeURIComponent(own)}`);
  await expect(heading).toBeVisible();
  await expect(ada.getByRole("textbox", { name: "Message", exact: true })).toBeVisible();
  expect(await ada.evaluate(() => document.documentElement.scrollWidth)).toBe(390);
  await ada.setViewportSize({ width: 1440, height: 900 });
});

for (const viewport of [{ width: 1440, height: 900 }, { width: 390, height: 844 }]) {
  test(`BRG-011: Chat search opens people by name or email and spaces by keyboard (${viewport.width}px)`, async ({}, info) => {
    const [, ada] = accounts;
    await ada.setViewportSize(viewport);
    const name = `Projectgarden${Date.now()}`;
    const space = await call<Conversation>(ada, "chat.conversation.create", { kind: "space", name, people: [] });
    await visit(ada, "#/chat");
    const search = ada.getByRole("searchbox", { name: "Search in chat" });
    const list = ada.getByRole("listbox", { name: "Find a person or conversation" });
    const person = list.getByRole("option").filter({ hasText: "Grace Hopper" }).filter({ hasText: "grace@example.com" });
    if (viewport.width < 900) await expect(ada.getByRole("button", { name: "Main menu" })).toHaveAttribute("aria-expanded", "false");
    await search.click();
    await search.fill("Grace Hopper");
    await expect(person).toContainText("grace@example.com");
    await expect(person.locator(".pp-avatar")).toBeVisible();
    await expect(person).toBeInViewport();
    expect(await ada.evaluate(() => document.documentElement.scrollWidth)).toBe(viewport.width);
    await info.attach("chat-search", { body: await ada.screenshot(), contentType: "image/png" });
    await person.click();
    await expect(ada.getByRole("heading", { name: "Grace Hopper", exact: true })).toBeVisible();
    const direct = ada.url();
    await search.click();
    await expect(person).toBeVisible();
    await search.press("Escape");
    await expect(list).toHaveCount(0);
    await search.fill(name);
    await expect(list.getByRole("option")).toHaveText(new RegExp(name));
    await expect(list.getByTestId("conversation-avatar")).toBeVisible();
    await search.press("ArrowDown");
    await search.press("Enter");
    await expect(ada).toHaveURL(new RegExp("#/chat/c/" + space.id));
    await expect(ada.getByRole("heading", { name, exact: true })).toBeVisible();
    await search.fill("grace@example.com");
    await person.click();
    await expect(ada).toHaveURL(direct);
    await expect(ada.getByRole("heading", { name: "Grace Hopper", exact: true })).toBeVisible();
    await search.fill("Grace Hopper");
    await expect(person).toBeVisible();
    // Split Home keeps search global. A full-screen conversation starts with its own scope.
    const clearScope = ada.getByRole("button", { name: "Search all conversations" });
    if (viewport.width < 900) await clearScope.click();
    else await expect(clearScope).toHaveCount(0);
    await search.press("Enter");
    await expect(ada).toHaveURL(/#\/chat\/search\?q=Grace\+Hopper/);
    await expect(ada.locator(".ch-search-form")).toBeVisible();
    await ada.goBack();
    await expect(ada.getByRole("heading", { name: "Grace Hopper", exact: true })).toBeVisible();
    await expect(search).toHaveValue("");

    await visit(ada, "?pack=slack#/chat");
    await expect(ada.getByTestId("slack-topbar")).toBeVisible();
    await search.click();
    await search.fill("grace@example.com");
    await expect(person.locator(".pp-avatar")).toBeInViewport();
    const suggestions = ada.locator(".ch-search-suggestions");
    for (const mode of ["light", "dark"] as const) {
      await ada.evaluate(theme => {
        document.documentElement.dataset.theme = theme;
        document.documentElement.style.colorScheme = theme;
      }, mode);
      await expect(suggestions).toHaveCSS("background-color", mode === "light" ? "rgb(255, 255, 255)" : "rgb(34, 37, 41)");
      const contrast = await suggestions.evaluate(panel => {
        function luminance(color: string) {
          const [r, g, b] = color.match(/\d+/g)!.slice(0, 3).map(Number).map(channel => {
            const c = channel / 255;
            return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
          });
          return 0.2126 * r + 0.7152 * g + 0.0722 * b;
        }
        const background = luminance(getComputedStyle(panel).backgroundColor);
        return [".pp-name", ".pp-detail", "button"].map(selector => {
          const text = luminance(getComputedStyle(panel.querySelector(selector)!).color);
          return (Math.max(text, background) + 0.05) / (Math.min(text, background) + 0.05);
        });
      });
      expect(Math.min(...contrast), mode).toBeGreaterThanOrEqual(4.5);
      await info.attach("contrast-" + mode, { body: JSON.stringify(contrast), contentType: "application/json" });
      await info.attach("slack-chat-" + mode, { body: await ada.screenshot(), contentType: "image/png" });
    }
    await search.press("ArrowDown");
    await expect(person).toHaveAttribute("aria-selected", "true");
    await info.attach("slack-chat-search", { body: await ada.screenshot(), contentType: "image/png" });
    await search.press("Enter");
    await expect.poll(() => new URL(ada.url()).hash).toBe(new URL(direct).hash);
  });

  test(`BRG-011: the recipient picker offers Me first, then people and conversations, and Find a chat goes where it is picked (${viewport.width}×${viewport.height})`, async () => {
    test.setTimeout(180_000);
    const [, ada] = accounts;
    await ada.setViewportSize(viewport);
    const word = `Roadmap ${Date.now()}`;
    const grace = (await call<{ results: { id: string; name: string }[] }>(ada, "organization.people.search", { query: "Grace Hopper", kinds: ["person"] })).results[0];
    const space = await call<Conversation>(ada, "chat.conversation.create", { kind: "space", name: word, people: [grace.id] });

    await visit(ada, "#/chat");
    await newChat(ada);
    await ada.getByRole("button", { name: "Find a person or conversation" }).click();
    const dialog = ada.getByRole("dialog", { name: "Find a chat" });
    const field = dialog.getByRole("combobox", { name: "Type a name, or choose Me" });
    await expect(field).toBeFocused();
    const list = dialog.getByRole("listbox", { name: "Type a name, or choose Me" });
    // Me first; then people and conversations; nothing outside before an administrator connects a platform.
    const headings = list.locator(".pp-heading");
    await expect(headings.first()).toHaveText("Me");
    await expect(headings.nth(1)).toHaveText("People and conversations");
    await expect(list).not.toContainText("Outside conversations");
    await expect(list).not.toContainText("Outside people");
    const me = list.getByRole("option").first();
    await expect(me).toContainText("Your own conversation in Chat");
    await expect(me).toHaveAttribute("aria-selected", "true");
    await expect(me).toHaveCSS("height", "44px");
    const suggestion = list.getByRole("option").filter({ hasText: word });
    await expect(suggestion).toContainText("Space · 2 members");
    await expect(suggestion.getByTestId("conversation-avatar")).toHaveAttribute("data-collage-count", "2");
    expect(await ada.evaluate(() => document.documentElement.scrollWidth)).toBe(viewport.width);

    // Typing narrows from the first letter; the keyboard picks.
    await field.fill(word.slice(0, 9));
    await expect(list.getByRole("option").filter({ hasText: word })).toBeVisible();
    await expect(list.getByRole("option").filter({ hasText: "Your own conversation in Chat" })).toHaveCount(0);
    await field.fill(word);
    await expect(list.getByRole("option")).toHaveCount(1);
    await field.press("Enter");
    await expect(ada.getByRole("heading", { name: word, exact: true })).toBeVisible();
    expect(ada.url()).toContain(`#/chat/c/${space.id}`);

    // A person opens the direct message with them; Me opens one's own conversation.
    await newChat(ada);
    await ada.getByRole("button", { name: "Find a person or conversation" }).click();
    await dialog.getByRole("combobox", { name: "Type a name, or choose Me" }).fill("Grace");
    await list.getByRole("option").filter({ hasText: "Grace Hopper" }).filter({ hasText: "grace@example.com" }).click();
    await expect(ada.getByRole("heading", { name: "Grace Hopper", exact: true })).toBeVisible();
    await newChat(ada);
    await ada.getByRole("button", { name: "Find a person or conversation" }).click();
    await list.getByRole("option").first().click();
    await expect(ada.getByRole("heading", { name: "Ada Lovelace (you)", exact: true })).toBeVisible();
    await ada.setViewportSize({ width: 1440, height: 900 });
  });
}

test("BRG-010 and BRG-015: forward one private message with a note, preview it and open its source only as a reader", async ({ browser }, info) => {
  const [, ada, grace] = accounts;
  const own = await call<Conversation>(ada, "chat.conversation.self", {});
  const longName = `Planning ${Date.now()} · Customer experience and product design across international markets`;
  await call(ada, "chat.conversation.create", { kind: "space", name: longName, people: [] });
  const text = `Source for forwarding ${Date.now()}`;
  const file = await make(ada, "doc", `Private figures ${Date.now()}`);
  const sent = await call<Message>(ada, "chat.message.send", { conversation: own.id, text, files: [file] });
  await visit(ada, `#/chat/c/${encodeURIComponent(own.id)}?message=${encodeURIComponent(sent.id)}`);
  const source = message(timeline(ada), text);
  await source.locator("[data-message-content]").hover();
  await source.getByRole("button", { name: "More options" }).click();
  const forwardAction = source.getByRole("menuitem", { name: "Forward message", exact: true });
  await expect(forwardAction).toBeVisible();
  const menu = source.getByTestId("chat-more-menu");
  expect((await menu.boundingBox())!.width).toBeGreaterThanOrEqual(183);
  await forwardAction.click();
  const dialog = ada.getByRole("dialog", { name: "Forward message", exact: true });
  const picker = dialog.getByRole("combobox", { name: "Recipients" });
  await picker.fill(longName);
  await dialog.getByRole("option").filter({ hasText: longName }).click();
  const chip = dialog.locator(".rp-chip").filter({ hasText: longName });
  await expect(chip.getByTestId("conversation-avatar")).toHaveAttribute("data-avatar-size", "24");
  expect(await dialog.locator(".rp-box").evaluate(box => box.scrollWidth - box.clientWidth)).toBeLessThanOrEqual(1);
  await chip.getByRole("button", { name: `Remove ${longName}` }).click();
  await picker.click();
  await dialog.getByRole("option").filter({ hasText: "Your own conversation in Chat" }).click();
  await picker.fill("Grace Hopper");
  await dialog.getByRole("option").filter({ hasText: "Grace Hopper" }).filter({ hasText: "grace@example.com" }).click();
  const note = `Please look at these numbers ${sent.id}`;
  await dialog.getByRole("textbox", { name: "Add a note (optional)" }).fill(note);
  await dialog.getByRole("button", { name: "Preview forward" }).click();
  const colleague = dialog.getByRole("region", { name: "Grace Hopper" });
  await expect(colleague).toContainText(note);
  await expect(colleague).toContainText(text);
  await expect(colleague).toContainText(/Some recipients may need access to this file\.|can't open/);
  await info.attach("forward-preview", { contentType: "image/png", body: await dialog.screenshot() });
  await dialog.getByRole("button", { name: "Send forward" }).click();
  await expect(colleague.getByRole("status")).toHaveText("Delivered");
  await dialog.getByRole("button", { name: "Done" }).click();
  const selfCopy = message(timeline(ada), note);
  await expect(selfCopy).toContainText("Forwarded from");
  await expect(selfCopy.getByRole("link", { name: "Open original message" })).toHaveAttribute("href", new RegExp(encodeURIComponent(sent.id)));
  const rooms = await call<(Conversation & { people: { name: string }[] })[]>(grace, "chat.conversation.list", {});
  const direct = rooms.find(room => room.kind === "direct" && room.people.some(person => person.name === "Ada Lovelace"))!;
  await visit(grace, `#/chat/c/${encodeURIComponent(direct.id)}`);
  const received = message(timeline(grace), note);
  await expect(received).toContainText(text);
  await expect(received).toContainText("Forwarded from");
  await expect(received.getByRole("link", { name: "Open original message" })).toHaveCount(0);
  const attribution = await received.locator(".ch-forward-origin").innerText();
  await received.locator("[data-message-content]").hover();
  await received.getByRole("button", { name: "More options" }).click();
  await received.getByRole("menuitem", { name: "Forward message", exact: true }).click();
  const again = grace.getByRole("dialog", { name: "Forward message", exact: true });
  await again.getByRole("combobox", { name: "Recipients" }).click();
  await again.getByRole("option").filter({ hasText: "Your own conversation in Chat" }).click();
  await again.getByRole("button", { name: "Preview forward" }).click();
  await again.getByRole("button", { name: "Send forward" }).click();
  await expect(again.getByRole("status")).toHaveText("Delivered");
  await again.getByRole("button", { name: "Done" }).click();
  const protectedLink = received.locator(`a[href*="/file/${file}"]`);
  const anonymous = await browser.newPage();
  try {
    await anonymous.goto((await protectedLink.getAttribute("href"))!);
    await expect(anonymous.getByRole("link", { name: "Continue with Test directory" })).toBeVisible();
    const graceSelf = await call<Conversation>(grace, "chat.conversation.self", {});
    await visit(grace, `#/chat/c/${encodeURIComponent(graceSelf.id)}`);
    const twice = message(timeline(grace), note);
    await expect(twice.locator(".ch-forward-origin")).toHaveText(attribution);
    await expect(twice.getByRole("link", { name: "Open original message" })).toHaveCount(0);
  } finally { await anonymous.close(); await remove(ada, file); }
});

test("BRG-035: an administrator saves forward size and target policy independently on a phone", async ({}, info) => {
  const [hedy] = accounts;
  await hedy.setViewportSize({ width: 390, height: 844 });
  await visit(hedy, "#/admin/p/chat.settings/connections");
  const policy = hedy.getByRole("region", { name: "Forwarding file copies" });
  const all = policy.getByRole("checkbox", { name: "All targets that accept file copies" });
  const limit = policy.getByRole("spinbutton", { name: "Maximum bytes per file (0 for links only)" });
  await expect(all).toBeVisible();
  const originalAll = await all.isChecked();
  const originalSize = await limit.inputValue();
  async function clickSave(name: string) {
    const response = hedy.waitForResponse(reply => reply.url().includes("/capabilities/admin.setting.change") && reply.request().method() === "POST");
    await policy.getByRole("button", { name }).click();
    expect((await response).ok()).toBe(true);
    await expect(limit).toBeEnabled();
  }
  try {
    await all.setChecked(!originalAll);
    await limit.fill("65536");
    await clickSave("Save file size limit");
    await expect(all).toBeChecked({ checked: !originalAll });
    await clickSave("Save allowed targets");
    await visit(hedy, "#/admin/p/chat.settings/connections");
    await expect(limit).toHaveValue("65536");
    await expect(all).toBeChecked({ checked: !originalAll });
    const bounds = await policy.boundingBox();
    expect(bounds!.x + bounds!.width).toBeLessThanOrEqual(390);
    await info.attach("forward-copy-policy-phone", { contentType: "image/png", body: await policy.screenshot() });
  } finally {
    await all.setChecked(originalAll);
    await clickSave("Save allowed targets");
    await limit.fill(originalSize);
    await clickSave("Save file size limit");
  }
});

test("BAT-05: space managers set a standing destination, members see it and an administrator pauses it", async ({}, info) => {
  const [admin, manager, member] = accounts;
  const name = `Sales ${Date.now()}`;
  const colleague = (await call<{ results: { id: string }[] }>(manager, "organization.people.search", { query: "Grace Hopper", kinds: ["person"] })).results[0];
  const source = await call<Conversation>(manager, "chat.conversation.create", { kind: "space", name, people: [colleague.id] });
  const destination = await call<Conversation>(manager, "chat.conversation.create", { kind: "space", name: `${name} reports`, people: [colleague.id] });
  await Promise.all([visit(manager, `#/chat/c/${source.id}`), visit(member, `#/chat/c/${source.id}`)]);
  const managerHeader = manager.locator(".ch-conversation-head");
  await managerHeader.getByRole("button", { name: "More options" }).click();
  await manager.locator(".ch-conversation-menu").getByText("Manage conversation", { exact: true }).click();
  await manager.getByRole("button", { name: "Space settings" }).click();
  await manager.getByRole("dialog", { name: "Space settings" }).getByRole("button", { name: "Automatic forwarding" }).click();
  const panel = manager.getByRole("dialog", { name: "Automatic forwarding" });
  await panel.getByRole("combobox", { name: "Forward new messages to" }).fill(destination.name);
  await panel.getByRole("option").filter({ hasText: destination.name }).click();
  await panel.getByRole("button", { name: "Enable forwarding" }).click();
  await expect(panel).toContainText(`${name} → ${destination.name}`);
  await expect(panel).toContainText("Grace Hopper");
  await expect(panel).toContainText("Ada Lovelace");
  const dialogBounds = await panel.boundingBox();
  expect(dialogBounds!.width).toBeGreaterThan(200);
  await info.attach("Automatic forwarding settings", { body: await panel.screenshot(), contentType: "image/png" });
  await panel.getByRole("button", { name: "Close" }).click();
  const badge = member.locator(".ch-conversation-head").getByRole("button", { name: `Forwarding to ${destination.name}` });
  await expect(badge).toBeVisible();
  const header = member.locator(".ch-conversation-head");
  const heading = await header.getByRole("heading", { name, exact: true }).boundingBox();
  const frame = await header.boundingBox();
  const badgeBounds = await badge.boundingBox();
  expect(heading!.y).toBeGreaterThanOrEqual(frame!.y);
  expect(badgeBounds!.y + badgeBounds!.height).toBeLessThanOrEqual(frame!.y + frame!.height);
  await badge.click();
  const readonly = member.getByRole("dialog", { name: "Automatic forwarding" });
  await expect(readonly.getByRole("button", { name: "Pause forwarding" })).toHaveCount(0);
  await readonly.getByRole("button", { name: "Close" }).click();
  const text = `Live message ${name}`;
  const box = manager.getByRole("textbox", { name: "Message", exact: true });
  await box.fill(text); await box.press("Enter");
  await expect.poll(async () => (await call<{ messages: Message[] }>(member, "chat.message.list", { conversation: destination.id })).messages.filter(post => post.text === text).length).toBe(1);
  const department = await call<{ id: string }>(admin, "organization.group.save", { name: name + " department" });
  await visit(admin, "#/admin/p/chat.settings/connections");
  const binding = admin.getByRole("group", { name: "Conversation department", exact: true });
  const sourcePicker = binding.getByRole("combobox", { name: "Group conversation or space" });
  const departmentPicker = binding.getByRole("combobox", { name: "Department", exact: true });
  const storedDepartment = async () => (await call<{ department?: string }[]>(admin, "chat.admin.conversation.list", { conversation: source.id, summary: true }))[0]?.department;
  const sourceOption = sourcePicker.locator(`option[value="${source.id}"]`);
  try {
    await loadAdminConversation(admin, sourceOption);
    await sourcePicker.selectOption(source.id);
    await expect(departmentPicker).toHaveValue("");
    await departmentPicker.selectOption(department.id);
    await expect.poll(storedDepartment).toBe(department.id);
    await admin.reload();
    await loadAdminConversation(admin, sourceOption);
    await sourcePicker.selectOption(source.id);
    await expect(departmentPicker).toHaveValue(department.id);
    await info.attach("Conversation department", { body: await binding.screenshot(), contentType: "image/png" });
    const bounds = await departmentPicker.boundingBox();
    expect(bounds!.height).toBe(40);
    await info.attach("Department control bounds", { body: JSON.stringify(bounds), contentType: "application/json" });
    await departmentPicker.focus();
    await departmentPicker.press("n");
    await expect(departmentPicker).toHaveValue("");
    await expect.poll(storedDepartment).toBeUndefined();
  } finally {
    await call(admin, "organization.group.delete", { id: department.id });
  }
  const routes = admin.getByRole("group", { name: "Allowed destinations", exact: true });
  await routes.getByRole("checkbox", { name: "Any target its own audience allows" }).uncheck();
  const sources = routes.getByRole("combobox", { name: "Source conversation", exact: true });
  await loadAdminConversation(admin, sources.locator(`option[value="${destination.id}"]`));
  await sources.selectOption(source.id);
  await expect(sources).toHaveValue(source.id);
  await expect(sources.locator("option").filter({ hasText: destination.name })).toHaveCount(1);
  // The source filter is only a local draft. The organization's persisted policy is untouched by this browser.
  const adminRule = admin.getByRole("listitem").filter({ hasText: `${name} → ${destination.name}` });
  await adminRule.getByRole("button", { name: "Pause forwarding" }).click();
  await expect(adminRule).toContainText("Paused");
  await expect(badge).toHaveCount(0);
  await adminRule.getByRole("button", { name: "Remove", exact: true }).click();
  await adminRule.getByRole("button", { name: "Remove this rule" }).click();
  await expect(adminRule).toHaveCount(0);
});
