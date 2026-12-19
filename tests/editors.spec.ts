import { expect, test } from "@playwright/test";
import { navigation, row, saved, openProduct, menu, resource, downloadSnapshot, madeSheet, startEmpty } from "./support/workspace";
import { resetPreferences } from "./support/localization";

// The editors in the editor shell: what a person does in a file, and what the shell does around it.
test.beforeEach(startEmpty);

test("a slow spreadsheet opens with a bar at the canvas edge without moving the canvas", async ({ page }) => {
  await page.goto("/#/sheet");
  const resume = Promise.withResolvers<void>();
  await page.route("**/sheet-*.js", async route => {
    await resume.promise;
    await route.continue();
  });
  const bar = page.getByRole("progressbar", { name: "Opening spreadsheet…" });
  try {
    await page.getByRole("button", { name: /Blank spreadsheet/ }).click();
    await expect(bar).toBeVisible();
    await expect(bar).toBeEmpty();
    await expect(page.getByRole("progressbar", { name: "Loading page…" })).toBeHidden();
    const canvas = await page.locator(".univer-host").boundingBox();
    expect(await bar.boundingBox()).toEqual({ ...canvas, height: 3 });
    await expect(bar).toHaveCSS("animation-delay", "0.18s");
    await page.evaluate(() => { document.documentElement.dir = "rtl"; });
    await expect(bar).toHaveCSS("transform", "matrix(-1, 0, 0, 1, 0, 0)");
    await page.evaluate(() => { document.documentElement.dir = "ltr"; });
  } finally { resume.resolve(); }
  await saved(page, 30_000);
  await expect(bar).toBeHidden();
});

test("Office Help explains phone feature availability for the current file", async ({ page }, info) => {
  await openProduct(page, "Sheets");
  await page.getByRole("button", { name: /^Sales targets/ }).click();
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
  await page.getByRole("button", { name: /^Sales targets/ }).click();
  await saved(page);
  const grid = page.locator('.univer-host canvas[id^="univer-sheet-main-canvas_"]');
  // Edit the title in B2, then format the first metric label in B4.
  await grid.click({ position: { x: 100, y: 58 } });
  await page.keyboard.type("Revised sales");
  await page.keyboard.press("Enter");
  await grid.click({ position: { x: 100, y: 110 } });
  // Underline is not on the Sheets toolbar, as in Google Sheets.
  await menu(page, "Format", "Text", "Underline");
  const size = page.getByLabel("Font size", { exact: true });
  await size.fill("16");
  await size.press("Enter");
  const exported = await downloadSnapshot(page);
  expect(exported.sdk).toBe("1.7.0-insiders.20261215-2bf0b01");
  const sheet = exported.data.sheets[exported.data.sheetOrder[0]];
  expect(sheet.cellData[1][1].v).toBe("Revised sales");
  expect(sheet.cellData[4][1]).toMatchObject({ f: "=SUM(D17:D28)", v: 1336900 });
  expect(exported.data.styles[sheet.cellData[3][1].s].ul.s).toBe(1);
  expect(exported.data.styles[sheet.cellData[3][1].s].fs).toBe(16);
  await page.reload();
  await saved(page);
  const restored = await downloadSnapshot(page);
  expect(restored.data.sheets[restored.data.sheetOrder[0]].cellData[1][1].v).toBe("Revised sales");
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
  await page.getByRole("button", { name: /^Monthly business review/ }).click();
  await saved(page);
  const original = await downloadSnapshot(page);
  expect(original.data.slideOrder).toHaveLength(5);
  await page.getByRole("button", { name: "New slide", exact: true }).click();
  await page.getByRole("button", { name: "Text box", exact: true }).click();
  await page.getByRole("button", { name: "Shape", exact: true }).click();
  const updated = await downloadSnapshot(page);
  expect(updated.data.slideOrder).toHaveLength(6);
  const added = updated.data.slides[updated.data.slideOrder.find((id: string) => !original.data.slideOrder.includes(id))];
  expect(JSON.stringify(added)).toContain("Add your text");
  expect(JSON.stringify(added)).toContain("roundRect");
  await page.reload();
  await saved(page);
  expect((await downloadSnapshot(page)).data.slideOrder).toHaveLength(6);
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
  await menu(page, "Insert", "Chart");
  const chartDialog = page.getByRole("dialog", { name: "Insert chart" });
  await expect(chartDialog).toBeVisible();
  await chartDialog.getByRole("button", { name: "Insert", exact: true }).click();
  await expect(chartDialog).toHaveCount(0);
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
  await menu(page, "Insert", "Table");
  await page.locator('.office-table-cell[data-row="2"][data-col="2"]').click();
  await page.keyboard.press("Control+End");
  await menu(page, "Insert", "Building blocks", "Code block");
  await page.keyboard.type("x = 1");
  await menu(page, "Tools", "Word count");
  const wcDialog = page.getByRole("dialog", { name: "Word Count" });
  await expect(wcDialog).toBeVisible();
  await expect(wcDialog.getByTestId("wc-pages")).toHaveText("1");
  await expect(wcDialog.getByTestId("wc-words")).not.toHaveText("0");
  await wcDialog.getByRole("button", { name: "OK", exact: true }).click();
  await expect(wcDialog).toHaveCount(0);
  const exported = await downloadSnapshot(page);
  // New documents have pages, which footnotes, breaks and headers depend on.
  expect(exported.data.documentStyle.documentFlavor).toBe(1);
  expect(exported.data.body.tables).toHaveLength(1);
  expect(exported.data.body.blockRanges).toHaveLength(1);
  await menu(page, "Insert", "Page elements", "Footnote");
  await expect(page.getByRole("alert")).toHaveCount(0);
  // Formula is removed from Docs Insert while Equation remains available.
  await menu(page, "Insert");
  await expect(page.locator('.ow-menu:not(.nested) .ow-menu-label').getByText("Equation", { exact: true })).toBeVisible();
  await expect(page.locator('.ow-menu:not(.nested) .ow-menu-label').getByText("Formula", { exact: true })).toHaveCount(0);
  await page.keyboard.press("Escape");
  await expect(page.getByRole("alert")).toHaveCount(0);
});

