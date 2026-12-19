import { expect, test, type Page } from "@playwright/test";
import { readFile } from "node:fs/promises";
import { cell, row, SERVER, startEmpty } from "./support/workspace";

/*
 * Drive search (DS1), as the reference product's works: the box opens into a card with the Type, People and Modified
 * chips, recent searches and up to five suggested files; Enter opens the results page, whose address holds the query;
 * the chips there and Advanced search write the same query drive.file.search reads for programs; results say where
 * each file is. An Office original without a picture still shows its file mark.
 */
test.beforeEach(startEmpty);

async function make(page: Page, kind: string, name: string, mediaType?: string) {
  const made = await page.request.post(`${SERVER}/workspace-api/files`, { data: { kind, name, mediaType, parentId: null } });
  expect(made.status(), name).toBe(201);
  return (await made.json()).id as string;
}
const box = (page: Page) => page.getByRole("searchbox", { name: "Search in Drive" });
const names = (page: Page) => page.getByRole("main").getByRole("row").locator("strong").allTextContents();

test("DS1: a slow Advanced search dialog gives feedback without moving the search field", async ({ page }) => {
  await page.goto("/#/files");
  const open = page.getByRole("search").getByRole("button", { name: "Advanced search" });
  await expect(open).toBeVisible();
  const before = await open.boundingBox();
  const resume = Promise.withResolvers<void>();
  await page.route("**/AdvancedSearch-*.js", async route => {
    await resume.promise;
    await route.continue();
  });
  const bar = page.getByRole("progressbar", { name: "Loading…" });
  try {
    await open.click();
    await expect(bar).toBeVisible();
    await expect(bar).toBeEmpty();
    expect(await open.boundingBox()).toEqual(before);
    await expect(page.getByRole("progressbar", { name: "Loading page…" })).toBeHidden();
  } finally { resume.resolve(); }
  await expect(page.getByRole("dialog", { name: "Advanced search" })).toBeVisible();
  await expect(bar).toHaveCount(0);
  await page.keyboard.press("Escape");
  await expect(open).toBeFocused();
});

