import { expect, test, type APIRequestContext, type Page } from "@playwright/test";
import { readFile } from "node:fs/promises";

const navigation = (page: Page, name: string) => page.getByRole("navigation").getByRole("link", { name, exact: true });
/** A link of the Drive side column. */
const side = (page: Page, name: string) => page.getByRole("navigation", { name: "Drive" }).getByRole("link", { name, exact: true });
/** A file or folder in Drive's grid layout. One click selects it and a double click opens it, as in Google Drive. */
const cell = (page: Page, name: string) => page.getByRole("gridcell", { name, exact: true });
const row = (page: Page, name: string) => page.getByRole("row", { name, exact: true });
const actions = (page: Page, name: string) => page.getByLabel(`Actions for ${name}`, { exact: true });
const menuItem = (page: Page, name: string) => page.getByRole("menuitem", { name, exact: true });
// The end-to-end tests run with the workspace server, which is where the files are then kept.
const SERVER = "http://127.0.0.1:3010";
const saved = (page: Page, timeout?: number) => expect(page.getByRole("status")).toContainText("Saved to Drive", { timeout });
// Each case starts from a workspace without files; its browser then moves in the sample files it starts with.
test.beforeEach(async ({ request }) => { expect((await request.post(`${SERVER}/workspace-api/testing/reset`)).status()).toBe(204); });

/** Goes from Drive to a product's home page through the apps launcher. */
async function openProduct(page: Page, name: string) {
  await page.goto("/");
  await page.getByLabel("Apps").click();
  await page.locator(".apps-card").getByRole("link", { name, exact: true }).click();
}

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
  await menu(page, "File", "Download", "Univer snapshot (.univer.json)");
  const download = await pending;
  return JSON.parse(await readFile(await download.path(), "utf8"));
}

test("organizes local files across folders, search, recent, and trash", async ({ page }) => {
  await page.goto("/");
  await expect(page.getByRole("heading", { name: "Welcome to Drive" })).toBeVisible();
  await side(page, "My files").click();
  await page.getByRole("button", { name: "New", exact: true }).click();
  await menuItem(page, "New folder").click();
  await page.getByLabel("Name", { exact: true }).fill("QA Archive");
  await page.getByRole("button", { name: "Create", exact: true }).click();
  await cell(page, "QA Archive").dblclick();
  await expect(page.getByRole("heading", { name: "QA Archive" })).toBeVisible();

  await page.getByLabel("File upload").setInputFiles({
    name: "workspace-test.txt", mimeType: "text/plain", buffer: Buffer.from("Test upload"),
  });
  // An upload opens in the Drive viewer, which shows text files and returns to the folder it was opened from.
  await cell(page, "workspace-test.txt").dblclick();
  await expect(page.getByRole("heading", { name: "workspace-test.txt" })).toBeVisible();
  await expect(page.locator(".dv-paper pre")).toHaveText("Test upload");
  const pending = page.waitForEvent("download");
  await page.getByRole("button", { name: "Download", exact: true }).click();
  expect(await readFile(await (await pending).path(), "utf8")).toBe("Test upload");
  await page.getByRole("link", { name: "Close" }).click();
  await expect(page.getByRole("heading", { name: "QA Archive" })).toBeVisible();

  // The menu of a file opens from its button and from a right click.
  await actions(page, "workspace-test.txt").click();
  await menuItem(page, "Rename").click();
  await page.getByLabel("Name", { exact: true }).fill("Release notes.txt");
  await page.getByRole("button", { name: "OK", exact: true }).click();
  await cell(page, "Release notes.txt").click({ button: "right" });
  await menuItem(page, "Organize").hover();
  await menuItem(page, "Add to starred").click();
  await side(page, "Starred").click();
  await expect(cell(page, "Release notes.txt")).toBeVisible();
  await side(page, "Recent").click();
  await expect(cell(page, "Release notes.txt")).toBeVisible();

  // Moving browses the folders: back from the current folder to My files, then into the destination.
  await actions(page, "Release notes.txt").click();
  await menuItem(page, "Organize").hover();
  await menuItem(page, "Move").click();
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("button", { name: "Back" }).click();
  await dialog.getByRole("option", { name: "Operations" }).click();
  await dialog.getByRole("button", { name: "Move", exact: true }).click();
  await side(page, "My files").click();
  await cell(page, "Operations").dblclick();
  await expect(cell(page, "Release notes.txt")).toBeVisible();

  // In the list layout a row is selected with a click; Delete moves the selection to the trash.
  await page.getByRole("radio", { name: "List layout" }).click();
  await row(page, "Release notes.txt").click();
  await expect(page.getByRole("toolbar")).toContainText("1 selected");
  await page.keyboard.press("Delete");
  await expect(page.getByRole("status")).toContainText("File moved to trash");
  await side(page, "Trash").click();
  await row(page, "Release notes.txt").click();
  await page.getByRole("toolbar").getByRole("button", { name: "Restore" }).click();
  await expect(page.getByText("Trash is empty")).toBeVisible();
  await side(page, "My files").click();
  await expect(page.getByRole("heading", { name: "My files" })).toBeVisible();
  await page.getByRole("searchbox", { name: "Search in Drive" }).fill("Release notes");
  await expect(row(page, "Release notes.txt")).toBeVisible();
  await actions(page, "Release notes.txt").click();
  await menuItem(page, "Move to trash").click();
  await side(page, "Trash").click();
  await actions(page, "Release notes.txt").click();
  await menuItem(page, "Delete forever").click();
  await dialog.getByRole("button", { name: "Delete forever" }).click();
  await expect(page.getByText("Trash is empty")).toBeVisible();
});

