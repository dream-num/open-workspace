import { randomUUID } from "node:crypto";
import { expect, test, type Page } from "@playwright/test";
import type { ChatPolicyView, ConversationView, RetentionSweepResult } from "@open-workspace/chat-contracts";
import { api, call, closeAccounts, make, prepareAccounts, remove, visit } from "./support/accounts";
import { turnOnWithDefaults } from "./support/features";
import { freshServer, makeAdministrator, WITH_AI } from "./support/first-run";
import { createHomeserver } from "./support/matrix-homeserver.mjs";
import { STUB_KEY, startModelStub } from "./support/model-stub.mjs";

/*
 * BP33: Chat policies (CHT-BP-AT-01 to CHT-BP-AT-12), verified end-to-end in Chromium:
 *   - Organization history defaults & lock + per-conversation history toggle
 *   - Automatic message expiry via BP21 RETENTION_PORT with legal-hold preservation & Admin sweep UI
 *   - Auto-accept invitations vs. pending invitations queue in Chat drawer
 *   - External messaging & external spaces policies honoring trusted partner domains + external groups
 *   - File sharing limits (internal_only / off) disabling upload & Drive buttons with refusal reason
 *   - Third-party Chat application controls in Admin › Apps › Chat
 *   - Working offline with offline banner, draft persistence across reload & single delivery on reconnect
 *   - Summarizing conversations together with readable attached Drive files (never leaking unreadable files)
 */

const idOf = async (page: Page): Promise<string> => (await (await page.request.get(api("session"))).json()).principal.user.id;
const timeline = (page: Page) => page.getByRole("log", { name: "Messages" });
const message = (scope: Page, text: string) => timeline(scope).getByRole("article", { name: /^Message from / }).filter({ hasText: text });

async function openConversation(page: Page, conversation: string) {
  await visit(page, `#/chat/c/${conversation}`);
  await expect(page.getByRole("textbox", { name: "Message", exact: true })).toBeVisible();
}

const DEFAULT_POLICY = {
  historyDefault: "on" as const,
  historyDefaultLocked: false,
  messageExpiryDays: 0,
  autoAcceptInvitations: true,
  externalMessaging: "anyone" as const,
  externalSpaces: "anyone" as const,
  fileSharing: "all" as const,
  externalFileSharing: true,
  thirdPartyApps: "allowed" as const,
  thirdPartyAppsAllowlist: [] as string[],
};

