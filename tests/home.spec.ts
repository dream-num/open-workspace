import { expect, test } from "@playwright/test";
import { resetPreferences, setLanguage } from "./support/localization";
import { navigation, side, cell, row, actions, menu, startEmpty } from "./support/workspace";

// The home page of a product: templates, recent files and search.
test.beforeEach(startEmpty);

test("starts, finds and manages files from a product home page", async ({ page }) => {
  await page.goto("/#/sheet");
  await expect(page.getByRole("heading", { name: "Start a new spreadsheet" })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Recent spreadsheets" })).toBeVisible();
  const titles = page.locator(".ph-card-title");
  await expect(titles).toHaveText(["Budget tracker", "Roadmap", "Inventory"]);

  // Search narrows the files and puts the templates away; sorting by title reorders them.
  await page.getByRole("searchbox", { name: "Search" }).fill("road");
  await expect(titles).toHaveText(["Roadmap"]);
  await expect(page.getByRole("heading", { name: "Start a new spreadsheet" })).toHaveCount(0);
  await page.getByRole("button", { name: "Clear search" }).click();
  await page.getByLabel("Sort options").click();
  await page.getByRole("menuitemradio", { name: "Title" }).click();
  await expect(titles).toHaveText(["Budget tracker", "Inventory", "Roadmap"]);

  // A local workspace has one owner, so nothing is owned by someone else.
  await page.getByRole("button", { name: "Owned by anyone", exact: true }).click();
  await page.getByRole("menuitemradio", { name: "Not owned by me" }).click();
  await expect(page.getByText("No spreadsheets yet")).toBeVisible();
  await page.getByRole("button", { name: "Not owned by me", exact: true }).click();
  await page.getByRole("menuitemradio", { name: "Owned by anyone" }).click();

  await actions(page, "Roadmap").click();
  await page.getByRole("button", { name: "Rename", exact: true }).click();
  await page.getByLabel("Name", { exact: true }).fill("Roadmap 2027");
  await page.getByRole("button", { name: "OK", exact: true }).click();
  await actions(page, "Inventory").click();
  await page.getByRole("button", { name: "Remove", exact: true }).click();
  await expect(titles).toHaveText(["Budget tracker", "Roadmap 2027"]);

  // The list layout groups files by day; the layout choice is kept.
  await page.getByRole("button", { name: "List view" }).click();
  await expect(page.locator(".ph-list-row")).toHaveCount(2);
  await page.reload();
  await expect(page.locator(".ph-list-row")).toHaveCount(2);
  await page.getByRole("button", { name: "Grid view" }).click();

  // Hiding the templates leaves a button for a blank file; Settings brings them back.
  await page.getByLabel("More options").click();
  await page.getByRole("button", { name: "Hide all templates" }).click();
  await expect(page.getByRole("button", { name: "Create new spreadsheet" })).toBeVisible();
  await page.getByRole("button", { name: "Main menu" }).click();
  await page.getByRole("button", { name: "Settings" }).click();
  await page.getByLabel("Display recent templates on home screens").check();
  await page.getByRole("button", { name: "OK", exact: true }).click();
  await expect(page.getByRole("button", { name: /Blank spreadsheet/ })).toBeVisible();

  // The file picker walks the folders; the drawer leads to the other products and to Drive.
  await page.getByRole("button", { name: "Open file picker" }).click();
  const picker = page.getByRole("dialog", { name: "Open a file" });
  await picker.getByRole("tab", { name: "My files" }).click();
  await picker.getByRole("button", { name: "Open Studio projects" }).click();
  await expect(picker.getByRole("option", { name: /Roadmap 2027/ })).toBeVisible();
  await picker.getByRole("button", { name: "Cancel" }).click();
  await page.getByRole("button", { name: "Main menu" }).click();
  await navigation(page, "Slides").click();
  await expect(page.getByRole("heading", { name: "Recent presentations" })).toBeVisible();
  await page.getByRole("button", { name: "Main menu" }).click();
  await navigation(page, "Drive").click();
  await expect(page.getByRole("heading", { name: "Welcome to Drive" })).toBeVisible();
  await side(page, "Trash").click();
  await expect(cell(page, "Inventory")).toBeVisible();
});

test("the drawer of a product home keeps its groups as the interface pack arranges them", async ({ page }) => {
  await page.goto("/#/doc");
  await page.getByRole("button", { name: "Main menu" }).click();
  const drawer = page.getByRole("navigation", { name: "Main menu" });
  await expect(drawer.getByRole("button", { name: "Settings" })).toBeVisible();
  // Google's drawer (interfaces/google/arrange/navigation.ts): the product's head, the apps that make files, the
  // page's own actions, then Drive, each group divided, and the note on where files are kept.
  const shape = await drawer.evaluate((nav) => [...nav.children].map((child) => child.tagName === "HR" ? "|" : child.tagName.toLowerCase())
    .filter((tag, index, all) => tag === "|" || tag !== all[index - 1]));
  expect(shape).toEqual(["a", "|", "a", "|", "button", "|", "a", "|", "p"]);
  await expect(drawer.getByRole("link", { name: "Docs home" })).toHaveText("Docs");
  await expect(drawer.getByRole("link").last()).toHaveAccessibleName("Drive");
  await expect(drawer.getByRole("button")).toHaveText(["Settings", "Help & Feedback"]);
});

test("the launcher opens the personal address book and its product bar opens other apps", async ({ page }) => {
  await page.goto("/");
  if ((process.env.WORKSPACE_E2E_PACK ?? "google") === "slack") {
    // Slack pins top hubs directly on the 70px left rail and reserves the More menu for overflow workspace tools.
    const rail = page.getByTestId("slack-rail");
    await rail.getByRole("link", { name: "Contacts", exact: true }).click();
    await expect(page.getByRole("heading", { name: "My contacts" })).toBeVisible();
    await page.getByLabel("Apps").click();
    await page.locator(".apps-card").getByRole("link", { name: "Groups", exact: true }).click();
    await expect(page.getByRole("heading", { name: "Groups" })).toBeVisible();
    await rail.getByRole("link", { name: "Drive", exact: true }).click();
    await expect(page.getByRole("heading", { name: "Welcome to Drive" })).toBeVisible();
    return;
  }
  await page.getByLabel("Apps").click();
  const contacts = page.locator(".apps-card").getByRole("link", { name: "Contacts", exact: true });
  await expect(contacts).not.toHaveClass(/planned/);
  const source = page.url();
  const [book] = await Promise.all([page.waitForEvent("popup"), contacts.click()]);
  await expect(book.getByRole("heading", { name: "My contacts" })).toBeVisible();
  expect(await book.evaluate(() => window.opener === null)).toBe(true);
  await expect(page).toHaveURL(source);
  await expect(page.locator(".apps-card")).toBeHidden();

  await book.getByLabel("Apps").click();
  const links = book.locator(".popover.apps a");
  expect(await links.evaluateAll(items => items.every(item => item.getAttribute("target") === "_blank"))).toBe(true);
  const [drive] = await Promise.all([book.waitForEvent("popup"), book.locator(".apps-card").getByRole("link", { name: "Drive", exact: true }).click()]);
  await expect(drive.getByRole("heading", { name: "Welcome to Drive" })).toBeVisible();
  await expect(book.getByRole("heading", { name: "My contacts" })).toBeVisible();
  await drive.close();
  await book.close();
});

test("a file's link opens the file, as a shared link or an app would", async ({ page }) => {
  await page.goto("/#/sheet");
  await page.locator(".ph-template").first().click();
  await expect(page.getByRole("status")).toContainText("Saved to Drive", { timeout: 60_000 });
  const id = new URL(page.url()).hash.split("/")[2];
  await page.goto(`/d/${id}`);
  await expect(page).toHaveURL(new RegExp(`#/file/${id}$`));
  await expect(page.getByRole("menubar")).toBeVisible();
  await page.goto("/d/no-such-file");
  await expect(page.getByRole("heading", { name: "File unavailable" })).toBeVisible();
});

test("opening and closing an untouched spreadsheet template does not save duplicates, and Available offline toggles cleanly", async ({ page }) => {
  await page.goto("/#/sheet");
  await expect(page.locator(".ph-card-title")).toHaveText(["Budget tracker", "Roadmap", "Inventory"]);

  // Opening a template card and returning home without editing leaves no duplicate saved copy.
  await page.getByRole("button", { name: /^Budget tracker/ }).click();
  await expect(page.getByRole("status")).toContainText("Saved to Drive", { timeout: 60_000 });
  await page.getByRole("link", { name: "Sheets home" }).click();
  await expect(page.getByRole("heading", { name: "Recent spreadsheets" })).toBeVisible();
  await expect(page.locator(".ph-card-title")).toHaveText(["Budget tracker", "Roadmap", "Inventory"]);

  // Opening a Blank spreadsheet and returning without editing also leaves no duplicate copy.
  await page.getByRole("button", { name: /Blank spreadsheet/ }).click();
  await expect(page.getByRole("status")).toContainText("Saved to Drive", { timeout: 60_000 });
  await page.getByRole("link", { name: "Sheets home" }).click();
  await expect(page.locator(".ph-card-title")).toHaveText(["Budget tracker", "Roadmap", "Inventory"]);

  // Editing or renaming a newly opened template keeps it in Recent spreadsheets.
  await page.getByRole("button", { name: /^Budget tracker/ }).click();
  await expect(page.getByRole("status")).toContainText("Saved to Drive", { timeout: 60_000 });
  const nameInput = page.getByLabel("File name");
  await nameInput.fill("Q4 Budget");
  await nameInput.press("Enter");
  await expect(page).toHaveTitle(/Q4 Budget/);
  await page.getByRole("link", { name: "Sheets home" }).click();
  await expect(page.locator(".ph-card-title").first()).toHaveText("Q4 Budget");

  // Switch to list view and verify Available offline starts off, toggles on/off, and persists across reload.
  await page.getByRole("button", { name: "List view" }).click();
  const row = page.locator(".ph-list-row").filter({ hasText: "Q4 Budget" });
  await row.getByRole("button", { name: "Actions for Q4 Budget" }).click();
  const offline = page.getByRole("menuitemcheckbox", { name: "Available offline" });
  await expect(offline).toBeEnabled();
  await expect(offline).toHaveAttribute("aria-checked", "false");
  await offline.click();
  await expect(page.getByRole("status")).toContainText("Available offline on this device");

  await page.reload();
  await row.getByRole("button", { name: "Actions for Q4 Budget" }).click();
  await expect(page.getByRole("menuitemcheckbox", { name: "Available offline" })).toHaveAttribute("aria-checked", "true");
  await page.getByRole("menuitemcheckbox", { name: "Available offline" }).click();
  await expect(page.getByRole("status")).toContainText("Removed from offline access");

  await row.getByRole("button", { name: "Actions for Q4 Budget" }).click();
  await expect(page.getByRole("menuitemcheckbox", { name: "Available offline" })).toHaveAttribute("aria-checked", "false");
});

test("the launcher ends with Workbench and Admin side by side in English and Chinese", async ({ page, request }, info) => {
  await page.goto("/?pack=google#/files");
  await expect(page.locator('button[data-panel="calendar"]')).toHaveCount(0);
  await page.getByRole("button", { name: "Apps", exact: true }).click();
  const card = page.locator(".apps-card");
  await expect(card).toBeVisible();
  await expect(page.locator(".apps-panels")).toHaveCount(0);

  await expect(card.locator(".apps-group-title")).toHaveText(["Communication", "Files & creation", "Workflows"]);
  await expect(card.getByRole("region", { name: "Communication" }).locator("a > span:nth-child(2)")).toHaveText([
    "Mail", "Meet", "Chat", "Contacts", "Groups", "Calendar", "Tasks",
  ]);
  await expect(card.getByRole("region", { name: "Files & creation" }).locator("a > span:nth-child(2)")).toHaveText([
    "Drive", "Docs", "Smart Docs", "Sheets", "Slides", "Smart Tables", "Whiteboard", "PDF",
  ]);
  await expect(card.getByRole("region", { name: "Workflows" }).locator("a > span:nth-child(2)")).toHaveText([
    "Studio", "Approval Center", "Projects", "Forms", "Sites",
  ]);
  const footer = card.locator('[data-variant="row"]:last-child');
  async function checkFooter(workbench: string, admin: string) {
    const links = footer.getByRole("link");
    await expect(links).toHaveText([workbench, admin]);
    await expect(card.getByRole("link", { name: workbench, exact: true })).toHaveCount(1);
    await expect(links.first()).toHaveAttribute("href", "#/workbench");
    await expect(links.last()).toHaveAttribute("href", "#/admin");
    await expect(links.locator(":scope > svg")).toHaveCount(0);
    await links.first().scrollIntoViewIfNeeded();
    await expect(footer).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
    const [left, right] = await links.evaluateAll(rows => rows.map(row => {
      const { top, left, right, width, height } = row.getBoundingClientRect();
      const label = row.children[1];
      const style = getComputedStyle(row);
      const pill = parseFloat(style.borderRadius) >= height / 2 && style.backgroundColor !== "rgba(0, 0, 0, 0)";
      const offset = row.children[0].getBoundingClientRect().left - left - (right - label.getBoundingClientRect().right);
      return { top, left, right, width, pill, offset, clipped: label.scrollWidth > label.clientWidth };
    }));
    expect(left.top).toBe(right.top);
    expect(left.right).toBeLessThan(right.left);
    expect(left.width).toBeCloseTo(right.width, 0);
    expect(left.pill && right.pill).toBe(true);
    expect(Math.max(Math.abs(left.offset), Math.abs(right.offset))).toBeLessThan(1);
    expect(left.clipped || right.clipped).toBe(false);
  }
  await checkFooter("Workbench", "Admin");
  await page.keyboard.press("Escape");

  // Opening Tasks directly via `#/tasks` renders the full-screen Tasks view.
  await page.goto("/?pack=google#/tasks");
  await expect(page.getByRole("heading", { level: 1, name: "Tasks" })).toBeVisible();

  // Chinese localization: Workflows -> 工作流, Studio -> 自动化, Tasks -> 任务, Admin -> 管理控制台.
  await setLanguage(request, "zh-CN");
  try {
    await page.goto("/?pack=google#/files");
    await page.reload();
    await page.getByRole("button", { name: "应用", exact: true }).click();
    await expect(card.locator(".apps-group-title")).toHaveText(["沟通与日程", "云盘与文档", "工作流"]);
    await expect(card.getByRole("region", { name: "沟通与日程" }).locator("a > span:nth-child(2)")).toHaveText([
      "邮件", "会议", "聊天", "通讯录", "群组", "日历", "任务",
    ]);
    await expect(card.getByRole("region", { name: "云盘与文档" }).locator("a > span:nth-child(2)")).toHaveText([
      "云端硬盘", "文档", "智能文档", "表格", "幻灯片", "智能表格", "白板", "PDF",
    ]);
    await expect(card.getByRole("region", { name: "工作流" }).locator("a > span:nth-child(2)")).toHaveText([
      "自动化", "审批中心", "项目", "表单", "网站",
    ]);
    await checkFooter("工作台", "管理控制台");
    await info.attach("launcher-admin", { body: await footer.screenshot(), contentType: "image/png" });
    await page.setViewportSize({ width: 390, height: 844 });
    await checkFooter("工作台", "管理控制台");
  } finally {
    await resetPreferences({ request });
  }
});

test("Slack keeps Workbench on the rail and offers Admin in More", async ({ page }) => {
  await page.goto("/?pack=slack#/files");
  const rail = page.getByTestId("slack-rail");
  await expect(rail.getByRole("link", { name: "Workbench", exact: true })).toHaveAttribute("href", "#/workbench");
  await page.getByLabel("Apps").click();
  const more = page.locator(".popover.apps .popover-items");
  await expect(more.getByRole("link", { name: "Admin", exact: true })).toBeVisible();
  await expect(more.getByRole("link", { name: "Workbench", exact: true })).toHaveCount(0);
});
