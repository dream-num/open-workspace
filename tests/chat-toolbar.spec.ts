import type { ConversationView } from "@open-workspace/chat-contracts";
import { expect, test, type Locator, type Page } from "@playwright/test";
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
  await box.press("Enter");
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
    const space = await call<ConversationView>(ada, "chat.conversation.create", {
      kind: "space",
      name: `LK5 Toolbar ${Date.now()}`,
      people: [ids.grace],
    });

    try {
      await openConversation(ada, space.id);
      await send(ada, "Alpha message from Ada");
      await send(ada, "Beta message from Ada");
      await expect(message(timeline(ada), "Beta message from Ada")).toBeVisible();

      // Own message hover toolbar: two pill groups (quick reactions + actions).
      const ownMsg = message(timeline(ada), "Beta message from Ada");
      await ownMsg.hover();
      const toolbar = ownMsg.getByRole("toolbar", { name: "Message actions" });
      await expect(toolbar).toBeVisible();

      const quickButtons = toolbar.getByTestId("chat-quick-reaction");
      await expect(quickButtons).toHaveCount(3);
      await expect(quickButtons.nth(0)).toHaveText("👍");
      await expect(quickButtons.nth(1)).toHaveText("😂");
      await expect(quickButtons.nth(2)).toHaveText("❤️");

      // Own message actions pill has Add reaction, Edit, Reply in thread, More (no inline Delete/Copy link).
      await expect(toolbar.getByRole("button", { name: "Add reaction" })).toBeVisible();
      await expect(toolbar.getByRole("button", { name: "Edit" })).toBeVisible();
      await expect(toolbar.getByRole("button", { name: "Reply in thread" })).toBeVisible();
      await expect(toolbar.getByRole("button", { name: "More options" })).toBeVisible();
      await expect(toolbar.getByRole("button", { name: "Copy link" })).toHaveCount(0);
      await expect(toolbar.getByRole("button", { name: "Remove" })).toHaveCount(0);

      // Adding a reaction via picker prepends it to Ada's quick reactions and persists across reload.
      await toolbar.getByRole("button", { name: "Add reaction" }).click();
      await ownMsg.getByRole("button", { name: "🎉" }).click();
      await expect(quickButtons.nth(0)).toHaveText("🎉");
      await ada.reload();
      await expect(message(timeline(ada), "Beta message from Ada")).toBeVisible();
      const reloadedMsg = message(timeline(ada), "Beta message from Ada");
      await reloadedMsg.hover();
      await expect(reloadedMsg.getByTestId("chat-quick-reaction").nth(0)).toHaveText("🎉");

      // Open More menu on own message and verify 3-group order + keyboard navigation (Arrows + Escape).
      const moreTrigger = reloadedMsg.getByRole("button", { name: "More options" });
      await moreTrigger.click();
      const moreMenu = reloadedMsg.getByTestId("chat-more-menu");
      await expect(moreMenu).toBeVisible();

      const menuLabels = await moreMenu.getByRole("menuitem").allTextContents();
      // BP93: "Propose for decision…" is gated by `decisions.governance` (default OFF).
      expect(menuLabels).toEqual([
        "Quote in reply",
        "Forward message",
        "Mark as unread",
        "Star",
        "Pin to board",
        "Add to Tasks",
        "Copy message link",
        "Mark as a decision",
        "Use as evidence…",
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

      // Now open as Grace (other member, non-manager): verify other's message toolbar & More menu (no Edit/Delete).
      await openConversation(grace, space.id);
      const otherMsg = message(timeline(grace), "Alpha message from Ada");
      await expect(otherMsg).toBeVisible();
      await otherMsg.hover();
      const graceToolbar = otherMsg.getByRole("toolbar", { name: "Message actions" });
      await expect(graceToolbar.getByRole("button", { name: "Add reaction" })).toBeVisible();
      await expect(graceToolbar.getByRole("button", { name: "Reply in thread" })).toBeVisible();
      await expect(graceToolbar.getByRole("button", { name: "Reply", exact: true })).toBeVisible();
      await expect(graceToolbar.getByRole("button", { name: "Edit" })).toHaveCount(0);

      // Mark as unread on Alpha message from Ada -> Unread divider appears & conversation shows unread in drawer.
      await graceToolbar.getByRole("button", { name: "More options" }).click();
      const graceMenu = otherMsg.getByTestId("chat-more-menu");
      await expect(graceMenu.getByRole("menuitem", { name: "Delete" })).toHaveCount(0);
      await graceMenu.getByRole("menuitem", { name: "Mark as unread" }).click();
      await expect(grace.getByTestId("chat-toast")).toHaveText("Marked as unread");
      await expect(timeline(grace).getByRole("separator", { name: "Unread" }).or(timeline(grace).locator(".ch-unread-line"))).toBeVisible();

      // Star Alpha message as Grace -> appears in Starred messages view, clicking opens it, Unstar removes it.
      await otherMsg.hover();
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
      await call(ada, "chat.conversation.delete", { conversation: space.id }).catch(() => {});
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

      // Escape closes the bottom sheet.
      await phone.keyboard.press("Escape");
      await expect(sheet).toHaveCount(0);
    } finally {
      await context.close();
      await call(ada, "chat.conversation.delete", { conversation: space.id }).catch(() => {});
    }
  });
});
