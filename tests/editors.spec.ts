import { expect, test } from "@playwright/test";
import { navigation, row, saved, openProduct, menu, resource, downloadSnapshot, madeSheet, startEmpty } from "./support/workspace";

// The editors in the editor shell: what a person does in a file, and what the shell does around it.
test.beforeEach(startEmpty);

test("Office Help explains phone feature availability for the current file", async ({ page }, info) => {
  await openProduct(page, "Sheets");
  await page.getByRole("button", { name: /^Budget tracker/ }).click();
  await saved(page);
  await menu(page, "Help", "Feature availability on phones");
  const dialog = page.getByRole("dialog", { name: "Feature availability on phones" });
  await expect(dialog.getByRole("list")).toHaveAccessibleDescription("The current phone editor does not provide controls for these features.");
  const limits = dialog.getByRole("listitem");
  await expect(limits).toHaveText(["Cell notes", "Pivot charts", "Slicers"]);
  await expect(limits.first()).toHaveAttribute("aria-disabled", "true");
  const close = dialog.getByRole("button", { name: "Close" });
  await expect(close).toHaveCSS("height", "40px");
  await info.attach("sheet-feature-availability", { body: await dialog.screenshot(), contentType: "image/png" });
  await close.click();
  await expect(dialog).toHaveCount(0);

  await openProduct(page, "Docs");
  await page.getByRole("button", { name: /Blank document/ }).click();
  await saved(page);
  await menu(page, "Help", "Feature availability on phones");
  await expect(limits).toHaveText(["References", "Table of contents", "Structured fields", "Version history"]);
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
});

test("edits and restores a spreadsheet with a live formula and custom formatting", async ({ page }) => {
  await openProduct(page, "Sheets");
  await page.getByRole("button", { name: /^Budget tracker/ }).click();
  await saved(page);
  const grid = page.locator('.univer-host canvas[id^="univer-sheet-main-canvas_"]');
  await grid.click({ position: { x: 76, y: 35 } });
  await page.keyboard.type("Revised category");
  await page.keyboard.press("Enter");
  await grid.click({ position: { x: 76, y: 58 } });
  // Underline is not on the Sheets toolbar, as in Google Sheets.
  await menu(page, "Format", "Text", "Underline");
  const size = page.getByLabel("Font size", { exact: true });
  await size.fill("16");
  await size.press("Enter");
  const exported = await downloadSnapshot(page);
  expect(exported.sdk).toBe("1.7.0-insiders.20261215-2bf0b01");
  const sheet = exported.data.sheets[exported.data.sheetOrder[0]];
  expect(sheet.cellData[0][0].v).toBe("Revised category");
  expect(sheet.cellData[1][3].f).toBe("=B2-C2");
  expect(exported.data.styles[sheet.cellData[1][0].s].ul.s).toBe(1);
  expect(exported.data.styles[sheet.cellData[1][0].s].fs).toBe(16);
  await page.reload();
  await saved(page);
  const restored = await downloadSnapshot(page);
  expect(restored.data.sheets[restored.data.sheetOrder[0]].cellData[0][0].v).toBe("Revised category");
});

test("edits a document with the custom toolbar and saves on navigation", async ({ page }) => {
  await openProduct(page, "Docs");
  await page.getByRole("button", { name: /Blank document/ }).click();
  await saved(page);
  await page.locator(".univer-host canvas:visible").last().click({ position: { x: 320, y: 100 } });
  await page.getByRole("button", { name: "Bold", exact: true }).click();
  await page.keyboard.type("Workspace draft");
  // The toolbar shows the format at the cursor: the paragraph style, the font, the size and the pressed Bold.
  await expect(page.getByRole("combobox", { name: "Paragraph style", exact: true })).toContainText("Normal text");
  await expect(page.getByRole("combobox", { name: "Font family", exact: true })).toContainText("Arial");
  await expect(page.getByLabel("Font size", { exact: true })).toHaveValue("11");
  await expect(page.getByRole("button", { name: "Bold", exact: true })).toHaveAttribute("aria-pressed", "true");
  const exported = await downloadSnapshot(page);
  expect(exported.data.body.dataStream).toContain("Workspace draft");
  expect(exported.data.body.textRuns.some((run: { ts: { bl?: number } }) => run.ts.bl === 1)).toBe(true);
  const editorURL = page.url();
  await page.locator(".univer-host canvas:visible").last().click({ position: { x: 550, y: 100 } });
  await page.keyboard.type(" saved");
  // The product icon leads to the product home page, where the saved document is the most recent one.
  await page.getByRole("link", { name: "Docs home" }).click();
  await expect(page.getByRole("heading", { name: "Recent documents" })).toBeVisible();
  await expect(page.locator(".ph-card-title").first()).toHaveText("Untitled document");
  await page.goto(editorURL);
  await saved(page);
  expect((await downloadSnapshot(page)).data.body.dataStream).toContain("Workspace draft saved");
});