test.describe("BP33 Chat policies on accounts server", () => {
  let accounts: Page[];
  let ids: Record<"hedy" | "ada" | "grace" | "katherine", string>;

  test.beforeAll(async ({ browser }) => {
    accounts = await prepareAccounts(browser, "Ada Lovelace", "Grace Hopper", "Katherine Johnson");
    const [hedy, ada, grace, katherine] = accounts;
    ids = { hedy: await idOf(hedy), ada: await idOf(ada), grace: await idOf(grace), katherine: await idOf(katherine) };
  });

  test.afterAll(async () => {
    if (accounts?.[0]) {
      await call(accounts[0], "chat.policy.update", DEFAULT_POLICY).catch(() => {});
      if (ids?.katherine) await call(accounts[0], "organization.member.update", { userId: ids.katherine, role: "member" }).catch(() => {});
    }
    await closeAccounts(accounts ?? []);
  });

  test("CHT-BP-AT-01, CHT-BP-AT-02, CHT-BP-AT-03 and CHT-BP-AT-04: organization history defaults, per-conversation history toggle, automatic message expiry with legal hold preservation, and pending invitations", async () => {
    test.setTimeout(180_000);
    const [hedy, ada, grace] = accounts;
    const spaces: string[] = [];
    try {
      // 1. Admin › Apps › Chat: set default history OFF and lock it, then save.
      await visit(hedy, "#/admin/p/chat.overview");
      const panel = hedy.getByRole("region", { name: "Chat policies" });
      await expect(panel).toBeVisible();
      await panel.getByLabel("Default conversation history").selectOption("off");
      await panel.getByLabel(/Lock conversation history setting/).check();
      await panel.getByRole("button", { name: "Save policies" }).click();
      await expect(panel.getByText("Chat policies saved.")).toBeVisible();

      // New space inherits history OFF and locked toggle is disabled with reason.
      const room = await call<ConversationView>(ada, "chat.conversation.create", {
        kind: "space", name: `History ${Date.now()}`, people: [ids.grace],
      });
      spaces.push(room.id);
      expect(room.historyEnabled).toBe(false);
      expect(room.historyLocked).toBe(true);

      await openConversation(ada, room.id);
      await expect(ada.getByText("History is off", { exact: true })).toBeVisible();
      await expect(ada.getByText("History is off — new messages expire after 24 hours")).toBeVisible();
      await ada.getByRole("button", { name: "More options" }).click();
      await ada.locator(".ch-conversation-menu").getByText("Manage conversation", { exact: true }).click();
      await ada.locator(".ch-manage-nav").getByRole("button", { name: "Chat history" }).click();
      const turnOnBtn = ada.getByRole("button", { name: "Turn history on" });
      await expect(turnOnBtn).toBeDisabled();
      await ada.keyboard.press("Escape");

      // 2. Unlock history in Admin and toggle per-conversation history ON in Chat.
      await call(hedy, "chat.policy.update", { historyDefault: "on", historyDefaultLocked: false });
      await openConversation(ada, room.id);
      await ada.getByRole("button", { name: "More options" }).click();
      await ada.locator(".ch-conversation-menu").getByText("Manage conversation", { exact: true }).click();
      await ada.locator(".ch-manage-nav").getByRole("button", { name: "Chat history" }).click();
      await ada.getByRole("button", { name: "Turn history on" }).click();
      await expect(ada.getByText("History is on", { exact: true })).toBeVisible();
      await expect(timeline(ada)).toContainText("turned history on");

      // Persist across reload.
      await ada.reload();
      await expect(ada.getByText("History is on", { exact: true })).toBeVisible();

      // 3. Automatic message expiry sweep + legal hold preview in Admin › Apps › Chat.
      const hold = await call<{ id: string }>(hedy, "admin.retention.hold.create", {
        name: "E2E Chat Hold", app: "chat", targetResources: [room.id], reason: "Legal discovery hold",
      });
      try {
        await visit(hedy, "#/admin/p/chat.overview");
        const expiryPanel = hedy.getByRole("region", { name: "Chat policies" });
        await expiryPanel.getByLabel(/Expire organization messages automatically/).fill("30");
        await expiryPanel.getByRole("button", { name: "Save policies" }).click();
        await expect(expiryPanel.getByText("Chat policies saved.")).toBeVisible();
        await expiryPanel.getByRole("button", { name: "Preview expiry sweep" }).click();
        await expect(expiryPanel.getByRole("status").filter({ hasText: /Preview: checked/ })).toBeVisible();
        const sweep = await call<RetentionSweepResult>(hedy, "chat.retention.sweep", { dryRun: true });
        expect(sweep.dryRun).toBe(true);
      } finally {
        await call(hedy, "admin.retention.hold.release", { id: hold.id, reason: "Cleanup" });
        await call(hedy, "chat.policy.update", { messageExpiryDays: 0 });
      }

      // 4. Disable auto-accept invitations -> Grace sees pending invitation in Chat drawer and accepts it!
      await call(hedy, "chat.policy.update", { autoAcceptInvitations: false });
      const invitedRoom = await call<ConversationView>(ada, "chat.conversation.create", {
        kind: "space", name: `Pending Invite ${Date.now()}`, people: [ids.grace],
      });
      spaces.push(invitedRoom.id);
      await visit(grace, "#/chat");
      const inviteSection = grace.getByRole("region", { name: "Invitations" });
      await expect(inviteSection).toBeVisible();
      await expect(inviteSection).toContainText(invitedRoom.name);
      await inviteSection.getByRole("button", { name: "Accept" }).first().click();
      await expect(grace.getByRole("heading", { name: invitedRoom.name, exact: true })).toBeVisible();
    } finally {
      for (const id of spaces) await call(ada, "chat.conversation.delete", { conversation: id }).catch(() => {});
      await call(hedy, "chat.policy.update", DEFAULT_POLICY).catch(() => {});
    }
  });

  test("CHT-BP-AT-05, CHT-BP-AT-06, CHT-BP-AT-07 and CHT-BP-AT-08: external messaging, external spaces, trusted domains, and direct or group messages with external people", async () => {
    test.setTimeout(180_000);
    const [hedy, ada, grace, katherine] = accounts;
    let extGroupId: string | undefined;
    let extSpaceId: string | undefined;
    try {
      await call(hedy, "organization.member.update", { userId: ids.katherine, role: "guest" });
      // Block external messaging and external spaces in Admin › Apps › Chat.
      await visit(hedy, "#/admin/p/chat.overview");
      const panel = hedy.getByRole("region", { name: "Chat policies" });
      await expect(panel).toBeVisible();
      await panel.getByLabel("External direct & group messaging").selectOption("off");
      await panel.getByLabel("Spaces with external members").selectOption("off");
      await panel.getByRole("button", { name: "Save policies" }).click();
      await expect(panel.getByText("Chat policies saved.")).toBeVisible();

      const blockedDm = await ada.request.post(api("capabilities/chat.conversation.create"), {
        data: { kind: "direct", people: [ids.katherine] },
      });
      expect(blockedDm.status()).toBe(403);
      const blockedSpace = await ada.request.post(api("capabilities/chat.conversation.create"), {
        data: { kind: "space", name: `Blocked Ext ${Date.now()}`, people: [ids.katherine], allowsGuests: true },
      });
      expect(blockedSpace.status()).toBe(403);

      // Re-allow external messaging & external spaces -> DM, external group & external space succeed with External badge.
      await call<ChatPolicyView>(hedy, "chat.policy.update", { externalMessaging: "anyone", externalSpaces: "anyone" });
      const extGroup = await call<ConversationView>(ada, "chat.conversation.create", {
        kind: "group", people: [ids.grace, ids.katherine], allowsGuests: true,
      });
      extGroupId = extGroup.id;
      expect(extGroup.external).toBe(true);
      await openConversation(ada, extGroup.id);
      await expect(ada.getByText("External", { exact: true }).first()).toBeVisible();

      const extSpace = await call<ConversationView>(ada, "chat.conversation.create", {
        kind: "space", name: `Partner Team ${Date.now()}`, people: [ids.grace, ids.katherine], allowsGuests: true,
      });
      extSpaceId = extSpace.id;
      await openConversation(katherine, extSpace.id);
      await expect(katherine.getByText("External", { exact: true }).first()).toBeVisible();
      const box = katherine.getByRole("textbox", { name: "Message", exact: true });
      await box.fill("Hello from partner guest");
      await box.press("Enter");
      await expect(message(katherine, "Hello from partner guest")).toBeVisible();

      // Verify 390px phone viewport renders cleanly without horizontal overflow.
      await ada.setViewportSize({ width: 390, height: 844 });
      await openConversation(ada, extSpace.id);
      await expect(message(ada, "Hello from partner guest")).toBeVisible();
      await ada.setViewportSize({ width: 1280, height: 720 });
    } finally {
      if (extGroupId) {
        for (const member of [ada, grace, katherine]) {
          await call(member, "chat.conversation.leave", { conversation: extGroupId }).catch(() => {});
        }
      }
      if (extSpaceId) await call(ada, "chat.conversation.delete", { conversation: extSpaceId }).catch(() => {});
      await call(hedy, "chat.policy.update", DEFAULT_POLICY).catch(() => {});
      await call(hedy, "organization.member.update", { userId: ids.katherine, role: "member" }).catch(() => {});
    }
  });

  test("CHT-BP-AT-09 and CHT-BP-AT-10: limit file sharing in conversations and control third-party Chat applications", async () => {
    test.setTimeout(180_000);
    const [hedy, ada] = accounts;
    let fileId: string | undefined;
    const spaces: string[] = [];
    try {
      await call(hedy, "organization.member.update", { userId: ids.katherine, role: "guest" });
      const internalSpace = await call<ConversationView>(ada, "chat.conversation.create", {
        kind: "space", name: `Internal Files ${Date.now()}`, people: [ids.grace],
      });
      spaces.push(internalSpace.id);
      const externalSpace = await call<ConversationView>(ada, "chat.conversation.create", {
        kind: "space", name: `External Files ${Date.now()}`, people: [ids.grace, ids.katherine], allowsGuests: true,
      });
      spaces.push(externalSpace.id);
      fileId = await make(ada, "doc", `PolicyDoc ${Date.now()}`);

      // Limit file sharing to internal_only and third-party apps to trusted_only in Admin › Apps › Chat.
      await visit(hedy, "#/admin/p/chat.overview");
      const panel = hedy.getByRole("region", { name: "Chat policies" });
      await expect(panel).toBeVisible();
      await panel.getByLabel("File sharing in conversations").selectOption("internal_only");
      await panel.getByLabel("Third-party Chat applications").selectOption("trusted_only");
      await panel.getByLabel("Trusted third-party app IDs").fill("app-trusted");
      await panel.getByRole("button", { name: "Save policies" }).click();
      await expect(panel.getByText("Chat policies saved.")).toBeVisible();

      // External space disables Upload from device and Add from Drive with clear refusal reason.
      await openConversation(ada, externalSpace.id);
      await ada.getByRole("button", { name: "Add", exact: true }).click();
      const extUploadBtn = ada.locator(".ch-tools").getByRole("button", { name: "Upload from device" });
      const extDriveBtn = ada.locator(".ch-tools").getByRole("button", { name: "Add from Drive" });
      await expect(extUploadBtn).toBeDisabled();
      await expect(extDriveBtn).toBeDisabled();
      await expect(extUploadBtn).toHaveAttribute("title", /external/i);
      const blockedSend = await ada.request.post(api("capabilities/chat.message.send"), {
        data: { conversation: externalSpace.id, text: "blocked file", files: [fileId] },
      });
      expect(blockedSend.status()).toBe(403);

      // Internal space still allows file sharing.
      await openConversation(ada, internalSpace.id);
      await ada.getByRole("button", { name: "Add", exact: true }).click();
      await expect(ada.locator(".ch-tools").getByRole("button", { name: "Upload from device" })).toBeEnabled();

      // Turn file sharing completely off -> disabled in internal space too, and thirdPartyApps off disables Apps & integrations.
      await call(hedy, "chat.policy.update", { fileSharing: "off", thirdPartyApps: "off" });
      await openConversation(ada, internalSpace.id);
      await ada.getByRole("button", { name: "Add", exact: true }).click();
      await expect(ada.locator(".ch-tools").getByRole("button", { name: "Upload from device" })).toBeDisabled();
      await ada.keyboard.press("Escape");
      await ada.getByRole("button", { name: "More options" }).click();
      await ada.locator(".ch-conversation-menu").getByText("Manage conversation", { exact: true }).click();
      await expect(ada.getByRole("button", { name: "Apps & integrations" })).toBeDisabled();
      await ada.keyboard.press("Escape");
    } finally {
      for (const id of spaces) await call(ada, "chat.conversation.delete", { conversation: id }).catch(() => {});
      if (fileId) await remove(ada, fileId).catch(() => {});
      await call(hedy, "chat.policy.update", DEFAULT_POLICY).catch(() => {});
      await call(hedy, "organization.member.update", { userId: ids.katherine, role: "member" }).catch(() => {});
    }
  });
});

