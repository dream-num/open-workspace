import { expect, test, type Page } from "@playwright/test";
import { api, call, closeAccounts, prepareAccounts, visit } from "./support/accounts";

/*
 * BP0 Business Plus parity qualification: searchable/discoverable Chat spaces in real Chrome
 * (`chat.conversation.browse`, `chat.conversation.join`, `chat.join.request`, CHAT-006, CHAT-064).
 */

const idOf = async (page: Page): Promise<string> => (await (await page.request.get(api("session"))).json()).principal.user.id;

let accounts: Page[];
let ids: Record<"hedy" | "ada" | "grace" | "katherine", string>;

test.beforeAll(async ({ browser }) => {
  accounts = await prepareAccounts(browser, "Ada Lovelace", "Grace Hopper", "Katherine Johnson");
  const [hedy, ada, grace, katherine] = accounts;
  ids = { hedy: await idOf(hedy), ada: await idOf(ada), grace: await idOf(grace), katherine: await idOf(katherine) };
});

test.afterAll(async () => {
  if (accounts?.[0] && ids?.katherine) {
    await call(accounts[0], "organization.member.update", { userId: ids.katherine, role: "member" }).catch(() => {});
  }
  await closeAccounts(accounts ?? []);
});

test("members browse and join discoverable spaces, request access to approval-gated spaces, and guests are refused", async () => {
  const [hedy, ada, grace, katherine] = accounts;
  const stamp = Date.now().toString(36);
  const openName = `Open Engineering ${stamp}`;
  const privateName = `Secret Board ${stamp}`;
  const gatedName = `Security Guild ${stamp}`;

  // Make Katherine a guest for this scenario.
  await call(hedy, "organization.member.update", { userId: ids.katherine, role: "guest" });

  // 1. Ada creates an open discoverable space in the UI, verifying guest-space discoverability is disabled (CHAT-006).
  await visit(ada, "#/chat");
  await ada.getByRole("button", { name: "New chat" }).click();
  await ada.getByRole("button", { name: "Create a space" }).click();
  const dialog = ada.getByRole("dialog", { name: "Create a space" });
  const discoverableBox = dialog.getByLabel(/Anyone in your organization can find and join/);
  const guestsBox = dialog.getByLabel(/Allow people outside your organization/);
  await guestsBox.check();
  await expect(discoverableBox).toBeDisabled();
  await guestsBox.uncheck();
  await expect(discoverableBox).toBeEnabled();
  await dialog.getByLabel("Space name").fill(openName);
  await discoverableBox.check();
  await dialog.getByRole("button", { name: "Create" }).click();
  await expect(ada.getByRole("heading", { name: openName })).toBeVisible();

  // Create a private space (not discoverable) and an approval-gated discoverable space.
  await call(ada, "chat.conversation.create", { kind: "space", name: privateName, people: [], discoverable: false });
  const gated = await call<{ id: string }>(ada, "chat.conversation.create", {
    kind: "space", name: gatedName, description: "Requires manager approval", people: [], discoverable: true,
  });
  await call(ada, "chat.conversation.update", { conversation: gated.id, settings: { joinApproval: true } });

  // 2. Grace opens "Browse spaces" from Chat navigation: sees open & gated spaces, never the private space.
  await visit(grace, "#/chat");
  await grace.getByRole("button", { name: "New chat" }).click();
  await grace.getByRole("link", { name: "Browse spaces" }).click();
  const browse = grace.getByRole("region", { name: "Browse spaces" });
  await expect(browse).toBeVisible();
  const openRow = browse.getByRole("listitem").filter({ hasText: openName });
  const gatedRow = browse.getByRole("listitem").filter({ hasText: gatedName });
  await expect(openRow).toBeVisible();
  await expect(gatedRow).toBeVisible();
  await expect(browse.getByRole("listitem").filter({ hasText: privateName })).toHaveCount(0);

  // 3. Grace requests to join the approval-gated space and sees the Request sent status chip.
  await gatedRow.getByRole("button", { name: "Request to join" }).click();
  await expect(gatedRow.getByRole("status")).toContainText("Request sent");

  // 4. Grace joins the open discoverable space directly and lands in the space timeline.
  await openRow.getByRole("button", { name: "Join", exact: true }).click();
  await expect(grace.getByRole("heading", { name: openName })).toBeVisible();
  await expect(grace.getByRole("textbox", { name: "Message", exact: true })).toBeVisible();

  // Returning to Browse spaces now offers "Open" for the space Grace joined.
  await grace.getByRole("button", { name: "New chat" }).click();
  await grace.getByRole("link", { name: "Browse spaces" }).click();
  await expect(browse.getByRole("listitem").filter({ hasText: openName }).getByRole("link", { name: "Open" })).toBeVisible();

  // 5. Guest Katherine cannot browse spaces (CHAT-064).
  await visit(katherine, "#/chat/browse");
  await expect(katherine.getByRole("region", { name: "Browse spaces" }).getByRole("alert")).toContainText(/Guests can't browse spaces/);
});
