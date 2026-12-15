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

  const dmHref = `#/chat/c/${dm.id}`;
  const spaceHref = `#/chat/c/${space.id}`;

  // Move both the Space AND the DM with Grace into `secOne` (mixed placement).
  const spaceRow = nav.locator(".ch-nav-row").filter({ has: ada.locator(`a[href="${spaceHref}"]`) }).first();
  await spaceRow.hover();
  await spaceRow.getByRole("button", { name: `Move ${spaceName}` }).click();
  await ada.locator(".popover-items").getByRole("button", { name: secOne, exact: true }).click();
  await expect(projectSection.locator(`a[href="${spaceHref}"]`)).toBeVisible();
  await expect(nav.getByRole("region", { name: "Spaces" }).locator(`a[href="${spaceHref}"]`)).toHaveCount(0);

  const dmRow = nav.locator(".ch-nav-row").filter({ has: ada.locator(`a[href="${dmHref}"]`) }).first();
  await dmRow.hover();
  await dmRow.getByRole("button", { name: "Move Grace Hopper" }).click();
  await ada.locator(".popover-items").getByRole("button", { name: secOne, exact: true }).click();
  await expect(projectSection.locator(`a[href="${dmHref}"]`)).toBeVisible();
  await expect(nav.getByRole("region", { name: "Direct messages" }).locator(`a[href="${dmHref}"]`)).toHaveCount(0);

  // Grace sends a message in the space, Ada collapses `secOne`, and sees the unread count on the collapsed section header.
  await call(grace, "chat.message.send", { conversation: space.id, text: `Status update ${tag}` });
  await expect(projectSection.locator(`a[href="${spaceHref}"] .ch-badge`)).toBeVisible({ timeout: 10_000 });
  await projectSection.locator(".ch-section-toggle").click();
  await expect(projectSection.locator(`a[href="${spaceHref}"]`)).toHaveCount(0);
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
  await expect(secOneReloaded.locator(`a[href="${spaceHref}"]`)).toBeVisible();
  const draggableSpaceRow = secOneReloaded.locator(".ch-nav-row").filter({ has: ada.locator(`a[href="${spaceHref}"]`) }).first();
  const vipAfterReload = nav.getByRole("region", { name: secTwoRenamed });
  await draggableSpaceRow.dragTo(vipAfterReload);
  await expect(vipAfterReload.locator(`a[href="${spaceHref}"]`)).toBeVisible();
  await expect(secOneReloaded.locator(`a[href="${spaceHref}"]`)).toHaveCount(0);

  // Grace does not see Ada's personal sections.
  await visit(grace, "#/chat");
  await expect(chatNav(grace).getByRole("region", { name: secOne })).toHaveCount(0);
  await expect(chatNav(grace).getByRole("region", { name: secTwoRenamed })).toHaveCount(0);

  // Deleting `secOne` and `secTwoRenamed` returns both Grace's DM and the Space to their default sections without deleting them.
  await secOneReloaded.locator(".ch-section-head").hover();
  await secOneReloaded.getByRole("button", { name: `Section options for ${secOne}` }).click();
  await ada.getByRole("button", { name: "Delete section" }).click();
  await expect(nav.getByRole("region", { name: secOne })).toHaveCount(0);
  await expect(nav.getByRole("region", { name: "Direct messages" }).locator(`a[href="${dmHref}"]`)).toBeVisible();

  await vipAfterReload.locator(".ch-section-head").hover();
  await vipAfterReload.getByRole("button", { name: `Section options for ${secTwoRenamed}` }).click();
  await ada.getByRole("button", { name: "Delete section" }).click();
  await expect(nav.getByRole("region", { name: secTwoRenamed })).toHaveCount(0);
  await expect(nav.getByRole("region", { name: "Spaces" }).locator(`a[href="${spaceHref}"]`)).toBeVisible();

  // Verify DM id is still valid.
  expect(dm.id).toBeTruthy();
});

test("a compact drawer keeps shortcuts, hidden unread counts and the open conversation reachable", async ({}, info) => {
  test.setTimeout(90_000);
  const [hedy, ada] = accounts;
  const groups: string[] = [];
  const get = api("capabilities/chat.conversation.get");
  let gate = Promise.withResolvers<void>();
  try {
    for (let i = 0; i < 8; i++) {
      const group = await call<Conversation>(ada, "chat.conversation.create", { kind: "group", people: [ids.grace, ids.hedy] });
      groups.push(group.id);
      await call(ada, "chat.message.send", { conversation: group.id, text: "Update " + i });
    }
    await hedy.setViewportSize({ width: 1280, height: 600 });
    for (const pack of ["google", "slack"]) {
      await visit(hedy, "?pack=" + pack + "#/chat");
      const direct = chatNav(hedy).locator('[data-section="direct"]');
      const rows = direct.locator(".ch-nav-item");
      const oldest = '.ch-row[href="#/chat/c/' + groups[0] + '"]';
      await expect(hedy.locator(oldest)).toBeVisible();
      await expect(rows).toHaveCount(5);
      const more = direct.getByRole("button", { name: /Show more/ });
      await expect(more.locator(".ch-badge").last()).toBeVisible();
      await more.click();
      await expect(direct.locator('[href="#/chat/c/' + groups[0] + '"]')).toBeVisible();
      for (const shortcut of ["Home", "Mentions", "Starred"]) {
        await expect(chatNav(hedy).getByRole("link", { name: shortcut, exact: true })).toHaveCSS("height", "40px");
      }
      await direct.getByRole("button", { name: "Show less" }).click();
      await expect(chatNav(hedy).getByRole("link", { name: "Home", exact: true })).toBeInViewport({ ratio: 1 });
      await expect(rows).toHaveCount(5);
      gate = Promise.withResolvers<void>();
      await hedy.route(get, async route => { await gate.promise; await route.continue(); });
      await hedy.locator(oldest).click();
      const timeline = hedy.getByRole("log", { name: "Messages" });
      const loading = timeline.getByRole("status").filter({ hasText: "Loading" });
      await expect(hedy.locator(".ch-conversation-head")).toBeVisible();
      await expect(loading).toBeVisible();
      await info.attach(pack + " conversation loading", { body: await hedy.screenshot(), contentType: "image/png" });
      const panel = await timeline.boundingBox();
      const spinner = await loading.locator("svg").boundingBox();
      expect(Math.abs(spinner!.x + spinner!.width / 2 - panel!.x - panel!.width / 2)).toBeLessThan(2);
      expect(Math.abs(spinner!.y + spinner!.height / 2 - panel!.y - panel!.height / 2)).toBeLessThan(24);
      await expect(direct.locator('[aria-current="page"]')).toHaveAttribute("href", "#/chat/c/" + groups[0]);
      gate.resolve();
      await expect(timeline.getByText("Update 0", { exact: true })).toBeVisible();
      await hedy.unroute(get);
      if (pack === "slack") {
        await call(hedy, "chat.message.send", { conversation: groups[0], text: "Acknowledged" });
        const bubble = hedy.locator(".ch-message.own .ch-receipt-line .ch-bubble").filter({ hasText: "Acknowledged" });
        await expect(bubble).toBeVisible();
        expect((await bubble.boundingBox())!.x).toBeLessThan(panel!.x + panel!.width / 2);
        await bubble.hover();
        await expect(hedy.locator(".ch-message.own .ch-actions")).toBeVisible();
      }
    }
  } finally {
    gate.resolve();
    await hedy.unroute(get);
    await hedy.goto("about:blank");
    for (const conversation of groups) {
      for (const page of accounts) await call(page, "chat.conversation.leave", { conversation });
    }
  }
});
