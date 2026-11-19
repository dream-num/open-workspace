import { expect, test, type Page } from "@playwright/test";
import { readFile } from "node:fs/promises";

const navigation = (page: Page, name: string) => page.getByRole("navigation").getByRole("link", { name, exact: true });
const actions = (page: Page, name: string) => page.getByLabel(`Actions for ${name}`, { exact: true });
const saved = (page: Page) => expect(page.getByRole("status")).toContainText("Saved locally");

/** Runs a menu entry by its visible path, for example `menu(page, "Insert", "Chart", "Column chart")`. */
async function menu(page: Page, ...path: string[]) {
  const [top, ...rest] = path;
  await page.getByRole("menubar").getByRole("menuitem", { name: top, exact: true }).click();
  // Entries are matched by their label alone: the accessible name of some also carries the shortcut.
  for (const name of rest) await page.getByRole("menu").locator(".ow-menu-label").getByText(name, { exact: true }).last().click();
}
const resource = (snapshot: { data: { resources?: { name: string; data: string }[] } }, name: string) =>
  snapshot.data.resources?.find((entry) => entry.name === name)?.data ?? "";

async function downloadSnapshot(page: Page) {
  const pending = page.waitForEvent("download");
  await page.getByRole("button", { name: "Download snapshot" }).click();
  const download = await pending;
  return JSON.parse(await readFile(await download.path(), "utf8"));
}

test("organizes local files across folders, search, recent, and trash", async ({ page }) => {
  await page.goto("/");
  await expect(page.getByRole("heading", { name: "Your workspace" })).toBeVisible();
  await page.getByLabel("Create or upload").click();
  await page.getByRole("button", { name: "New folder" }).click();
  await page.getByLabel("Name", { exact: true }).fill("QA Archive");
  await page.getByRole("button", { name: "Create folder" }).click();
  await page.getByRole("link", { name: "Open QA Archive", exact: true }).click();
  await expect(page.getByRole("heading", { name: "QA Archive" })).toBeVisible();

  await page.locator("input[type=file]").setInputFiles({
    name: "workspace-test.txt", mimeType: "text/plain", buffer: Buffer.from("Test upload"),
  });
  await page.getByRole("link", { name: "Open workspace-test.txt" }).click();
  await expect(page.getByRole("heading", { name: "workspace-test.txt" })).toBeVisible();
  const pending = page.waitForEvent("download");
  await page.getByRole("button", { name: "Download", exact: true }).click();
  expect(await readFile(await (await pending).path(), "utf8")).toBe("Test upload");
  await page.getByRole("link", { name: "Back to files" }).click();

  await actions(page, "workspace-test.txt").click();
  await page.getByRole("button", { name: "Rename", exact: true }).click();
  await page.getByLabel("Name", { exact: true }).fill("Release notes.txt");
  await page.getByRole("button", { name: "Save name" }).click();
  await actions(page, "Release notes.txt").click();
  await page.getByRole("button", { name: "Add star", exact: true }).click();
  await navigation(page, "Starred").click();
  await expect(page.getByRole("link", { name: "Open Release notes.txt" })).toBeVisible();
  await navigation(page, "Recent").click();
  await expect(page.getByRole("link", { name: "Open Release notes.txt" })).toBeVisible();

  await actions(page, "Release notes.txt").click();
  await page.getByRole("button", { name: "Move to folder" }).click();
  await page.getByLabel("Destination").selectOption({ label: "Operations" });
  await page.getByRole("button", { name: "Move", exact: true }).click();
  await navigation(page, "My files").click();
  await page.getByRole("link", { name: "Open Operations", exact: true }).click();
  await expect(page.getByRole("link", { name: "Open Release notes.txt" })).toBeVisible();

  await page.getByRole("button", { name: "List view" }).click();
  await actions(page, "Release notes.txt").click();
  await page.getByRole("button", { name: "Move to Trash" }).click();
  await navigation(page, "Trash").click();
  await actions(page, "Release notes.txt").click();
  await page.getByRole("button", { name: "Restore", exact: true }).click();
  await expect(page.getByText("Trash is empty")).toBeVisible();
  await navigation(page, "My files").click();
  await expect(page.getByRole("heading", { name: "My files" })).toBeVisible();
  await page.getByRole("searchbox", { name: "Search files" }).fill("Release notes");
  await expect(page.getByRole("link", { name: "Release notes.txt", exact: true })).toBeVisible();
  await actions(page, "Release notes.txt").click();
  await page.getByRole("button", { name: "Move to Trash" }).click();
  await navigation(page, "Trash").click();
  await actions(page, "Release notes.txt").click();
  await page.getByRole("button", { name: "Delete permanently" }).click();
  await page.getByRole("dialog").getByRole("button", { name: "Delete permanently" }).click();
  await expect(page.getByText("Trash is empty")).toBeVisible();
});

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
  await page.getByLabel("Owned by anyone").click();
  await page.getByRole("menuitemradio", { name: "Not owned by me" }).click();
  await expect(page.getByText("No spreadsheets yet")).toBeVisible();
  await page.getByLabel("Not owned by me").click();
  await page.getByRole("menuitemradio", { name: "Owned by anyone" }).click();

  await actions(page, "Roadmap").click();
  await page.getByRole("button", { name: "Rename", exact: true }).click();
  await page.getByLabel("Name", { exact: true }).fill("Roadmap 2027");
  await page.getByRole("button", { name: "Save name" }).click();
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
  await page.getByRole("button", { name: "OK" }).click();
  await expect(page.getByRole("button", { name: /Blank spreadsheet/ })).toBeVisible();

  // The file picker walks the folders; the drawer leads to the other products and to Drive.
  await page.getByRole("button", { name: "Open file picker" }).click();
  await page.getByRole("dialog").getByRole("button", { name: "Studio projects" }).click();
  await expect(page.getByRole("dialog").getByRole("link", { name: /Roadmap 2027/ })).toBeVisible();
  await page.getByRole("dialog").getByRole("button", { name: "Close" }).click();
  await page.getByRole("button", { name: "Main menu" }).click();
  await navigation(page, "Slides").click();
  await expect(page.getByRole("heading", { name: "Recent presentations" })).toBeVisible();
  await page.getByRole("button", { name: "Main menu" }).click();
  await navigation(page, "Drive").click();
  await expect(page.getByRole("heading", { name: "Your workspace" })).toBeVisible();
  await navigation(page, "Trash").click();
  await expect(page.getByText("Inventory", { exact: true })).toBeVisible();
});

