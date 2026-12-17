import { expect, test } from "@playwright/test";
import { CORE, freshServer, makeAdministrator } from "./support/first-run.ts";

test("Drive distinguishes file types and opens a spreadsheet and a calendar occurrence", async ({ page }, info) => {
  test.setTimeout(120_000);
  const site = await freshServer(CORE + ",files,drive,office,exchange,knowledge,calendar", "embedded");
  try {
    await page.goto(site.link);
    await makeAdministrator(page);
    await expect(page.getByRole("heading", { name: "The administrator and the organization" })).toHaveCount(0);
    async function create(capability: string, data: object) {
      const response = await page.request.post(site.origin + "/workspace-api/capabilities/" + capability, { data, headers: { origin: site.origin } });
      expect(response.ok(), await response.text()).toBe(true);
      return (await response.json()).id as string;
    }
    const sheet = await create("office.document.create", { kind: "sheet", name: "Sequoia budget", rows: [["Total", 30]] });
    await create("office.document.create", { kind: "slide", name: "Sequoia slides" });
    await create("office.document.create", { kind: "doc", name: "Sequoia notes", text: "Minutes" });
    const meeting = await create("calendar.event.create", { title: "Sequoia planning",
      time: { kind: "zoned", start: "2027-01-12T09:00", end: "2027-01-12T09:30", timeZone: "UTC" } });
    await page.goto(site.origin + "/#/files");
    const bar = page.getByTestId("drive-search-suggestions");
    const search = page.getByRole("searchbox", { name: "Search in Drive" });
    const overview = page.getByRole("search").getByRole("button", { name: "AI Overview search" });
    await overview.click();
    const menu = page.getByRole("region", { name: "AI Overview search" });
    await expect(menu.getByRole("checkbox", { name: "Drive" })).toBeDisabled();
    const calendar = menu.getByRole("checkbox", { name: "Calendar" });
    await calendar.click();
    await expect(calendar).not.toBeChecked();
    await calendar.press("Escape");
    await expect(overview).toBeFocused();
    await search.fill("Sequoia");
    await expect(bar.getByText("Sequoia planning")).toHaveCount(0);
    const icons = bar.locator(".dr-suggest-mark .product-icon svg");
    await expect(icons).toHaveCount(3);
    const marks = await icons.evaluateAll(elements => elements.map(element => ({
      shape: element.querySelector("use")?.getAttribute("href") ?? element.querySelector("path")?.getAttribute("d"), color: getComputedStyle(element).color,
    })));
    expect(new Set(marks.map(mark => mark.shape)).size).toBe(3);
    expect(new Set(marks.map(mark => mark.color)).size).toBe(3);
    await info.attach("file-types", { body: await page.screenshot(), contentType: "image/png" });
    const opened = page.waitForEvent("popup");
    await bar.getByRole("option", { name: /Sequoia budget/ }).click();
    const editor = await opened;
    await expect(editor).toHaveURL(new RegExp("#/file/" + sheet));
    await expect(editor.getByRole("textbox", { name: "File name" })).toHaveValue("Sequoia budget", { timeout: 30_000 });
    await editor.close();
    await expect(page).toHaveURL(/#\/files$/);
    await overview.click();
    await expect(calendar).not.toBeChecked();
    await calendar.press("Escape");
    await search.fill("Sequoia");
    await bar.getByRole("button", { name: "Search workspace content" }).click();
    const dialog = page.getByRole("dialog", { name: "Search workspace content" });
    const link = dialog.getByRole("link", { name: "Calendar", exact: true }).first();
    await expect(link).toHaveAttribute("href", new RegExp("event=" + encodeURIComponent(meeting)));
    await expect(dialog.locator('.ws-result-head:has(a[href^="#/calendar/"]) .product-icon').first()).toBeVisible();
    await link.click();
    await expect(page.getByRole("dialog", { name: "Sequoia planning" })).toBeVisible();
    await page.goto(site.origin + "/#/files");
    await search.fill("Sequoia");
    await search.press("Enter");
    await expect(page.getByRole("heading", { name: "Search results" })).toBeVisible();
    // This workspace has indexed sources but no answer model.
    await expect(page.locator(".dr-overview")).toHaveCount(0);
  } finally { await site.stop(); }
});

test("DS1: the Slack search card keeps file marks and migrates recent queries for one account", async ({ page }, info) => {
  await page.route("**/workspace-api/**", route => route.abort());
  await page.goto("/?pack=slack#/files");
  await expect(page.getByTestId("slack-topbar")).toBeVisible();
  await page.evaluate(() => localStorage.setItem("ow.drive.recentSearches", JSON.stringify({ local: ["Studio", "Notes"], other: ["Other"] })));
  const box = page.getByRole("searchbox", { name: "Search in Drive" });
  await box.click();
  const recent = page.getByRole("listbox", { name: "Recent searches" });
  await expect(recent.getByRole("option")).toHaveCount(2);
  await page.getByRole("button", { name: "Remove Notes from recent searches" }).click();
  await expect(recent.getByRole("option")).toHaveCount(1);
  expect(await page.evaluate(() => localStorage.getItem("ow.drive.recentSearches"))).toEqual(JSON.stringify({ other: ["Other"] }));
  await page.reload();
  await box.click();
  await expect(recent.getByRole("option", { name: "Studio" })).toBeVisible();
  await page.getByRole("button", { name: "Clear history" }).click();
  await expect(recent).toHaveCount(0);
  await box.fill("Studio");
  const card = page.getByTestId("drive-search-suggestions");
  await expect(card.locator(".dr-suggest-mark .product-icon").first()).toBeInViewport();
  await card.getByRole("option", { name: "Studio portfolio" }).hover();
  await info.attach("slack-file-search", { body: await page.screenshot(), contentType: "image/png" });
  await box.press("Enter");
  await expect(page.getByRole("heading", { name: "Search results" })).toBeVisible();
  await box.fill("");
  await expect(recent.getByRole("option")).toHaveCount(1);
  await page.reload();
  await box.fill("");
  await recent.getByRole("option", { name: "Studio" }).click();
  await expect(box).toHaveValue("Studio");
});
