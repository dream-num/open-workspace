import { expect, test, type Locator, type Page } from "@playwright/test";
import { api, call, closeAccounts, make, prepareAccounts, remove, visit } from "./support/accounts";
import { actions, menuItem, row, saved, side, startEmpty, tool } from "./support/workspace";

/*
 * The workspace on a phone (platform/client-core/src/formFactor.ts). Each Office editor registers Univer's mobile
 * interface there, and the editor shell keeps one row above it.
 */
test.beforeEach(startEmpty);
test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });

const kinds = ["sheet", "doc", "smartdoc", "slide", "base", "board"];

for (const kind of kinds) {
  test(`opens a new ${kind} in its mobile interface`, async ({ page }) => {
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await page.goto(`/#/${kind}`);
    await page.getByRole("button", { name: /^Create new / }).tap();
    const shell = page.locator(".editor-shell.editor-mobile");
    await expect(shell).toBeVisible();
    await saved(page, 60_000);
    // The SDK draws on canvases; Slides on a phone starts with its list of slides, drawn the same way.
    await expect(shell.locator(".univer-host canvas").first()).toBeAttached();
    // The desktop chrome is not drawn: the SDK's mobile controls take its place.
    await expect(page.getByRole("menubar")).toBeHidden();
    await expect(page.getByRole("toolbar", { name: "Editing toolbar" })).toBeHidden();
    expect(errors).toEqual([]);
  });
}

/*
 * Version history on a phone (MW2). The phone header leaves it to the SDK's mobile interface, so the shell's own button
 * is in the page but not drawn; whether it can run says whether the product registered a history on the phone.
 * Sheets has Univer's mobile part, which is named apart from its desktop plugin (phone.sheet.ts); Docs has none.
 */
const historyButton = (page: Page) => page.locator('.editor-header-actions button[aria-label="Version history"]');

test("MW2 opens a spreadsheet's version history in Univer's phone interface", async ({ page }) => {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.goto("/#/sheet");
  await page.getByRole("button", { name: /^Create new / }).tap();
  await expect(page.locator(".editor-shell.editor-sheet.editor-mobile")).toBeVisible();
  await saved(page, 60_000);
  const history = historyButton(page);
  await expect(history).toBeHidden();
  await expect(history).toBeEnabled({ timeout: 30_000 });
  await history.dispatchEvent("click");
  // Univer's mobile history has no title: it lists the versions, the current one first.
  await expect(page.getByText("Current Version").first()).toBeVisible({ timeout: 30_000 });
  expect(errors).toEqual([]);
});

test("MW2 leaves a document's version history off a phone, where Univer has no mobile part for it", async ({ page }) => {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.goto("/#/doc");
  await page.getByRole("button", { name: /^Create new / }).tap();
  await expect(page.locator(".editor-shell.editor-doc.editor-mobile")).toBeVisible();
  await saved(page, 60_000);
  await expect(historyButton(page)).toBeDisabled();
  expect(errors).toEqual([]);
});

test("MW2 edits a PDF on a phone and restores its pages after reopening", async ({ page }) => {
  await page.goto("/#/pdf");
  await page.getByRole("button", { name: /^Create new / }).tap();
  const shell = page.locator(".editor-shell.editor-pdf.editor-mobile");
  await expect(shell).toBeVisible();
  await saved(page, 60_000);
  await expect(page.getByRole("menubar")).toBeHidden();
  const overview = shell.locator('[data-pdf-page-overview="true"]');
  await expect(overview).toBeVisible();
  await measure(page, { pdfOverview: overview, pdfPage: overview.getByRole("button", { name: "Page 1", exact: true }) });
  await overview.getByRole("button", { name: "Page 1", exact: true }).tap();
  await expect(overview).toBeHidden();
  // The PDF's own toolbar is back: its More actions, not the shell's, which holds File › Agent changes on a phone.
  await expect(shell.getByLabel("PDF canvas").getByRole("button", { name: "More actions", exact: true })).toBeVisible();
  await shell.getByRole("button", { name: "Page preview", exact: true }).tap();
  await expect(overview).toBeVisible();
  await shell.getByRole("button", { name: "Organize pages", exact: true }).tap();
  await overview.getByRole("button", { name: "Insert blank page" }).tap();
  await expect(overview.getByRole("checkbox", { name: "Page 2", exact: true })).toBeVisible();
  await saved(page, 60_000);
  await page.reload();
  await saved(page, 60_000);
  await expect(overview.getByRole("button", { name: "Page 2", exact: true })).toBeVisible();
});

