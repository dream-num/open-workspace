import type { ChatPolicyView, ConversationView } from "@open-workspace/chat-contracts";
import { expect, test, type Locator, type Page } from "@playwright/test";
import { api, call, closeAccounts, make, prepareAccounts, remove, signInAs, visit, workIn } from "./support/accounts";

/*
 * CL3 End-to-End tests (CHAT-012, CHAT-070, CHAT-153 to CHAT-156; CHAT-AT-153 to CHAT-AT-156):
 *   1. Classified search type filter chips (All, Text, Images, Video, Links, Files), type-only browsing,
 *      combined keyword + type filtering, and browser Back restoring query + type filter.
 *   2. Personal conversation pinning from conversation menu, pin badge & ordering independent of starring.
 *   3. Server-side personal history clear with confirmation dialog, live multi-device sync via
 *      chat.conversation.cleared, other member untouched, and post-clear messages visible to both.
 *   4. Independent admin edit/delete switches & age windows in Admin › Apps › Chat (desktop + phone zero overflow),
 *      disabled Edit/Remove hover actions with localized refusal reasons, and window-free space manager moderation.
 */

const DEFAULT_POLICY = {
  messageTakeBack: "remove" as const,
  recallWindowMinutes: 1440,
  recallReedit: true,
  recallReeditMinutes: 5,
  messageEditEnabled: true,
  messageEditWindowMinutes: 0,
  messageDeleteEnabled: true,
  messageDeleteWindowMinutes: 0,
};

// Minimal valid 1x1 transparent PNG.
const PNG_1X1 = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=",
  "base64",
);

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

async function expectNoHorizontalOverflow(page: Page, label: string) {
  const metrics = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    innerWidth: window.innerWidth,
  }));
  console.log(`[chat-controls] overflow (${label}): scrollWidth=${metrics.scrollWidth}, innerWidth=${metrics.innerWidth}`);
  expect(metrics.scrollWidth, `${label}: horizontal overflow detected`).toBeLessThanOrEqual(metrics.innerWidth + 1);
}

