import { expect, test } from "@playwright/test";
import { readFile } from "node:fs/promises";
import { navigation, side, cell, row, actions, menuItem, SERVER, menu, startEmpty } from "./support/workspace";

const isGooglePack = (process.env.WORKSPACE_E2E_PACK ?? "google") === "google";

// Drive in the browser: folders, uploads, previews, projects, Trash, and where the files are kept.
test.beforeEach(startEmpty);

test("keeps the workspace viewport steady while the file list scrolls", async ({ page }) => {
  await page.setViewportSize({ width: 1024, height: 400 });
  await page.goto("/#/files");
  await page.getByRole("radio", { name: "Grid layout" }).click();
  await expect(page.locator(".dr-card").first()).toBeVisible();
  await expect(page.locator(":root")).toHaveCSS("overscroll-behavior", "none");

  const content = page.locator(".dr-content");
  await content.hover();
  await page.mouse.wheel(0, 300);
  await expect.poll(() => content.evaluate(element => element.scrollTop)).toBeGreaterThan(0);
  await page.mouse.wheel(0, -600);
  await expect.poll(() => content.evaluate(element => element.scrollTop)).toBe(0);
  expect(await page.evaluate(() => window.scrollY)).toBe(0);
});

test("keeps shared drive creation unavailable when the connected server cannot confirm the session", async ({ page }) => {
  await page.route("**/workspace-api/session", route => route.fulfill({ status: 503 }));
  await page.goto("/#/shared-drives");
  await page.getByRole("button", { name: "New", exact: true }).click();
  await expect(menuItem(page, "New folder")).toBeVisible();
  await expect(menuItem(page, "New shared drive")).toHaveCount(0);
});

test("extends the Drive panel to the viewport bottom with square lower corners", async ({ page }) => {
  test.skip(!isGooglePack, "Google Drive full-bleed panel geometry check");
  await page.goto("/#/files");
  const panel = page.locator("main.dr-panel");
  await expect(panel).toBeVisible();
  for (const viewport of [{ width: 1440, height: 747 }, { width: 390, height: 844 }]) {
    await page.setViewportSize(viewport);
    await expect(panel).toHaveCSS("border-radius", "16px 16px 0px 0px");
    await expect.poll(() => panel.evaluate(element => element.getBoundingClientRect().bottom)).toBe(viewport.height);
  }
});

test("sizes desktop cards around the Drive side column and gives narrow screens the full panel", async ({ page }) => {
  test.skip(!isGooglePack, "Google Drive exact card track geometry check");
  await page.setViewportSize({ width: 1440, height: 747 });
  await page.goto("/#/files");
  await page.getByRole("radio", { name: "Grid layout" }).click();
  const folder = page.locator(".dr-tile").first();
  const file = page.locator(".dr-card").first();
  await expect(folder).toBeVisible();
  await expect(file).toBeVisible();
  for (const card of [folder, file]) {
    expect(await card.evaluate(element => Math.round(element.getBoundingClientRect().width))).toBe(259);
  }
  await expect(folder).toHaveCSS("height", "48px");
  expect(await file.evaluate(element => {
    const { width, height } = element.getBoundingClientRect();
    return Math.abs(width - height) < 0.5;
  })).toBe(true);

  // Aligns column breakpoints with Google Drive (236px track pitch, 219px min card, 2-column desktop floor).
  for (const [width, expectedRounded] of [
    [1280, 297],
    [1281, 219],
    [1044, 337],
    [1045, 219],
  ] as const) {
    await page.setViewportSize({ width, height: 800 });
    expect(await file.evaluate(element => Math.round(element.getBoundingClientRect().width))).toBe(expectedRounded);
  }
  // Narrow desktop windows above the 720px drawer breakpoint keep at least 2 columns instead of blowing up to 1 card.
  await page.setViewportSize({ width: 760, height: 800 });
  const narrowCardWidth = await file.evaluate(element => element.getBoundingClientRect().width);
  expect(narrowCardWidth).toBeGreaterThanOrEqual(190);
  expect(narrowCardWidth).toBeLessThanOrEqual(220);

  await page.setViewportSize({ width: 390, height: 844 });
  await expect(page.locator("main.dr-panel")).toHaveCSS("width", "390px");
});