test("renders Google Docs visual list grids, skips empty lines in lists, and exposes spacing, indent and page numbers", async ({ page, request }, info) => {
  try {
    await openProduct(page, "Docs");
    await page.getByRole("button", { name: /Blank document/ }).click();
    await saved(page);

    const canvas = page.locator(".univer-host canvas:visible").last();
    await canvas.click({ position: { x: 320, y: 120 } });

    // Toolbar button tooltips carry keyboard shortcuts via data-tooltip with no native title leak.
    const boldBtn = page.getByRole("button", { name: "Bold", exact: true });
    const bulletBtn = page.getByRole("button", { name: "Bulleted list", exact: true });
    await expect(boldBtn).toHaveAttribute("data-tooltip", /Bold \(.+\)/);
    await expect(boldBtn).not.toHaveAttribute("title");
    await expect(bulletBtn).toHaveAttribute("data-tooltip", /Bulleted list \(.+\)/);
    await expect(bulletBtn).not.toHaveAttribute("title");

    // Bulleted list dropdown opens a 3x2 visual preset grid rather than text labels.
    await page.getByRole("button", { name: "Bulleted list: more options", exact: true }).click();
    const bulletGrid = page.locator(".ow-preset-grid");
    await expect(bulletGrid).toBeVisible();
    const bulletTiles = bulletGrid.locator(".ow-preset-tile");
    await expect(bulletTiles).toHaveCount(6);
    await expect(bulletTiles.first()).toHaveAttribute("aria-label", "Filled circles");
    await expect(bulletTiles.first()).toHaveAttribute("data-tooltip", "Filled circles");
    await expect(bulletTiles.first()).not.toHaveAttribute("title");
    await expect(bulletTiles.first()).toHaveText("●○■");
    await bulletTiles.first().hover();
    await expect(page.locator(".ow-tooltip")).toHaveText("Filled circles", { timeout: 5_000 });
    await info.attach("docs-bullet-grid-en", { body: await page.screenshot(), contentType: "image/png" });
    await page.keyboard.press("Escape");

    // Numbered list dropdown opens a 3x2 visual preset grid.
    await page.getByRole("button", { name: "Numbered list: more options", exact: true }).click();
    const orderGrid = page.locator(".ow-preset-grid");
    await expect(orderGrid).toBeVisible();
    const orderTiles = orderGrid.locator(".ow-preset-tile");
    await expect(orderTiles).toHaveCount(6);
    await expect(orderTiles.nth(2)).toHaveText("1.1.1.1.1.1.");
    await page.keyboard.press("Escape");

    // Format › Bullets & numbering › Bulleted list submenu renders the same 3x2 visual grid.
    await page.getByRole("menubar").getByRole("menuitem", { name: "Format", exact: true }).click();
    await page.getByRole("menu").locator(".ow-menu-label").getByText("Bullets & numbering", { exact: true }).hover();
    await page.getByRole("menu").locator(".ow-menu-label").getByText("Bulleted list", { exact: true }).hover();
    await expect(page.locator(".ow-preset-grid .ow-preset-tile")).toHaveCount(6);
    await expect(page.locator(".ow-preset-grid .ow-preset-tile").first()).not.toHaveAttribute("title");
    await page.keyboard.press("Escape");
    await page.keyboard.press("Escape");
    await page.keyboard.press("Escape");
    await expect(page.getByRole("menu")).toHaveCount(0);

    // Multi-paragraph selection with blank lines skips empty lines when applying bulleted or numbered lists.
    await canvas.click({ position: { x: 320, y: 120 } });
    await page.keyboard.type("First requirement");
    await page.keyboard.press("Enter");
    await page.keyboard.type("Second requirement");
    await page.keyboard.press("Enter");
    await page.keyboard.press("Enter");
    await page.keyboard.type("Third requirement");
    await page.keyboard.press("Enter");
    await page.keyboard.press("Enter");
    await page.keyboard.type("Fourth requirement");

    await menu(page, "Edit", "Select all");
    await bulletBtn.click();
    await expect(bulletBtn).toHaveAttribute("aria-pressed", "true");

    const inspectParagraphs = (snapshot: { data: { body: { dataStream: string; paragraphs: { startIndex: number; bullet?: { listType?: string; listId?: string } }[] } } }) => {
      const paragraphs = snapshot.data.body.paragraphs;
      const stream = snapshot.data.body.dataStream;
      return paragraphs.map((paragraph, index) => {
        const start = index > 0 ? paragraphs[index - 1].startIndex + 1 : 0;
        return { text: stream.slice(start, paragraph.startIndex).trim(), listType: paragraph.bullet?.listType, listId: paragraph.bullet?.listId };
      });
    };

    const bulleted = inspectParagraphs(await downloadSnapshot(page));
    expect(bulleted.filter((p) => p.text.length > 0)).toHaveLength(4);
    expect(bulleted.filter((p) => p.text.length > 0).every((p) => p.listType === "BULLET_LIST")).toBe(true);
    expect(bulleted.filter((p) => p.text.length === 0).length).toBeGreaterThanOrEqual(2);
    expect(bulleted.filter((p) => p.text.length === 0).every((p) => !p.listType)).toBe(true);
    await info.attach("docs-bullet-no-empty-lines", { body: await page.screenshot(), contentType: "image/png" });

    // Choosing a numbered preset from the 3x2 grid keeps empty lines unnumbered and shares one listId.
    await page.getByRole("button", { name: "Numbered list: more options", exact: true }).click();
    await page.locator(".ow-preset-grid .ow-preset-tile").nth(2).click();
    await expect(page.getByRole("button", { name: "Numbered list", exact: true })).toHaveAttribute("aria-pressed", "true");

    const ordered = inspectParagraphs(await downloadSnapshot(page));
    const orderedNonEmpty = ordered.filter((p) => p.text.length > 0);
    expect(orderedNonEmpty.every((p) => p.listType === "ORDER_LIST_2")).toBe(true);
    expect(new Set(orderedNonEmpty.map((p) => p.listId)).size).toBe(1);
    expect(ordered.filter((p) => p.text.length === 0).every((p) => !p.listType)).toBe(true);

    // Toggling off clears the list cleanly.
    await page.getByRole("button", { name: "Numbered list", exact: true }).click();
    await expect(page.getByRole("button", { name: "Numbered list", exact: true })).toHaveAttribute("aria-pressed", "false");

    // Align opens a horizontal 4-icon strip, line spacing sets Double + space before, and plain-paragraph indent works.
    await page.getByRole("button", { name: "Align", exact: true }).click();
    await expect(page.locator(".ow-tool-row .ow-row-item")).toHaveCount(4);
    await page.getByRole("menuitemcheckbox", { name: "Center", exact: true }).click();

    await page.getByRole("button", { name: "Line & paragraph spacing", exact: true }).click();
    await page.getByRole("menuitemcheckbox", { name: "Double", exact: true }).click();
    await page.getByRole("button", { name: "Line & paragraph spacing", exact: true }).click();
    await page.getByRole("menuitem", { name: "Add space before paragraph", exact: true }).click();

    await page.getByRole("button", { name: "Increase indent", exact: true }).click();
    const formatted = await downloadSnapshot(page);
    const firstStyle = formatted.data.body.paragraphs[0].paragraphStyle;
    expect(firstStyle.horizontalAlign).toBe(2);
    expect(firstStyle.lineSpacing).toBe(2);
    expect(firstStyle.spaceAbove?.v).toBe(10);
    expect(firstStyle.indentStart?.v).toBe(36);

    // Page numbers inserts a dynamic PAGE field into the footer.
    await menu(page, "Insert", "Page elements", "Page numbers", "Bottom of page (footer)");
    const withPageNumber = await downloadSnapshot(page);
    const footers = Object.values(withPageNumber.data.footers ?? {}) as { body?: { customRanges?: { properties?: { fieldType?: string } }[] } }[];
    expect(footers.some((footer) => footer.body?.customRanges?.some((range) => range.properties?.fieldType === "PAGE"))).toBe(true);

    // In Chinese, the bulleted list dropdown renders the 3x2 visual grid with no visible Chinese labels.
    await menu(page, "File", "Language", "简体中文");
    await expect(page.getByRole("menubar").getByRole("menuitem", { name: "格式", exact: true })).toBeVisible({ timeout: 60_000 });
    await page.getByRole("button", { name: /项目符号列表/ }).nth(1).click();
    const zhGrid = page.locator(".ow-preset-grid");
    await expect(zhGrid).toBeVisible();
    await expect(zhGrid).not.toContainText("实心圆点");
    await expect(zhGrid.locator(".ow-preset-tile").first()).toHaveAttribute("aria-label", "实心圆点");
    await expect(zhGrid.locator(".ow-preset-tile").first()).toHaveAttribute("data-tooltip", "实心圆点");
    await expect(zhGrid.locator(".ow-preset-tile").first()).not.toHaveAttribute("title");
    await info.attach("docs-bullet-grid-zh", { body: await page.screenshot(), contentType: "image/png" });
  } finally {
    await resetPreferences({ request });
  }
});

