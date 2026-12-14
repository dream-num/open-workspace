import type { ChatPolicyView, ConversationView } from "@open-workspace/chat-contracts";
import { expect, test, type Locator, type Page } from "@playwright/test";
import { api, call, closeAccounts, prepareAccounts, signInAs, visit, workIn } from "./support/accounts";

const DEFAULT_EPHEMERAL_POLICY = {
  enabled: false,
  minReadSeconds: 5,
  maxReadSeconds: 604_800,
  defaultReadSeconds: 30,
  minUnreadSeconds: 300,
  maxUnreadSeconds: 604_800,
  defaultUnreadSeconds: 86_400,
};

/*
 * CL5 E2E test (CHAT-158 to CHAT-162; CHAT-AT-158 to CHAT-AT-162):
 *   - Admin enables ephemeral chat & sets bounds in Admin › Apps › Chat
 *   - Distinct 1:1 ephemeral conversation created via UI alongside an untouched ordinary DM
 *   - Persistent banner shows read timer, unread lifetime, end-for-both rights & honest limits before writing
 *   - Plain-text-only composer (no attachments/voice/+) and zero localStorage drafts/outbox
 *   - Sender view never triggers countdown; User B Device 1 triggers countdown; User B Device 2 never extends deadline
 *   - Live client expiry drops message automatically and reload/reconnect never resurrects it
 *   - Manual early removal strips body immediately
 *   - Non-initiator ends session for both with confirmation dialog while ordinary DM stays completely untouched
 */

const idOf = async (page: Page): Promise<string> =>
  (await (await page.request.get(api("session"))).json()).principal.user.id as string;

const timeline = (page: Page) => page.getByRole("log", { name: "Messages" });
const message = (scope: Page | Locator, text: string) =>
  scope.getByRole("article", { name: /^Message from / }).filter({ hasText: text });