// A 2 × 2 PNG, enough for the browser to decode and draw a thumbnail from.
const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAEklEQVR4XmN0av3CwMDAxAAGABQ8Ab/CZoIlAAAAAElFTkSuQmCC", "base64");

test("previews uploaded files and groups files in projects", async ({ page }) => {
  await page.goto("/#/files");
  await page.getByLabel("File upload").setInputFiles([
    { name: "notes.md", mimeType: "", buffer: Buffer.from("# Release notes\n\n- [x] Import\n\n| Format | Export |\n| --- | --- |\n| xlsx | yes |\n") },
    { name: "pixel.png", mimeType: "image/png", buffer: png },
    { name: "archive.bin", mimeType: "application/octet-stream", buffer: Buffer.from([0, 1, 2, 3]) },
  ]);
  await expect(page.getByRole("status")).toContainText("3 files uploaded");
  // The picture is its own thumbnail, and the Type chip narrows the list to pictures.
  await expect(cell(page, "pixel.png").locator(".dr-card-thumb img")).toBeVisible();
  await page.getByRole("button", { name: "Type", exact: true }).click();
  await page.getByRole("menuitemradio", { name: "Photos & images" }).click();
  await expect(page.getByRole("gridcell")).toHaveCount(1);
  await page.getByRole("button", { name: "Clear Type filter" }).click();

  // Markdown is rendered with tables and task lists; a file without a viewer offers its download.
  await cell(page, "notes.md").dblclick();
  await expect(page.locator(".dv-prose h1")).toHaveText("Release notes");
  await expect(page.locator(".dv-prose td").first()).toHaveText("xlsx");
  await expect(page.locator(".dv-prose input[type=checkbox]")).toBeChecked();
  await expect(page).toHaveTitle("notes.md - Open Drive");
  await page.getByRole("link", { name: "Close" }).click();
  await cell(page, "pixel.png").dblclick();
  await expect(page.locator(".dv-stage img")).toBeVisible();
  await page.getByRole("link", { name: "Close" }).click();
  await cell(page, "archive.bin").dblclick();
  await expect(page.getByText("No preview available")).toBeVisible();
  await page.getByRole("link", { name: "Close" }).click();

  // Dragging a file onto a folder moves it there.
  await cell(page, "archive.bin").dragTo(cell(page, "Operations"));
  await expect(page.getByRole("status")).toContainText("File moved");
  await expect(cell(page, "archive.bin")).toHaveCount(0);

  // A project is a top-level container next to My files, with its own folders.
  await side(page, "Projects").click();
  await expect(page.getByText("No projects yet")).toBeVisible();
  await page.getByRole("button", { name: "New", exact: true }).click();
  await menuItem(page, "New project").click();
  await page.getByLabel("Name", { exact: true }).fill("Website relaunch");
  await page.getByRole("button", { name: "Create", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Website relaunch", level: 1 })).toBeVisible();
  await page.getByRole("button", { name: "New", exact: true }).click();
  await menuItem(page, "New folder").click();
  await page.getByLabel("Name", { exact: true }).fill("Assets");
  await page.getByRole("button", { name: "Create", exact: true }).click();
  await cell(page, "Assets").dblclick();
  await expect(page.getByRole("navigation", { name: "Folder" })).toHaveText("ProjectsWebsite relaunchAssets");
  await expect(side(page, "Website relaunch")).toHaveAttribute("aria-current", "page");

  // Files move into a project or one of its folders; My files does not list the project itself.
  await side(page, "My files").click();
  await expect(cell(page, "Website relaunch")).toHaveCount(0);
  await cell(page, "notes.md").click({ button: "right" });
  await menuItem(page, "Organize").hover();
  await menuItem(page, "Move").click();
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("button", { name: "Back" }).click();
  await dialog.getByRole("option", { name: "Website relaunch" }).click();
  await dialog.getByRole("option", { name: "Assets" }).click();
  await dialog.getByRole("button", { name: "Move", exact: true }).click();
  await side(page, "Website relaunch").click();
  await cell(page, "Assets").dblclick();
  await expect(cell(page, "notes.md")).toBeVisible();

  // A project cannot be moved; trashing it takes its files along, and Undo brings it back.
  await side(page, "Projects").click();
  await cell(page, "Website relaunch").click({ button: "right" });
  await menuItem(page, "Organize").hover();
  await expect(menuItem(page, "Move")).toBeDisabled();
  // While a submenu is open the pointer may cross the menu on its way to it without the entries under its path
  // reacting. Moving off that path, as a person does to choose another entry, lets them react again.
  const trash = (await menuItem(page, "Move to trash").boundingBox())!;
  await page.mouse.move(trash.x + 24, trash.y + trash.height / 2);
  await menuItem(page, "Move to trash").click();
  await expect(page.getByText("No projects yet")).toBeVisible();
  await page.getByRole("searchbox", { name: "Search in Drive" }).fill("notes.md");
  await expect(page.getByText("No matching files")).toBeVisible();
  await page.getByRole("status").getByRole("button", { name: "Undo" }).click();
  await expect(cell(page, "notes.md")).toBeVisible();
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
  await page.getByRole("dialog").getByRole("button", { name: "Studio projects" }).click();
  await expect(page.getByRole("dialog").getByRole("link", { name: /Roadmap 2027/ })).toBeVisible();
  await page.getByRole("dialog").getByRole("button", { name: "Cancel" }).click();
  await page.getByRole("button", { name: "Main menu" }).click();
  await navigation(page, "Slides").click();
  await expect(page.getByRole("heading", { name: "Recent presentations" })).toBeVisible();
  await page.getByRole("button", { name: "Main menu" }).click();
  await navigation(page, "Drive").click();
  await expect(page.getByRole("heading", { name: "Welcome to Drive" })).toBeVisible();
  await side(page, "Trash").click();
  await expect(cell(page, "Inventory")).toBeVisible();
});

test("edits and restores a spreadsheet with a live formula and custom formatting", async ({ page }) => {
  await openProduct(page, "Sheets");
  await page.getByRole("button", { name: /^Budget tracker/ }).click();
  await saved(page);
  const grid = page.locator(".univer-host canvas").last();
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
  await openProduct(page, "Docs");
  await page.getByRole("button", { name: /Blank document/ }).click();
  await saved(page);
  await page.locator(".univer-host canvas").last().click({ position: { x: 320, y: 100 } });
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
  await openProduct(page, "Docs");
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

test("writes a smart doc on one page without page-only entries", async ({ page }) => {
  await openProduct(page, "Smart Docs");
  await expect(page).toHaveTitle("Open Smart Docs");
  await page.getByRole("button", { name: /Blank smart doc/ }).click();
  await saved(page);
  await page.locator(".univer-host canvas").last().click({ position: { x: 600, y: 200 } });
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

test("opens an uploaded file with an editor and exports a board as PowerPoint", async ({ page, request }) => {
  const status = await request.get("/workspace-api/server").then((response) => response.json());
  expect(status.ok).toBe(true);
  await page.goto("/#/files");
  await page.getByLabel("File upload").setInputFiles({
    name: "stock.csv", mimeType: "text/csv", buffer: Buffer.from("Item,Quantity\nPens,82\nCards,42\n"),
  });
  // The upload stays as it is; opening it with Sheets converts a copy on the server.
  await cell(page, "stock.csv").dblclick();
  await expect(page.locator(".dv-paper pre")).toContainText("Pens,82");
  await page.getByRole("button", { name: "Open with Sheets" }).click();
  await expect(page.getByLabel("File name")).toHaveValue("stock");
  // Before the first save the editor loads and the server converts the file, which a busy machine takes longer over.
  await saved(page, 20_000);
  const converted = await downloadSnapshot(page);
  const sheet = converted.data.sheets[converted.data.sheetOrder[0]];
  expect(sheet.cellData[2][0].v).toBe("Cards");
  await page.goto("/#/files");
  await expect(cell(page, "stock.csv")).toBeVisible();
  await expect(cell(page, "stock")).toBeVisible();

  // With "Convert uploads" on, an Office file becomes an editor file as it arrives.
  await page.getByRole("button", { name: "Settings" }).click();
  await page.getByLabel(/Convert uploads/).check();
  await page.getByRole("button", { name: "OK", exact: true }).click();
  await page.getByLabel("File upload").setInputFiles("tests/fixtures/prices.xlsx");
  await expect(cell(page, "prices")).toBeVisible();
  await expect(cell(page, "prices.xlsx")).toHaveCount(0);
  await cell(page, "prices").dblclick();
  await saved(page);
  const prices = await downloadSnapshot(page);
  expect(prices.kind).toBe("sheet");
  expect(prices.data.sheets[prices.data.sheetOrder[0]].cellData[1][0].v).toBe("Pens");

  // A board is converted by the workspace server itself; an empty one has nothing to convert.
  await page.goto("/#/board");
  await page.getByRole("button", { name: /Blank whiteboard/ }).click();
  await saved(page);
  await menu(page, "File", "Download", "Microsoft PowerPoint (.pptx)");
  await expect(page.getByRole("alert")).toContainText("nothing to export");
  await page.locator(".univer-host").getByRole("button", { name: "Text", exact: true }).click();
  await page.mouse.click(700, 450);
  await page.keyboard.type("Launch plan");
  await page.keyboard.press("Escape");
  await page.mouse.click(1000, 700);
  await saved(page);
  // Without a server license the SDK allows ten exports a month; the export is checked while quota remains.
  if (status.modules.exchange?.exportQuota?.remaining !== 0) {
    const pending = page.waitForEvent("download");
    await menu(page, "File", "Download", "Microsoft PowerPoint (.pptx)");
    const deck = await pending;
    expect(deck.suggestedFilename()).toBe("Untitled whiteboard.pptx");
    expect((await readFile(await deck.path())).subarray(0, 2).toString()).toBe("PK");
  }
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
  // Before the first save the editor loads and the server converts the file, which a busy machine takes longer over.
  await saved(page, 20_000);
  const imported = await downloadSnapshot(page);
  const sheet = imported.data.sheets[imported.data.sheetOrder[0]];
  expect(sheet.cellData[1][0].v).toBe("Pens");
  expect(Number(sheet.cellData[2][1].v)).toBe(42);

  // Without a server license the SDK allows ten exports a month; the export is checked while quota remains.
  if (status.modules.exchange?.exportQuota?.remaining !== 0) {
    const pending = page.waitForEvent("download");
    await menu(page, "File", "Download", "Microsoft Excel (.xlsx)");
    const file = await pending;
    expect(file.suggestedFilename()).toBe("stock.xlsx");
    expect((await readFile(await file.path())).subarray(0, 2).toString()).toBe("PK");
  }
  await expect(page.getByRole("alert")).toHaveCount(0);
});

test("creates and restores a Base, a Board and a PDF", async ({ page }) => {
  for (const [section, blank, kind] of [["Smart Tables", /Blank smart table/, "base"], ["Whiteboard", /Blank whiteboard/, "board"], ["PDF", /Blank PDF/, "pdf"]] as const) {
    await openProduct(page, section);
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

test("draws a file's cover on the server once the file is left, not when it is opened", async ({ page, request }) => {
  const status = await request.get("/workspace-api/server").then((response) => response.json());
  // Covers need the render page (`pnpm build:render`) and a Chromium browser next to the workspace server.
  test.skip(!status.modules.covers?.ready, "the workspace server cannot draw covers here");
  const drawn: string[] = [];
  page.on("request", (sent) => { if (sent.url().includes("/workspace-api/cover/")) drawn.push(new URL(sent.url()).pathname); });

  await openProduct(page, "Sheets");
  await page.getByRole("button", { name: /^Budget tracker/ }).click();
  await saved(page);
  const name = page.getByLabel("File name");
  await name.fill("Cover check");
  await name.press("Enter");
  // The tab title follows the catalog, so it changes once the new name is stored.
  await expect(page).toHaveTitle(/Cover check/);
  await saved(page);
  expect(drawn).toEqual([]);

  // Leaving the editor asks for the cover; Drive shows it in place of the drawn miniature when it arrives.
  await page.goto("/");
  const cover = cell(page, "Cover check").locator("img.file-cover");
  // The first cover also starts the server's browser, which takes a few seconds; a busy server is asked once more.
  await expect(cover).toBeVisible({ timeout: 60_000 });
  expect(new Set(drawn)).toEqual(new Set(["/workspace-api/cover/sheet"]));
  const requests = drawn.length;
  // The stored cover is the top-left block of the sheet at the width covers are kept at.
  expect(await cover.evaluate((image: HTMLImageElement) => image.decode().then(() => image.naturalWidth))).toBe(640);

  // A cover belongs to the saved content: opening the file again and leaving it unchanged draws nothing.
  await cell(page, "Cover check").dblclick();
  await saved(page);
  await page.goto("/");
  await expect(cover).toBeVisible();
  await page.waitForTimeout(2500);
  expect(drawn).toHaveLength(requests);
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

test("tells who is asking and serves its modules' tools to MCP clients", async ({ request }) => {
  const session = await request.get("/workspace-api/session").then((response) => response.json());
  // A local workspace has no accounts: one person who may do everything, and nothing to sign in with.
  expect(session.principal).toMatchObject({ user: { id: "local-user" }, kind: "person", scopes: ["read", "write"] });
  expect(session.methods).toEqual([{ id: "local", kind: "local", name: "Local workspace" }]);

  // The interface describes itself from the schemas of its routes.
  const described = await request.get("/workspace-api/openapi.json").then((response) => response.json());
  expect(Object.keys(described.paths)).toEqual(expect.arrayContaining(["/workspace-api/server", "/workspace-api/cover/{unit}", "/workspace-api/mcp"]));

  // MCP clients talk to the server itself: the endpoint answers only requests addressed to this machine.
  const endpoint = "http://127.0.0.1:3010/workspace-api/mcp";
  const call = async (method: string, params: object) => (await request.post(endpoint, {
    headers: { Accept: "application/json, text/event-stream" }, data: { jsonrpc: "2.0", id: 1, method, params },
  })).json();
  const hello = await call("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "0" } });
  expect(hello.result.capabilities.tools).toBeTruthy();
  const listed = await call("tools/list", {});
  expect(listed.result.tools.map((tool: { name: string }) => tool.name)).toEqual(["workspace_status", "render_first_page", "files_list", "file_read",
    "folder_create", "file_update", "file_trash", "file_restore", "file_copy",
    "document_create", "sheet_read", "sheet_write", "sheet_reshape", "doc_read", "doc_write"]);

  const status = await call("tools/call", { name: "workspace_status", arguments: {} });
  const modules = JSON.parse(status.result.content[0].text).modules;
  expect(Object.keys(modules)).toEqual(["exchange", "covers", "files"]);
  // A tool that cannot do what was asked says why instead of failing the request.
  const refused = await call("tools/call", { name: "render_first_page", arguments: { unit: "pdf", content: {} } });
  expect(refused.result).toMatchObject({ isError: true, content: [{ type: "text", text: expect.stringContaining("unit must be one of") }] });
  expect((await request.get(endpoint)).status()).toBe(405);
  expect((await request.post(endpoint, { headers: { Host: "elsewhere.example:3010" }, data: {} })).status()).toBe(403);

  test.skip(!modules.covers?.ready, "the workspace server cannot draw pages here");
  const drawn = await call("tools/call", { name: "render_first_page", arguments: { unit: "sheet", content: {
    id: "mcp-check", sheetOrder: ["s1"], sheets: { s1: { id: "s1", name: "Sheet1", cellData: { 0: { 0: { v: "Drawn for a program" } } } } },
  } } });
  expect(drawn.result.content[0]).toMatchObject({ type: "image", mimeType: "image/png" });
  expect(Buffer.from(drawn.result.content[0].data, "base64").subarray(1, 4).toString()).toBe("PNG");
});

test("lets a program organize the files the way a person does in Drive", async ({ request }) => {
  const tool = async (name: string, input: object) => (await request.post(`${SERVER}/workspace-api/mcp`, {
    headers: { Accept: "application/json, text/event-stream" }, data: { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: input } },
  })).json().then((answer) => answer.result);
  const made = async (name: string, input: object) => JSON.parse((await tool(name, input)).content[0].text);
  const refusal = async (name: string, input: object) => {
    const result = await tool(name, input);
    expect(result.isError).toBe(true);
    return result.content[0].text as string;
  };
  const catalog = async (): Promise<{ id: string; name: string; parentId: string | null; trashedAt?: number; starred?: boolean }[]> =>
    request.get(`${SERVER}/workspace-api/files`).then((response) => response.json());

  // A folder and a project, and a document a person made, with something in it.
  const plans = await made("folder_create", { name: "  Plans  " });
  expect(plans).toMatchObject({ kind: "folder", name: "Plans", parentId: null });
  const team = await made("folder_create", { name: "Team space", project: true });
  expect(team).toMatchObject({ kind: "project", parentId: null });
  const brief = await request.post(`${SERVER}/workspace-api/files`, { data: { kind: "doc", name: "Brief", parentId: null } }).then((response) => response.json());
  expect((await request.put(`${SERVER}/workspace-api/files/${brief.id}/content`, { data: { content: { id: brief.id, body: { dataStream: "Hello\r\n" } }, preview: "" } })).ok()).toBe(true);

  // Rename, move and star in one call; only what is named changes.
  expect(await made("file_update", { id: brief.id, name: "Launch brief", folder: plans.id, starred: true }))
    .toMatchObject({ id: brief.id, name: "Launch brief", parentId: plans.id, starred: true });
  expect(await made("file_update", { id: brief.id, starred: false })).toMatchObject({ name: "Launch brief", parentId: plans.id });
  expect((await catalog()).find((file) => file.id === brief.id)?.starred).toBeUndefined();
  expect(await made("file_update", { id: plans.id, folder: team.id })).toMatchObject({ parentId: team.id });

  // A copy has the content of its original and sits next to it.
  const copy = await made("file_copy", { id: brief.id });
  expect(copy).toMatchObject({ kind: "doc", name: "Copy of Launch brief", parentId: plans.id });
  expect(copy.id).not.toBe(brief.id);
  const copied = await request.get(`${SERVER}/workspace-api/files/${copy.id}/content`).then((response) => response.json());
  expect(copied.body.dataStream).toBe("Hello\r\n");

  // Trash takes what is inside along, and a program's list no longer shows it. Restore brings it back.
  expect((await made("file_trash", { id: plans.id })).trashedAt).toBeGreaterThan(0);
  const listed = JSON.parse((await tool("files_list", {})).content[0].text) as { id: string }[];
  expect(listed.map((file) => file.id)).toEqual(expect.not.arrayContaining([plans.id, brief.id, copy.id]));
  expect(listed.map((file) => file.id)).toContain(team.id);
  expect((await made("file_restore", { id: plans.id })).trashedAt).toBeUndefined();
  expect((await catalog()).filter((file) => file.parentId === plans.id).map((file) => file.name).sort()).toEqual(["Copy of Launch brief", "Launch brief"]);

  // The catalog's rules hold for a program as for the page, and it is told which one.
  expect(await refusal("folder_create", { name: "Nested", project: true, folder: plans.id })).toContain("A project stays at the top level.");
  expect(await refusal("file_update", { id: team.id, folder: plans.id })).toContain("A project stays at the top level.");
  const inner = await made("folder_create", { name: "Inner", folder: plans.id });
  expect(await refusal("file_update", { id: plans.id, folder: inner.id })).toContain("A folder cannot be moved into itself.");
  expect(await refusal("file_update", { id: brief.id, name: "   " })).toContain("A name is needed.");
  expect(await refusal("file_copy", { id: plans.id })).toContain("The file is unavailable.");
  expect(await refusal("file_trash", { id: "no-such-file" })).toContain("The file is unavailable.");
  expect(await refusal("folder_create", { name: "Lost", folder: "no-such-folder" })).toContain("The destination folder is unavailable.");
});

test("lets a program make documents and change what is in them, and the page shows it", async ({ page, request }) => {
  const tool = async (name: string, input: object) => (await request.post(`${SERVER}/workspace-api/mcp`, {
    headers: { Accept: "application/json, text/event-stream" }, data: { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: input } },
  })).json().then((answer) => answer.result);
  const said = async (name: string, input: object) => {
    const result = await tool(name, input);
    expect(result.isError, result.content[0].text).toBeFalsy();
    return result.content[0].text as string;
  };
  const made = async (name: string, input: object) => JSON.parse(await said(name, input));
  const refusal = async (name: string, input: object) => {
    const result = await tool(name, input);
    expect(result.isError).toBe(true);
    return result.content[0].text as string;
  };

  // A spreadsheet that starts with rows. Formulas are worked out on the server, by the engine the editor uses.
  const book = await made("document_create", {
    kind: "sheet", name: "Budget", rows: [["Item", "Cost", "Qty", "Total"], ["Pens", 1.5, 10, "=B2*C2"], ["Cards", 4, 3, "=B3*C3"], ["Sum", null, null, "=SUM(D2:D3)"]],
  });
  expect(book).toMatchObject({ kind: "sheet", name: "Budget", parentId: null, preview: expect.stringContaining("Pens\t1.5\t10\t15") });
  expect(await made("sheet_read", { id: book.id })).toEqual({
    sheets: [{ name: "Sheet1", rows: 4, columns: 4 }], sheet: "Sheet1", range: "A1:D4",
    values: [["Item", "Cost", "Qty", "Total"], ["Pens", 1.5, 10, 15], ["Cards", 4, 3, 12], ["Sum", null, null, 27]],
    formulas: { D2: "=B2*C2", D3: "=B3*C3", D4: "=SUM(D2:D3)" },
  });
  // One cell changes, and what depends on it follows.
  expect((await made("sheet_write", { id: book.id, cell: "B2", rows: [[2]] })).values).toEqual([[2]]);
  expect((await made("sheet_read", { id: book.id, range: "D2:D4" })).values).toEqual([[20], [12], [32]]);
  // A sheet that is named and missing is added; true stays true, and null empties a cell.
  expect(await made("sheet_write", { id: book.id, sheet: "Notes", rows: [["Checked", true], ["Gone", "x"]] }))
    .toMatchObject({ sheets: [{ name: "Sheet1" }, { name: "Notes", rows: 2, columns: 2 }], range: "A1:B2", values: [["Checked", true], ["Gone", "x"]] });
  expect((await made("sheet_write", { id: book.id, sheet: "Notes", cell: "A2", rows: [[null]] })).values).toEqual([[null]]);
  // A column goes in, and the formulas that pointed past it point at the same cells as before.
  await made("sheet_reshape", { id: book.id, change: "insert_columns", at: "B" });
  expect(await made("sheet_read", { id: book.id })).toMatchObject({
    range: "A1:E4", values: [["Item", null, "Cost", "Qty", "Total"], ["Pens", null, 2, 10, 20], ["Cards", null, 4, 3, 12], ["Sum", null, null, null, 32]],
    formulas: { E2: "=C2*D2", E4: "=SUM(E2:E3)" },
  });
  expect(await made("sheet_reshape", { id: book.id, change: "rename_sheet", sheet: "Notes", name: "Remarks" })).toEqual({
    sheets: [{ name: "Sheet1", rows: 4, columns: 5 }, { name: "Remarks", rows: 2, columns: 2 }],
  });
  // Rows past the sheet's end make it longer.
  await made("sheet_write", { id: book.id, cell: "A1500", rows: [["far"]] });
  expect((await made("sheet_read", { id: book.id, range: "A1499:A1500" })).values).toEqual([[null], ["far"]]);
  expect(await refusal("sheet_read", { id: book.id, sheet: "Nope" })).toBe('There is no sheet named "Nope". The sheets are: Sheet1, Remarks.');
  expect(await refusal("sheet_write", { id: book.id, cell: "nonsense", rows: [[1]] })).toContain("is not a cell");
  expect(await refusal("sheet_write", { id: book.id, rows: [[{ nested: 1 }]] })).toContain("A cell holds text, a number, true or false");
  expect(await refusal("sheet_reshape", { id: book.id, change: "delete_rows", at: 1, count: 5000 })).toContain("no rows that far out");

  // A smart doc is written from Markdown and holds native headings, lists and tables.
  const plan = await made("document_create", {
    kind: "smartdoc", name: "Plan", text: "# Launch plan\n\nWe ship on **Friday**.\n\n- Draft\n- Review\n\n| Item | Owner |\n| --- | --- |\n| Docs | Ada |\n",
  });
  expect(plan.preview).toBe("Launch plan\nWe ship on Friday.\nDraft\nReview\nItem\nOwner");
  expect(await said("doc_read", { id: plan.id })).toBe("# Launch plan\nWe ship on Friday.\nDraft\nReview\nItem\nOwner\nDocs\nAda");
  const saved = await request.get(`${SERVER}/workspace-api/files/${plan.id}/content`).then((response) => response.json());
  expect(saved.documentStyle.documentFlavor).toBe(2);
  expect(saved.body.tables).toHaveLength(1);
  expect(await said("doc_write", { id: plan.id, text: "## Risks\nNone yet." })).toMatch(/Ada\n## Risks\nNone yet\.$/);
  expect(await said("doc_write", { id: plan.id, mode: "replace", text: "# Fresh start\n\nOne line." })).toBe("# Fresh start\nOne line.");
  expect(await refusal("document_create", { kind: "smartdoc", name: "Bad", text: "<div>raw</div>" })).toContain("The Markdown cannot be made into a document. Line 1");

  // A paged doc takes paragraphs, and one made empty takes its first words later.
  const letter = await made("document_create", { kind: "doc", name: "Letter", text: "# Dear team\nThank you.\n## Next\nSee you Monday." });
  expect(await said("doc_read", { id: letter.id })).toBe("# Dear team\nThank you.\n## Next\nSee you Monday.");
  const blank = await made("document_create", { kind: "doc", name: "Blank" });
  expect(blank.savedAt).toBeUndefined();
  expect(await said("doc_read", { id: blank.id })).toBe("Blank is empty: nothing has been written in it yet.");
  expect(await said("doc_write", { id: blank.id, text: "First words." })).toBe("First words.");
  // The other editors' files can be made; a tool that works on another kind says which it works on.
  expect(await made("document_create", { kind: "board", name: "Ideas" })).toMatchObject({ kind: "board", name: "Ideas" });
  expect(await refusal("document_create", { kind: "slide", name: "Deck", rows: [[1]] })).toBe("Only a sheet starts with rows.");
  expect(await refusal("doc_read", { id: book.id })).toBe("Budget is a sheet file. This tool works on doc and smartdoc files.");
  expect(await refusal("sheet_read", { id: "no-such-file" })).toContain("There is no file with that id.");

  // The page opens what the program made, with the program's values in it.
  await page.goto(`/#/file/${book.id}`);
  await expect(page.getByLabel("File name")).toHaveValue("Budget");
  await expect(page.locator(".univer-host canvas").last()).toBeVisible();
  const opened = await downloadSnapshot(page);
  const first = opened.data.sheets[opened.data.sheetOrder[0]];
  expect(first.cellData[1][4]).toMatchObject({ f: "=C2*D2", v: 20 });
  expect(opened.data.sheetOrder).toHaveLength(2);

  // While the file is open here, the program writes again. The editor does not have that change, so its
  // next save would put the old content back: the server refuses it, and the page says why.
  await made("sheet_write", { id: book.id, cell: "G1", rows: [["Written while it was open"]] });
  const grid = page.locator(".univer-host canvas").last();
  await grid.click({ position: { x: 76, y: 35 } });
  await page.keyboard.type("Typed in the page");
  await page.keyboard.press("Enter");
  await expect(page.getByRole("alert")).toHaveText("This file was changed somewhere else since it was opened here. Reload to see the changes. What was done here since then is not saved.");
  expect((await made("sheet_read", { id: book.id, range: "A1:A1" })).values).toEqual([["Item"]]);
  // Opened again, it has what the program wrote, and saves as before.
  await page.reload();
  await expect(page.getByLabel("File name")).toHaveValue("Budget");
  const again = await downloadSnapshot(page);
  expect(again.data.sheets[again.data.sheetOrder[0]].cellData[0][6].v).toBe("Written while it was open");
  await page.locator(".univer-host canvas").last().click({ position: { x: 76, y: 35 } });
  await page.keyboard.type("Typed after reloading");
  await page.keyboard.press("Enter");
  // The status says "Saved" until the editor has taken the edit in, so the server is asked until it has it.
  await expect.poll(async () => (await made("sheet_read", { id: book.id, range: "A1:A1" })).values).toEqual([["Typed after reloading"]]);
  await expect(page.getByRole("status")).toContainText("Saved to Drive");
});

// A program makes a spreadsheet for the two cases below, which are about what the page does with one.
async function madeSheet(request: APIRequestContext) {
  const tool = async (name: string, input: object) => JSON.parse((await (await request.post(`${SERVER}/workspace-api/mcp`, {
    headers: { Accept: "application/json, text/event-stream" }, data: { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: input } },
  })).json()).result.content[0].text);
  const book = await tool("document_create", { kind: "sheet", name: "Budget", rows: [["Item", "Cost", "Qty", "Total"], ["Pens", 1.5, 10, "=B2*C2"]] });
  return { book, cell: async (range: string) => (await tool("sheet_read", { id: book.id, range })).values[0][0], entry: async () => (await tool("files_list", {})).find((file: { id: string }) => file.id === book.id) };
}

test("takes typing after a menu was used while the spreadsheet was still opening", async ({ page, request }) => {
  const { book, cell } = await madeSheet(request);
  // Straight to a menu, before the editor has taken the keyboard. It used to stay deaf to typing after that.
  await page.goto(`/#/file/${book.id}`);
  await downloadSnapshot(page);
  await page.locator(".univer-host canvas").last().click({ position: { x: 76, y: 35 } });
  await page.keyboard.type("Typed after the menu");
  await page.keyboard.press("Enter");
  await expect.poll(() => cell("A1:A1")).toBe("Typed after the menu");
});

test("opening a spreadsheet does not save it, so a second tab does not stand in the way of the first", async ({ page, request }) => {
  const { book, cell, entry } = await madeSheet(request);
  const before = (await entry()).modifiedAt;
  await page.goto(`/#/file/${book.id}`);
  await expect(page.locator(".univer-host canvas").last()).toBeVisible();
  // The file opens in a second tab too, and both have settled: neither has saved anything.
  const second = await page.context().newPage();
  await second.goto(`/#/file/${book.id}`);
  await expect(second.locator(".univer-host canvas").last()).toBeVisible();
  await second.waitForTimeout(1500);
  expect((await entry()).modifiedAt).toBe(before);
  // What is typed in the first is saved, where the second tab's opening used to make it a change from elsewhere.
  await page.bringToFront();
  await page.locator(".univer-host canvas").last().click({ position: { x: 76, y: 35 } });
  await page.keyboard.type("Typed in the first tab");
  await page.keyboard.press("Enter");
  await expect.poll(() => cell("A1:A1")).toBe("Typed in the first tab");
  await expect(page.getByRole("alert")).toHaveCount(0);
});

test("keeps the catalog and the content on the server, by the catalog's rules", async ({ request }) => {
  const api = `${SERVER}/workspace-api`;
  const json = (response: { json(): Promise<any> }) => response.json();
  const folder = await request.post(`${api}/files`, { data: { kind: "folder", name: "Plans", parentId: null } }).then(json);
  const doc = await request.post(`${api}/files`, { data: { kind: "doc", name: "Notes", parentId: folder.id } }).then(json);
  expect((await request.get(`${api}/files`).then(json)).map((file: { name: string }) => file.name).sort()).toEqual(["Notes", "Plans"]);

  // A file has no content until an editor saves some; saving dates the entry and keeps the preview.
  expect((await request.get(`${api}/files/${doc.id}/content`)).status()).toBe(204);
  const saved = await request.put(`${api}/files/${doc.id}/content`, { data: { content: { id: doc.id, body: { dataStream: "hello\r\n" } }, preview: "hello" } }).then(json);
  expect(saved).toMatchObject({ preview: "hello", savedAt: expect.any(Number) });
  const content = await request.get(`${api}/files/${doc.id}/content`);
  expect(content.headers()["x-content-kind"]).toBe("snapshot");
  expect((await content.json()).body.dataStream).toBe("hello\r\n");

  // Content comes with its revision, and a save says which revision it was made from. One made from
  // content that has been replaced since is refused, so the later save does not undo the earlier one.
  const revision = Number(content.headers()["x-content-revision"]);
  expect(revision).toBe(saved.savedAt);
  const write = (text: string, base?: number) => request.put(`${api}/files/${doc.id}/content`, { data: { content: { id: doc.id, body: { dataStream: text } }, preview: text, base } });
  const second = await write("second\r\n", revision).then(json);
  expect(second.savedAt).toBeGreaterThan(revision);
  const stale = await write("stale\r\n", revision);
  expect(stale.status()).toBe(409);
  expect((await stale.json()).message).toContain("This file was changed somewhere else since it was opened here.");
  expect((await request.get(`${api}/files/${doc.id}/content`).then(json)).body.dataStream).toBe("second\r\n");
  expect((await write("hello\r\n", second.savedAt)).ok()).toBe(true);

  // The rules are the catalog's own: the server refuses what the page would refuse, in the same words.
  const refused = await request.patch(`${api}/files/${folder.id}`, { data: { parentId: folder.id } });
  expect(refused.status()).toBe(409);
  expect((await refused.json()).message).toBe("A folder cannot be moved into itself.");
  expect((await request.patch(`${api}/files/${doc.id}`, { data: { name: "Minutes", starred: true } }).then(json))).toMatchObject({ name: "Minutes", starred: true });
  // A field set to null is cleared: this is how a file leaves Trash.
  expect((await request.patch(`${api}/files/${doc.id}`, { data: { trashedAt: 5 } }).then(json)).trashedAt).toBe(5);
  expect((await request.patch(`${api}/files/${doc.id}`, { data: { trashedAt: null } }).then(json)).trashedAt).toBeUndefined();

  const copy = await request.post(`${api}/files/${doc.id}/copy`, { data: { name: "Copy of Minutes" } }).then(json);
  expect(copy).toMatchObject({ name: "Copy of Minutes", parentId: folder.id, starred: false });
  expect((await request.get(`${api}/files/${copy.id}/content`).then(json)).body.dataStream).toBe("hello\r\n");

  // An upload is an entry and then its bytes, which come back as they went in.
  const entry = await request.post(`${api}/files`, { data: { kind: "upload", name: "table.csv", parentId: null, mediaType: "text/csv" } }).then(json);
  const upload = await request.put(`${api}/files/${entry.id}/bytes`, { headers: { "Content-Type": "application/octet-stream" }, data: Buffer.from("a,b\n1,2\n") }).then(json);
  expect(upload.size).toBe(8);
  const stored = await request.get(`${api}/files/${upload.id}/content`);
  expect(stored.headers()["x-content-kind"]).toBe("bytes");
  expect(stored.headers()["content-type"]).toContain("text/csv");
  expect(await stored.text()).toBe("a,b\n1,2\n");
  // Opening it with an editor adds an editor file that holds the same bytes until they are converted.
  const sheet = await request.post(`${api}/files/${upload.id}/conversion`, { data: { kind: "sheet" } }).then(json);
  expect(sheet).toMatchObject({ kind: "sheet", name: "table", importName: "table.csv" });
  expect(await (await request.get(`${api}/files/${sheet.id}/content`)).text()).toBe("a,b\n1,2\n");
  expect((await request.post(`${api}/files/${doc.id}/conversion`, { data: { kind: "sheet" } })).status()).toBe(409);

  // Programs see the same files through the tools.
  const call = async (name: string, args: object) => (await request.post(`${api}/mcp`, {
    headers: { Accept: "application/json, text/event-stream" }, data: { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } },
  })).json();
  const listed = JSON.parse((await call("files_list", {})).result.content[0].text);
  expect(listed.map((file: { name: string }) => file.name).sort()).toEqual(["Copy of Minutes", "Minutes", "Plans", "table", "table.csv"]);
  expect(JSON.parse((await call("file_read", { id: doc.id })).result.content[0].text).body.dataStream).toBe("hello\r\n");
  expect((await call("file_read", { id: upload.id })).result.content[0].text).toBe("a,b\n1,2\n");

  // Deleting for good needs Trash first, and takes what is inside along.
  expect((await request.delete(`${api}/files/${folder.id}`)).status()).toBe(409);
  await request.patch(`${api}/files/${folder.id}`, { data: { trashedAt: Date.now() } });
  expect((await request.delete(`${api}/files/${folder.id}`).then(json)).removed.sort()).toEqual([folder.id, doc.id, copy.id].sort());
  expect((await request.get(`${api}/files/${doc.id}/content`)).status()).toBe(404);
  // A browser's catalog is taken over only by a workspace that has none.
  expect((await request.post(`${api}/import`, { data: { files: [] } })).status()).toBe(409);
});

test("keeps files in the browser without a server, moves them to one, and does not fall back afterwards", async ({ page, request }) => {
  // No server answers: the browser keeps its own catalog, as a page on a static host does.
  await page.route("**/workspace-api/**", (route) => route.abort());
  await page.goto("/#/doc");
  await page.locator(".ph-template").first().click();
  await expect(page.getByRole("status")).toContainText("Saved locally");
  await page.goto("/#/files");
  await expect(cell(page, "Untitled document")).toBeVisible();
  await expect(cell(page, "Studio projects")).toBeVisible();

  // The first visit with a server hands everything over: the catalog and each file's content.
  await page.unroute("**/workspace-api/**");
  await page.reload();
  await expect(cell(page, "Untitled document")).toBeVisible();
  const moved = await request.get(`${SERVER}/workspace-api/files`).then((response) => response.json());
  const document = moved.find((file: { name: string }) => file.name === "Untitled document");
  expect(moved.some((file: { name: string }) => file.name === "Studio projects")).toBe(true);
  const content = await request.get(`${SERVER}/workspace-api/files/${document.id}/content`);
  expect(content.headers()["x-content-kind"]).toBe("snapshot");
  expect((await content.json()).id).toBe(document.id);

  // From then on the server is where the files are. Without it the page says so instead of showing its old copy.
  await page.route("**/workspace-api/**", (route) => route.abort());
  await page.reload();
  await expect(page.getByRole("alert")).toContainText("The workspace server is not running");
});