test("writes a smart doc on one page without page-only entries", async ({ page }) => {
  await openProduct(page, "Smart Docs");
  await expect(page).toHaveTitle("Smart Docs");
  await page.getByRole("button", { name: /Blank smart doc/ }).click();
  await saved(page);
  await page.locator(".univer-host canvas:visible").last().click({ position: { x: 600, y: 200 } });
  await page.keyboard.type("Notes that flow without page breaks");
  // Columns need a document without pages; footnotes and breaks need pages and are left out here.
  await menu(page, "Format", "Columns", "Two columns");
  await expect(page.getByRole("alert")).toHaveCount(0);
  await page.getByRole("menubar").getByRole("menuitem", { name: "Insert", exact: true }).click();
  await expect(page.getByRole("menu").locator(".ow-menu-label").getByText("Image", { exact: true })).toBeVisible();
  for (const absent of ["Footnote", "Break", "Table of contents", "Page elements"]) {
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
  await page.getByRole("button", { name: /^Annual report / }).click();
  await saved(page);
  // Typing in "Menus" lists the matching entries with the menu they sit in; Enter runs the first one.
  const search = page.getByRole("combobox", { name: "Search the menus" });
  await search.fill("word count");
  await expect(page.getByRole("option", { name: /Word count/ })).toContainText("Tools");
  await search.press("Enter");
  const wcDialog = page.getByRole("dialog", { name: "Word Count" });
  await expect(wcDialog).toBeVisible();
  await expect(wcDialog.getByTestId("wc-words")).not.toHaveText("0");
  await wcDialog.getByRole("button", { name: "OK", exact: true }).click();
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

test("Docs menus support rename focus, table grid, shape gallery, page elements, context-aware Format > Table, word count pill, submenu icons and Tools dialogs", async ({ page }) => {
  await openProduct(page, "Docs");
  await page.getByRole("button", { name: /Blank document/ }).click();
  await saved(page);
  const canvas = page.locator('.univer-host canvas[data-u-comp="render-canvas"]:visible').first();
  await canvas.click({ position: { x: 420, y: 180 } });
  await page.keyboard.type("Alpha beta gamma");

  // 1. File > Rename focuses and selects the full file name even when focus was in the canvas.
  await menu(page, "File", "Rename");
  const nameInput = page.getByRole("textbox", { name: "File name", exact: true });
  await expect(nameInput).toBeFocused();
  expect(await nameInput.evaluate((el: HTMLInputElement) => ({ start: el.selectionStart, end: el.selectionEnd, len: el.value.length }))).toEqual({
    start: 0, end: "Untitled document".length, len: "Untitled document".length,
  });
  await page.keyboard.type("Quarterly Spec");
  await page.keyboard.press("Enter");
  await expect(nameInput).toHaveValue("Quarterly Spec");

  // 3. View > Watermark is disabled in Docs.
  await menu(page, "View");
  await expect(page.getByRole("menuitem", { name: "Watermark", exact: true })).toHaveAttribute("aria-disabled", "true");
  await page.keyboard.press("Escape");

  // 4, 6, 8. Insert > Image has a 2-level submenu (no stray top-level Image from Drive), Content controls is disabled, Formula is absent.
  await menu(page, "Insert");
  await expect(page.locator('.ow-menu:not(.nested) .ow-menu-label').getByText("Image from Drive", { exact: true })).toHaveCount(0);
  await expect(page.locator('.ow-menu:not(.nested) .ow-menu-label').getByText("Formula", { exact: true })).toHaveCount(0);
  await expect(page.getByRole("menuitem", { name: "Content controls", exact: true })).toHaveAttribute("aria-disabled", "true");
  await page.getByRole("menuitem", { name: "Image", exact: true }).hover();
  await expect(page.locator(".ow-menu.nested .ow-menu-item .ow-menu-label")).toHaveText(["Upload from computer", "Image from Drive"]);
  await expect(page.locator(".ow-menu.nested .ow-menu-item .ow-menu-mark svg")).toHaveCount(2);
  await page.keyboard.press("Escape");
  await page.keyboard.press("Escape");

  // 12a. Format > Table is disabled when cursor is outside a table; Format > Text submenu items have icons.
  await menu(page, "Format");
  await expect(page.getByRole("menuitem", { name: "Table", exact: true })).toHaveAttribute("aria-disabled", "true");
  await page.getByRole("menuitem", { name: "Text", exact: true }).hover();
  await expect(page.locator(".ow-menu.nested .ow-menu-item .ow-menu-mark svg")).toHaveCount(7);
  await page.keyboard.press("Escape");
  await page.keyboard.press("Escape");

  // 5 & 12b. Insert > Table shows interactive grid selector, inserts table, and enables Format > Table inside the table.
  await canvas.click({ position: { x: 650, y: 180 } });
  await page.keyboard.press("Enter");
  await menu(page, "Insert", "Table");
  const cell = page.locator('.office-table-cell[data-row="3"][data-col="4"]');
  await cell.hover();
  await expect(page.locator(".office-table-size")).toHaveText("4 × 3");
  await cell.click();
  await expect(page.locator(".office-table-picker")).toHaveCount(0);
  await menu(page, "Format");
  await expect(page.getByRole("menuitem", { name: "Table", exact: true })).not.toHaveAttribute("aria-disabled", "true");
  await page.getByRole("menuitem", { name: "Table", exact: true }).hover();
  await expect(page.locator(".ow-menu.nested .ow-menu-item .ow-menu-mark svg")).toHaveCount(7);
  await page.keyboard.press("Escape");
  await page.keyboard.press("Escape");

  // 7. Insert > Drawing opens Univer's categorized shape gallery.
  await menu(page, "Insert", "Drawing");
  await expect(page.locator(".office-shape-gallery")).toBeVisible();
  await expect.poll(() => page.locator(".office-shape-gallery button").count()).toBeGreaterThan(50);
  await page.keyboard.press("Escape");
  await page.keyboard.press("Escape");

  // 9. Insert > Page elements aligns with Google Docs & Univer references (Watermark disabled, Page numbers enabled).
  await menu(page, "Insert", "Page elements");
  await expect(page.locator(".ow-menu.nested .ow-menu-item .ow-menu-label")).toHaveText([
    "Table of contents", "Header", "Footer", "Inline caption", "Cross-reference",
    "Table of captions", "Watermark", "Page numbers", "Footnote", "Endnote",
  ]);
  await expect(page.locator(".ow-menu.nested").getByRole("menuitem", { name: "Watermark", exact: true })).toHaveAttribute("aria-disabled", "true");
  await expect(page.locator(".ow-menu.nested .ow-menu-item .ow-menu-mark svg")).toHaveCount(10);
  await page.keyboard.press("Escape");
  await page.keyboard.press("Escape");

  // 13. Word count modal + live word count pill while typing.
  await menu(page, "Tools", "Word count");
  const wcDialog = page.getByRole("dialog", { name: "Word Count" });
  await expect(wcDialog.getByTestId("wc-pages")).toHaveText("1");
  await expect(wcDialog.getByTestId("wc-words")).toHaveText("3");
  await wcDialog.getByLabel("Display word count while typing").check();
  await wcDialog.getByRole("button", { name: "OK", exact: true }).click();
  const pill = page.getByTestId("office-word-count-pill");
  await expect(pill).toContainText("3 words");
  await pill.getByRole("button").click();
  await page.getByRole("button", { name: "Hide word count", exact: true }).click();
  await expect(pill).toHaveCount(0);

  // 14. Tools: Accessibility is disabled (SDK unsupported); Notification settings aligns with Google Docs radios;
  // Translate document shows language dropdown (hiding empty glossary); Spelling and grammar opens non-modal review panel.
  await page.getByRole("menubar").getByRole("menuitem", { name: "Tools", exact: true }).click();
  await expect(page.getByRole("menuitem", { name: "Accessibility", exact: true })).toHaveAttribute("aria-disabled", "true");
  await page.getByRole("menuitem", { name: "Notification settings", exact: true }).click();
  const notifDialog = page.getByRole("dialog", { name: "Notification settings" });
  await expect(notifDialog).toBeVisible();
  await notifDialog.getByRole("radio", { name: /All comments/ }).check();
  await notifDialog.getByRole("radio", { name: /Added or removed content/ }).check();
  await notifDialog.getByRole("button", { name: "OK", exact: true }).click();
  await expect(notifDialog).toHaveCount(0);
  // Reopen and verify persisted per-file notification choices.
  await menu(page, "Tools", "Notification settings");
  const notifReopened = page.getByRole("dialog", { name: "Notification settings" });
  await expect(notifReopened.getByRole("radio", { name: /All comments/ })).toBeChecked();
  await expect(notifReopened.getByRole("radio", { name: /Added or removed content/ })).toBeChecked();
  await page.keyboard.press("Escape");

  // Translate document uses target language dropdown and hides glossary field when org has no glossaries.
  await menu(page, "Tools", "Translate document");
  const translateDialog = page.getByRole("dialog", { name: "Translate document" });
  await expect(translateDialog.getByLabel("Target language")).toBeVisible();
  await expect(translateDialog.getByLabel("Organization glossary (optional)")).toHaveCount(0);
  await page.keyboard.press("Escape");

  // Spelling and grammar opens non-modal right-side review panel with wavy underlines and Accept/Ignore controls.
  await page.route("**/workspace-api/capabilities?availability=*office.doc.proofread*", route => route.fulfill({
    json: [{ id: "office.doc.proofread", availability: { state: "ready" } }],
  }));
  await page.route("**/workspace-api/capabilities/office.doc.proofread", route => route.fulfill({
    json: {
      applied: false,
      revision: 1,
      changed: true,
      correctedText: "Alpha beta gamma",
      suggestions: [
        { id: "s1", category: "spelling", original: "Alpha", replacement: "Alfa", explanation: "Check spelling." },
        { id: "s2", category: "grammar", original: "gamma", replacement: "Gamma", explanation: "Capitalize term." },
      ],
    },
  }));
  await menu(page, "Tools", "Spelling and grammar");
  const proofPanel = page.getByTestId("office-proofread-panel");
  await expect(proofPanel).toBeVisible();
  await expect(proofPanel.getByTestId("proofread-counter")).toHaveText("1 of 2");
  await proofPanel.getByRole("button", { name: "Next suggestion", exact: true }).click();
  await expect(proofPanel.getByTestId("proofread-counter")).toHaveText("2 of 2");
  await proofPanel.getByRole("button", { name: "Ignore", exact: true }).click();
  await expect(proofPanel.getByTestId("proofread-counter")).toHaveText("1 of 1");
  await proofPanel.getByRole("button", { name: "Close", exact: true }).click();
  await expect(proofPanel).toHaveCount(0);
});

test("Slides supports 4 playback modes, selection-aware spacing and formatting, toolbar Image menu, Background panel, Arrange distinction, rename and whole-Office Select All protection", async ({ page }) => {
  await openProduct(page, "Slides");
  await page.getByRole("button", { name: /^Monthly business review/ }).click();
  await saved(page);

  // 1a. Mod+A before focusing canvas must never highlight editor header/menu/toolbar DOM.
  await page.keyboard.press("ControlOrMeta+a");
  expect(await page.evaluate(() => window.getSelection()?.toString() ?? "")).toBe("");

  // 2. Slideshow split button opens all 4 SDK playback modes; primary button and Play from beginning start presentation.
  await page.getByRole("button", { name: "Slideshow: more options", exact: true }).click();
  await expect(page.getByRole("menu", { name: "Slideshow" }).getByRole("menuitem")).toHaveText([
    "Play from beginning",
    "Play from current slide",
    "Dual-screen from beginning",
    "Dual-screen from current slide",
  ]);
  await page.getByRole("menuitem", { name: "Play from beginning", exact: true }).click();
  const exit = page.getByText("Exit", { exact: true });
  await expect(exit).toBeVisible();
  await exit.click();
  await expect(exit).toHaveCount(0);

  // View menu exposes the 4-mode Slideshow submenu, enabled Presenter view, and disabled Watermark (3).
  await menu(page, "View");
  await expect(page.getByRole("menuitem", { name: "Presenter view", exact: true })).not.toHaveAttribute("aria-disabled", "true");
  await expect(page.getByRole("menuitem", { name: "Watermark", exact: true })).toHaveAttribute("aria-disabled", "true");
  await page.getByRole("menuitem", { name: "Slideshow", exact: true }).hover();
  await expect(page.locator(".ow-menu.nested .ow-menu-item .ow-menu-label")).toHaveText([
    "Play from beginning",
    "Play from current slide",
    "Dual-screen from beginning",
    "Dual-screen from current slide",
  ]);
  await page.keyboard.press("Escape");
  await page.keyboard.press("Escape");

  // 2b. Dual-screen audience URL (?playMode=1) hides editor header and toolbar chrome.
  const audiencePage = await page.context().newPage();
  const audienceUrl = new URL(page.url());
  audienceUrl.searchParams.set("playMode", "1");
  await audiencePage.goto(audienceUrl.toString());
  await expect(audiencePage.locator(".univer-host")).toBeVisible();
  await expect(audiencePage.locator(".editor-header")).toBeHidden();
  await expect(audiencePage.locator(".ow-toolbar-bar")).toHaveCount(0);
  await audiencePage.close();

  // 4. Toolbar Image button opens upload + Drive menu matching Insert > Image.
  await page.getByRole("button", { name: "Image", exact: true }).click();
  await expect(page.getByRole("menu", { name: "Image" }).getByRole("menuitem")).toHaveText([
    "Upload from computer",
    "Image from Drive",
  ]);
  await page.keyboard.press("Escape");

  // 6. File > Rename focuses and selects the full presentation title.
  await menu(page, "File", "Rename");
  const nameInput = page.getByRole("textbox", { name: "File name", exact: true });
  await expect(nameInput).toBeFocused();
  await page.keyboard.type("Quarterly Deck");
  await page.keyboard.press("Enter");
  await expect(nameInput).toHaveValue("Quarterly Deck");

  // 9 & 10. Start a fresh blank slide: Theme is removed from toolbar and disabled in Slide menu; Background opens the panel;
  // selection-dependent formatting and Arrange items stay disabled until objects are selected.
  await page.getByRole("button", { name: "New slide", exact: true }).click();
  await expect(page.getByRole("combobox", { name: "Theme", exact: true })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Theme", exact: true })).toHaveCount(0);
  await menu(page, "Slide");
  await expect(page.getByRole("menuitem", { name: "Change theme", exact: true })).toHaveAttribute("aria-disabled", "true");
  await page.keyboard.press("Escape");

  await expect(page.getByRole("button", { name: "Bold", exact: true })).toBeDisabled();
  await expect(page.getByRole("button", { name: "Line & paragraph spacing", exact: true })).toBeDisabled();
  await expect(page.getByRole("button", { name: "Insert link", exact: true })).toBeDisabled();
  await expect(page.getByRole("button", { name: "Background", exact: true })).toBeEnabled();
  await page.getByRole("button", { name: "Background", exact: true }).click();
  await expect(page.locator('[data-u-comp="sidebar"]')).toBeVisible();
  await page.locator('[data-u-comp="sidebar"] button').first().click();

  await menu(page, "Format");
  await expect(page.getByRole("menuitem", { name: "Text", exact: true })).toHaveAttribute("aria-disabled", "true");
  await expect(page.getByRole("menuitem", { name: "Line & paragraph spacing", exact: true })).toHaveAttribute("aria-disabled", "true");
  await expect(page.getByRole("menuitem", { name: "Format options", exact: true })).toHaveAttribute("aria-disabled", "true");
  await page.keyboard.press("Escape");

  // 5 & 8. Insert 1 text box and select it: text controls + Line & paragraph spacing + Center on page activate,
  // while Distribute stays disabled (< 3 objects) and Align / Distribute / Center on page use distinct icons.
  await page.getByRole("button", { name: "Text box", exact: true }).click();
  await page.keyboard.press("ControlOrMeta+a");
  expect(await page.evaluate(() => window.getSelection()?.toString() ?? "")).toBe("");

  await expect(page.getByRole("button", { name: "Bold", exact: true })).toBeEnabled();
  await expect(page.getByRole("button", { name: "Line & paragraph spacing", exact: true })).toBeEnabled();
  await page.getByRole("button", { name: "Line & paragraph spacing", exact: true }).click();
  await page.getByRole("menuitemcheckbox", { name: "Double", exact: true }).click();
  await page.getByRole("button", { name: "Line & paragraph spacing", exact: true }).click();
  await page.getByRole("menuitem", { name: "Add space before paragraph", exact: true }).click();

  const spaced = await downloadSnapshot(page);
  const lastSlide = spaced.data.slides[spaced.data.slideOrder.at(-1)];
  const paragraphs = Object.values(lastSlide.elements as Record<string, { shapeData?: { shapeText?: { dataModel?: { doc?: { body?: { paragraphs?: { paragraphStyle?: { lineSpacing?: number; spaceAbove?: { v?: number } } }[] } } } } } }>)
    .flatMap((el) => el.shapeData?.shapeText?.dataModel?.doc?.body?.paragraphs ?? []);
  expect(paragraphs.some((p) => p.paragraphStyle?.lineSpacing === 2 && p.paragraphStyle?.spaceAbove?.v === 10)).toBe(true);

  await menu(page, "Arrange");
  const alignItem = page.getByRole("menuitem", { name: "Align", exact: true });
  const distributeItem = page.getByRole("menuitem", { name: "Distribute", exact: true });
  const centerItem = page.getByRole("menuitem", { name: "Center on page", exact: true });
  await expect(alignItem).not.toHaveAttribute("aria-disabled", "true");
  await expect(centerItem).not.toHaveAttribute("aria-disabled", "true");
  await expect(distributeItem).toHaveAttribute("aria-disabled", "true");
  const iconPaths = await Promise.all([alignItem, distributeItem, centerItem].map((item) => item.locator("svg path").first().getAttribute("d")));
  expect(new Set(iconPaths).size).toBe(3);
  await page.keyboard.press("Escape");

  // With 3 objects selected via Mod+A, Distribute activates while chrome DOM stays unselected.
  await page.getByRole("button", { name: "Shape", exact: true }).click();
  await page.getByRole("button", { name: "Shape", exact: true }).click();
  await page.keyboard.press("ControlOrMeta+a");
  expect(await page.evaluate(() => window.getSelection()?.toString() ?? "")).toBe("");
  await menu(page, "Arrange");
  await expect(page.getByRole("menuitem", { name: "Distribute", exact: true })).not.toHaveAttribute("aria-disabled", "true");
  await page.keyboard.press("Escape");

  // 1b. Whole-Office Mod+A protection also holds in Docs and Sheets before canvas focus.
  await openProduct(page, "Docs");
  await page.getByRole("button", { name: /Blank document/ }).click();
  await saved(page);
  await page.keyboard.press("ControlOrMeta+a");
  expect(await page.evaluate(() => window.getSelection()?.toString() ?? "")).toBe("");

  await openProduct(page, "Sheets");
  await page.getByRole("button", { name: /Blank spreadsheet/ }).click();
  await saved(page);
  await page.keyboard.press("ControlOrMeta+a");
  expect(await page.evaluate(() => window.getSelection()?.toString() ?? "")).toBe("");
});