test("organizes local files across folders, search, recent, and trash", async ({ page }) => {
  await page.goto(isGooglePack ? "/" : "/#/");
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
  await page.getByRole("searchbox", { name: "Search in Drive" }).press("Enter");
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

test("previews uploaded files and groups files in shared drives", async ({ page }) => {
  await page.goto("/#/files");
  await page.getByLabel("File upload").setInputFiles([
    { name: "notes.md", mimeType: "", buffer: Buffer.from("# Release notes\n\n- [x] Import\n\n| Format | Export |\n| --- | --- |\n| xlsx | yes |\n") },
    { name: "pixel.png", mimeType: "image/png", buffer: png },
    { name: "archive.bin", mimeType: "application/octet-stream", buffer: Buffer.from([0, 1, 2, 3]) },
  ]);
  await expect(page.getByRole("status")).toContainText("3 files uploaded");
  // A generic thumbnail keeps its paper colors while the card header follows the theme.
  const archive = cell(page, "archive.bin");
  await expect(archive.locator(".dr-card-head strong")).toHaveText("archive.bin");
  await expect(cell(page, "pixel.png").locator(".dr-card-head strong")).toHaveText("pixel");
  await page.evaluate(() => { document.documentElement.dataset.theme = "dark"; });
  await expect(archive.locator(".dr-card-thumb")).toHaveCSS("background-color", "rgb(255, 255, 255)");
  if (isGooglePack) {
    await expect(archive.locator(".dr-card-glyph .dr-mark")).toHaveCSS("color", "rgb(68, 71, 70)");
    await expect(archive.locator(".dr-card-head .dr-mark")).toHaveCSS("color", "rgb(196, 199, 197)");
  }
  await page.evaluate(() => { delete document.documentElement.dataset.theme; });
  // The picture is its own thumbnail, and the Type chip narrows the list to pictures.
  await expect(cell(page, "pixel.png").locator(".dr-card-thumb img")).toBeVisible();
  await page.getByRole("button", { name: "Type", exact: true }).click();
  await page.getByRole("menuitemradio", { name: "Photos & images" }).click();
  await expect(page.getByRole("gridcell")).toHaveCount(1);
  await page.getByRole("button", { name: "Clear Type filter" }).click();

  // Markdown is rendered with tables and task lists; a file without a viewer offers its download.
  await cell(page, "notes.md").dblclick();
  await expect(page.locator(".dv-bar h1")).toHaveText("notes");
  await expect(page.locator(".dv-prose h1")).toHaveText("Release notes");
  await expect(page.locator(".dv-prose td").first()).toHaveText("xlsx");
  await expect(page.locator(".dv-prose input[type=checkbox]")).toBeChecked();
  await expect(page).toHaveTitle("notes.md - Drive");
  await page.getByRole("link", { name: "Close" }).click();
  await cell(page, "pixel.png").dblclick();
  await expect(page.locator(".dv-bar h1")).toHaveText("pixel");
  await expect(page.locator(".dv-stage img")).toBeVisible();
  await page.getByRole("link", { name: "Close" }).click();
  await cell(page, "archive.bin").dblclick();
  await expect(page.locator(".dv-bar h1")).toHaveText("archive.bin");
  await expect(page.getByText("No preview available")).toBeVisible();
  await page.getByRole("link", { name: "Close" }).click();

  // Dragging a file onto a folder moves it there.
  await cell(page, "archive.bin").dragTo(cell(page, "Operations"));
  await expect(page.getByRole("status")).toContainText("File moved");
  await expect(cell(page, "archive.bin")).toHaveCount(0);

  // Shared drives are top-level containers next to My files.
  await expect(side(page, "Shared with me")).toBeVisible();
  await side(page, "Shared drives").click();
  await expect(page).toHaveURL(/#\/shared-drives$/);
  await expect(page.getByText("No shared drives yet")).toBeVisible();
  const empty = page.locator(".dr-empty-drives");
  await expect(empty.locator("svg")).toHaveCSS("width", "200px");
  await expect(empty.locator("p")).toHaveCSS("font-size", "16px");
  await expect(empty.getByRole("button")).toHaveCount(0);
  await expect(page.getByRole("searchbox", { name: "Filter by name" })).toHaveCSS("height", "32px");
  await page.getByRole("button", { name: "New", exact: true }).click();
  await menuItem(page, "New shared drive").click();
  const createDrive = page.getByRole("dialog", { name: "New shared drive" });
  await createDrive.getByLabel("Name", { exact: true }).fill("Website relaunch");
  await createDrive.getByRole("button", { name: "Create", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Website relaunch", level: 1 })).toBeVisible();
  await expect(page).toHaveURL(/#\/project\/[^/]+$/);
  await page.getByRole("button", { name: "New", exact: true }).click();
  await menuItem(page, "New folder").click();
  await page.getByLabel("Name", { exact: true }).fill("Assets");
  await page.getByRole("button", { name: "Create", exact: true }).click();
  await cell(page, "Assets").dblclick();
  await expect(page.getByRole("navigation", { name: "Folder" })).toHaveText("Shared drivesWebsite relaunchAssets");
  await expect(side(page, "Website relaunch")).toHaveAttribute("aria-current", "page");

  // Files move into shared drives and their folders, which are listed separately from My files.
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

  // A shared drive cannot be moved. Trashing it takes its files along, and Undo brings it back.
  await side(page, "Shared drives").click();
  const filter = page.getByRole("searchbox", { name: "Filter by name" });
  await filter.fill("unrelated");
  await expect(page.getByText("No shared drives match.")).toBeVisible();
  await expect(cell(page, "Website relaunch")).toHaveCount(0);
  await filter.fill("ReLaUnCh");
  await expect(cell(page, "Website relaunch")).toBeVisible();
  await filter.fill("");
  await cell(page, "Website relaunch").click({ button: "right" });
  await menuItem(page, "Organize").hover();
  await expect(menuItem(page, "Move")).toBeDisabled();
  // While a submenu is open the pointer may cross the menu on its way to it without the entries under its path
  // reacting. Moving off that path, as a person does to choose another entry, lets them react again.
  const trash = (await menuItem(page, "Move to trash").boundingBox())!;
  await page.mouse.move(trash.x + 24, trash.y + trash.height / 2);
  await menuItem(page, "Move to trash").click();
  await expect(page.getByText("No shared drives yet")).toBeVisible();
  await page.getByRole("searchbox", { name: "Search in Drive" }).fill("notes.md");
  await page.getByRole("searchbox", { name: "Search in Drive" }).press("Enter");
  await expect(page.getByText("No matching files")).toBeVisible();
  await page.getByRole("status").getByRole("button", { name: "Undo" }).click();
  await expect(cell(page, "notes.md")).toBeVisible();
});

test("keeps files in the browser without a server, moves them to one, and does not fall back afterwards", async ({ page, request }) => {
  // No server answers: the browser keeps its own catalog, as a page on a static host does.
  await page.route("**/workspace-api/**", (route) => route.abort());
  await page.goto("/#/doc");
  await page.locator(".ph-template").first().click();
  await expect(page.getByRole("status")).toContainText("Saved locally");
  await page.locator(".univer-host canvas:visible").last().click({ position: { x: 320, y: 100 } });
  await page.keyboard.type("Offline draft");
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