test("DS1: the search box suggests files, Enter opens results whose chips and address hold the query", async ({ page }) => {
  await make(page, "folder", "Quarterly folder");
  await make(page, "doc", "Quarterly plan");
  await make(page, "sheet", "Quarterly numbers");
  const deck = await make(page, "slide", "Quarterly deck");
  await make(page, "doc", "Annual summary");
  await page.goto("/#/files");
  await page.getByLabel("File upload").setInputFiles({ name: "Quarterly prices.xlsx", mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", buffer: await readFile("tests/fixtures/prices.xlsx") });
  await expect(cell(page, "Quarterly prices.xlsx").or(row(page, "Quarterly prices.xlsx"))).toBeVisible();
  expect((await page.request.patch(`${SERVER}/workspace-api/files/${deck}`, { data: { trashedAt: Date.now() } })).status()).toBe(200);
  await page.reload();
  await page.getByRole("radio", { name: "List layout" }).click();

  // Focused and empty with no recent searches: chips, footer, and no dangling aria-controls.
  await box(page).click();
  await expect(box(page)).not.toHaveAttribute("aria-controls");
  const card = page.getByTestId("drive-search-suggestions");
  await expect(card.getByRole("group", { name: "Search filters" }).getByRole("button")).toHaveText(["Type", "People", "Modified"]);
  await expect(card.getByRole("button", { name: "Advanced search" })).toBeVisible();
  await expect(card.getByRole("button", { name: /All results/ })).toBeDisabled();
  // Opening a filter chip submenu from the search card keeps the search card open behind it.
  await card.getByRole("button", { name: "Type", exact: true }).click();
  await expect(page.getByRole("menu", { name: "Type" })).toBeVisible();
  await expect(card).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("menu", { name: "Type" })).toHaveCount(0);
  await expect(card).toBeVisible();
  // Picking an option from the chip submenu navigates to results and closes both the menu and the search card.
  await card.getByRole("button", { name: "Type", exact: true }).click();
  await page.getByRole("menuitemradio", { name: "Spreadsheets" }).click();
  await expect(page).toHaveURL(/#\/search\?q=type%3Aspreadsheet$/);
  await expect(card).toHaveCount(0);
  await page.goto("/#/files");
  await box(page).click();

  // Typing suggests up to five files by name, the words in bold, without Trash; the list behind stays as it was.
  await box(page).fill("quart");
  const suggested = card.getByRole("listbox", { name: "Suggested files" }).getByRole("option");
  await expect(suggested).toHaveCount(4);
  await expect(suggested.filter({ hasText: "Quarterly deck" })).toHaveCount(0);
  await expect(suggested.first().locator("b")).toHaveText("Quart");
  const priceSuggestion = card.getByRole("option", { name: "Quarterly prices.xlsx", exact: true });
  await expect(priceSuggestion.locator("strong")).toHaveText("Quarterly prices");
  await expect(priceSuggestion.getByTestId("drive-format-badge")).toHaveText("XLSX");
  await expect(page.getByRole("heading", { name: "My files" })).toBeVisible();
  // A year typed is offered as that year's days.
  await box(page).fill(`quart ${new Date().getFullYear()}`);
  await expect(card.getByRole("button", { name: `This year (${new Date().getFullYear()})` })).toBeVisible();

  // Enter: the results page, kept in the address, with where each file is.
  await box(page).fill("quart");
  await box(page).press("Enter");
  await expect(page).toHaveURL(/#\/search\?q=quart$/);
  await expect(page.getByRole("heading", { name: "Search results" })).toBeVisible();
  await expect(page.getByRole("columnheader", { name: "Location" })).toBeVisible();
  await expect.poll(async () => (await names(page)).sort()).toEqual(["Quarterly folder", "Quarterly numbers", "Quarterly plan", "Quarterly prices"]);
  // Folders come first, as on every page of Drive.
  await expect.poll(async () => (await names(page))[0]).toBe("Quarterly folder");
  await expect(row(page, "Quarterly plan").getByText("My files")).toBeVisible();

  // Type: an uploaded spreadsheet counts as a spreadsheet, as drive.file.search counts it.
  const chips = page.getByRole("group", { name: "Search filters" });
  await chips.getByRole("button", { name: "Type", exact: true }).click();
  await page.getByRole("menuitemradio", { name: "Spreadsheets" }).click();
  await expect(page).toHaveURL(/type%3Aspreadsheet/);
  await expect.poll(async () => (await names(page)).sort()).toEqual(["Quarterly numbers", "Quarterly prices"]);
  // The filter survives a reload, being in the address.
  await page.reload();
  await expect(chips.getByRole("button", { name: "Spreadsheets" })).toBeVisible();
  await chips.getByRole("button", { name: "Clear Type filter" }).click();
  await expect(page).toHaveURL(/#\/search\?q=quart$/);

  // Location: Trash is searched only when asked for, and trashed results show Restore / Delete forever.
  await chips.getByRole("button", { name: "Location", exact: true }).click();
  await page.getByRole("menuitemradio", { name: "Trash" }).click();
  await expect(page).toHaveURL(/is%3Atrashed/);
  await expect.poll(() => names(page)).toEqual(["Quarterly deck"]);
  await row(page, "Quarterly deck").click();
  await expect(page.getByRole("toolbar", { name: "Actions" }).getByRole("button", { name: "Restore" })).toBeVisible();
  await expect(page.getByRole("toolbar", { name: "Actions" }).getByRole("button", { name: "Delete forever" })).toBeVisible();
  await page.getByRole("toolbar", { name: "Actions" }).getByRole("button", { name: "Clear selection" }).click();
  await page.getByRole("button", { name: "Clear filters" }).click();

  // People and Title only.
  await chips.getByRole("button", { name: "People", exact: true }).click();
  await page.getByRole("menuitemradio", { name: "Not owned by me" }).click();
  await expect(page).toHaveURL(/-owner%3Ame/);
  await expect(page.getByText("No matching files")).toBeVisible();
  await chips.getByRole("button", { name: "Clear People filter" }).click();
  await chips.getByRole("button", { name: "Title only" }).click();
  await expect(page).toHaveURL(/title%3Aquart/);
  await expect(chips.getByRole("button", { name: "Title only" })).toHaveAttribute("aria-pressed", "true");

  // What was searched is offered again when the box opens empty.
  await page.goto("/#/files");
  await box(page).click();
  await expect(card.getByRole("listbox", { name: "Recent searches" }).getByRole("option", { name: "quart" })).toBeVisible();

  // Advanced search writes the same query.
  await page.getByRole("search").getByRole("button", { name: "Advanced search" }).click();
  const dialog = page.getByRole("dialog", { name: "Advanced search" });
  await dialog.getByLabel("Type").selectOption({ label: "Presentations" });
  await dialog.getByLabel("Item name").fill("quarterly");
  await dialog.getByLabel("In trash").check();
  await dialog.getByRole("button", { name: "Search", exact: true }).click();
  await expect(page).toHaveURL(/title%3Aquarterly.*type%3Apresentation.*is%3Atrashed/);
  await expect.poll(() => names(page)).toEqual(["Quarterly deck"]);
});

test("DS1: Drive hides suffixes identified by a mark or badge and searches the full filename", async ({ page }) => {
  await make(page, "sheet", "Native budget");
  await make(page, "base", "Customer records");
  const originals = [
    ["Legacy.XLS", "Legacy", "XLS", "legacy"], ["Letter.doc", "Letter", "DOC", "legacy"], ["Slides.ppt", "Slides", "PPT", "legacy"],
    ["Letter.docx", "Letter", "DOCX", "modern"], ["Slides.pptx", "Slides", "PPTX", "modern"],
    ["Budget.Q4.CsV", "Budget.Q4", "CSV", "delimited"], ["Rows.tsv", "Rows", "TSV", "delimited"],
  ];
  for (const [name] of originals) await make(page, "upload", name);
  const attachments = [
    ["Appendix.pdf", "Appendix"], ["Q4.photos.TAR.GZ", "Q4.photos"], ["Raw.bin", "Raw.bin"],
    ["Quarterly.v2", "Quarterly.v2", "image/tiff"],
  ];
  for (const [name, , mediaType] of attachments) await make(page, "upload", name, mediaType);
  await page.route("**/workspace-api/server", async route => {
    const response = await route.fetch();
    const status = await response.json();
    status.modules.covers = { ready: false, reason: "unconfigured" };
    await route.fulfill({ response, json: status });
  });
  await page.goto("/#/files");
  await page.getByLabel("File upload").setInputFiles({ name: "Quarterly prices.xlsx", mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", buffer: await readFile("tests/fixtures/prices.xlsx") });
  await page.getByRole("radio", { name: "Grid layout" }).click();
  const original = cell(page, "Quarterly prices.xlsx");
  await expect(original).toBeVisible();
  await expect(original.locator(".dr-card-head use")).toHaveAttribute("href", /#file-sheet$/);
  await expect(original.locator(".dr-card-glyph")).toHaveAttribute("title", "XLSX file");
  const native = cell(page, "Native budget");
  await expect(native.locator(".dr-card-head")).toHaveText("Native budget");
  await expect(native.locator(".dr-card-head use")).toHaveAttribute("href", /#app-sheets$/);
  await expect(original.locator(".dr-card-glyph use")).toHaveAttribute("href", /#file-sheet$/);
  await page.getByLabel("File upload").setInputFiles({ name: "Budget export", mimeType: "text/csv", buffer: Buffer.from("name,total\nBudget,125") });
  await expect(cell(page, "Budget export").locator(".dr-card-head use")).toHaveAttribute("href", /#file-sheet$/);
  originals.push(["Quarterly prices.xlsx", "Quarterly prices", "XLSX", "modern"], ["Budget export", "Budget export", "CSV", "delimited"]);
  const checkNames = async (item: typeof cell) => {
    for (const [name, title, format, style] of originals) {
      const entry = item(page, name);
      await expect(entry.locator("strong")).toHaveText(title);
      await expect(entry.locator("strong")).toHaveAttribute("title", name);
      await expect(entry.locator(`strong + .dr-format-badge.${style}`)).toHaveText(format);
    }
    for (const [name, title] of attachments) {
      await expect(item(page, name).locator("strong")).toHaveText(title);
      await expect(item(page, name).getByTestId("drive-format-badge")).toHaveCount(0);
    }
  };
  await checkNames(cell);
  await page.getByRole("radio", { name: "List layout" }).click();
  await checkNames(row);
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(page.locator("html")).toHaveAttribute("data-form-factor", "mobile");
  await page.getByRole("radio", { name: "Grid layout" }).click();
  const compact = cell(page, "Customer records");
  await expect(compact.locator(".dr-card-head")).toHaveText("Customer records");
  const bounds = await compact.boundingBox();
  const title = await compact.getByText("Customer records", { exact: true }).boundingBox();
  const more = await compact.getByRole("button", { name: "Actions for Customer records" }).boundingBox();
  expect(title!.width).toBeGreaterThan(55);
  expect(more!.x + more!.width).toBeLessThanOrEqual(bounds!.x + bounds!.width);
  const badge = await original.getByTestId("drive-format-badge").boundingBox();
  const actions = await original.getByRole("button", { name: "Actions for Quarterly prices.xlsx" }).boundingBox();
  expect(badge!.x + badge!.width).toBeLessThanOrEqual(actions!.x);
  await page.setViewportSize({ width: 1440, height: 900 });
  await box(page).fill(".pdf");
  await expect(page.getByTestId("drive-search-suggestions").locator(".dr-suggest-name strong")).toHaveText("Appendix");
  await page.getByRole("button", { name: "All results" }).click();
  await page.getByRole("radio", { name: "List layout" }).click();
  await expect(page.locator(".dr-row")).toHaveCount(1);
  await expect(row(page, "Appendix.pdf").locator("strong")).toHaveText("Appendix");
  await page.getByRole("radio", { name: "Grid layout" }).click();
  await expect(page.locator(".dr-card")).toHaveCount(1);
  await expect(cell(page, "Appendix.pdf").locator(".dr-card-head strong")).toHaveText("Appendix");
});

test("Home fits two full rows of suggestions and keeps the icon beside the title at desktop widths", async ({ page }) => {
  for (let i = 0; i < 13; i++) await make(page, "sheet", `Budget ${i}`);
  await page.setViewportSize({ width: 1911, height: 834 });
  await page.goto("/");
  const cards = page.locator(".dr-card");
  await expect(cards).toHaveCount(12);
  const first = cards.first();
  const bounds = await first.boundingBox();
  const icon = await first.locator(".dr-card-head .product-icon").boundingBox();
  const title = await first.locator(".dr-card-head strong").boundingBox();
  expect(icon!.x - bounds!.x).toBeCloseTo(16);
  expect(title!.x - bounds!.x).toBeCloseTo(48);
  expect(title!.y + title!.height / 2).toBeCloseTo(icon!.y + icon!.height / 2);
  const owner = first.locator(".dr-card-foot .pc-face");
  await expect(owner.locator(".pp-avatar")).toHaveCSS("width", "24px");
  await owner.hover();
  await expect(owner.locator(".pc-popup")).toBeInViewport();
  await page.keyboard.press("Escape");
  await page.setViewportSize({ width: 1440, height: 900 });
  await expect(cards).toHaveCount(8);
  await page.getByRole("radio", { name: "List layout" }).click();
  await expect(page.locator(".dr-row")).toHaveCount(10);
  await page.getByRole("button", { name: "View more" }).click();
  await expect(page.locator(".dr-row")).toHaveCount(13);
});
