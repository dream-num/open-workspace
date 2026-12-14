import type { ChatPolicyView, ConversationView, Mention } from "@open-workspace/chat-contracts";
import { expect, test, type Locator, type Page } from "@playwright/test";
import { api, call, closeAccounts, prepareAccounts, signInAs, visit, workIn } from "./support/accounts";

/*
 * Chat message recall (CHAT-112 to CHAT-117; Acceptance #1, #2, #3, #4, #8):
 *   - Default "remove" mode unchanged (Remove action, "Message removed", no Re-edit)
 *   - Admin switches to "recall" mode, author recalls a message with @mention & surviving thread
 *   - Author sees "You recalled a message" + "Re-edit"; recipient sees "<Author> recalled a message" (no Re-edit) and reads thread
 *   - Re-edit restores text & structured @mention into composer, sends as a new message
 *   - Leaving conversation clears Re-edit; Re-edit disappears automatically when its timer expires
 *   - After recall window expires, regular member's Recall button is disabled with reason; space manager removes it with moderation notice
 *   - Admin › Apps › Chat "Taking back messages" renders cleanly in English & zh-CN at 1440×900 and 390×844 with zero horizontal overflow
 */

interface Message {
  id: string;
  text: string;
  thread?: string;
  mentions: Mention[];
  everyone: boolean;
}

const DEFAULT_POLICY = {
  messageTakeBack: "remove" as const,
  recallWindowMinutes: 1440,
  recallReedit: true,
  recallReeditMinutes: 5,
};

const personRef = (id: string, conversation: string) => ({
  kind: "person" as const,
  id,
  resource: { workspace: "default", type: "chat.conversation", id: conversation },
});

const idOf = async (page: Page): Promise<string> =>
  (await (await page.request.get(api("session"))).json()).principal.user.id as string;

const timeline = (page: Page) => page.getByRole("log", { name: "Messages" });
const thread = (page: Page) => page.getByRole("complementary", { name: "Thread" });
const message = (scope: Page | Locator, text: string) =>
  scope.getByRole("article", { name: /^Message from / }).filter({ hasText: text });

async function openConversation(page: Page, conversation: string) {
  await visit(page, `#/chat/c/${conversation}`);
  await expect(page.getByRole("textbox", { name: "Message", exact: true })).toBeVisible();
}

async function send(page: Page, text: string, field = "Message") {
  const box = page.getByRole("textbox", { name: field, exact: true });
  await box.fill(text);
  await box.press("Enter");
}

async function setUserLocale(page: Page, locale: string) {
  const view = await call<{ preferences: { uiLocale: { version: number } } }>(page, "localization.preferences.get", {});
  await call(page, "localization.preferences.update", {
    changes: { uiLocale: { value: locale, expectedVersion: view.preferences.uiLocale.version } },
  });
}

async function resetUserLocale(page: Page) {
  const view = await call<{ preferences: Record<string, { version: number; own?: unknown }> }>(
    page,
    "localization.preferences.get",
    {},
  );
  const expectedVersions = Object.fromEntries(
    Object.entries(view.preferences)
      .filter(([, entry]) => entry.own !== undefined)
      .map(([name, entry]) => [name, entry.version]),
  );
  if (Object.keys(expectedVersions).length) {
    await call(page, "localization.preferences.reset", { expectedVersions });
  }
}

async function expectNoHorizontalOverflow(page: Page, label: string) {
  const metrics = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    innerWidth: window.innerWidth,
  }));
  console.log(`[chat-recall] overflow check (${label}): scrollWidth=${metrics.scrollWidth}, innerWidth=${metrics.innerWidth}`);
  expect(metrics.scrollWidth, `${label}: horizontal overflow detected`).toBeLessThanOrEqual(metrics.innerWidth + 1);
}