test("adds slides and editable text in a Pro presentation", async ({ page }) => {
  await openProduct(page, "Slides");
  await page.getByRole("button", { name: /^Launch review/ }).click();
  await saved(page);
  const original = await downloadSnapshot(page);
  expect(original.data.slideOrder).toHaveLength(2);
  await page.getByRole("button", { name: "New slide", exact: true }).click();
  await page.getByRole("button", { name: "Text box", exact: true }).click();
  await page.getByRole("button", { name: "Shape", exact: true }).click();
  const updated = await downloadSnapshot(page);
  expect(updated.data.slideOrder).toHaveLength(3);
  const added = updated.data.slides[updated.data.slideOrder[2]];
  expect(JSON.stringify(added)).toContain("Add your text");
  expect(JSON.stringify(added)).toContain("roundRect");
  await page.reload();
  await saved(page);
  expect((await downloadSnapshot(page)).data.slideOrder).toHaveLength(3);
  await page.getByRole("button", { name: "Slideshow", exact: true }).click();
  const exit = page.getByText("Exit", { exact: true });
  await expect(exit).toBeVisible();
  await exit.click();
  await expect(exit).toHaveCount(0);
});

test("sorts, filters and charts a spreadsheet through the application menus", async ({ page }) => {
  await openProduct(page, "Sheets");
  await page.getByRole("button", { name: /Blank spreadsheet/ }).click();
  await saved(page);
  const grid = page.locator('.univer-host canvas[id^="univer-sheet-main-canvas_"]');
  await grid.click({ position: { x: 76, y: 35 } });
  for (const row of [["Name", "Qty"], ["pear", "3"], ["apple", "10"], ["fig", "7"]]) {
    await page.keyboard.type(row[0]);
    await page.keyboard.press("Tab");
    await page.keyboard.type(row[1]);
    await page.keyboard.press("Enter");
  }
  // Select A2:B4, sort it, then put a filter and a chart on the same data.
  await grid.click({ position: { x: 76, y: 58 } });
  await page.keyboard.press("Shift+ArrowRight");
  await page.keyboard.press("Shift+ArrowDown");
  await page.keyboard.press("Shift+ArrowDown");
  await menu(page, "Data", "Sort range", "Sort range A to Z");
  await menu(page, "Insert", "Chart", "Column chart");
  await menu(page, "Data", "Create a filter");
  await expect(page.getByRole("alert")).toHaveCount(0);
  const exported = await downloadSnapshot(page);
  const cells = exported.data.sheets[exported.data.sheetOrder[0]].cellData;
  expect([cells[1][0].v, cells[2][0].v, cells[3][0].v]).toEqual(["apple", "fig", "pear"]);
  expect(resource(exported, "SHEET_CHART_PLUGIN").length).toBeGreaterThan(20);
  expect(resource(exported, "SHEET_FILTER_PLUGIN").length).toBeGreaterThan(4);
  await page.getByRole("menubar").getByRole("menuitem", { name: "Data", exact: true }).click();
  await expect(page.getByRole("menuitem", { name: "Remove filter", exact: true })).toBeVisible();
});