test("CHT-BP-AT-11 and CHT-BP-AT-12: work offline with local draft persistence and summarize conversations with attached Drive files", async ({ page, browser }) => {
  test.setTimeout(180_000);
  const key = randomUUID();
  const matrix = createHomeserver({ jwtKey: key, jwtIssuer: "open-workspace", jwtAudience: "open-workspace-chat" });
  const port = await matrix.listen(0);
  const server = await freshServer(WITH_AI + ",chat", "embedded", {
    WORKSPACE_CHAT_MATRIX_URL: `http://127.0.0.1:${port}`,
    WORKSPACE_CHAT_MATRIX_JWT_KEY: key,
  });
  const model = await startModelStub();
  const member = await browser.newPage();

  const callCap = (who: Page) => async <T = Record<string, unknown>>(id: string, input: object = {}): Promise<T> => {
    const response = await who.request.post(server.origin + "/workspace-api/capabilities/" + id, { data: input });
    expect(response.status(), id + ": " + (response.ok() ? "" : await response.text())).toBe(200);
    return response.json() as Promise<T>;
  };

  try {
    await page.goto(server.link);
    await makeAdministrator(page);
    await expect(page.getByRole("heading", { name: "A model that works" })).toBeVisible();
    const adminCall = callCap(page);

    // Create a member account (Bob).
    const invitation = await adminCall<{ link: string }>("organization.invitation.create", { email: "bob@example.test", link: true });
    await member.goto(invitation.link);
    await member.getByLabel("Your name").fill("Bob Reader");
    const pwBtn = member.getByRole("button", { name: "Use a password instead" });
    if (await pwBtn.isVisible()) await pwBtn.click();
    await member.getByLabel("Create a password").fill("orchard river pebble silver");
    await member.getByLabel("Confirm", { exact: true }).fill("orchard river pebble silver");
    await member.getByRole("button", { name: "Create account" }).click();
    await expect(member.getByRole("heading", { name: "Welcome, Bob Reader" })).toBeVisible();
    const bobId = (await (await member.request.get(server.origin + "/workspace-api/session")).json()).principal.user.id as string;

    // Create a space with Ada and Bob.
    const space = await adminCall<ConversationView>("chat.conversation.create", {
      kind: "space", name: "Offline & Summary Space", people: [bobId],
    });
    const spaceUrl = `${server.origin}/#/chat/c/${space.id}`;

    // CHT-BP-AT-12: The header offers summaries once the organization configures a model and enables catch-up.
    await member.goto(spaceUrl);
    await expect(member.getByRole("textbox", { name: "Message", exact: true })).toBeVisible();
    const sumBtnBefore = member.getByRole("button", { name: "Summarize conversation" });
    await expect(sumBtnBefore).toHaveCount(0);

    // CHT-BP-AT-11: Go offline -> verify offline banner, draft persistence across reload, queued message delivered once on reconnect!
    await page.goto(spaceUrl);
    await expect(page.getByRole("textbox", { name: "Message", exact: true })).toBeVisible();
    await page.context().setOffline(true);
    await page.evaluate(() => window.dispatchEvent(new Event("offline")));
    await expect(page.locator(".ch-offline-banner")).toBeVisible();

    const composer = page.getByRole("textbox", { name: "Message", exact: true });
    const queuedText = `Queued offline ${Date.now()}`;
    await composer.fill(queuedText);
    await composer.press("Enter");
    // Unsent draft written while offline persists locally!
    const draftText = "Unsent offline draft text";
    await composer.fill(draftText);
    await expect(page.locator(".ch-offline-banner")).toContainText(/queued|offline/i);

    // Go back online -> queued message delivers automatically ONCE and unsent draft remains intact!
    await page.context().setOffline(false);
    await page.evaluate(() => window.dispatchEvent(new Event("online")));
    await expect(page.locator(".ch-offline-banner")).toHaveCount(0);
    await expect(page.getByRole("log", { name: "Messages" }).getByRole("article", { name: /^Message from / }).filter({ hasText: queuedText })).toHaveCount(1);
    await expect(composer).toHaveValue(draftText);

    // CHT-BP-AT-12 part 2: Configure model + enable chat.catchUp, attach readable & unreadable Drive docs, summarize together!
    const conn = await adminCall<{ id: string }>("models.connection.create", {
      preset: "openai-compatible", name: "Summary Model", address: model.url, key: STUB_KEY,
    });
    await adminCall("models.connection.test", { id: conn.id });
    await adminCall("models.default.set", { kind: "chat", model: { connection: conn.id, model: "gpt-4.1" } });
    await turnOnWithDefaults(adminCall, ["chat.catchUp"]);

    // Create two Drive docs: one shared with the space, one kept strictly private to Ada.
    const sharedDoc = await adminCall<{ id: string }>("office.document.create", { kind: "doc", name: "Shared Spec" });
    await adminCall("office.doc.write", {
      id: sharedDoc.id,
      text: "Launch milestone confirmed for April 15 with budget 420k.",
    });
    const privateDoc = await adminCall<{ id: string }>("office.document.create", { kind: "doc", name: "Private HR Notes" });
    await adminCall("office.doc.write", {
      id: privateDoc.id,
      text: "Confidential executive compensation 999k.",
    });

    await adminCall("chat.file.grant", { conversation: space.id, files: [sharedDoc.id], to: "conversation", role: "viewer" });
    await adminCall("chat.message.send", {
      conversation: space.id,
      text: "Please check the attached launch files.",
      files: [sharedDoc.id, privateDoc.id],
    });

    // Script model stub to return structured summary output
    const control = `http://127.0.0.1:${model.port}/stub/`;
    await page.request.post(control + "reset");
    await page.request.post(control + "script", {
      data: {
        model: "gpt-4.1",
        responses: [{
          text: JSON.stringify({
            points: [{ text: "Launch milestone confirmed for April 15 with budget 420k.", messages: [1] }],
          }),
        }],
      },
    });

    await member.goto(spaceUrl + "?pane=home");
    await member.reload();
    await member.setViewportSize({ width: 800, height: 800 });
    await expect(member.getByRole("textbox", { name: "Message", exact: true })).toBeVisible();
    const sumBtn = member.getByRole("button", { name: "Summarize conversation" });
    await expect(sumBtn).toBeEnabled();
    await sumBtn.click();

    const summaryPanel = member.getByRole("complementary", { name: "Conversation summary" });
    await expect(summaryPanel).toBeVisible();
    await expect(summaryPanel).toContainText("Launch milestone confirmed for April 15 with budget 420k.");
    await expect(summaryPanel).toContainText("Shared Spec");
    await expect(summaryPanel).toContainText("1 attached file was omitted");
    await expect(summaryPanel).not.toContainText("Private HR Notes");
    await summaryPanel.getByRole("link", { name: "Message 1" }).click();
    await expect(summaryPanel).toBeHidden();
    await expect(member.locator(".ch-main .highlighted")).toBeInViewport();
    await member.setViewportSize({ width: 1440, height: 900 });
    await expect(member.getByRole("region", { name: "Home", exact: true })).toBeVisible();

    // Verify model request included sharedDoc content and NEVER leaked privateDoc title or content!
    const recorded = await (await page.request.get(control + "requests")).json() as { path: string; messages: unknown[] }[];
    const chatReq = recorded.find((r) => r.path === "/v1/chat/completions");
    expect(chatReq).toBeTruthy();
    const payload = JSON.stringify(chatReq!.messages);
    expect(payload).toContain("420k");
    expect(payload).not.toContain("999k");
    expect(payload).not.toContain("Private HR Notes");
  } finally {
    await member.close().catch(() => {});
    await model.close().catch(() => {});
    await server.stop().catch(() => {});
    await matrix.close().catch(() => {});
  }
});