test("edits and restores a spreadsheet with a live formula and custom formatting", async ({ page }) => {
  await page.goto("/");
  await navigation(page, "Sheets").click();
  await page.getByRole("button", { name: /Budget tracker/ }).click();
  await saved(page);
  const grid = page.locator(".univer-host canvas").last();
  await grid.click({ position: { x: 76, y: 35 } });
  await page.keyboard.type("Revised category");
  await page.keyboard.press("Enter");
  await grid.click({ position: { x: 76, y: 58 } });
  await page.getByRole("button", { name: "Underline", exact: true }).click();
  await page.getByRole("combobox", { name: "Font size", exact: true }).selectOption("16");
  const exported = await downloadSnapshot(page);
  expect(exported.sdk).toBe("1.5.2");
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
  await page.goto("/");
  await navigation(page, "Docs").click();
  await page.getByRole("button", { name: /Blank document/ }).click();
  await saved(page);
  await page.locator(".univer-host canvas").last().click({ position: { x: 320, y: 100 } });
  await page.getByRole("button", { name: "Bold", exact: true }).click();
  await page.keyboard.type("Workspace draft");
  const exported = await downloadSnapshot(page);
  expect(exported.data.body.dataStream).toContain("Workspace draft");
  expect(exported.data.body.textRuns.some((run: { ts: { bl?: number } }) => run.ts.bl === 1)).toBe(true);
  const editorURL = page.url();
  await page.locator(".univer-host canvas").last().click({ position: { x: 550, y: 100 } });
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
  await page.goto("/");
  await navigation(page, "Slides").click();
  await page.getByRole("button", { name: /Launch review/ }).click();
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
  await page.getByRole("button", { name: "Present", exact: true }).click();
  const exit = page.getByText("Exit", { exact: true });
  await expect(exit).toBeVisible();
  await exit.click();
  await expect(exit).toHaveCount(0);
});

test("sorts, filters and charts a spreadsheet through the application menus", async ({ page }) => {
  await page.goto("/");
  await navigation(page, "Sheets").click();
  await page.getByRole("button", { name: /Blank spreadsheet/ }).click();
  await saved(page);
  const grid = page.locator(".univer-host canvas").last();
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
  await page.goto("/");
  await navigation(page, "Docs").click();
  await page.getByRole("button", { name: /Blank document/ }).click();
  await saved(page);
  await page.locator(".univer-host canvas").last().click({ position: { x: 600, y: 200 } });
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
});

test("imports and exports Office files through the workspace server", async ({ page, request }) => {
  const status = await request.get("/workspace-api/server").then((response) => response.json());
  expect(status.ok).toBe(true);
  await page.goto("/#/sheet");
  await page.getByRole("button", { name: /Blank spreadsheet/ }).click();
  await saved(page);

  // Import converts the file on the server and opens the result as a new spreadsheet named after it.
  const chooser = page.waitForEvent("filechooser");
  await menu(page, "File", "Import");
  await (await chooser).setFiles({
    name: "stock.csv", mimeType: "text/csv", buffer: Buffer.from("Item,Quantity\nPens,82\nCards,42\n"),
  });
  await expect(page.getByLabel("File name")).toHaveValue("stock");
  await saved(page);
  const imported = await downloadSnapshot(page);
  const sheet = imported.data.sheets[imported.data.sheetOrder[0]];
  expect(sheet.cellData[1][0].v).toBe("Pens");
  expect(Number(sheet.cellData[2][1].v)).toBe(42);

  // Without a server license the SDK allows ten exports a month; the export is checked while quota remains.
  if (status.exportQuota?.remaining !== 0) {
    const pending = page.waitForEvent("download");
    await menu(page, "File", "Download", "Microsoft Excel (.xlsx)");
    const file = await pending;
    expect(file.suggestedFilename()).toBe("stock.xlsx");
    expect((await readFile(await file.path())).subarray(0, 2).toString()).toBe("PK");
  }
  await expect(page.getByRole("alert")).toHaveCount(0);
});

test("creates and restores a Base, a Board and a PDF", async ({ page }) => {
  for (const [section, blank, kind] of [["Base", /Blank base/, "base"], ["Board", /Blank board/, "board"], ["PDF", /Blank PDF/, "pdf"]] as const) {
    await page.goto("/");
    await navigation(page, section).click();
    await page.getByRole("button", { name: blank }).click();
    await saved(page);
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
    // The inserted page and text box roughly double the size of an empty PDF snapshot.
    if (kind === "pdf") expect(JSON.stringify(restored.data).length).toBeGreaterThan(2000);
    await expect(page.getByRole("alert")).toHaveCount(0);
  }
});