test.describe("CL5 1:1 ephemeral plain-text conversations (CHAT-158 to CHAT-162)", () => {
  let accounts: Page[];
  let graceDevice2: Page;
  let ids: Record<"hedy" | "ada" | "grace", string>;

  test.beforeAll(async ({ browser }) => {
    accounts = await prepareAccounts(browser, "Ada Lovelace", "Grace Hopper");
    const [hedy, ada, graceDevice1] = accounts;
    ids = { hedy: await idOf(hedy), ada: await idOf(ada), grace: await idOf(graceDevice1) };

    // Second isolated browser context for User B (Grace Hopper Device 2) to prove multi-device non-extension.
    graceDevice2 = await browser.newPage();
    await signInAs(graceDevice2, "Grace Hopper");
    await workIn(graceDevice2);
  });

  test.afterAll(async () => {
    if (accounts?.[0]) {
      await call<ChatPolicyView>(accounts[0], "chat.policy.update", { ephemeral: DEFAULT_EPHEMERAL_POLICY }).catch(() => {});
    }
    await closeAccounts([...(accounts ?? []), ...(graceDevice2 ? [graceDevice2] : [])]);
  });

  test("distinct ephemeral session, banner before writing, multi-device countdown, live expiry, manual remove & end-for-both", async () => {
    test.setTimeout(180_000);
    const [hedy, ada, graceDevice1] = accounts;

    // 1. Admin enables 1:1 ephemeral chat in Admin › Apps › Chat with 6s default read timer for real-time expiry proof.
    await visit(hedy, "#/admin/p/chat.overview");
    const panel = hedy.getByRole("region", { name: "Chat policies" });
    await expect(panel).toBeVisible();
    const ephGroup = panel.locator(".ch-ephemeral-group");
    await expect(ephGroup).toBeVisible();
    await ephGroup.getByLabel("Allow 1:1 ephemeral plain-text conversations", { exact: true }).check();
    await ephGroup.getByLabel("Minimum read timer (seconds)", { exact: true }).fill("5");
    await ephGroup.getByLabel("Default read timer (seconds)", { exact: true }).fill("6");
    await ephGroup.getByLabel("Maximum read timer (seconds)", { exact: true }).fill("300");
    await ephGroup.getByLabel("Minimum unread lifetime (seconds)", { exact: true }).fill("60");
    await ephGroup.getByLabel("Default unread lifetime (seconds)", { exact: true }).fill("120");
    await ephGroup.getByLabel("Maximum unread lifetime (seconds)", { exact: true }).fill("600");
    await panel.getByRole("button", { name: "Save policies" }).click();
    await expect(panel.getByText("Chat policies saved.")).toBeVisible();

    // 2. Establish an ordinary 1:1 DM between Ada and Grace so we can prove it stays untouched throughout.
    const ordinaryDm = await call<ConversationView>(ada, "chat.conversation.create", {
      kind: "direct",
      people: [ids.grace],
    });
    const ordinaryText = `Ordinary DM stays intact ${Date.now()}`;
    await call(ada, "chat.message.send", { conversation: ordinaryDm.id, text: ordinaryText });

    // 3. Ada opens Chat, starts a distinct 1:1 ephemeral chat with Grace via UI.
    await visit(ada, "#/chat");
    await ada.bringToFront();
    await ada.getByRole("button", { name: "New chat" }).click();
    await ada.getByRole("button", { name: "Start ephemeral chat" }).click();

    const dialog = ada.getByRole("dialog", { name: "Start ephemeral chat" });
    await expect(dialog).toBeVisible();
    await dialog.getByLabel("Recipient").fill("Grace");
    await dialog.getByRole("option", { name: /Grace Hopper/ }).click();
    await expect(dialog.getByLabel("Disappear after reading (seconds)")).toHaveValue("6");
    await expect(dialog.getByLabel("Disappear if unread (seconds)")).toHaveValue("120");
    await dialog.getByRole("button", { name: "Start", exact: true }).click();

    // Wait until Ada navigates into the new ephemeral conversation.
    await expect(ada).toHaveURL(/#\/chat\/c\/[^/?#]+/);
    const ephId = new URL(ada.url()).hash.replace(/^#\/chat\/c\//, "").split(/[/?#]/)[0];
    expect(ephId).toBeTruthy();
    expect(ephId).not.toBe(ordinaryDm.id);

    // 4. Before writing: banner shows timers, end-for-both rights & honest limits; plain-text-only composer; zero localStorage drafts.
    const adaBanner = ada.getByTestId("chat-ephemeral-banner");
    await expect(adaBanner).toBeVisible();
    await expect(adaBanner).toContainText("Disappears 6s after reading · 2m if unread.");
    await expect(adaBanner).toContainText("Either participant can end this chat for both.");
    await expect(adaBanner).toContainText("Disappearing messages cannot prevent screenshots, backups, or already-copied text.");

    // Both ordinary DM and ephemeral chat appear distinctly in the drawer.
    await expect(ada.locator(`nav a[data-kind="direct"][href*="${ordinaryDm.id}"]`)).toBeVisible();
    await expect(ada.locator(`nav a[data-kind="ephemeral"][href*="${ephId}"]`)).toBeVisible();

    // Plain-text-only composer: no Upload file, no Add from Drive, no Voice recording, no More tools (+).
    await expect(ada.getByRole("button", { name: "Upload file" })).toHaveCount(0);
    await expect(ada.getByRole("button", { name: "Add from Drive" })).toHaveCount(0);
    await expect(ada.getByRole("button", { name: "Record voice message" })).toHaveCount(0);

    const composer = ada.getByRole("textbox", { name: "Message", exact: true });
    await composer.fill("Draft never persisted");
    const leakedLocalStorage = await ada.evaluate((convId) => {
      const hits: string[] = [];
      for (let i = 0; i < localStorage.length; i++) {
        const k = localStorage.key(i) ?? "";
        const v = localStorage.getItem(k) ?? "";
        if (k.includes(convId) || v.includes("Draft never persisted")) hits.push(k);
      }
      return hits;
    }, ephId);
    expect(leakedLocalStorage).toEqual([]);

    // 5. Ada sends M1 -> sender's own view does NOT trigger read countdown.
    const m1Text = `Ephemeral countdown ${Date.now()}`;
    await composer.fill(m1Text);
    await composer.press("Enter");

    const adaM1 = message(timeline(ada), m1Text);
    await expect(adaM1).toBeVisible();
    const adaCountdown = adaM1.getByTestId("ephemeral-countdown");
    await expect(adaCountdown).toBeVisible();
    await expect(adaCountdown).toHaveAttribute("data-read-triggered", "false");

    // 6. Grace Device 1 opens and focuses the ephemeral chat -> sees banner & triggers first display countdown!
    await visit(graceDevice1, `#/chat/c/${ephId}`);
    await graceDevice1.bringToFront();
    const graceBanner = graceDevice1.getByTestId("chat-ephemeral-banner");
    await expect(graceBanner).toBeVisible();
    await expect(graceBanner).toContainText("Either participant can end this chat for both.");
    await expect(graceBanner).toContainText("Disappearing messages cannot prevent screenshots, backups, or already-copied text.");

    const g1M1 = message(timeline(graceDevice1), m1Text);
    await expect(g1M1).toBeVisible();
    const g1Countdown = g1M1.getByTestId("ephemeral-countdown");
    await expect(g1Countdown).toHaveAttribute("data-read-triggered", "true", { timeout: 10_000 });
    const deadline1 = Number(await g1Countdown.getAttribute("data-expires-at"));
    expect(deadline1).toBeGreaterThan(Date.now());

    // 7. Grace Device 2 opens the same ephemeral chat 1.2s later -> MUST NOT extend expiresAt!
    await graceDevice2.waitForTimeout(1200);
    await visit(graceDevice2, `#/chat/c/${ephId}`);
    await graceDevice2.bringToFront();
    const g2M1 = message(timeline(graceDevice2), m1Text);
    await expect(g2M1).toBeVisible();
    const g2Countdown = g2M1.getByTestId("ephemeral-countdown");
    await expect(g2Countdown).toHaveAttribute("data-read-triggered", "true");
    const deadline2 = Number(await g2Countdown.getAttribute("data-expires-at"));
    expect(deadline2).toBe(deadline1);

    // 8. Wait for live client timer to expire M1 on all open devices, and verify reload/reconnect keeps it gone!
    await expect(g1M1).toHaveCount(0, { timeout: 12_000 });
    await expect(g2M1).toHaveCount(0, { timeout: 12_000 });
    await expect(adaM1).toHaveCount(0, { timeout: 12_000 });

    await visit(graceDevice1, `#/chat/c/${ephId}`);
    await expect(graceDevice1.getByTestId("chat-ephemeral-banner")).toBeVisible();
    await expect(message(timeline(graceDevice1), m1Text)).toHaveCount(0);

    // 9. Manual early removal by sender removes message body immediately for both participants.
    await ada.bringToFront();
    const m2Text = `Manual remove early ${Date.now()}`;
    await composer.fill(m2Text);
    await composer.press("Enter");
    const adaM2 = message(timeline(ada), m2Text);
    await expect(adaM2).toBeVisible();
    await adaM2.locator("[data-message-content]").hover();
    await adaM2.getByRole("button", { name: "More options", exact: true }).click();
    await adaM2.getByRole("menuitem", { name: "Delete", exact: true }).click();
    await expect(adaM2).toHaveCount(0);
    await expect(timeline(ada).getByText("Message removed", { exact: true })).toBeVisible();

    // 10. Non-initiator (Grace Device 1) ends the ephemeral session for both with confirmation dialog.
    const m3Text = `Before end for both ${Date.now()}`;
    await composer.fill(m3Text);
    await composer.press("Enter");
    await expect(message(timeline(ada), m3Text)).toBeVisible();

    await graceDevice1.bringToFront();
    await expect(message(timeline(graceDevice1), m3Text)).toBeVisible({ timeout: 10_000 });
    await graceDevice1.getByTestId("chat-ephemeral-end").click();
    const confirm = graceDevice1.getByRole("dialog", { name: "End ephemeral chat for both?" });
    await expect(confirm).toBeVisible();
    await expect(confirm).toContainText("Your ordinary direct message with Ada Lovelace will not be affected.");
    await confirm.getByRole("button", { name: "End for both", exact: true }).click();

    await expect(graceDevice1.getByTestId("chat-ephemeral-banner")).toContainText("This ephemeral conversation was ended for both participants.");
    await expect(message(timeline(graceDevice1), m3Text)).toHaveCount(0);

    // Ada sees ended state live too.
    await expect(ada.getByTestId("chat-ephemeral-banner")).toContainText("This ephemeral conversation was ended for both participants.", { timeout: 10_000 });
    await expect(message(timeline(ada), m3Text)).toHaveCount(0);

    // 11. Ordinary DM between Ada and Grace remains completely untouched!
    await visit(ada, `#/chat/c/${ordinaryDm.id}`);
    await expect(message(timeline(ada), ordinaryText)).toBeVisible();
  });
});