test.describe("Chat classified search, pinning, personal clear, and edit/delete windows (CL3)", () => {
  let accounts: Page[];
  let ids: Record<"hedy" | "ada" | "grace", string>;

  test.beforeAll(async ({ browser }) => {
    accounts = await prepareAccounts(browser, "Ada Lovelace", "Grace Hopper");
    const [hedy, ada, grace] = accounts;
    ids = { hedy: await idOf(hedy), ada: await idOf(ada), grace: await idOf(grace) };
    await call<ChatPolicyView>(hedy, "chat.policy.update", DEFAULT_POLICY);
  });

  test.afterAll(async () => {
    if (accounts?.[0]) {
      await call(accounts[0], "chat.policy.update", DEFAULT_POLICY).catch(() => {});
    }
    await closeAccounts(accounts ?? []);
  });

  test("CHAT-AT-153: classified search chips support type-only browsing, combined filters, and Back navigation", async () => {
    test.setTimeout(180_000);
    const [, ada] = accounts;
    let spaceId: string | undefined;
    let sheetId: string | undefined;
    try {
      const token = `cl3search${Date.now()}`;
      const space = await call<ConversationView>(ada, "chat.conversation.create", {
        kind: "space",
        name: `CL3 Search ${Date.now()}`,
        people: [ids.grace],
      });
      spaceId = space.id;

      // Create a Drive spreadsheet file and grant conversation access.
      sheetId = await make(ada, "sheet", `Roadmap ${Date.now()}`);
      await call(ada, "chat.file.grant", {
        conversation: space.id,
        files: [sheetId],
        to: "conversation",
        role: "viewer",
      });

      // Send plain text, link, and Drive file messages via API; upload a PNG image via the real composer UI.
      const plainText = `${token} plain discussion note`;
      const linkText = `${token} read https://openworkspace.test/cl3-release`;
      const fileText = `${token} attached budget sheet`;
      const imageText = `${token} uploaded architecture diagram`;

      await call(ada, "chat.message.send", { conversation: space.id, text: plainText });
      await call(ada, "chat.message.send", { conversation: space.id, text: linkText });
      await call(ada, "chat.message.send", { conversation: space.id, text: fileText, files: [sheetId] });

      await openConversation(ada, space.id);
      await ada.locator('input[type="file"][aria-label="Upload from device"]').setInputFiles({
        name: "architecture.png",
        mimeType: "image/png",
        buffer: PNG_1X1,
      });
      await expect(ada.getByRole("button", { name: "Remove architecture.png" })).toBeVisible({ timeout: 20_000 });
      await expect(ada.locator('.ch-queue-item[data-file-name="architecture.png"]')).toHaveAttribute("data-upload-state", "ready", { timeout: 20_000 });
      await send(ada, imageText);
      const shareDialog = ada.getByRole("dialog", { name: "Some people can't open these files" });
      const shareBtn = shareDialog.getByRole("button", { name: "Share and send" });
      await expect(shareBtn).toBeVisible({ timeout: 10_000 });
      await expect(shareBtn).toBeEnabled({ timeout: 10_000 });
      await shareBtn.click();
      await expect(message(timeline(ada), imageText)).toBeVisible({ timeout: 15_000 });

      // Navigate to Search scoped to this conversation and verify all 6 chips & geometry.
      await visit(ada, `#/chat/search?conversation=${space.id}`);
      const chipGroup = ada.getByRole("group", { name: "Filter by content type" });
      await expect(chipGroup).toBeVisible();
      for (const label of ["All", "Text", "Images", "Video", "Links", "Files"]) {
        await expect(chipGroup.getByRole("button", { name: label, exact: true })).toBeVisible();
      }
      const chipsGroupBox = await chipGroup.boundingBox();
      const linksChip = chipGroup.getByRole("button", { name: "Links", exact: true });
      const linksChipBox = await linksChip.boundingBox();
      console.log("[chat-controls] .ch-search-chips box:", JSON.stringify(chipsGroupBox), "Links chip box:", JSON.stringify(linksChipBox));
      expect(linksChipBox).not.toBeNull();
      expect(linksChipBox!.height).toBeGreaterThanOrEqual(28);
      await expectNoHorizontalOverflow(ada, "search desktop 1440x900");

      const resultsList = ada.getByRole("list", { name: "Search results" });

      // Type-only browsing: Links (empty query).
      await linksChip.click();
      await expect(linksChip).toHaveAttribute("aria-pressed", "true");
      await expect(resultsList).toContainText(linkText);
      await expect(resultsList).not.toContainText(plainText);
      await expect(resultsList).not.toContainText(imageText);
      await expect(resultsList).not.toContainText(fileText);

      // Type-only browsing: Images.
      await chipGroup.getByRole("button", { name: "Images", exact: true }).click();
      await expect(resultsList).toContainText(imageText);
      await expect(resultsList).not.toContainText(linkText);
      await expect(resultsList).not.toContainText(fileText);

      // Type-only browsing: Files.
      await chipGroup.getByRole("button", { name: "Files", exact: true }).click();
      await expect(resultsList).toContainText(fileText);
      await expect(resultsList).not.toContainText(imageText);

      // Type-only browsing: Text.
      await chipGroup.getByRole("button", { name: "Text", exact: true }).click();
      await expect(resultsList).toContainText(plainText);
      await expect(resultsList).toContainText(linkText);
      await expect(resultsList).not.toContainText(imageText);
      await expect(resultsList).not.toContainText(fileText);

      // Combined keyword + type filter, open result, then browser Back restores both query & type!
      await ada.getByRole("textbox", { name: "Words", exact: true }).fill(token);
      await linksChip.click();
      await expect(resultsList).toContainText(linkText);
      await expect(ada).toHaveURL(/type=link/);
      await expect(ada).toHaveURL(new RegExp(`q=${token}`));

      await resultsList.getByRole("link").first().click();
      await expect(ada.getByRole("textbox", { name: "Message", exact: true })).toBeVisible();

      await ada.goBack();
      await expect(ada.getByRole("group", { name: "Filter by content type" }).getByRole("button", { name: "Links", exact: true })).toHaveAttribute("aria-pressed", "true");
      await expect(ada.getByRole("textbox", { name: "Words", exact: true })).toHaveValue(token);
      await expect(ada.getByRole("list", { name: "Search results" })).toContainText(linkText);
    } finally {
      if (spaceId) await call(ada, "chat.conversation.delete", { conversation: spaceId }).catch(() => {});
      if (sheetId) await remove(ada, sheetId).catch(() => {});
    }
  });

  test("CHAT-AT-154: personal conversation pinning hoists rows with pin badge independently of starring", async () => {
    test.setTimeout(120_000);
    const [, ada] = accounts;
    const spaces: string[] = [];
    try {
      const stamp = Date.now();
      const alphaName = `Pin Alpha ${stamp}`;
      const betaName = `Pin Beta ${stamp}`;
      const alpha = await call<ConversationView>(ada, "chat.conversation.create", { kind: "space", name: alphaName, people: [ids.grace] });
      spaces.push(alpha.id);
      const beta = await call<ConversationView>(ada, "chat.conversation.create", { kind: "space", name: betaName, people: [ids.grace] });
      spaces.push(beta.id);

      await call(ada, "chat.message.send", { conversation: alpha.id, text: "Earlier in alpha" });
      await call(ada, "chat.message.send", { conversation: beta.id, text: "Newer in beta" });

      // Open Alpha and pin it via More options -> Pin conversation.
      await openConversation(ada, alpha.id);
      await ada.locator(".ch-conversation-head").getByRole("button", { name: "More options", exact: true }).click();
      await ada.getByRole("button", { name: "Pin conversation", exact: true }).click();

      // Verify pin badge appears in drawer and Alpha sits above Beta!
      const drawer = ada.getByRole("navigation", { name: "Chat" });
      const alphaLink = drawer.locator(`a[href="#/chat/c/${alpha.id}"]`);
      const betaLink = drawer.locator(`a[href="#/chat/c/${beta.id}"]`);
      await expect(alphaLink).toHaveAttribute("data-pinned", "true");
      await expect(alphaLink.locator(".ch-pin-badge")).toBeVisible();
      const alphaBox = await alphaLink.boundingBox();
      const betaBox = await betaLink.boundingBox();
      const pinBadgeBox = await alphaLink.locator(".ch-pin-badge").boundingBox();
      console.log("[chat-controls] drawer pinned link:", JSON.stringify(alphaBox), "unpinned:", JSON.stringify(betaBox), "pin badge:", JSON.stringify(pinBadgeBox));
      expect(alphaBox!.y).toBeLessThan(betaBox!.y);

      // Verify Home list also shows pin badge and Alpha above Beta.
      await visit(ada, "#/chat");
      const homeList = ada.getByRole("list", { name: "Home" });
      const alphaRow = homeList.getByRole("link", { name: alphaName });
      const betaRow = homeList.getByRole("link", { name: betaName });
      await expect(alphaRow.locator(".ch-pin-badge")).toBeVisible();
      expect((await alphaRow.boundingBox())!.y).toBeLessThan((await betaRow.boundingBox())!.y);

      // Verify pinning did NOT star Alpha!
      await visit(ada, "#/chat/starred");
      await expect(ada.getByRole("link", { name: new RegExp(alphaName) }).first()).not.toBeVisible().catch(async () => {
        // Only check main panel list, not the drawer.
        await expect(ada.locator(".ch-list").getByText(alphaName)).toHaveCount(0);
      });
      await expect(ada.locator(".ch-list").getByText(alphaName)).toHaveCount(0);

      // Unpin Alpha -> pin badge disappears and Beta returns above Alpha!
      await openConversation(ada, alpha.id);
      await ada.locator(".ch-conversation-head").getByRole("button", { name: "More options", exact: true }).click();
      await ada.getByRole("button", { name: "Unpin conversation", exact: true }).click();
      await expect(drawer.locator(`a[href="#/chat/c/${alpha.id}"]`)).not.toHaveAttribute("data-pinned", "true");
      await expect.poll(async () => {
        const a = await drawer.locator(`a[href="#/chat/c/${alpha.id}"]`).boundingBox();
        const b = await drawer.locator(`a[href="#/chat/c/${beta.id}"]`).boundingBox();
        return Boolean(a && b && b.y < a.y);
      }).toBe(true);
    } finally {
      for (const id of spaces) await call(ada, "chat.conversation.delete", { conversation: id }).catch(() => {});
    }
  });

  test("CHAT-AT-155: personal history clear syncs across caller devices while keeping other member untouched", async ({ browser }) => {
    test.setTimeout(180_000);
    const [, ada, grace] = accounts;
    let spaceId: string | undefined;
    let adaDevice2: Page | undefined;
    try {
      const space = await call<ConversationView>(ada, "chat.conversation.create", {
        kind: "space",
        name: `CL3 Clear Sync ${Date.now()}`,
        people: [ids.grace],
      });
      spaceId = space.id;

      const msg1 = `Earlier message one ${Date.now()}`;
      const msg2 = `Earlier message two ${Date.now()}`;
      await call(grace, "chat.message.send", { conversation: space.id, text: msg1 });
      await call(grace, "chat.message.send", { conversation: space.id, text: msg2 });

      // Open on Ada Device 1, Ada Device 2, and Grace's page simultaneously.
      adaDevice2 = await browser.newPage();
      await signInAs(adaDevice2, "Ada Lovelace");
      await workIn(adaDevice2);

      await openConversation(ada, space.id);
      await openConversation(adaDevice2, space.id);
      await openConversation(grace, space.id);

      await expect(message(timeline(ada), msg1)).toBeVisible();
      await expect(message(timeline(adaDevice2), msg2)).toBeVisible();
      await expect(message(timeline(grace), msg1)).toBeVisible();

      // Ada opens the personal history action from Manage conversation.
      await ada.locator(".ch-conversation-head").getByRole("button", { name: "More options", exact: true }).click();
      await ada.locator(".ch-conversation-menu").getByText("Manage conversation", { exact: true }).click();
      await ada.locator(".ch-manage-nav").getByRole("button", { name: "Chat history" }).click();
      await ada.getByRole("button", { name: "Clear my chat history", exact: true }).click();

      const confirmDialog = ada.getByRole("dialog");
      await expect(confirmDialog).toBeVisible();
      await expect(confirmDialog).toContainText("only your own visible history");
      const dialogBox = await confirmDialog.boundingBox();
      console.log("[chat-controls] Clear history confirm dialog box:", JSON.stringify(dialogBox));
      expect(dialogBox).not.toBeNull();
      await confirmDialog.getByRole("button", { name: "Clear history", exact: true }).click();

      // Both Ada Device 1 AND Ada Device 2 clear earlier messages live!
      await expect(timeline(ada).getByText(msg1)).toHaveCount(0);
      await expect(timeline(ada).getByText(msg2)).toHaveCount(0);
      await expect(timeline(adaDevice2).getByText(msg1)).toHaveCount(0, { timeout: 15_000 });
      await expect(timeline(adaDevice2).getByText(msg2)).toHaveCount(0, { timeout: 15_000 });

      // Grace STILL sees both earlier messages untouched!
      await expect(message(timeline(grace), msg1)).toBeVisible();
      await expect(message(timeline(grace), msg2)).toBeVisible();

      // Grace sends a new message afterward -> visible to Grace, Ada Device 1, and Ada Device 2!
      const afterMsg = `Fresh message after clear ${Date.now()}`;
      await send(grace, afterMsg);
      await expect(message(timeline(grace), afterMsg)).toBeVisible();
      await expect(message(timeline(ada), afterMsg)).toBeVisible({ timeout: 15_000 });
      await expect(message(timeline(adaDevice2), afterMsg)).toBeVisible({ timeout: 15_000 });
      await expect(timeline(ada).getByText(msg1)).toHaveCount(0);
    } finally {
      await adaDevice2?.close().catch(() => {});
      if (spaceId) await call(ada, "chat.conversation.delete", { conversation: spaceId }).catch(() => {});
    }
  });

  test("CHAT-AT-156: independent admin edit/delete switches render cleanly and disable author actions while keeping manager moderation", async () => {
    test.setTimeout(180_000);
    const [hedy, ada] = accounts;
    let spaceId: string | undefined;
    try {
      await call(hedy, "chat.policy.update", DEFAULT_POLICY);
      await hedy.setViewportSize({ width: 1440, height: 900 });

      // 1. Admin opens Admin › Apps › Chat and checks Message editing and deletion layout on desktop + phone.
      await visit(hedy, "#/admin/p/chat.overview");
      const panel = hedy.getByRole("region", { name: "Chat policies" });
      await expect(panel).toBeVisible();
      const windowsGroup = panel.locator(".ch-windows-group");
      await expect(windowsGroup).toBeVisible();
      await expect(windowsGroup).toContainText("Message editing and deletion");

      const desktopBox = await windowsGroup.boundingBox();
      console.log("[chat-controls] .ch-windows-group (1440x900):", JSON.stringify(desktopBox));
      expect(desktopBox).not.toBeNull();
      await expectNoHorizontalOverflow(hedy, "admin windows 1440x900");

      await hedy.setViewportSize({ width: 390, height: 844 });
      const mobileBox = await windowsGroup.boundingBox();
      console.log("[chat-controls] .ch-windows-group (390x844):", JSON.stringify(mobileBox));
      expect(mobileBox).not.toBeNull();
      expect(mobileBox!.width).toBeLessThanOrEqual(390);
      await expectNoHorizontalOverflow(hedy, "admin windows 390x844");
      await hedy.setViewportSize({ width: 1440, height: 900 });

      // 2. Disable Edit only (keep Delete enabled), save.
      await windowsGroup.getByLabel("Allow authors to edit sent messages", { exact: true }).uncheck();
      await panel.getByRole("button", { name: "Save policies" }).click();
      await expect(panel.getByText("Chat policies saved.")).toBeVisible();

      // Hedy creates a space (manager); Ada is a regular member.
      const space = await call<ConversationView>(hedy, "chat.conversation.create", {
        kind: "space",
        name: `CL3 Windows Space ${Date.now()}`,
        people: [ids.ada],
      });
      spaceId = space.id;

      await openConversation(ada, space.id);
      const authorText = `Author window test ${Date.now()}`;
      await send(ada, authorText);
      const authorRow = message(timeline(ada), authorText);
      await expect(authorRow).toBeVisible();
      const msgId = (await authorRow.getAttribute("data-message"))!;

      // Author sees Edit disabled with refusal reason (toolbar), Delete still enabled (More menu).
      await authorRow.locator("[data-message-content]").hover();
      const editBtnDisabled = authorRow.getByRole("button", { name: "Edit", exact: true });
      await expect(editBtnDisabled).toBeDisabled();
      await expect(editBtnDisabled).toHaveAttribute("title", "Your organization does not allow editing sent messages.");
      await authorRow.getByRole("button", { name: "More options", exact: true }).click();
      const deleteItemEnabled = authorRow.getByRole("menuitem", { name: "Delete", exact: true });
      await expect(deleteItemEnabled).toBeEnabled();
      await ada.keyboard.press("Escape");

      // 3. Re-enable Edit, disable Delete only.
      await visit(hedy, "#/admin/p/chat.overview");
      const windowsGroup2 = hedy.getByRole("region", { name: "Chat policies" }).locator(".ch-windows-group");
      await windowsGroup2.getByLabel("Allow authors to edit sent messages", { exact: true }).check();
      await windowsGroup2.getByLabel("Allow authors to delete sent messages", { exact: true }).uncheck();
      await hedy.getByRole("region", { name: "Chat policies" }).getByRole("button", { name: "Save policies" }).click();
      await expect(hedy.getByRole("region", { name: "Chat policies" }).getByText("Chat policies saved.")).toBeVisible();

      // Author reloads space -> Edit is now enabled, Delete is disabled with refusal reason in More menu!
      await openConversation(ada, space.id);
      const reloadedRow = timeline(ada).locator(`article[data-message="${msgId}"]`);
      await expect(reloadedRow).toBeVisible();
      await reloadedRow.locator("[data-message-content]").hover();
      await expect(reloadedRow.getByRole("button", { name: "Edit", exact: true })).toBeEnabled();
      await reloadedRow.getByRole("button", { name: "More options", exact: true }).click();
      const deleteItemDisabled = reloadedRow.getByRole("menuitem", { name: /Delete/ });
      await expect(deleteItemDisabled).toBeDisabled();
      await expect(deleteItemDisabled).toHaveAttribute("title", "Your organization does not allow deleting sent messages.");

      // Space manager Hedy STILL sees enabled Delete on Ada's message in More menu and can moderate it!
      await openConversation(hedy, space.id);
      const managerRow = timeline(hedy).locator(`article[data-message="${msgId}"]`);
      await expect(managerRow).toBeVisible();
      await managerRow.locator("[data-message-content]").hover();
      await managerRow.getByRole("button", { name: "More options", exact: true }).click();
      const managerDelete = managerRow.getByRole("menuitem", { name: "Delete", exact: true });
      await expect(managerDelete).toBeEnabled();
      await managerDelete.click();
      await expect(managerRow.getByText("Message removed", { exact: true })).toBeVisible();
    } finally {
      await hedy.setViewportSize({ width: 1440, height: 900 }).catch(() => {});
      if (spaceId) await call(hedy, "chat.conversation.delete", { conversation: spaceId }).catch(() => {});
      await call(hedy, "chat.policy.update", DEFAULT_POLICY).catch(() => {});
    }
  });
});
