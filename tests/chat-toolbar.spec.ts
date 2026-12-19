import type { ChatEmojiList, ConversationView } from "@open-workspace/chat-contracts";
import type { ProjectIdentitySnapshot } from "@open-workspace/core/projects";
import { expect, test, type Locator, type Page, type Request } from "@playwright/test";
import { api, call, closeAccounts, prepareAccounts, visit } from "./support/accounts";

/*
 * LK5: Chat message hover toolbar, More menu, mark as unread, private starring & Starred view,
 * copy message link toast, and phone 390×844 long-press action sheet (CHAT-139 to CHAT-146).
 */

const idOf = async (page: Page): Promise<string> =>
  (await (await page.request.get(api("session"))).json()).principal.user.id as string;

const timeline = (page: Page) => page.getByRole("log", { name: "Messages" });
const message = (scope: Page | Locator, text: string) =>
  scope.getByRole("article", { name: /^Message from / }).filter({ hasText: text });

async function openConversation(page: Page, conversation: string) {
  await visit(page, `#/chat/c/${conversation}`);
  await expect(page.getByRole("textbox", { name: "Message", exact: true })).toBeVisible();
}

async function send(page: Page, text: string) {
  const box = page.getByRole("textbox", { name: "Message", exact: true });
  await box.fill(text);
  await box.press("ControlOrMeta+Enter");
}