test.describe("Chat message recall (CHAT-112 to CHAT-117)", () => {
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
      await resetUserLocale(accounts[0]).catch(() => {});
      await call(accounts[0], "chat.policy.update", DEFAULT_POLICY).catch(() => {});
    }
    await closeAccounts(accounts ?? []);
  });

  test("Acceptance #1: default remove mode stays unchanged", async () => {
    test.setTimeout(120_000);
    const [hedy, ada] = accounts;
    let spaceId: string | undefined;
    try {
      await call(hedy, "chat.policy.update", DEFAULT_POLICY);
      const space = await call<ConversationView>(ada, "chat.conversation.create", {
        kind: "space",
        name: `Remove Mode ${Date.now()}`,
        people: [ids.grace],
      });
      spaceId = space.id;

      await openConversation(ada, space.id);
      const draft = `Remove mode check ${Date.now()}`;
      await send(ada, draft);

      const row = message(timeline(ada), draft);
      await expect(row).toBeVisible();
      await row.locator("[data-message-content]").hover();
      await row.getByRole("button", { name: "More options" }).click();
      await expect(row.getByRole("menuitem", { name: "Delete", exact: true })).toBeVisible();
      await expect(row.getByRole("menuitem", { name: "Recall", exact: true })).toHaveCount(0);

      await row.getByRole("menuitem", { name: "Delete", exact: true }).click();
      await expect(timeline(ada).getByText("Message removed", { exact: true })).toBeVisible();
      await expect(timeline(ada).locator(".ch-reedit")).toHaveCount(0);
      await expect(timeline(ada).getByText("You recalled a message")).toHaveCount(0);
    } finally {
      if (spaceId) await call(ada, "chat.conversation.delete", { conversation: spaceId }).catch(() => {});
      await call(hedy, "chat.policy.update", DEFAULT_POLICY).catch(() => {});
    }
  });

  test("Acceptance #2 & #4: recall notices, thread survival, and re-edit with @mention", async () => {
    test.setTimeout(180_000);
    const [hedy, ada, grace] = accounts;
    const spaces: string[] = [];
    try {
      // 1. Admin switches Chat policy to Recall (24 hours, re-edit on, 5 minutes) via Admin › Apps › Chat.
      await visit(hedy, "#/admin/p/chat.overview");
      const panel = hedy.getByRole("region", { name: "Chat policies" });
      await expect(panel).toBeVisible();
      const takeBack = panel.locator(".ch-takeback-group");
      await expect(takeBack).toBeVisible();
      await takeBack.getByRole("radio", { name: /Recall/ }).check();
      await takeBack.getByLabel("Recall time limit", { exact: true }).fill("24");
      await takeBack.getByLabel("Recall time limit unit", { exact: true }).selectOption("hours");
      const reeditCheckbox = takeBack.getByLabel("Let authors re-edit recalled text", { exact: true });
      await reeditCheckbox.check();
      await takeBack.getByLabel("Re-edit window (minutes, 1 to 60)", { exact: true }).fill("5");
      await panel.getByRole("button", { name: "Save policies" }).click();
      await expect(panel.getByText("Chat policies saved.")).toBeVisible();

      // 2. Create a space with Grace for recall, thread survival, and re-edit.
      const primary = await call<ConversationView>(ada, "chat.conversation.create", {
        kind: "space",
        name: `Recall Space ${Date.now()}`,
        people: [ids.grace],
      });
      spaces.push(primary.id);

      // 3. Ada sends a message mentioning @Grace Hopper, and Grace replies in its thread.
      await openConversation(ada, primary.id);
      const box = ada.getByRole("textbox", { name: "Message", exact: true });
      await box.fill("Hi ");
      await box.press("End");
      await ada.keyboard.insertText("@Gra");
      await ada.getByRole("option", { name: /Grace Hopper/ }).click();
      await expect(box).toBeFocused();
      const suffix = `check this draft ${Date.now()}`;
      await ada.keyboard.insertText(suffix);
      const originalText = `Hi @Grace Hopper ${suffix}`;
      await expect(box).toHaveValue(originalText);
      await box.press("Enter");

      const findMessage = async (text: string) =>
        (await call<{ messages: Message[] }>(ada, "chat.message.list", { conversation: primary.id })).messages.find(
          (entry) => entry.text === text,
        );
      await expect.poll(() => findMessage(originalText)).toMatchObject({
        text: originalText,
        mentions: [{ ref: personRef(ids.grace, primary.id), start: 3, length: "@Grace Hopper".length }],
      });
      const sent = (await findMessage(originalText))!;

      const threadReplyText = `Thread reply survives recall ${Date.now()}`;
      await call(grace, "chat.message.send", {
        conversation: primary.id,
        thread: sent.id,
        text: threadReplyText,
      });

      const sentRow = timeline(ada).locator(`article[data-message="${sent.id}"]`);
      await expect(sentRow.getByRole("link", { name: /1 reply/ })).toBeVisible();

      // 4. Ada hovers her message -> opens More options -> sees Recall item, measures it, clicks Recall.
      await sentRow.locator("[data-message-content]").hover();
      await sentRow.getByRole("button", { name: "More options" }).click();
      const recallBtn = sentRow.getByRole("menuitem", { name: "Recall", exact: true });
      await expect(recallBtn).toBeVisible();
      await expect(sentRow.getByRole("menuitem", { name: "Delete", exact: true })).toHaveCount(0);
      const recallBtnBox = await recallBtn.boundingBox();
      console.log("[chat-recall] hover toolbar Recall button boundingBox:", JSON.stringify(recallBtnBox));
      expect(recallBtnBox).not.toBeNull();
      expect(recallBtnBox!.width).toBeGreaterThan(0);
      expect(recallBtnBox!.height).toBeGreaterThan(0);

      await recallBtn.click();

      // 5. Ada sees "You recalled a message", "Re-edit" button, and surviving thread summary.
      const recalledNotice = sentRow.locator(".ch-removed.ch-recalled");
      const reeditBtn = sentRow.locator(".ch-reedit");
      await expect(recalledNotice).toBeVisible();
      await expect(recalledNotice).toContainText("You recalled a message");
      await expect(reeditBtn).toBeVisible();
      await expect(reeditBtn).toHaveText("Re-edit");
      await expect(sentRow.getByRole("link", { name: /1 reply/ })).toBeVisible();

      const recalledBox = await recalledNotice.boundingBox();
      const reeditBox = await reeditBtn.boundingBox();
      console.log("[chat-recall] .ch-removed.ch-recalled boundingBox:", JSON.stringify(recalledBox));
      console.log("[chat-recall] .ch-reedit boundingBox:", JSON.stringify(reeditBox));
      expect(recalledBox).not.toBeNull();
      expect(recalledBox!.width).toBeGreaterThan(0);
      expect(recalledBox!.height).toBeGreaterThan(0);
      expect(reeditBox).not.toBeNull();
      expect(reeditBox!.width).toBeGreaterThan(0);
      expect(reeditBox!.height).toBeGreaterThan(0);

      // 6. Second browser context (Grace): sees "Ada Lovelace recalled a message", no Re-edit, and can open & read the thread reply.
      await openConversation(grace, primary.id);
      const graceRow = timeline(grace).locator(`article[data-message="${sent.id}"]`);
      await expect(graceRow.locator(".ch-removed.ch-recalled")).toContainText("Ada Lovelace recalled a message");
      await expect(graceRow.locator(".ch-reedit")).toHaveCount(0);
      await graceRow.getByRole("link", { name: /1 reply/ }).click();
      await expect(message(thread(grace), threadReplyText)).toBeVisible();

      // 7. Back in Ada's context: click Re-edit -> composer receives original text & @Grace Hopper mention -> edit & send as a new message!
      await reeditBtn.click();
      await expect(box).toHaveValue(originalText);
      await expect(box).toBeFocused();
      await box.press("End");
      await ada.keyboard.insertText(" revised");
      const resentText = `${originalText} revised`;
      await expect(box).toHaveValue(resentText);
      await box.press("Enter");

      await expect(message(timeline(ada), resentText)).toBeVisible();
      await expect.poll(() => findMessage(resentText)).toMatchObject({
        text: resentText,
        mentions: [{ ref: personRef(ids.grace, primary.id), start: 3, length: "@Grace Hopper".length }],
      });
      const resent = (await findMessage(resentText))!;
      expect(resent.id).not.toBe(sent.id);
    } finally {
      for (const id of spaces) await call(ada, "chat.conversation.delete", { conversation: id }).catch(() => {});
      await call(hedy, "chat.policy.update", DEFAULT_POLICY).catch(() => {});
    }
  });

  test("Acceptance #4: Re-edit clears when leaving conversation and disappears automatically after re-edit timer expires", async ({ browser }) => {
    test.setTimeout(180_000);
    const [hedy, ada] = accounts;
    const spaces: string[] = [];
    let clockAda: Page | undefined;
    try {
      await call(hedy, "chat.policy.update", {
        messageTakeBack: "recall",
        recallWindowMinutes: 1440,
        recallReedit: true,
        recallReeditMinutes: 5,
      });

      const primary = await call<ConversationView>(ada, "chat.conversation.create", {
        kind: "space",
        name: `Reedit Lifecycle ${Date.now()}`,
        people: [ids.grace],
      });
      spaces.push(primary.id);
      const other = await call<ConversationView>(ada, "chat.conversation.create", {
        kind: "space",
        name: `Reedit Leave Target ${Date.now()}`,
        people: [ids.grace],
      });
      spaces.push(other.id);

      // 1. Leaving conversation clears Re-edit.
      await openConversation(ada, primary.id);
      const secondText = `Second message before navigating away ${Date.now()}`;
      await send(ada, secondText);
      const secondRow = message(timeline(ada), secondText);
      await expect(secondRow).toBeVisible();
      const secondId = (await secondRow.getAttribute("data-message"))!;
      await secondRow.locator("[data-message-content]").hover();
      await secondRow.getByRole("button", { name: "More options" }).click();
      await secondRow.getByRole("menuitem", { name: "Recall", exact: true }).click();
      const secondRecalled = timeline(ada).locator(`article[data-message="${secondId}"]`);
      await expect(secondRecalled.locator(".ch-reedit")).toBeVisible();

      await openConversation(ada, other.id);
      await openConversation(ada, primary.id);
      const afterReturn = timeline(ada).locator(`article[data-message="${secondId}"]`);
      await expect(afterReturn.locator(".ch-removed.ch-recalled")).toContainText("You recalled a message");
      await expect(afterReturn.locator(".ch-reedit")).toHaveCount(0);

      // 2. Re-edit timer expiry: fast-forward 6 minutes on a dedicated clocked page -> Re-edit disappears automatically!
      clockAda = await browser.newPage();
      await signInAs(clockAda, "Ada Lovelace");
      await workIn(clockAda);
      await clockAda.clock.install();
      await openConversation(clockAda, primary.id);

      const timedText = `Timed re-edit message ${Date.now()}`;
      await send(clockAda, timedText);
      const timedRow = message(timeline(clockAda), timedText);
      await expect(timedRow).toBeVisible();
      const timedId = (await timedRow.getAttribute("data-message"))!;
      await timedRow.locator("[data-message-content]").hover();
      await timedRow.getByRole("button", { name: "More options" }).click();
      await timedRow.getByRole("menuitem", { name: "Recall", exact: true }).click();

      const timedRecalled = timeline(clockAda).locator(`article[data-message="${timedId}"]`);
      await expect(timedRecalled.locator(".ch-removed.ch-recalled")).toContainText("You recalled a message");
      await expect(timedRecalled.locator(".ch-reedit")).toBeVisible();

      await clockAda.clock.fastForward("06:00");
      await expect(timedRecalled.locator(".ch-reedit")).toHaveCount(0);
      await expect(timedRecalled.locator(".ch-removed.ch-recalled")).toContainText("You recalled a message");
    } finally {
      await clockAda?.close().catch(() => {});
      for (const id of spaces) await call(ada, "chat.conversation.delete", { conversation: id }).catch(() => {});
      await call(hedy, "chat.policy.update", DEFAULT_POLICY).catch(() => {});
    }
  });

  test("Acceptance #3: Recall disables after window for a regular member while space manager removes it with moderation notice", async ({ browser }) => {
    test.setTimeout(180_000);
    const [hedy, ada] = accounts;
    let spaceId: string | undefined;
    let clockGrace: Page | undefined;
    try {
      await call(hedy, "chat.policy.update", {
        messageTakeBack: "recall",
        recallWindowMinutes: 2,
        recallReedit: true,
        recallReeditMinutes: 5,
      });

      // Ada creates the space (manager); Grace is invited as a regular member.
      const space = await call<ConversationView>(ada, "chat.conversation.create", {
        kind: "space",
        name: `Recall Expiry & Mod ${Date.now()}`,
        people: [ids.grace],
      });
      spaceId = space.id;

      // Dedicated clocked page for Grace so advancing time does not affect shared contexts.
      clockGrace = await browser.newPage();
      await signInAs(clockGrace, "Grace Hopper");
      await workIn(clockGrace);
      await clockGrace.clock.install();
      await openConversation(clockGrace, space.id);

      const memberMsgText = `Regular member message ${Date.now()}`;
      await send(clockGrace, memberMsgText);
      const graceRow = message(timeline(clockGrace), memberMsgText);
      await expect(graceRow).toBeVisible();
      const msgId = (await graceRow.getAttribute("data-message"))!;

      // Before expiry: Recall is enabled in More options.
      await graceRow.locator("[data-message-content]").hover();
      await graceRow.getByRole("button", { name: "More options" }).click();
      await expect(graceRow.getByRole("menuitem", { name: "Recall", exact: true })).toBeEnabled();
      await clockGrace.keyboard.press("Escape");

      // Move past the 2-minute recall window -> Recall becomes disabled with clear explanation.
      await clockGrace.clock.fastForward("03:00");
      const trackedGraceRow = timeline(clockGrace).locator(`article[data-message="${msgId}"]`);
      await trackedGraceRow.locator("[data-message-content]").hover();
      await trackedGraceRow.getByRole("button", { name: "More options" }).click();
      const expiredRecallBtn = trackedGraceRow.getByRole("menuitem", { name: /^Recall/ });
      await expect(expiredRecallBtn).toBeDisabled();
      await expect(expiredRecallBtn).toHaveAttribute("title", /Messages can be recalled within/);
      console.log("[chat-recall] expired Recall button title:", await expiredRecallBtn.getAttribute("title"));

      // Meanwhile, space manager Ada sees an enabled Delete item and moderates the message.
      await openConversation(ada, space.id);
      const adaRow = timeline(ada).locator(`article[data-message="${msgId}"]`);
      await expect(adaRow).toBeVisible();
      await adaRow.locator("[data-message-content]").hover();
      await adaRow.getByRole("button", { name: "More options" }).click();
      const managerRemoveBtn = adaRow.getByRole("menuitem", { name: "Delete", exact: true });
      await expect(managerRemoveBtn).toBeEnabled();
      await managerRemoveBtn.click();

      await expect(adaRow.locator(".ch-removed.ch-recalled")).toContainText("A manager removed a message from Grace Hopper");
      await expect(trackedGraceRow.locator(".ch-removed.ch-recalled")).toContainText("A manager removed a message from Grace Hopper");
    } finally {
      await clockGrace?.close().catch(() => {});
      if (spaceId) await call(ada, "chat.conversation.delete", { conversation: spaceId }).catch(() => {});
      await call(hedy, "chat.policy.update", DEFAULT_POLICY).catch(() => {});
    }
  });

  test("Acceptance #8: Admin › Apps › Chat Taking back messages renders cleanly in English and zh-CN at 1440×900 and 390×844 without overflow", async () => {
    test.setTimeout(180_000);
    const [hedy] = accounts;
    try {
      await call(hedy, "chat.policy.update", DEFAULT_POLICY);
      await resetUserLocale(hedy);

      // 1. English at 1440×900
      await hedy.setViewportSize({ width: 1440, height: 900 });
      await visit(hedy, "#/admin/p/chat.overview");
      const panelEn = hedy.getByRole("region", { name: "Chat policies" });
      await expect(panelEn).toBeVisible();
      const groupEn = panelEn.locator(".ch-takeback-group");
      await expect(groupEn).toBeVisible();
      await expect(groupEn).toContainText("Taking back messages");
      await expect(groupEn).toContainText("Remove (like Google Chat)");
      await expect(groupEn).toContainText("Authors can remove their own messages at any time. Others see 'Message removed'.");
      await expect(groupEn).toContainText("Recall (like WeChat, Feishu, DingTalk)");
      await expect(groupEn).toContainText("Authors can recall within a time limit. Everyone sees who recalled a message. After the limit, messages stay.");
      await expect(groupEn).toContainText("Managers of a space can still remove any message at any time.");

      const helpEn = groupEn.locator(".ch-takeback-help");
      await expect(helpEn.locator("summary")).toHaveText("About Remove and Recall modes");
      await helpEn.locator("summary").click();
      await expect(helpEn.locator(".ch-takeback-help-body")).toBeVisible();

      // Selecting Recall reveals time limit + unit selector + re-edit toggle & minutes input.
      await groupEn.getByRole("radio", { name: /Recall/ }).check();
      await expect(groupEn.getByLabel("Recall time limit", { exact: true })).toBeVisible();
      await expect(groupEn.getByLabel("Recall time limit unit", { exact: true })).toBeVisible();
      await expect(groupEn.getByLabel("Let authors re-edit recalled text", { exact: true })).toBeVisible();
      await expect(groupEn.getByLabel("Re-edit window (minutes, 1 to 60)", { exact: true })).toBeVisible();

      const enDesktopBox = await groupEn.boundingBox();
      console.log("[chat-recall] .ch-takeback-group (en 1440x900):", JSON.stringify(enDesktopBox));
      expect(enDesktopBox).not.toBeNull();
      expect(enDesktopBox!.width).toBeGreaterThan(0);
      expect(enDesktopBox!.height).toBeGreaterThan(0);
      await expectNoHorizontalOverflow(hedy, "en 1440x900");

      // 2. English at 390×844
      await hedy.setViewportSize({ width: 390, height: 844 });
      await expect(groupEn).toBeVisible();
      await expect(groupEn.getByLabel("Recall time limit", { exact: true })).toBeVisible();
      const enMobileBox = await groupEn.boundingBox();
      console.log("[chat-recall] .ch-takeback-group (en 390x844):", JSON.stringify(enMobileBox));
      expect(enMobileBox).not.toBeNull();
      expect(enMobileBox!.width).toBeLessThanOrEqual(390);
      await expectNoHorizontalOverflow(hedy, "en 390x844");

      // 3. Switch to Simplified Chinese (zh-CN) at 1440×900
      await setUserLocale(hedy, "zh-CN");
      await hedy.setViewportSize({ width: 1440, height: 900 });
      await visit(hedy, "#/admin/p/chat.overview");
      await expect(hedy.locator("html")).toHaveAttribute("lang", "zh-CN", { timeout: 15_000 });

      const panelZh = hedy.getByRole("region", { name: "聊天策略" });
      await expect(panelZh).toBeVisible();
      const groupZh = panelZh.locator(".ch-takeback-group");
      await expect(groupZh).toBeVisible();
      await expect(groupZh).toContainText("撤回与移除消息");
      await expect(groupZh).toContainText("移除（类似 Google Chat）");
      await expect(groupZh).toContainText("作者可随时移除自己的消息，其他人会看到“消息已移除”。");
      await expect(groupZh).toContainText("撤回（类似微信、飞书、钉钉）");
      await expect(groupZh).toContainText("作者可在时限内撤回消息，所有人都会看到是谁撤回了消息。超过时限后消息将保留。");
      await expect(groupZh).toContainText("聊天室管理员仍可随时移除任何消息。");

      const helpZh = groupZh.locator(".ch-takeback-help");
      await expect(helpZh.locator("summary")).toHaveText("了解“移除”与“撤回”模式");
      await helpZh.locator("summary").click();
      await expect(helpZh.locator(".ch-takeback-help-body")).toBeVisible();

      await groupZh.getByRole("radio", { name: /撤回/ }).check();
      await expect(groupZh.getByLabel("撤回时限", { exact: true })).toBeVisible();
      await expect(groupZh.getByLabel("撤回时限单位", { exact: true })).toBeVisible();
      await expect(groupZh.getByLabel("允许作者重新编辑已撤回的文字", { exact: true })).toBeVisible();
      await expect(groupZh.getByLabel("重新编辑时限（分钟，1 至 60）", { exact: true })).toBeVisible();

      const zhDesktopBox = await groupZh.boundingBox();
      console.log("[chat-recall] .ch-takeback-group (zh-CN 1440x900):", JSON.stringify(zhDesktopBox));
      expect(zhDesktopBox).not.toBeNull();
      expect(zhDesktopBox!.width).toBeGreaterThan(0);
      expect(zhDesktopBox!.height).toBeGreaterThan(0);
      await expectNoHorizontalOverflow(hedy, "zh-CN 1440x900");

      // 4. Simplified Chinese (zh-CN) at 390×844
      await hedy.setViewportSize({ width: 390, height: 844 });
      await expect(groupZh).toBeVisible();
      await expect(groupZh.getByLabel("撤回时限", { exact: true })).toBeVisible();
      const zhMobileBox = await groupZh.boundingBox();
      console.log("[chat-recall] .ch-takeback-group (zh-CN 390x844):", JSON.stringify(zhMobileBox));
      expect(zhMobileBox).not.toBeNull();
      expect(zhMobileBox!.width).toBeLessThanOrEqual(390);
      await expectNoHorizontalOverflow(hedy, "zh-CN 390x844");
    } finally {
      await hedy.setViewportSize({ width: 1440, height: 900 }).catch(() => {});
      await resetUserLocale(hedy).catch(() => {});
      await call(hedy, "chat.policy.update", DEFAULT_POLICY).catch(() => {});
    }
  });
});