test("MW2 applies PDF editing and printing changes while the phone viewer stays open", async ({ browser }) => {
  test.setTimeout(150_000);
  const accounts = await prepareAccounts(browser, "Ada Lovelace", "Grace Hopper");
  const [, owner, reader] = accounts;
  const file = await make(owner, "pdf", "Shared phone PDF");
  try {
    const readerId = (await (await reader.request.get(api("session"))).json()).principal.user.id;
    const grant = (role: "editor" | "viewer") => call(owner, "drive.access.grant", { id: file, subject: { kind: "user", id: readerId }, role });
    await grant("editor");
    await reader.setViewportSize({ width: 390, height: 844 });
    await visit(reader, `#/file/${file}`);
    const shell = reader.locator(".editor-shell.editor-pdf.editor-mobile");
    const organize = shell.getByRole("button", { name: "Organize pages", exact: true });
    const overview = shell.locator('[data-pdf-page-overview="true"]');
    const readonly = shell.locator('[data-pdf-readonly="true"]');
    await expect(organize).toBeVisible({ timeout: 60_000 });
    await organize.click();
    await overview.getByRole("button", { name: "Insert blank page" }).click();
    await expect(overview.getByRole("checkbox", { name: "Page 2", exact: true })).toBeVisible();
    await saved(reader, 60_000);

    await grant("viewer");
    await expect(readonly).toBeVisible({ timeout: 30_000 });
    await expect(organize).toHaveCount(0);
    const zoom = shell.getByRole("button", { name: /^Zoom .*%/ });
    await zoom.click();
    await expect(reader.getByText("Print", { exact: true })).toBeVisible();

    const { settings } = await call<{ settings: { key: string; version: number }[] }>(owner, "drive.access.get", { id: file });
    await call(owner, "drive.access.settings.update", {
      id: file, key: "take_out", value: "editor", expectedVersion: settings.find(setting => setting.key === "take_out")!.version,
    });
    await expect(reader.getByText("Fit width", { exact: true })).toBeHidden({ timeout: 30_000 });
    await zoom.click();
    await expect(reader.getByText("Fit width", { exact: true })).toBeVisible();
    await expect(reader.getByText("Print", { exact: true })).toHaveCount(0);
    await grant("editor");
    await expect(organize).toBeVisible({ timeout: 30_000 });
    await expect(overview.getByRole("button", { name: "Page 2", exact: true })).toBeVisible();
  } finally {
    await remove(owner, file);
    await closeAccounts(accounts);
  }
});

async function chooseLayout(page: Page, name: "Desktop version" | "Mobile version") {
  // Compact Slack puts the account menu in the workspace drawer, which can stay open after the switch.
  const navigation = page.getByRole("button", { name: "Workspace navigation", exact: true });
  if (await navigation.isVisible()) await navigation.tap();
  await page.getByRole("button", { name: /^Account:/ }).tap();
  await page.getByRole("button", { name, exact: true }).tap();
  const drawer = page.getByTestId("slack-phone-drawer");
  if (await drawer.isVisible()) await drawer.getByRole("button", { name: "Close", exact: true }).first().tap();
}

test("a person can ask for the desktop arrangement on a phone", async ({ page }) => {
  // As Google's phone pages do, the account menu offers the desktop version; it is kept, and offered back.
  await page.goto("/#/sheet");
  await expect(page.getByRole("button", { name: "Create new spreadsheet" })).toBeVisible();
  await chooseLayout(page, "Desktop version");
  await page.locator(".ph-template").first().click();
  await expect(page.locator(".editor-shell.editor-desktop")).toBeVisible();
  await saved(page, 60_000);
  await expect(page.getByRole("menubar")).toBeVisible();
  await page.reload();
  await expect(page.getByRole("menubar")).toBeVisible();
  await page.goto("/#/sheet");
  await expect(page.locator(".ph-template").first()).toBeVisible();
  await chooseLayout(page, "Mobile version");
  await expect.poll(() => page.evaluate(() => localStorage.getItem("open-workspace:form-factor"))).toBeNull();
});

test("project switching and the account menu remain reachable in both phone layouts", async ({ page, request }) => {
  const project = await tool(request, "projects_project_create", { title: "Customer support renewal and contract review" });
  try {
    await page.goto("/?pack=google#/sheet");
    for (const layout of ["Desktop version", "Mobile version"]) {
      for (const width of [320, 390]) {
        await page.setViewportSize({ width, height: 844 });
        await page.getByRole("button", { name: "Active Project" }).tap();
        await expect(page.getByTestId("shell-goal-option-" + project.id)).toBeVisible();
        await page.keyboard.press("Escape");
        const menu = page.getByRole("button", { name: "Main menu" });
        const logo = page.getByRole("link", { name: "Sheets home" });
        const search = page.getByRole("search");
        await expect.poll(async () => {
          const [button, mark, field] = await Promise.all([menu.boundingBox(), logo.boundingBox(), search.boundingBox()]);
          return button && mark && field && button.x + button.width <= mark.x && mark.x + mark.width <= field.x;
        }).toBe(true);
        await menu.tap();
        const drawer = page.getByRole("navigation", { name: "Main menu" });
        await expect(drawer).toBeVisible();
        await page.keyboard.press("Escape");
        await expect(drawer).toBeHidden();
        await page.getByRole("button", { name: /^Account:/ }).tap({ trial: true });
        await expect(page.getByTestId("topbar-help-button")).toBeInViewport({ ratio: 1 });
      }
      await chooseLayout(page, layout);
    }
  } finally {
    await tool(request, "projects_project_archive", { projectId: project.id });
  }
});