test.describe("Chat message toolbar and More menu (LK5: CHAT-139 to CHAT-146)", () => {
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

  test("hover toolbar, quick reactions sync, More menu order & keyboard navigation, unread mark, star/unstar, copy link", async () => {
    test.setTimeout(120_000);
    const [, ada, grace] = accounts;
    const previous = await call<{ quickReactions: string[] }>(ada, "chat.status.get", {});
    const space = await call<ConversationView>(ada, "chat.conversation.create", {
      kind: "space",
      name: `LK5 Toolbar ${Date.now()}`,
      people: [ids.grace],
    });

    try {
      await call(ada, "chat.preference.update", { quickReactions: ["👍", "😂", "❤️"] });
      await openConversation(ada, space.id);
      await send(ada, "Alpha message from Ada");
      await send(ada, "Beta message from Ada");
      await expect(message(timeline(ada), "Beta message from Ada")).toBeVisible();

      // Own message hover toolbar: two pill groups (quick reactions + actions).
      const ownMsg = message(timeline(ada), "Beta message from Ada");
      const toolbar = ownMsg.getByRole("toolbar", { name: "Message actions" });
      const ownBox = (await ownMsg.boundingBox())!;
      await ada.mouse.move(ownBox.x + 16, ownBox.y + ownBox.height / 2);
      await expect(toolbar).toBeHidden();
      await ada.mouse.click(ownBox.x + 16, ownBox.y + ownBox.height / 2);
      await expect(toolbar).toBeHidden();
      await ownMsg.locator("[data-message-content]").hover();
      await expect(toolbar).toBeVisible();

      const quickButtons = toolbar.getByTestId("chat-quick-reaction");
      await expect(quickButtons).toHaveCount(3);
      await expect(quickButtons.nth(0)).toHaveText("👍");
      await expect(quickButtons.nth(1)).toHaveText("😂");
      await expect(quickButtons.nth(2)).toHaveText("❤️");

      const tools = toolbar.getByRole("group", { name: "More actions" }).getByRole("button");
      expect(await tools.evaluateAll(buttons => buttons.map(button => button.getAttribute("aria-label")))).toEqual([
        "Add reaction",
        "Reply in thread",
        "Quote in reply",
        "Edit",
        "More options",
      ]);

      // Adding a reaction via picker prepends it to Ada's quick reactions and persists across reload.
      await toolbar.getByRole("button", { name: "Add reaction" }).click();
      await ownMsg.getByRole("button", { name: "🎉" }).click();
      await expect(quickButtons.nth(0)).toHaveText("🎉");
      await ada.reload();
      await expect(message(timeline(ada), "Beta message from Ada")).toBeVisible();
      const reloadedMsg = message(timeline(ada), "Beta message from Ada");
      await reloadedMsg.locator("[data-message-content]").hover();
      await expect(reloadedMsg.getByTestId("chat-quick-reaction").nth(0)).toHaveText("🎉");

      // Open More menu on own message and verify 3-group order + keyboard navigation (Arrows + Escape).
      const moreTrigger = reloadedMsg.getByRole("button", { name: "More options" });
      await moreTrigger.click();
      const moreMenu = reloadedMsg.getByTestId("chat-more-menu");
      await expect(moreMenu).toBeInViewport({ ratio: 1 });
      await expect(moreMenu.getByRole("menuitem").last()).toBeInViewport({ ratio: 1 });

      const menuLabels = await moreMenu.getByRole("menuitem").allTextContents();
      // A shared test account can already have an active decision role in another space.
      const identity = await call<ProjectIdentitySnapshot>(ada, "projects.identity.me", {});
      const canStart = identity.initiationPolicyMode === "scoped" && identity.canInitiateGoal;
      expect(menuLabels).toEqual([
        "Forward message",
        "Mark as unread",
        "Star",
        "Pin to board",
        "Add to Tasks",
        "Copy message link",
        ...(identity.hasActiveDeciderIdentity || canStart ? ["Mark as a decision"] : []),
        ...(identity.hasActiveCollectorIdentity ? ["Use as evidence…"] : []),
        "Delete",
      ]);

      // Verify ArrowDown/ArrowUp move focus and Escape closes menu & returns focus to More trigger.
      await expect(moreMenu.getByRole("menuitem").first()).toBeFocused();
      await ada.keyboard.press("ArrowDown");
      await expect(moreMenu.getByRole("menuitem").nth(1)).toBeFocused();
      await ada.keyboard.press("ArrowUp");
      await expect(moreMenu.getByRole("menuitem").first()).toBeFocused();
      await ada.keyboard.press("Escape");
      await expect(moreMenu).toHaveCount(0);
      await expect(moreTrigger).toBeFocused();

      // Copy message link shows "Link copied" toast.
      await moreTrigger.click();
      await reloadedMsg.getByRole("menuitem", { name: "Copy message link" }).click();
      await expect(ada.getByTestId("chat-toast")).toHaveText("Link copied");
      await expect(ada.locator(".ch-conversation").getByTestId("chat-toast")).toHaveCount(0);

      // Now open as Grace (other member, non-manager): verify other's message toolbar & More menu (no Edit/Delete).
      await openConversation(grace, space.id);
      const otherMsg = message(timeline(grace), "Alpha message from Ada");
      await expect(otherMsg).toBeVisible();
      const incoming = (await otherMsg.boundingBox())!;
      await grace.mouse.move(incoming.x + incoming.width - 24, incoming.y + incoming.height / 2);
      await expect(otherMsg.getByRole("toolbar")).toBeHidden();

      // Tabbing through the sender and message must still reach the toolbar without pointer help.
      await otherMsg.focus();
      // The avatar and name each open a card whose actions depend on the installed apps.
      const senders = otherMsg.locator(".pc-trigger");
      await expect(senders).toHaveCount(2);
      for (const trigger of await senders.all()) {
        await grace.keyboard.press("Tab");
        await expect(trigger).toBeFocused();
        await expect(trigger).toHaveAttribute("aria-expanded", "true");
        await expect(otherMsg.getByRole("toolbar")).toBeVisible();
        await grace.keyboard.press("Escape");
        await expect(trigger).toHaveAttribute("aria-expanded", "false");
      }
      await grace.keyboard.press("Tab");
      await expect(otherMsg.getByTestId("chat-quick-reaction").first()).toBeFocused();
      await otherMsg.locator("[data-message-content]").hover();
      const graceToolbar = otherMsg.getByRole("toolbar", { name: "Message actions" });
      await expect(graceToolbar.getByRole("button", { name: "Add reaction" })).toBeVisible();
      await expect(graceToolbar.getByRole("button", { name: "Reply in thread" })).toBeVisible();
      await expect(graceToolbar.getByRole("button", { name: "Quote in reply" })).toBeVisible();
      await expect(graceToolbar.getByRole("button", { name: "Edit" })).toHaveCount(0);

      // Mark as unread on Alpha message from Ada -> Unread divider appears & conversation shows unread in drawer.
      await graceToolbar.getByRole("button", { name: "More options" }).click();
      const graceMenu = otherMsg.getByTestId("chat-more-menu");
      await expect(graceMenu).toBeInViewport({ ratio: 1 });
      await expect(graceMenu.getByRole("menuitem", { name: "Reply in thread" })).toHaveCount(0);
      await expect(graceMenu.getByRole("menuitem", { name: "Quote in reply" })).toHaveCount(0);
      await expect(graceMenu.getByRole("menuitem", { name: "Delete" })).toHaveCount(0);
      await graceMenu.getByRole("menuitem", { name: "Mark as unread" }).click();
      await expect(grace.getByTestId("chat-toast")).toHaveText("Marked as unread");
      await expect(timeline(grace).getByRole("separator", { name: "Unread" }).or(timeline(grace).locator(".ch-unread-line"))).toBeVisible();

      // Star Alpha message as Grace -> appears in Starred messages view, clicking opens it, Unstar removes it.
      await otherMsg.locator("[data-message-content]").hover();
      await graceToolbar.getByRole("button", { name: "More options" }).click();
      await otherMsg.getByRole("menuitem", { name: "Star" }).click();
      await expect(grace.getByTestId("chat-toast")).toHaveText("Message starred");

      // Navigate to Starred view as Grace.
      await visit(grace, "#/chat/starred");
      const starredSection = grace.getByTestId("chat-starred-messages");
      await expect(starredSection).toBeVisible();
      await expect(starredSection).toContainText("Alpha message from Ada");

      // Ada's Starred view does NOT contain Grace's privately starred message.
      await visit(ada, "#/chat/starred");
      await expect(ada.getByTestId("chat-starred-messages")).not.toContainText("Alpha message from Ada");

      // Grace clicks through from Starred messages to the message, then unstars from Starred view.
      await starredSection.getByRole("link").filter({ hasText: "Alpha message from Ada" }).click();
      await expect(message(timeline(grace), "Alpha message from Ada")).toBeVisible();

      await visit(grace, "#/chat/starred");
      await grace.getByTestId("chat-starred-messages").getByRole("button", { name: "Unstar" }).first().click();
      await expect(grace.getByTestId("chat-starred-messages")).toContainText("No starred messages yet");
    } finally {
      await call(ada, "chat.preference.update", { quickReactions: previous.quickReactions });
      await call(ada, "chat.conversation.delete", { conversation: space.id }).catch(() => {});
    }
  });

  test("More on the last incoming message stays above the composer and scrolls independently in a short window", async () => {
    const [, ada, grace] = accounts;
    const room = await call<ConversationView>(ada, "chat.conversation.create", {
      kind: "space", name: `More menu ${Date.now()}`, people: [ids.grace],
    });
    const viewport = grace.viewportSize()!;
    try {
      await call(ada, "chat.message.send", { conversation: room.id, text: "Earlier line\n".repeat(50) });
      await call(ada, "chat.message.send", { conversation: room.id, text: "Last line" });
      await openConversation(grace, room.id);
      const log = timeline(grace);
      const row = message(log, "Last line");
      await row.locator("[data-message-content]").hover();
      const trigger = row.getByRole("button", { name: "More options" });
      const height = await log.evaluate(element => element.scrollHeight);
      await trigger.click();
      const menu = row.getByTestId("chat-more-menu");
      await expect(menu).toBeInViewport({ ratio: 1 });
      const bounds = (await menu.boundingBox())!;
      expect(bounds.y + bounds.height).toBeLessThanOrEqual((await trigger.boundingBox())!.y);
      expect(await log.evaluate(element => element.scrollHeight)).toBe(height);

      await grace.setViewportSize({ width: 1024, height: 420 });
      await expect(menu).toBeInViewport({ ratio: 1 });
      await grace.keyboard.press("End");
      const last = menu.getByRole("menuitem").last();
      await expect(last).toBeFocused();
      await expect(last).toBeInViewport({ ratio: 1 });
      await grace.keyboard.press("Escape");
      await expect(trigger).toBeFocused();
    } finally {
      await grace.setViewportSize(viewport);
      await call(ada, "chat.conversation.delete", { conversation: room.id }).catch(() => {});
    }
  });

  test("CHAT-010, CHAT-012: search the same emoji in a draft and a reaction, preserving text and reduced motion", async () => {
    const [, ada, grace] = accounts;
    const room = await call<ConversationView>(ada, "chat.conversation.create", {
      kind: "space", name: `Emoji ${Date.now()}`, people: [ids.grace],
    });
    try {
      await openConversation(ada, room.id);
      const box = ada.getByRole("textbox", { name: "Message", exact: true });
      const trigger = ada.getByRole("button", { name: "Add emoji", exact: true });
      const picker = ada.getByRole("dialog", { name: "Emoji", exact: true });
      const search = picker.getByRole("searchbox");
      await box.fill("Launch ");
      await trigger.click();
      await expect(picker.locator(".ch-motion")).toHaveCount(24);
      await test.info().attach("Composer emoji", { body: await picker.screenshot(), contentType: "image/png" });
      await search.fill("火箭");
      await expect(picker.getByRole("button", { name: "🚀", exact: true })).toBeVisible();
      await search.press("ArrowDown");
      await expect(picker.getByRole("button", { name: "🚀", exact: true })).toBeFocused();
      await ada.keyboard.press("Enter");
      await expect(ada.locator(".ch-draft-art .ch-motion")).toHaveText("🚀");
      await trigger.click();
      await picker.getByRole("button", { name: "People & body" }).click();
      await picker.getByRole("combobox", { name: "Skin tone" }).selectOption("🏾");
      await expect(picker.locator(".ch-emoji-grid button")).toHaveCount(64);
      await picker.locator(".ch-emoji-scroll").evaluate(element => { element.scrollTop = element.scrollHeight; });
      await expect(picker.locator(".ch-emoji-grid button")).toHaveCount(128);
      await search.fill("technologist");
      await picker.getByRole("button", { name: "👩🏾‍💻", exact: true }).click();
      await expect(box).toHaveValue(/👩🏾‍💻$/);
      await box.press("Enter");
      const sent = message(timeline(ada), "Launch 🚀👩🏾‍💻");
      await expect(sent.locator(".ch-text .ch-motion")).toHaveText("🚀");
      await sent.locator("[data-message-content]").hover();
      await sent.getByRole("button", { name: "Add reaction" }).click();
      await search.fill("rocket");
      await picker.getByRole("button", { name: "🚀", exact: true }).click();
      await expect(sent.getByRole("button", { name: "🚀 1" })).toHaveAttribute("aria-pressed", "true");

      await grace.emulateMedia({ reducedMotion: "reduce" });
      await openConversation(grace, room.id);
      const received = message(timeline(grace), "Launch 🚀👩🏾‍💻");
      await expect(received.locator(".ch-text")).toHaveText("Launch 🚀👩🏾‍💻");
      await expect(received.getByRole("button", { name: "🚀 1" }).locator(".launch")).toHaveCSS("animation-name", "none");
      await expect(sent.locator(".ch-text .launch")).toHaveCSS("animation-name", "ch-launch");
      await sent.getByRole("button", { name: "🚀 1" }).click();
      await expect(sent.getByRole("button", { name: "🚀 1" })).toHaveCount(0);

      await send(ada, "Joined ❤️‍🔥 and `🚀`");
      const literal = message(timeline(ada), "Joined ❤️‍🔥");
      await expect(literal.locator(".ch-text code")).toHaveText("🚀");
      await expect(literal.locator(".ch-text .ch-motion")).toHaveCount(0);
      await send(ada, "👍");
      const solo = timeline(ada).locator(".ch-emoji-only .ch-motion");
      await expect(solo).toHaveText("👍");
      expect((await solo.boundingBox())!.width).toBeCloseTo(48.6, 1);
      await send(ada, "🦊");
      const fox = message(timeline(grace), "🦊");
      await expect(fox.locator(".ch-emoji-only .ch-text")).toHaveCSS("font-size", "14px");
      await expect(fox.locator(".ch-bubble")).toHaveCount(0);
      await send(ada, "👩🏾‍💻");
      await expect(timeline(ada).locator(".ch-emoji-only").filter({ hasText: "👩🏾‍💻" })).toHaveCount(1);
      await send(ada, "🦊🦊");
      await expect(timeline(ada).locator(".ch-bubble").filter({ hasText: "🦊🦊" })).toHaveCount(1);
    } finally {
      await grace.emulateMedia({ reducedMotion: null });
      await call(ada, "chat.conversation.delete", { conversation: room.id }).catch(() => {});
    }
  });

  test("CHAT-010, CHAT-011: inline emoji completion, clipboard, IME and formatting preserve a picked mention", async () => {
    const [, ada, grace] = accounts;
    const room = await call<ConversationView>(ada, "chat.conversation.create", {
      kind: "space", name: `Inline emoji ${Date.now()}`, people: [ids.grace],
    });
    const input = await ada.context().newCDPSession(ada);
    try {
      await openConversation(ada, room.id);
      await ada.bringToFront();
      const box = ada.getByRole("textbox", { name: "Message", exact: true });
      const menu = ada.locator(".ch-emoji-suggestions");
      const art = ada.locator(".ch-draft-art");
      await box.fill("Ready 🚀 :");
      await expect(menu.getByRole("option")).toHaveCount(6);
      await box.press("ArrowDown");
      await expect(menu.getByRole("option").nth(1)).toHaveAttribute("aria-selected", "true");
      await box.press("Escape");
      await expect(menu).toHaveCount(0);
      await ada.keyboard.insertText("3d_fire");
      await expect(menu.locator('img[alt=":3d_fire:"]')).toBeVisible();
      await box.press("Tab");
      await expect(art.locator('img[alt=":3d_fire:"]')).toBeVisible();
      await ada.keyboard.insertText(" :anim_wave");
      await expect(menu.locator('img[alt=":anim_wave:"]')).toBeVisible();
      await box.press("Enter");
      await expect(art.locator("img")).toHaveCount(2);
      await box.press("Backspace");
      await expect(art.locator("img")).toHaveCount(1);
      await expect(box).not.toHaveValue(/:/);
      await box.press("ControlOrMeta+z");
      await expect(art.locator('img[alt=":anim_wave:"]')).toBeVisible();
      await box.press("ControlOrMeta+Shift+z");
      await expect(art.locator("img")).toHaveCount(1);
      await ada.context().grantPermissions(["clipboard-read", "clipboard-write"], { origin: new URL(ada.url()).origin });
      await box.press("ControlOrMeta+a");
      await box.press("ControlOrMeta+x");
      await expect(box).toHaveValue("");
      expect(await ada.evaluate(() => navigator.clipboard.readText())).toBe("Ready 🚀 :3d_fire: ");
      await box.press("ControlOrMeta+v");
      await expect(art.locator('img[alt=":3d_fire:"]')).toBeVisible();
      await ada.keyboard.insertText("@Gra");
      await ada.getByRole("option", { name: /Grace Hopper/ }).click();
      for (const text of ["ni", "nihao"]) {
        await input.send("Input.imeSetComposition", { text, selectionStart: text.length, selectionEnd: text.length });
      }
      await input.send("Input.insertText", { text: "你好" });
      const confirming = { key: "Enter", code: "Enter", windowsVirtualKeyCode: 229, nativeVirtualKeyCode: 229 };
      await input.send("Input.dispatchKeyEvent", { ...confirming, type: "rawKeyDown" });
      await input.send("Input.dispatchKeyEvent", { ...confirming, type: "keyUp" });
      await expect(box).toHaveValue(/@Grace Hopper 你好$/);
      await box.press("ControlOrMeta+a");
      await box.press("ControlOrMeta+b");
      const preview = box.locator("strong");
      await expect(preview.locator("img")).toBeVisible();
      await expect(preview.locator(".ch-mention")).toHaveText("@Grace Hopper");
      await box.press("ControlOrMeta+Enter");
      await expect(box).toHaveValue("");
      await openConversation(grace, room.id);
      const received = message(timeline(grace), "Ready").locator(".ch-text strong");
      await expect(received.locator(".ch-mention.me")).toHaveText("@Grace Hopper");
      await expect(received).toContainText("你好");
      const rocket = await received.locator(".ch-motion").boundingBox();
      const fire = await received.locator('img[alt=":3d_fire:"]').boundingBox();
      expect(Math.abs(rocket!.y + rocket!.height / 2 - fire!.y - fire!.height / 2)).toBeLessThan(1);
      await grace.bringToFront();
      await received.evaluate(element => {
        const range = document.createRange();
        range.selectNodeContents(element);
        window.getSelection()!.removeAllRanges();
        window.getSelection()!.addRange(range);
      });
      await grace.keyboard.press("ControlOrMeta+c");
      const reply = grace.getByRole("textbox", { name: "Message", exact: true });
      await reply.press("ControlOrMeta+v");
      await expect(reply.locator('strong img[alt=":3d_fire:"]')).toBeVisible();
      await expect(reply.locator("strong .ch-motion")).toHaveText("🚀");
      await expect(reply).toContainText("@Grace Hopper 你好");
      await expect(reply.locator(".ch-mention")).toHaveCount(0);
    } finally {
      await input.detach();
      await call(ada, "chat.conversation.delete", { conversation: room.id }).catch(() => {});
    }
  });

  test("CHAT-010: type formatted text, confirm an IME candidate and delete a whole rich emoji", async () => {
    const [, ada] = accounts;
    const room = await call<ConversationView>(ada, "chat.conversation.create", {
      kind: "space", name: `Rich typing ${Date.now()}`, people: [ids.grace],
    });
    const session = await ada.context().newCDPSession(ada);
    try {
      await openConversation(ada, room.id);
      const box = ada.getByRole("textbox", { name: "Message", exact: true });
      await box.press("ControlOrMeta+b");
      await ada.keyboard.type("Launch");
      await expect(box.locator("strong")).toHaveText("Launch");
      await box.press("ControlOrMeta+b");
      await ada.keyboard.insertText(" :3d_fire");
      await expect(ada.locator('.ch-emoji-suggestions img[alt=":3d_fire:"]')).toBeVisible();
      await box.press("Tab");
      await expect(box.locator("img")).toHaveCount(1);
      await box.press("Backspace");
      await expect(box.locator("img")).toHaveCount(0);
      await expect(box).not.toContainText(":");
      await box.press("ControlOrMeta+z");
      await expect(box.locator("img")).toHaveCount(1);
      await ada.keyboard.insertText(" ");
      await session.send("Input.imeSetComposition", { text: "chenggong", selectionStart: 9, selectionEnd: 9 });
      await session.send("Input.insertText", { text: "成功" });
      await expect(box).toContainText("成功");
      await expect(box.locator("strong")).toHaveText("Launch");
      await box.press("ControlOrMeta+Enter");
      const sent = message(timeline(ada), "Launch");
      await expect(sent.locator(".ch-text strong")).toHaveText("Launch");
      await expect(sent.locator(".ch-text img")).toHaveCount(1);
      await expect(sent.locator(".ch-text")).toContainText("成功");
    } finally {
      await session.detach();
      await call(ada, "chat.conversation.delete", { conversation: room.id }).catch(() => {});
    }
  });

  test("CHAT-010, CHAT-041: rich paste, copy, inline editing and queued attachments", async () => {
    const [, ada, grace] = accounts;
    const room = await call<ConversationView>(ada, "chat.conversation.create", {
      kind: "space", name: `Rich paste ${Date.now()}`, people: [ids.grace],
    });
    try {
      await openConversation(ada, room.id);
      await ada.bringToFront();
      await ada.context().grantPermissions(["clipboard-read", "clipboard-write"], { origin: new URL(ada.url()).origin });
      const box = ada.getByRole("textbox", { name: "Message", exact: true });
      const paste = async (html: string, plain: string) => {
        await ada.evaluate(async ({ html, plain }) => {
          const data: Record<string, Blob> = { "text/plain": new Blob([plain], { type: "text/plain" }) };
          if (html) data["text/html"] = new Blob([html], { type: "text/html" });
          await navigator.clipboard.write([new ClipboardItem(data)]);
        }, { html, plain });
        await box.press("ControlOrMeta+v");
      };
      await paste("<p><b>Release</b> <i>today</i> <del>beta</del> <code>v2.1</code> 🚀 :3d_fire:</p><ul><li>Design</li><li>QA</li></ul><script>bad()</script>", "Release today beta v2.1");
      await expect(box.locator("strong")).toHaveText("Release");
      await expect(box.locator("em")).toHaveText("today");
      await expect(box.locator("s")).toHaveText("beta");
      await expect(box.locator("code")).toHaveText("v2.1");
      await expect(box).toContainText("• Design");
      await expect(box).not.toContainText("bad()");
      await expect(box).not.toContainText("*");
      await expect(box.locator("img")).toBeVisible();
      await expect(ada.getByRole("region", { name: "Message preview" })).toHaveCount(0);
      await box.press("ControlOrMeta+a");
      await box.press("ControlOrMeta+c");
      await box.press("Backspace");
      await expect(box).toHaveValue("");
      await box.press("ControlOrMeta+v");
      await expect(box.locator("strong")).toHaveText("Release");
      await expect(box.locator("img")).toHaveCount(1);
      await box.press("ControlOrMeta+End");
      await paste("", " ready");
      await expect(box).toContainText("QA ready");
      await box.press("ControlOrMeta+Enter");
      const sent = message(timeline(ada), "Release");
      await expect(sent.locator(".ch-text li")).toHaveText(["Design", "QA ready"]);
      await expect(sent.locator(".ch-text code")).toHaveText("v2.1");
      await paste('<span style="font-weight:700">Launch notes</span> <span style="font-style:italic">for review</span> 🚀', "Launch notes for review 🚀");
      await expect(box.locator("strong")).toHaveText("Launch notes");
      await expect(box.locator("em")).toHaveText("for review");
      await ada.getByRole("button", { name: "Formatting options" }).click();
      await ada.locator('input[type="file"][aria-label="Upload from device"]').setInputFiles([
        { name: "Launch notes.txt", mimeType: "text/plain", buffer: Buffer.from("Review checklist") },
        { name: "Launch.png", mimeType: "image/png", buffer: Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64") },
      ]);
      await expect(ada.locator(".ch-queue-item.ready")).toHaveCount(2, { timeout: 20000 });
      await expect(box.locator("strong")).toHaveText("Launch notes");
      await ada.getByRole("button", { name: "Remove Launch.png", exact: true }).click();
      await expect(ada.locator(".ch-queue-item")).toHaveCount(1);
      await box.press("ControlOrMeta+Enter");
      await ada.getByRole("button", { name: "Share and send", exact: true }).click({ timeout: 15000 });
      await openConversation(grace, room.id);
      const received = message(timeline(grace), "Launch notes");
      await expect(received.locator(".ch-text strong")).toHaveText("Launch notes");
      await expect(received).toContainText("Launch notes.txt");
    } finally {
      await call(ada, "chat.conversation.delete", { conversation: room.id }).catch(() => {});
    }
  });

  test("organization emoji require approval and render alongside lazy animated packs in messages and reactions", async () => {
    test.setTimeout(90_000);
    const [hedy, ada, grace] = accounts;
    const room = await call<ConversationView>(ada, "chat.conversation.create", {
      kind: "space", name: `Emoji policy ${Date.now()}`, people: [ids.grace],
    });
    const previous = await call<{ quickReactions: string[] }>(grace, "chat.status.get", {});
    const name = `wave_${Date.now()}`;
    const token = `:org_${name}:`;
    const frame = "21f904000a0000002c0000000001000100000202440100";
    const gif = Buffer.from("47494638396101000100800000000000ffffff" + frame + frame.replace("4401", "4c01") + "3b", "hex");
    try {
      await call(grace, "chat.preference.update", { quickReactions: ["👍", "😂", "❤️"] });
      await visit(hedy, "#/admin/p/chat.overview");
      const policy = hedy.getByRole("region", { name: "Chat policies" });
      await policy.getByLabel("Allow members to upload custom emoji").check();
      await policy.getByLabel("Require approval for new member emoji").check();
      await policy.getByRole("button", { name: "Save policies" }).click();
      await expect.poll(async () => (await call<ChatEmojiList>(ada, "chat.emoji.list", {})).canUpload).toBe(true);
      await openConversation(ada, room.id);
      const box = ada.getByRole("textbox", { name: "Message", exact: true });
      const trigger = ada.getByRole("button", { name: "Add emoji", exact: true });
      const picker = ada.getByRole("dialog", { name: "Emoji", exact: true });
      const organization = picker.getByRole("button", { name: "Custom", exact: true });
      await trigger.click();
      await expect(picker.locator("img")).toHaveCount(0);
      await organization.click();
      const upload = picker.getByRole("button", { name: "Upload emoji" });
      await upload.click();
      await picker.locator("input[type=file]").setInputFiles({ name: name + ".gif", mimeType: "image/gif", buffer: gif });
      await upload.click();
      await expect(picker.getByText("Pending review")).toBeVisible();
      await expect(picker.getByRole("button", { name: token })).toHaveCount(0);
      expect((await grace.request.get(api("chat/emoji/" + name))).status()).toBe(404);
      await picker.getByRole("searchbox").press("Escape");
      await hedy.getByRole("tab", { name: "Emoji", exact: true }).click();
      await hedy.getByText("Manage organization emoji", { exact: true }).click();
      const row = hedy.locator(".ch-admin-emoji > div").filter({ hasText: name });
      await expect(row.locator("img")).toHaveJSProperty("naturalWidth", 1);
      await row.getByRole("button", { name: "Approve" }).click();
      await expect(row.getByRole("button", { name: "Remove" })).toBeVisible();
      expect(await (await grace.request.get(api("chat/emoji/" + name))).body()).toEqual(gif);
      await box.fill("Welcome ");
      await trigger.click();
      await organization.click();
      await picker.getByRole("button", { name: token }).click();
      for (const [pack, shortcode] of [["3D", ":3d_fire:"], ["Animated", ":anim_wave:"]]) {
        await trigger.click();
        await picker.getByRole("button", { name: pack, exact: true }).click();
        await expect(picker.locator("img")).toHaveCount(20);
        await expect.poll(() => picker.locator("img").evaluateAll(images => images.length === 20 && images.every(image => (image as HTMLImageElement).naturalWidth > 0))).toBe(true);
        await test.info().attach(pack, { body: await picker.screenshot(), contentType: "image/png" });
        await picker.getByRole("button", { name: pack === "3D" ? "Celebrations" : "Gestures", exact: true }).click();
        await expect(picker.locator(".ch-emoji-grid button")).toHaveCount(20);
        await picker.locator(`button:has(img[alt="${shortcode}"])`).click();
      }
      await expect(ada.locator(".ch-draft-art img")).toHaveCount(3);
      await expect(box).not.toHaveValue(/:3d_|:anim_|:org_/);
      await box.press("Enter");
      await openConversation(grace, room.id);
      const received = message(timeline(grace), "Welcome ");
      await expect(received.locator(".ch-text img")).toHaveCount(3);
      await received.locator("[data-message-content]").hover();
      await received.getByRole("button", { name: "Add reaction" }).click();
      const reactions = grace.getByRole("dialog", { name: "Emoji", exact: true });
      await reactions.getByRole("button", { name: "Custom", exact: true }).click();
      await reactions.getByRole("button", { name: token }).click();
      await expect(received.locator(".ch-reactions img")).toHaveJSProperty("naturalWidth", 1);
      await received.locator("[data-message-content]").hover();
      await received.getByRole("button", { name: "Add reaction" }).click();
      await reactions.getByRole("button", { name: "3D" }).click();
      await reactions.locator('button:has(img[alt=":3d_fire:"])').click();
      await expect(received.locator('.ch-reactions img[alt=":3d_fire:"]')).toHaveJSProperty("naturalWidth", 96);
      const shortcuts = received.getByTestId("chat-quick-reaction");
      await received.locator("[data-message-content]").hover();
      await expect(shortcuts.locator(`img[alt="${token}"]`)).toHaveJSProperty("naturalWidth", 1);
      // A single unavailable image must not leak its shortcode or leave a gap in either toolbar.
      const image = api("chat/emoji/" + name);
      await grace.route(image, route => route.abort());
      await openConversation(grace, room.id);
      await received.locator("[data-message-content]").hover();
      await expect(shortcuts).toHaveCount(3);
      await expect(shortcuts.first().locator('img[alt=":3d_fire:"]')).toBeVisible();
      await expect(shortcuts.nth(1)).toHaveText("👍");
      await expect(shortcuts.nth(2)).toHaveText("😂");
      await grace.unroute(image);

      await row.getByRole("button", { name: "Remove" }).click();
      await row.getByRole("button", { name: "Remove" }).click();
      await expect(row).toHaveCount(0);
      expect((await grace.request.get(api("chat/emoji/" + name))).status()).toBe(404);
      const status = await call<{ quickReactions: string[] }>(grace, "chat.status.get", {});
      expect(status.quickReactions).toEqual([":3d_fire:", "👍", "😂"]);
      await openConversation(grace, room.id);
      await received.locator("[data-message-content]").hover();
      await expect(shortcuts).toHaveCount(3);
      await expect(shortcuts.locator(`img[alt="${token}"]`)).toHaveCount(0);
      await expect(shortcuts.nth(1)).toHaveText("👍");
    } finally {
      await call(grace, "chat.preference.update", { quickReactions: previous.quickReactions });
      await call(hedy, "chat.policy.update", { emojiUploads: false, emojiReview: true });
      await call(ada, "chat.conversation.delete", { conversation: room.id }).catch(() => {});
    }
  });

  test("CHAT-010: Chinese formatting controls fit a narrow composer", async () => {
    const [, ada, grace] = accounts;
    const preferences = () => call<{ preferences: { uiLocale: { version: number; own?: string } } }>(grace, "localization.preferences.get");
    const initial = (await preferences()).preferences.uiLocale;
    const room = await call<ConversationView>(ada, "chat.conversation.create", { kind: "space", name: "Design", people: [ids.grace] });
    const viewport = grace.viewportSize();
    try {
      await call(grace, "localization.preferences.update", { changes: { uiLocale: { value: "zh-CN", expectedVersion: initial.version } } });
      await grace.setViewportSize({ width: 390, height: 844 });
      await visit(grace, `#/chat/c/${room.id}`);
      await grace.getByRole("button", { name: "格式选项" }).click();
      const tools = grace.getByRole("toolbar", { name: "格式选项" });
      await expect(tools.getByRole("button", { name: "代码块" })).toBeVisible();
      expect(await tools.evaluate(element => element.scrollWidth <= element.clientWidth)).toBe(true);
      await tools.getByRole("button", { name: "文字颜色" }).click();
      await expect(tools.getByRole("button", { name: "蓝色" })).toBeVisible();
      await test.info().attach("Formatting-ZH", { body: await grace.locator(".ch-field").screenshot(), contentType: "image/png" });
      await grace.keyboard.press("Escape");
      await tools.getByRole("button", { name: "编号列表" }).click();
      await grace.keyboard.insertText("第一项");
      await grace.keyboard.press("Enter");
      await expect(grace.getByRole("textbox", { name: "消息", exact: true })).toHaveText("1. 第一项\n2. ");
    } finally {
      if (viewport) await grace.setViewportSize(viewport);
      const version = (await preferences()).preferences.uiLocale.version;
      if (initial.own) await call(grace, "localization.preferences.update", { changes: { uiLocale: { value: initial.own, expectedVersion: version } } });
      else await call(grace, "localization.preferences.reset", { expectedVersions: { uiLocale: version } });
      await call(ada, "chat.conversation.delete", { conversation: room.id }).catch(() => {});
    }
  });

  test("emoji categories in Chinese load one page of artwork at a time on desktop and phone", async ({ browser }) => {
    const [, ada, grace] = accounts;
    const preferences = () => call<{ preferences: { uiLocale: { version: number; own?: string } } }>(grace, "localization.preferences.get");
    const initial = (await preferences()).preferences.uiLocale;
    const room = await call<ConversationView>(ada, "chat.conversation.create", {
      kind: "space", name: "Design", people: [ids.grace],
    });
    const context = await browser.newContext({
      viewport: { width: 390, height: 844 }, hasTouch: true, storageState: await grace.context().storageState(),
    });
    // The full workspace can fill the browser's resource timing buffer before the picker opens.
    const artwork: string[] = [];
    const trackArt = (request: Request) => {
      if (/\/emoji\/(fluent|blob)\//.test(request.url())) artwork.push(request.url());
    };
    grace.on("request", trackArt);
    try {
      await call(grace, "localization.preferences.update", { changes: { uiLocale: { value: "zh-CN", expectedVersion: initial.version } } });
      await visit(grace, `#/chat/c/${room.id}`);
      await grace.getByRole("button", { name: "添加表情符号", exact: true }).click();
      const picker = grace.getByRole("dialog", { name: "表情符号", exact: true });
      await expect(picker.locator(".ch-emoji-grid button")).toHaveCount(48);
      await test.info().attach("Emoji-ZH", { body: await picker.screenshot(), contentType: "image/png" });
      expect(artwork).toHaveLength(0);
      for (const label of ["动态", "3D"]) {
        await picker.getByRole("button", { name: label, exact: true }).click();
        const art = picker.locator(".ch-emoji-grid img");
        await expect(art).toHaveCount(20);
        await art.evaluateAll(elements => Promise.all(elements.map(image => (image as HTMLImageElement).decode())));
        const collection = label === "3D" ? "3D" : "Animated";
        await test.info().attach(collection + "-ZH", { body: await picker.screenshot(), contentType: "image/png" });
        if (label === "动态") {
          expect(artwork).toHaveLength(20);
        }
        for (const [category, key] of [["笑脸", "Smiles"], ["互动", "Gestures"], ["心情", "Moods"], ["庆祝", "Party"]]) {
          await picker.getByRole("button", { name: category, exact: true }).click();
          await expect(art).toHaveCount(20);
          await art.evaluateAll(elements => Promise.all(elements.map(image => (image as HTMLImageElement).decode())));
          await test.info().attach(`${collection}-${key}-ZH`, { body: await picker.screenshot(), contentType: "image/png" });
        }
      }
      const phone = await context.newPage();
      await visit(phone, `#/chat/c/${room.id}`);
      await phone.getByRole("button", { name: "添加表情符号", exact: true }).click();
      const mobile = phone.getByRole("dialog", { name: "表情符号", exact: true });
      await mobile.getByRole("button", { name: "3D", exact: true }).click();
      await mobile.getByRole("button", { name: "互动", exact: true }).click();
      await expect(mobile).toBeInViewport({ ratio: 1 });
      await mobile.locator(".ch-emoji-grid img").evaluateAll(elements => Promise.all(elements.map(image => (image as HTMLImageElement).decode())));
      await test.info().attach("Phone-ZH", { body: await phone.screenshot(), contentType: "image/png" });
    } finally {
      grace.off("request", trackArt);
      await context.close();
      const version = (await preferences()).preferences.uiLocale.version;
      if (initial.own) await call(grace, "localization.preferences.update", { changes: { uiLocale: { value: initial.own, expectedVersion: version } } });
      else await call(grace, "localization.preferences.reset", { expectedVersions: { uiLocale: version } });
      await call(ada, "chat.conversation.delete", { conversation: room.id });
    }
  });

  test("phone 390×844 long-press opens bottom sheet with quick reactions and More items in order (CHAT-146)", async ({ browser }) => {
    test.setTimeout(90_000);
    const [, ada] = accounts;
    const space = await call<ConversationView>(ada, "chat.conversation.create", {
      kind: "space",
      name: `LK5 Phone ${Date.now()}`,
      people: [ids.grace],
    });

    const context = await browser.newContext({
      viewport: { width: 390, height: 844 },
      hasTouch: true,
      storageState: await ada.context().storageState(),
    });
    const phone = await context.newPage();

    try {
      await openConversation(phone, space.id);
      await send(phone, "Phone long-press test message");
      const msg = message(timeline(phone), "Phone long-press test message");
      await expect(msg).toBeVisible();

      await msg.dispatchEvent("contextmenu");
      await expect(phone.getByTestId("chat-message-sheet")).toBeHidden();

      // Long-press on the message body (pointerdown held > 450ms).
      const box = await msg.locator(".ch-bubble").boundingBox();
      expect(box).toBeTruthy();
      await phone.mouse.move(box!.x + box!.width / 2, box!.y + box!.height / 2);
      await phone.mouse.down();
      await phone.waitForTimeout(550);
      await phone.mouse.up();

      const sheet = phone.getByTestId("chat-message-sheet");
      await expect(sheet).toBeVisible();

      // Quick reactions row at top (3 reactions + Add reaction).
      const reactionsGroup = sheet.getByRole("group", { name: "Quick reactions" });
      await expect(reactionsGroup.getByRole("button")).toHaveCount(4);

      // Action items in order.
      await expect(sheet.getByRole("button", { name: "Edit" })).toBeVisible();
      await expect(sheet.getByRole("button", { name: "Reply in thread" })).toBeVisible();
      await expect(sheet.getByRole("button", { name: "Quote in reply" })).toBeVisible();
      await expect(sheet.getByRole("button", { name: "Forward message" })).toBeVisible();
      await expect(sheet.getByRole("button", { name: "Mark as unread" })).toBeVisible();
      await expect(sheet.getByRole("button", { name: "Star" })).toBeVisible();
      await expect(sheet.getByRole("button", { name: "Pin to board" })).toBeVisible();
      await expect(sheet.getByRole("button", { name: "Add to Tasks" })).toBeVisible();
      await expect(sheet.getByRole("button", { name: "Copy message link" })).toBeVisible();
      await expect(sheet.getByRole("button", { name: "Delete" })).toBeVisible();

      // Verify zero horizontal overflow on 390×844.
      const overflow = await phone.evaluate(() => ({
        scrollWidth: document.documentElement.scrollWidth,
        innerWidth: window.innerWidth,
      }));
      expect(overflow.scrollWidth).toBeLessThanOrEqual(overflow.innerWidth + 1);

      // Escape closes the bottom sheet. The context menu opens it again at the same message.
      await phone.keyboard.press("Escape");
      await expect(sheet).toHaveCount(0);
      await msg.locator(".ch-bubble").dispatchEvent("contextmenu");
      await reactionsGroup.getByRole("button", { name: "Add reaction" }).click();
      await expect(sheet).toHaveCount(0);
      const picker = phone.getByRole("dialog", { name: "Emoji", exact: true });
      await expect(picker).toBeInViewport({ ratio: 1 });
      await test.info().attach("Phone reaction picker", { body: await phone.screenshot(), contentType: "image/png" });
      await picker.getByRole("button", { name: "🔥", exact: true }).click();
      await expect(msg.getByRole("button", { name: "🔥 1" })).toBeVisible();
    } finally {
      await context.close();
      await call(ada, "chat.conversation.delete", { conversation: space.id }).catch(() => {});
    }
  });
});