test("builds a paged document with a table, a code block and a word count", async ({ page }) => {
  await openProduct(page, "Docs");
  await page.getByRole("button", { name: /Blank document/ }).click();
  await saved(page);
  await page.locator(".univer-host canvas:visible").last().click({ position: { x: 600, y: 200 } });
  await page.keyboard.type("Launch plan for the workspace");
  await page.keyboard.press("Enter");
  await menu(page, "Insert", "Table", "2 × 2");
  await page.keyboard.press("Control+End");
  await menu(page, "Insert", "Building blocks", "Code block");
  await page.keyboard.type("x = 1");
  await menu(page, "Tools", "Word count");
  await expect(page.getByText(/Words: \d+ · Characters: \d+/)).toBeVisible();
  const exported = await downloadSnapshot(page);
  // New documents have pages, which footnotes, breaks and headers depend on.
  expect(exported.data.documentStyle.documentFlavor).toBe(1);
  expect(exported.data.body.tables).toHaveLength(1);
  expect(exported.data.body.blockRanges).toHaveLength(1);
  await menu(page, "Insert", "Footnote");
  await expect(page.getByRole("alert")).toHaveCount(0);
  // Inline data formula plugin is registered alongside the Docs advanced preset.
  await menu(page, "Insert", "Formula");
  await expect(page.getByRole("button", { name: "Number format", exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(page.getByRole("alert")).toHaveCount(0);
});

test("writes a smart doc on one page without page-only entries", async ({ page }) => {
  await openProduct(page, "Smart Docs");
  await expect(page).toHaveTitle("Open Smart Docs");
  await page.getByRole("button", { name: /Blank smart doc/ }).click();
  await saved(page);
  await page.locator(".univer-host canvas:visible").last().click({ position: { x: 600, y: 200 } });
  await page.keyboard.type("Notes that flow without page breaks");
  // Columns need a document without pages; footnotes and breaks need pages and are left out here.
  await menu(page, "Format", "Columns", "Two columns");
  await expect(page.getByRole("alert")).toHaveCount(0);
  await page.getByRole("menubar").getByRole("menuitem", { name: "Insert", exact: true }).click();
  await expect(page.getByRole("menu").locator(".ow-menu-label").getByText("Image", { exact: true })).toBeVisible();
  for (const absent of ["Footnote", "Break", "Table of contents"]) {
    await expect(page.getByRole("menu").locator(".ow-menu-label").getByText(absent, { exact: true })).toHaveCount(0);
  }
  await page.keyboard.press("Escape");
  const exported = await downloadSnapshot(page);
  expect(exported.kind).toBe("smartdoc");
  expect(exported.data.documentStyle.documentFlavor).toBe(2);
});

test("creates and restores a Base, a Board and a PDF", async ({ page }) => {
  for (const [section, blank, kind] of [["Smart Tables", /Blank smart table/, "base"], ["Whiteboard", /Blank whiteboard/, "board"], ["PDF", /Blank PDF/, "pdf"]] as const) {
    await openProduct(page, section);
    await page.getByRole("button", { name: blank }).click();
    await saved(page);
    if (kind === "board") {
      await page.getByRole("button", { name: "Resources", exact: true }).click();
      const cloud = page.getByText("Cloud", { exact: true });
      await expect(cloud).toBeVisible();
      await cloud.click();
      await saved(page);
    }
    if (kind === "pdf") {
      await menu(page, "Insert", "Page");
      await page.getByRole("button", { name: "Text box", exact: true }).click();
      await saved(page);
    }
    const exported = await downloadSnapshot(page);
    expect(exported.kind).toBe(kind);
    await page.reload();
    await saved(page);
    const restored = await downloadSnapshot(page);
    expect(restored.kind).toBe(kind);
    if (kind === "board") expect(JSON.stringify(restored.data)).toContain("open-workspace-board");
    // The inserted page and text box roughly double the size of an empty PDF snapshot.
    if (kind === "pdf") expect(JSON.stringify(restored.data).length).toBeGreaterThan(2000);
    await expect(page.getByRole("alert")).toHaveCount(0);
  }
});

test("runs a menu entry from the toolbar's search box and hides the menus", async ({ page }) => {
  await openProduct(page, "Docs");
  await page.getByRole("button", { name: /^Project brief/ }).click();
  await saved(page);
  // Typing in "Menus" lists the matching entries with the menu they sit in; Enter runs the first one.
  const search = page.getByRole("combobox", { name: "Search the menus" });
  await search.fill("word count");
  await expect(page.getByRole("option", { name: /Word count/ })).toContainText("Tools");
  await search.press("Enter");
  await expect(page.getByText(/Words: \d+ · Characters: \d+/)).toBeVisible();
  await expect(search).toHaveValue("");

  // Docs has an editing mode at the end of its toolbar; only editing is available.
  await page.getByRole("button", { name: "Editing mode" }).click();
  await expect(page.getByRole("menuitem", { name: /Suggesting/ })).toHaveAttribute("aria-disabled", "true");
  await page.keyboard.press("Escape");

  await page.getByRole("button", { name: "Hide the menus" }).click();
  await expect(page.getByRole("menubar")).toBeHidden();
  await expect(page.getByRole("toolbar", { name: "Editing toolbar" })).toBeVisible();
  await page.keyboard.press("Control+Shift+F");
  await expect(page.getByRole("menubar")).toBeVisible();
});

test("takes typing after a menu was used while the spreadsheet was still opening", async ({ page, request }) => {
  const { book, read } = await madeSheet(request);
  // Straight to a menu, before the editor has taken the keyboard. It used to stay deaf to typing after that.
  await page.goto(`/#/file/${book.id}`);
  await downloadSnapshot(page);
  await page.locator('.univer-host canvas[id^="univer-sheet-main-canvas_"]').click({ position: { x: 76, y: 35 } });
  await page.keyboard.type("Typed after the menu");
  await page.keyboard.press("Enter");
  await expect.poll(() => read("A1:A1")).toBe("Typed after the menu");
});

test("opening a spreadsheet does not save it, so a second tab does not stand in the way of the first", async ({ page, request }) => {
  const { book, read, entry } = await madeSheet(request);
  const before = (await entry()).modifiedAt;
  await page.goto(`/#/file/${book.id}`);
  await expect(page.locator('.univer-host canvas[id^="univer-sheet-main-canvas_"]')).toBeVisible();
  // The file opens in a second tab too, and both have settled: neither has saved anything.
  const second = await page.context().newPage();
  await second.goto(`/#/file/${book.id}`);
  await expect(second.locator('.univer-host canvas[id^="univer-sheet-main-canvas_"]')).toBeVisible();
  await second.waitForTimeout(1500);
  expect((await entry()).modifiedAt).toBe(before);
  // What is typed in the first is saved, where the second tab's opening used to make it a change from elsewhere.
  await page.bringToFront();
  await page.locator('.univer-host canvas[id^="univer-sheet-main-canvas_"]').click({ position: { x: 76, y: 35 } });
  await page.keyboard.type("Typed in the first tab");
  await page.keyboard.press("Enter");
  await expect.poll(() => read("A1:A1")).toBe("Typed in the first tab");
  await expect(page.getByRole("alert")).toHaveCount(0);
});