async function measure(page: Page, elements: Record<string, Locator>) {
  await page.evaluate(() => document.fonts.ready.then(() => true));
  const measurements: Record<string, unknown> = {};
  for (const [name, locator] of Object.entries(elements)) {
    await test.info().attach(`phone-${name}.png`, { body: await locator.screenshot(), contentType: "image/png" });
    measurements[name] = await locator.evaluate(element => {
      const { x, y, width, height } = element.getBoundingClientRect();
      const style = getComputedStyle(element);
      return { x, y, width, height, radius: style.borderRadius, padding: style.padding, color: style.color,
        background: style.backgroundColor, font: style.fontFamily, fontSize: style.fontSize, lineHeight: style.lineHeight };
    });
  }
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(page.viewportSize()!.width);
  await test.info().attach("phone-layout", { body: JSON.stringify(measurements, null, 2), contentType: "application/json" });
}

test("MW1 Drive searches, creates and opens a folder with one tap, and renames it from the file menu", async ({ page }) => {
  await page.goto("/");
  const menu = page.getByRole("button", { name: "Main menu" });
  const search = page.getByRole("searchbox", { name: "Search in Drive" });
  const create = page.getByRole("button", { name: "New", exact: true });
  const sample = row(page, "Project brief");
  await expect(sample).toBeVisible();
  await measure(page, { search: page.getByRole("search"), create, row: sample, actions: actions(page, "Project brief") });
  await menu.tap();
  const drawer = page.getByRole("dialog", { name: "Main menu" });
  await expect(drawer).toBeVisible();
  await measure(page, { drawer });
  await page.keyboard.press("Escape");
  await expect(menu).toBeFocused();
  await menu.tap();
  await side(page, "My files").tap();
  await expect(drawer).toBeHidden();
  await create.tap();
  await menuItem(page, "New folder").tap();
  await page.getByLabel("Name", { exact: true }).fill("Phone folder");
  await page.getByRole("button", { name: "Create", exact: true }).tap();
  const folder = row(page, "Phone folder");
  await folder.tap();
  await expect(page.getByRole("heading", { name: "Phone folder" })).toBeVisible();
  await expect(page.getByText("No files here yet", { exact: true })).toBeVisible();
  await search.fill("Phone folder");
  await search.press("Enter");
  await actions(page, "Phone folder").tap();
  await measure(page, { menu: page.getByRole("menu", { name: "Actions", exact: true }) });
  await menuItem(page, "Rename").tap();
  await page.getByLabel("Name", { exact: true }).fill("Renamed by phone");
  await page.getByRole("button", { name: "OK", exact: true }).tap();
  await search.fill("Renamed by phone");
  await search.press("Enter");
  await expect(row(page, "Renamed by phone")).toBeVisible();
  // The search is kept in the address (DS1): after a reload the renamed folder is found again by its new name.
  await page.reload();
  await expect(page.getByRole("heading", { name: "Search results" })).toBeVisible();
  await expect(row(page, "Renamed by phone")).toBeVisible();
});

for (const [kind, sample, noun] of [["doc", "Project brief", "document"], ["sheet", "Roadmap", "spreadsheet"], ["slide", "Studio portfolio", "presentation"]]) {
  test(`MW1 ${kind} home searches a real file and offers its menu, drawer, templates and New`, async ({ page }) => {
    await page.goto(`/#/${kind}`);
    const search = page.getByRole("searchbox", { name: "Search", exact: true });
    const create = page.getByRole("button", { name: `Create new ${noun}` });
    const file = page.getByRole("link", { name: new RegExp(`^Open .*${sample}`, "i") }).first();
    await expect(file).toBeVisible();
    await measure(page, { search: page.getByRole("search"), row: file, create });
    await search.fill("no document with this title");
    await expect(file).toBeHidden();
    await search.fill(sample);
    await expect(file).toBeVisible();
    await page.getByRole("button", { name: "Clear search" }).tap();
    await file.locator("..").getByRole("button", { name: /^Actions for / }).tap();
    await page.getByRole("button", { name: "Rename", exact: true }).tap();
    await expect(page.getByRole("dialog")).toBeVisible();
    await page.getByRole("button", { name: "Cancel", exact: true }).tap();
    const menu = page.getByRole("button", { name: "Main menu" });
    await menu.tap();
    const drawer = page.getByRole("dialog", { name: "Main menu" });
    await expect(drawer).toBeVisible();
    await measure(page, { drawer });
    await drawer.getByRole("button", { name: "Close", exact: true }).tap();
    await expect(menu).toBeFocused();
    await menu.tap();
    await drawer.getByRole("button", { name: "Template gallery" }).tap();
    await expect(page.getByRole("button", { name: new RegExp(`Blank ${noun}`, "i") })).toBeVisible();
    await create.tap();
    await saved(page, 60_000);
  });
}

