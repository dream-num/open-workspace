import { expect, test, type Page } from "@playwright/test";
import { api, call, closeAccounts, prepareAccounts, visit } from "./support/accounts";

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

  // Move both the Space AND the DM with Grace into `secOne` (mixed placement).
  const spaceRow = nav.locator(".ch-nav-row").filter({ hasText: spaceName }).first();
  await spaceRow.hover();
  await spaceRow.getByRole("button", { name: `Move ${spaceName}` }).click();
  await ada.locator(".popover-items").getByRole("button", { name: secOne, exact: true }).click();
  await expect(projectSection.getByRole("link", { name: new RegExp(spaceName) })).toBeVisible();
  await expect(nav.getByRole("region", { name: "Spaces" }).getByRole("link", { name: new RegExp(spaceName) })).toHaveCount(0);

  const dmRow = nav.locator(".ch-nav-row").filter({ hasText: "Grace Hopper" }).first();
  await dmRow.hover();
  await dmRow.getByRole("button", { name: "Move Grace Hopper" }).click();
  await ada.locator(".popover-items").getByRole("button", { name: secOne, exact: true }).click();
  await expect(projectSection.getByRole("link", { name: /Grace Hopper/ })).toBeVisible();
  await expect(nav.getByRole("region", { name: "Direct messages" }).getByRole("link", { name: /Grace Hopper/ })).toHaveCount(0);

  // Grace sends a message in the space, Ada collapses `secOne`, and sees the unread count on the collapsed section header.
  await call(grace, "chat.message.send", { conversation: space.id, text: `Status update ${tag}` });
  await expect(projectSection.getByRole("link", { name: new RegExp(spaceName) }).locator(".ch-badge")).toBeVisible({ timeout: 10_000 });
  await projectSection.locator(".ch-section-toggle").click();
  await expect(projectSection.getByRole("link", { name: new RegExp(spaceName) })).toHaveCount(0);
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
  await expect(secOneReloaded.getByRole("link", { name: new RegExp(spaceName) })).toBeVisible();
  const draggableSpaceRow = secOneReloaded.locator(".ch-nav-row").filter({ hasText: spaceName }).first();
  const vipAfterReload = nav.getByRole("region", { name: secTwoRenamed });
  await draggableSpaceRow.dragTo(vipAfterReload);
  await expect(vipAfterReload.getByRole("link", { name: new RegExp(spaceName) })).toBeVisible();
  await expect(secOneReloaded.getByRole("link", { name: new RegExp(spaceName) })).toHaveCount(0);

  // Grace does not see Ada's personal sections.
  await visit(grace, "#/chat");
  await expect(chatNav(grace).getByRole("region", { name: secOne })).toHaveCount(0);
  await expect(chatNav(grace).getByRole("region", { name: secTwoRenamed })).toHaveCount(0);

  // Deleting `secOne` and `secTwoRenamed` returns both Grace's DM and the Space to their default sections without deleting them.
  await secOneReloaded.locator(".ch-section-head").hover();
  await secOneReloaded.getByRole("button", { name: `Section options for ${secOne}` }).click();
  await ada.getByRole("button", { name: "Delete section" }).click();
  await expect(nav.getByRole("region", { name: secOne })).toHaveCount(0);
  await expect(nav.getByRole("region", { name: "Direct messages" }).getByRole("link", { name: /Grace Hopper/ })).toBeVisible();

  await vipAfterReload.locator(".ch-section-head").hover();
  await vipAfterReload.getByRole("button", { name: `Section options for ${secTwoRenamed}` }).click();
  await ada.getByRole("button", { name: "Delete section" }).click();
  await expect(nav.getByRole("region", { name: secTwoRenamed })).toHaveCount(0);
  await expect(nav.getByRole("region", { name: "Spaces" }).getByRole("link", { name: new RegExp(spaceName) })).toBeVisible();

  // Verify DM id is still valid.
  expect(dm.id).toBeTruthy();
});
