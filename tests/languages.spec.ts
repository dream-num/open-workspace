import { expect, test, type Page } from "@playwright/test";
import { writeFile } from "node:fs/promises";
import { startEmpty } from "./support/workspace";
import { resetOrganizationLanguage, resetPreferences, setLanguage } from "./support/localization";

/*
 * The interface languages (docs/design/globalization.md, section 5). English and Simplified Chinese are complete:
 * a page in Chinese has a text of its own for every message it can show, in Drive, on each app's home page and in
 * every editor's menus and toolbar, whether a menu has been opened or not. The other languages are in place and
 * show English until their texts are finalized.
 */
test.beforeEach(startEmpty);
test.beforeEach(resetOrganizationLanguage);
test.beforeEach(resetPreferences);
test.afterEach(resetPreferences);

type Missing = { id: string; english: string }[];
const missing = (page: Page) => page.evaluate(() =>
  (globalThis as unknown as { openWorkspaceMessages: { missing: (locale: string) => Missing } }).openWorkspaceMessages.missing("zh-CN"));

// Each kind of file and how many of its home page's template cards to open: the blank one, and one from a template.
const kinds: [string, number][] = [["doc", 2], ["smartdoc", 2], ["sheet", 2], ["slide", 2], ["base", 1], ["board", 1], ["pdf", 1]];

test("shows Drive, the app homes and every editor in Chinese with no text missing", async ({ page, request }) => {
  test.setTimeout(240_000);
  await setLanguage(request, "zh-CN");
  await page.goto("/");
  await expect(page.locator("html")).toHaveAttribute("lang", "zh-CN");
  await expect(page.getByRole("heading", { name: "欢迎使用云端硬盘" })).toBeVisible();
  // What the page has asked for is kept per page load, so what is missing is gathered after each step.
  const found = new Map((await missing(page)).map((entry) => [entry.id, entry]));
  await page.goto("/#/shared-drives");
  await expect(page.getByRole("heading", { name: "共享云端硬盘", exact: true })).toBeVisible();
  await expect(page.getByRole("link", { name: "与我共享", exact: true })).toBeVisible();
  for (const entry of await missing(page)) found.set(entry.id, entry);
  await page.goto("/#/admin/p/drive.team-drives");
  await expect(page.getByRole("heading", { name: "管理共享云端硬盘", exact: true })).toBeVisible();
  for (const entry of await missing(page)) found.set(entry.id, entry);
  // Admin, with every module's settings and the server's own.
  for (const address of ["/#/admin", "/#/admin/files", "/#/admin/exchange", "/#/admin/workspace", "/#/admin/p/console.apps", "/#/admin/p/organization.users",
    "/#/admin/p/organization.groups", "/#/admin/p/organization.units", "/#/admin/p/organization.account", "/#/admin/p/console.roles", "/#/admin/p/organization.domains", "/#/admin/p/organization.organizations",
    "/#/admin/p/console.audit", "/#/admin/p/console.tasks"]) {
    await page.goto(address);
    await expect(page.locator(".ad-main h1")).toBeVisible();
    await expect(page.locator(".ad-main [role=status]")).toHaveCount(0);
    if (address === "/#/admin/p/console.apps") {
      const running = page.locator(".ad-table tbody tr").filter({ has: page.locator(".ad-status.running") });
      const names = await running.locator("td:first-child").allTextContents();
      expect(names).toContain("云端硬盘");
      expect(names).toEqual([...names].sort((left, right) => left.localeCompare(right, "zh-CN")));
    }
    for (const entry of await missing(page)) found.set(entry.id, entry);
  }
  await page.goto("/#/meet");
  await expect(page.locator(".mh-code input")).toHaveAttribute("placeholder", "输入会议代码或链接");
  for (const entry of await missing(page)) found.set(entry.id, entry);
  await page.goto("/#/contacts");
  await expect(page.getByRole("heading", { name: "我的联系人" })).toBeVisible();
  await page.getByRole("button", { name: "创建联系人" }).first().click();
  await expect(page.getByRole("dialog")).toContainText("姓名读音");
  for (const entry of await missing(page)) found.set(entry.id, entry);
  await page.goto("/#/sites");
  await expect(page.locator(".ph-template").first()).toBeVisible();
  for (const entry of await missing(page)) found.set(entry.id, entry);
  // Mail is built (E2): this server has no mail server, and Web Mail says so.
  await page.goto("/#/mail");
  await expect(page.locator(".ml-empty h1")).toHaveText("邮件尚未设置");
  for (const entry of await missing(page)) found.set(entry.id, entry);
  // Calendar is built (L1): its week, and the dialog that makes an event.
  await page.goto("/#/calendar/week/2026-11-20");
  await expect(page.locator(".cal-today")).toHaveText("今天");
  for (const entry of await missing(page)) found.set(entry.id, entry);
  // Create offers an event or a task (L2); the event's dialog is the one read here.
  await page.locator(".cal-create").click();
  await page.getByRole("menuitem").first().click();
  await expect(page.locator(".cal-event-dialog")).toBeVisible();
  for (const entry of await missing(page)) found.set(entry.id, entry);
  await page.keyboard.press("Escape");
  // Chat works out of the box using the built-in workspace database: its home and navigation render in Chinese.
  await page.goto("/#/chat");
  await expect(page.locator(".ch-drawer")).toBeVisible();
  for (const entry of await missing(page)) found.set(entry.id, entry);
  for (const [kind, cards] of kinds) {
    for (let card = 0; card < cards; card++) {
      await page.goto(`/#/${kind}`);
      await expect(page.locator(".ph-template").first()).toBeVisible();
      for (const entry of await missing(page)) found.set(entry.id, entry);
      await page.locator(".ph-template").nth(card).click();
      await expect(page.getByRole("status", { name: "已保存到云端硬盘", exact: true })).toContainText("已保存到云端硬盘", { timeout: 60_000 });
      // The editor declares its menus' and toolbar's texts once they are built.
      await expect(page.getByRole("menubar")).toBeVisible();
      for (const entry of await missing(page)) found.set(entry.id, entry);
    }
  }
  // OPEN_WORKSPACE_MESSAGES names a file to write what is missing to, for the catalogs' upkeep.
  if (process.env.OPEN_WORKSPACE_MESSAGES) await writeFile(process.env.OPEN_WORKSPACE_MESSAGES, JSON.stringify([...found.values()], null, 1));
  expect([...found.values()]).toEqual([]);
});