test("MW1 keeps a phone's layout choice across rotation and apart from the desktop choice", async ({ page }) => {
  await page.goto("/#/sheet");
  await expect(page.locator(".ph-list-row").first()).toBeVisible();
  await page.getByRole("button", { name: "Grid view" }).tap();
  await page.setViewportSize({ width: 844, height: 390 });
  await expect(page.locator("html")).toHaveAttribute("data-form-factor", "mobile");
  await expect(page.locator(".ph-card").first()).toBeVisible();
  await page.goto("/#/files");
  await expect(page.getByRole("radio", { name: "Grid layout" })).toBeChecked();
  await page.getByRole("radio", { name: "List layout" }).tap();
  await chooseLayout(page, "Desktop version");
  await expect(page.getByRole("radio", { name: "Grid layout" })).toBeChecked();
  await page.goto("/#/sheet");
  await expect(page.locator(".ph-card").first()).toBeVisible();
  await chooseLayout(page, "Mobile version");
  await expect(page.locator(".ph-list-row").first()).toBeVisible();
});

test("Docs and Slides switch between review and editing controls as a phone user's role changes", async ({ browser }) => {
  test.setTimeout(150_000);
  const accounts = await prepareAccounts(browser, "Ada Lovelace", "Grace Hopper");
  const [, owner, reader] = accounts;
  const paragraph = "Review the budget";
  const files: string[] = [];
  try {
    await reader.setViewportSize({ width: 390, height: 844 });
    const { principal } = await (await reader.request.get(api("session"))).json();
    for (const kind of ["doc", "slide"]) {
      const { id } = await call<{ id: string }>(owner, "office.document.create", {
        kind, name: `Phone review ${kind}`, ...(kind === "doc" ? { text: paragraph } : {}),
      });
      files.push(id);
      const grant = (role: string) => call(owner, "drive.access.grant", { id, subject: { kind: "user", id: principal.user.id }, role });
      await grant("viewer");
      await visit(reader, `#/file/${id}`);
      await saved(reader);
      const host = reader.locator(".univer-host");
      const comment = reader.getByRole("button", { name: "Insert comment", exact: true });
      await expect(reader.getByRole("button", { name: "Print", exact: true })).toBeEnabled();
      await expect(comment).toHaveCount(0);
      await expect(host.getByRole("button", { name: /^(New slide|Insert|Edit)$/ })).toHaveCount(0);
      await grant("commenter");
      await expect(comment).toBeEnabled();
      if (kind === "doc") {
        await reader.bringToFront();
        await host.locator("canvas:visible").last().click({ position: { x: 170, y: 85 } });
        // Anchor the comment to a word in Docs, as in the desktop collaboration test. Select All can target the page.
        await expect(host.locator("[contenteditable]:focus")).toHaveCount(1);
        for (const _ of paragraph) await reader.keyboard.press("ArrowLeft");
        for (const _ of "Review") await reader.keyboard.press("Shift+ArrowRight");
        await comment.click();
        const submit = reader.getByRole("button", { name: "Comment", exact: true });
        await expect(submit).toBeVisible();
        await reader.keyboard.type("Please review from my phone");
        await submit.click();
        await expect(reader.getByText("Please review from my phone", { exact: true }).filter({ visible: true }).first()).toBeVisible();
      }
      await grant("editor");
      await expect(reader.getByRole("button", { name: "Print", exact: true })).toHaveCount(0);
      if (kind === "slide") {
        await expect(host.getByRole("button", { name: "Insert", exact: true })).toBeEnabled();
        await expect(host.getByRole("button", { name: "Edit", exact: true })).toBeEnabled();
      }
      await grant("viewer");
      await expect(reader.getByRole("button", { name: "Print", exact: true })).toBeEnabled();
      await expect(comment).toHaveCount(0);
    }
  } finally {
    await visit(reader, "#/files");
    await remove(owner, ...files);
    await closeAccounts(accounts);
  }
});
