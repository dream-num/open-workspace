import { expect, test } from "@playwright/test";
import { startEmpty } from "./support/workspace";

test.beforeEach(startEmpty);

for (const pack of ["google", "slack"]) {
  test(`${pack} leaves room for recent files and their names on phones`, async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 760 });
    await page.goto("/?pack=" + pack + "#/sheet");
    const title = page.getByRole("heading", { name: "Recent spreadsheets" });
    await expect(title).toBeVisible();
    expect(await title.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
    const file = page.getByRole("link", { name: "Open Budget tracker", exact: true });
    await expect(file).toBeVisible();
    expect(await file.locator("span").filter({ hasText: "Budget tracker" }).evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
    await page.getByRole("link", { name: /^Sheets( home)?$/ }).click({ trial: true });
  });

  test(`${pack} resizing Chat into a drawer leaves the Unread switch reachable`, async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`/?pack=${pack}#/chat`);
    const unread = page.getByRole("region", { name: "Home", exact: true }).getByRole("switch", { name: "Unread" });
    await expect(unread).toBeVisible();
    for (const width of [768, 390, 320, 1440]) {
      await page.setViewportSize({ width, height: 844 });
      const checked = await unread.isChecked();
      await unread.click();
      await expect(unread).toBeChecked({ checked: !checked });
    }
  });

  test(`${pack} keeps date headings aligned with the week grid across New Year`, async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 760 });
    await page.goto("/?pack=" + pack + "#/calendar/week/2026-12-31");
    const grid = page.getByRole("main").getByRole("grid");
    const dates = grid.getByRole("columnheader").getByRole("button");
    await expect(dates).toHaveCount(7);
    for (const width of [390, 360, 320]) {
      await page.setViewportSize({ width, height: 760 });
      await expect(dates.last()).toBeInViewport({ ratio: 1 });
      // A date can be visible and still sit over the following day's time slots.
      for (const date of await dates.all()) {
        const cell = grid.getByRole("gridcell", { name: (await date.getAttribute("aria-label"))!, exact: true });
        const label = (await date.boundingBox())!;
        const slots = (await cell.boundingBox())!;
        expect(Math.abs(label.x + label.width / 2 - slots.x - slots.width / 2)).toBeLessThan(1);
      }
    }
    const thursday = (await grid.getByRole("button", { name: "Thursday, December 31" }).boundingBox())!;
    const column = (await grid.getByRole("gridcell", { name: "Thursday, December 31" }).boundingBox())!;
    await page.mouse.click(thursday.x + thursday.width / 2, column.y + 12 * 48);
    const event = page.getByRole("dialog", { name: "New event" });
    await event.locator("summary").click();
    await expect(event.getByLabel("Start date")).toHaveValue("2026-12-31");
    await page.keyboard.press("Escape");
    await page.getByRole("group", { name: "Calendar and Tasks" }).getByRole("link", { name: "Tasks" }).click();
    await page.getByRole("button", { name: "Create new list" }).click();
    await expect(page.getByLabel("Name of the new list")).toBeFocused();
  });
}

test("Slack keeps workspace and app menus distinct through phone and tablet widths", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 760 });
  await page.goto("/?pack=slack#/files");
  const workspace = page.getByRole("button", { name: "Workspace navigation" });
  const menu = page.getByRole("button", { name: "Main menu", exact: true });
  const search = page.getByRole("searchbox", { name: "Search in Drive" });
  await search.fill("budget");
  await expect(search).toHaveValue("budget");
  await expect(search).toBeVisible();
  await page.getByRole("button", { name: "Clear search" }).click();
  await expect(search).toHaveValue("");
  await page.keyboard.press("Escape");
  await page.getByTestId("slack-topbar").getByRole("button", { name: /Ask / }).click({ trial: true });
  await workspace.click();
  const drawer = page.getByTestId("slack-phone-drawer");
  await expect(drawer.getByRole("button", { name: "Close", exact: true })).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(drawer.locator(":focus")).toHaveCount(1);
  await page.keyboard.press("Escape");
  await expect(workspace).toBeFocused();

  for (const width of [599, 600, 680, 720, 721, 767]) {
    await page.setViewportSize({ width, height: 820 });
    await expect(workspace).toBeVisible();
    if (width <= 720) await menu.click();
    await expect(page.getByRole("navigation", { name: "Drive", exact: true })).toBeInViewport();
    if (width < 600) await page.keyboard.press("Escape");
    else if (width <= 720) await page.getByRole("link", { name: "My files", exact: true }).click();
  }
  await page.setViewportSize({ width: 768, height: 820 });
  await expect(workspace).toHaveCount(0);
  await expect(page.getByTestId("slack-rail")).toBeVisible();
});

test("Slack exposes app navigation and form controls in compact sheets", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 760 });
  await page.goto("/?pack=slack#/meet");
  const code = page.getByPlaceholder("Enter a code or link");
  await code.click();
  await expect(code).toBeFocused();
  await page.getByRole("link", { name: "Calls", exact: true }).click();
  await expect(page).toHaveURL(/#\/meet\/calls/);
  await page.goto("/?pack=slack#/chat");
  await page.getByRole("button", { name: "Main menu", exact: true }).click();
  await page.getByRole("button", { name: "New chat", exact: true }).click({ trial: true });
  await page.goto("/?pack=slack#/calendar/week/2026-12-31");
  await page.getByRole("button", { name: "Main menu", exact: true }).click();
  await page.getByRole("button", { name: "Create", exact: true }).click({ trial: true });
  for (const width of [768, 820]) {
    await page.setViewportSize({ width, height: 844 });
    await page.getByRole("button", { name: "Create", exact: true }).click({ trial: true });
    await page.getByRole("button", { name: "Today", exact: true }).click({ trial: true });
  }
  await page.setViewportSize({ width: 320, height: 760 });
  await page.goto("/?pack=slack#/forms");
  const prompt = page.getByPlaceholder("Describe a form to draft with AI...");
  await expect(prompt).toBeInViewport();
  expect(await prompt.evaluate(el => el.clientWidth)).toBeGreaterThan(120);
  await page.goto("/?pack=slack#/approvals");
  await page.getByRole("button", { name: "Sent by me" }).click();
  await expect(page.getByRole("heading", { name: "Sent by me" })).toBeVisible();
  await page.goto("/?pack=slack#/flows");
  await page.getByRole("link", { name: "Flows" }).click();
  await expect(page).toHaveURL(/#\/flows\/mine/);
  await page.getByRole("button", { name: "Workspace navigation" }).click();
  const drawer = page.getByTestId("slack-phone-drawer");
  await drawer.getByRole("button", { name: "Apps", exact: true }).click();
  await drawer.getByRole("link", { name: "Decisions", exact: true }).click();
  await expect(drawer).toHaveCount(0);
  await page.getByRole("button", { name: "New decision", exact: true }).click();
  await expect(page.getByRole("dialog")).toBeVisible();
});