test("switches between English and Chinese without reloading", async ({ page }) => {
  await page.goto("/#/doc");
  await expect(page.locator("html")).toHaveAttribute("lang", "en-US");
  await page.locator(".ph-template").first().click();
  await expect(page.getByRole("menubar").getByRole("menuitem", { name: "File", exact: true })).toBeVisible({ timeout: 60_000 });
  await page.getByRole("menubar").getByRole("menuitem", { name: "File", exact: true }).click();
  await page.getByRole("menu").locator(".ow-menu-label").getByText("Language", { exact: true }).click();
  await page.getByRole("menu").locator(".ow-menu-label").getByText("简体中文", { exact: true }).click();
  await expect(page.locator("html")).toHaveAttribute("lang", "zh-CN");
  await expect(page.getByRole("menubar").getByRole("menuitem", { name: "文件", exact: true })).toBeVisible({ timeout: 60_000 });
  await expect(page.getByRole("combobox", { name: "字体", exact: true })).toContainText("Arial");
});

test("Chinese Sites offers the shared collection, localized blank drafts and localized flow cards", async ({ page, request }) => {
  await setLanguage(request, "zh-CN");
  await page.goto("/#/sites");
  const cards = page.locator(".ph-template");
  await expect(cards).toHaveCount(21);
  await expect(cards.filter({ hasText: "Architecture studio" })).toHaveCount(1);
  await expect(cards.filter({ hasText: "活动" })).toHaveCount(0);
  await cards.first().click();
  await expect(page.frameLocator("iframe.ss-frame").getByRole("heading", { name: "您的网页标题" })).toBeVisible();
  await page.goto("/#/flows");
  for (const name of ["将已发布的数据库节点同步到电子表格", "将已发布的 API 节点同步到智能表格"]) {
    const card = page.locator(".fl-template").filter({ hasText: name });
    await expect(card).toBeVisible();
    await expect(card.locator("details li")).toHaveText([/定时启动/, /表结构变化/]);
  }
  expect((await missing(page)).filter(entry => entry.id.startsWith("flows.template."))).toEqual([]);
});
