import { expect, test, type APIRequestContext, type Page } from "@playwright/test";
import { cell, downloadSnapshot, menuItem, row, saved, side, startEmpty } from "./support/workspace";

/*
 * Desktop browser compatibility (BP39; BRW-001 to BRW-002; BRW-AT-01).
 * Runs across Google Chrome, Microsoft Edge, Mozilla Firefox and Safari (WebKit) to verify core workspace journeys,
 * design tokens (--ow-*), native GM3 form controls, dialogs, focus visibility, Office editing, RTL logical layout,
 * and zero runtime console/page errors or unhandled promise rejections.
 */

interface ErrorRecorder {
  withUniverUpstream: <T>(run: () => Promise<T>) => Promise<T>;
  assertClean: () => Promise<void>;
}

// Known upstream Univer SDK 1.6.0 Chromium console messages that do not affect editor behavior:
// 1. @univerjs/ui DesktopBeforeCloseService registers window.addEventListener("unload", ...), triggering
//    Chromium 140+'s default Permissions-Policy unload deprecation message.
// 2. @univerjs/network univer.network.socket.service calls WebSocket.send() without checking readyState during
//    editor teardown/navigation, logging "WebSocket is already in CLOSING or CLOSED state." in Chromium.
const KNOWN_UNIVER_UPSTREAM_CONSOLE_ERRORS = [
  /^Permissions policy violation: unload is not allowed in this document\.$/,
  /^WebSocket is already in CLOSING or CLOSED state\.$/,
];

async function recordRuntimeErrors(page: Page, options: { allowUniverUpstream?: boolean } = {}): Promise<ErrorRecorder> {
  const pageErrors: string[] = [];
  const consoleErrors: string[] = [];
  const rejections: string[] = [];
  let allowUniverUpstream = options.allowUniverUpstream ?? false;

  page.on("pageerror", (error) => pageErrors.push(String(error)));
  page.on("console", (message) => {
    if (message.type() !== "error") return;
    const text = message.text();
    if (allowUniverUpstream && KNOWN_UNIVER_UPSTREAM_CONSOLE_ERRORS.some((pattern) => pattern.test(text))) return;
    consoleErrors.push(text);
  });

  // Persist unhandled promise rejections on the Node side so records survive page.reload() and full navigations.
  await page.exposeFunction("__owRecordUnhandledRejection", (reason: string) => {
    rejections.push(reason);
  });
  await page.addInitScript(() => {
    window.addEventListener("unhandledrejection", (event) => {
      const record = (window as unknown as { __owRecordUnhandledRejection?: (reason: string) => void })
        .__owRecordUnhandledRejection;
      record?.(String(event.reason));
    });
  });

  return {
    async withUniverUpstream<T>(run: () => Promise<T>): Promise<T> {
      const previous = allowUniverUpstream;
      allowUniverUpstream = true;
      try {
        return await run();
      } finally {
        allowUniverUpstream = previous;
      }
    },
    async assertClean() {
      expect(pageErrors, "uncaught page errors").toEqual([]);
      expect(consoleErrors, "console.error messages").toEqual([]);
      expect(rejections, "unhandled promise rejections").toEqual([]);
    },
  };
}

async function clearCalendarRange(request: APIRequestContext, from: string, to: string) {
  const listed = await request.post("/workspace-api/capabilities/calendar.event.list", {
    data: { from, to, timeZone: "UTC" },
  });
  expect(listed.ok()).toBe(true);
  const { occurrences } = (await listed.json()) as { occurrences: { event: string }[] };
  for (const event of new Set(occurrences.map((item) => item.event))) {
    const deleted = await request.post("/workspace-api/capabilities/calendar.event.delete", { data: { event } });
    expect(deleted.ok()).toBe(true);
  }
}

test.beforeEach(startEmpty);

test("BRW-AT-01: core workspace journeys, design tokens, Office editing and Admin controls work across desktop browsers", async ({ page, browserName }) => {
  test.setTimeout(90_000);
  const errors = await recordRuntimeErrors(page);

  // 1. Drive home, interface pack design tokens (--ow-*) and light/dark theme surface switching.
  await page.goto("/");
  await expect(page.getByRole("heading", { name: "Welcome to Drive" })).toBeVisible();
  const tokens = await page.evaluate(() => {
    const read = () => {
      const style = getComputedStyle(document.documentElement);
      return {
        primary: style.getPropertyValue("--ow-color-primary").trim(),
        surface: style.getPropertyValue("--ow-color-surface").trim(),
        onSurface: style.getPropertyValue("--ow-color-on-surface").trim(),
        bodyFont: style.getPropertyValue("--ow-font-family-body").trim(),
      };
    };
    const light = read();
    document.documentElement.dataset.theme = "dark";
    const dark = read();
    delete document.documentElement.dataset.theme;
    return { light, dark };
  });
  expect(tokens.light.primary).not.toBe("");
  expect(tokens.light.surface).not.toBe("");
  expect(tokens.light.onSurface).not.toBe("");
  expect(tokens.light.bodyFont).not.toBe("");
  expect(tokens.dark.surface).not.toBe("");
  expect(tokens.dark.surface).not.toBe(tokens.light.surface);

  // 2. Drive folder creation, file upload, list/grid layout toggle, search and Drive viewer.
  await side(page, "My files").click();
  await expect(page.getByRole("heading", { name: "My files" })).toBeVisible();
  await page.getByRole("button", { name: "New", exact: true }).click();
  await menuItem(page, "New folder").click();
  const folderDialog = page.getByRole("dialog");
  await expect(folderDialog).toBeVisible();
  await folderDialog.getByLabel("Name", { exact: true }).fill("Browser Compat Folder");
  await folderDialog.getByRole("button", { name: "Create", exact: true }).click();
  await expect(folderDialog).toHaveCount(0);

  await page.getByRole("radio", { name: "Grid layout" }).click();
  await cell(page, "Browser Compat Folder").dblclick();
  await expect(page.getByRole("heading", { name: "Browser Compat Folder" })).toBeVisible();

  await page.getByLabel("File upload").setInputFiles({
    name: "compat-note.txt",
    mimeType: "text/plain",
    buffer: Buffer.from("Cross-browser workspace check"),
  });
  await cell(page, "compat-note.txt").dblclick();
  await expect(page.getByRole("heading", { name: "compat-note.txt" })).toBeVisible();
  await expect(page.locator(".dv-paper pre")).toHaveText("Cross-browser workspace check");
  await page.getByRole("link", { name: "Close" }).click();
  await expect(page.getByRole("heading", { name: "Browser Compat Folder" })).toBeVisible();

  // Drive search suggests the file while typing and lists it on the results page after Enter (DS1).
  const searchBox = page.getByRole("searchbox", { name: "Search in Drive" });
  await searchBox.fill("compat-note");
  await expect(page.getByTestId("drive-search-suggestions").getByRole("option", { name: /compat-note\.txt/ })).toBeVisible();
  await searchBox.press("Enter");
  await expect(page).toHaveURL(/#\/search\?q=compat-note/);
  await expect(cell(page, "compat-note.txt")).toBeVisible();
  await page.getByRole("radio", { name: "List layout" }).click();
  await expect(row(page, "compat-note.txt")).toBeVisible();

  // Drive steps must complete with zero console/page errors or unhandled rejections before entering Univer.
  await errors.assertClean();

  // 3. Office spreadsheet creation, Univer canvas editing, reload and persistence.
  //    Allowlist the two documented upstream Univer 1.6.0 Chromium teardown messages ONLY for this Univer lifecycle.
  await errors.withUniverUpstream(async () => {
    await page.goto("/#/sheet");
    await page.getByRole("button", { name: /^Budget tracker/ }).click();
    await saved(page, 30_000);
    const grid = page.locator('.univer-host canvas[id^="univer-sheet-main-canvas_"]');
    await expect(grid).toBeVisible();
    await grid.click({ position: { x: 76, y: 35 } });
    await page.keyboard.type("Browser verified");
    await page.keyboard.press("Enter");
    const firstExport = await downloadSnapshot(page);
    const firstSheet = firstExport.data.sheets[firstExport.data.sheetOrder[0]];
    expect(firstSheet.cellData[0][0].v).toBe("Browser verified");
    await errors.assertClean();
    await page.reload();
    await saved(page, 30_000);
    const reloadedExport = await downloadSnapshot(page);
    const reloadedSheet = reloadedExport.data.sheets[reloadedExport.data.sheetOrder[0]];
    expect(reloadedSheet.cellData[0][0].v).toBe("Browser verified");
    // Navigate away inside the Univer scope so its editor-teardown socket close stays isolated from Admin.
    await page.goto("/#/admin/p/console.apps");
    await expect(page.getByRole("heading", { name: "Overview" })).toBeVisible();
  });

  // 4. Admin console controls (switch, checkboxes, radios and keyboard focus-visible).
  const switches = page.locator('input[type="checkbox"][role="switch"]');
  await expect(switches.first()).toBeVisible();
  const switchBox = await switches.first().boundingBox();
  expect(switchBox?.width).toBeGreaterThanOrEqual(40);
  expect(switchBox?.height).toBeGreaterThanOrEqual(24);

  await page.goto("/#/admin/p/notifications.notices");
  const radio = page.locator('input[type="radio"]').first();
  const checkbox = page.locator('input[type="checkbox"]:not([role="switch"])').first();
  await expect(radio).toBeVisible();
  await expect(checkbox).toBeVisible();
  const radioBox = await radio.boundingBox();
  const checkboxBox = await checkbox.boundingBox();
  expect(Math.round(radioBox?.width ?? 0)).toBe(20);
  expect(Math.round(radioBox?.height ?? 0)).toBe(20);
  expect(Math.round(checkboxBox?.width ?? 0)).toBe(18);
  expect(Math.round(checkboxBox?.height ?? 0)).toBe(18);

  // Keyboard focus visibility: Tabbing onto an interactive control renders an actual outline or focus box-shadow.
  // On macOS WebKit without Full Keyboard Access, Option+Tab (Alt+Tab) traverses non-text controls.
  await checkbox.focus();
  await page.keyboard.press(browserName === "webkit" ? "Alt+Tab" : "Tab");
  const focused = await page.evaluate(() => {
    const active = document.activeElement as HTMLElement | null;
    if (!active) return null;
    const style = getComputedStyle(active);
    return {
      tag: active.tagName,
      outlineStyle: style.outlineStyle,
      boxShadow: style.boxShadow,
    };
  });
  expect(focused).not.toBeNull();
  expect(focused!.tag).not.toBe("BODY");
  expect(
    focused!.outlineStyle !== "none" || focused!.boxShadow !== "none",
    `expected visible focus ring (outline or box-shadow) on ${focused!.tag}`,
  ).toBe(true);

  await errors.assertClean();
});

test("Calendar, Chat and native select/dialog controls behave consistently across desktop browsers", async ({ page, request }) => {
  const errors = await recordRuntimeErrors(page);
  await clearCalendarRange(request, "2026-11-15T00:00:00.000Z", "2026-11-29T00:00:00.000Z");

  // Calendar: Material 3 View menu button (Day / Week / Month / Year / Schedule / 4 days).
  await page.goto("/#/calendar/week/2026-11-20");
  await expect(page.getByRole("heading", { level: 1, name: "November 2026" })).toBeVisible();
  const viewMenu = page.getByRole("button", { name: /^View:/ });
  await expect(viewMenu).toBeVisible();
  const selectBox = await viewMenu.boundingBox();
  expect(Math.round(selectBox?.height ?? 0)).toBeGreaterThanOrEqual(36);

  await viewMenu.click();
  await page.getByRole("menuitem", { name: /^Month/ }).click();
  await expect(page).toHaveURL(/#\/calendar\/month\/2026-11-20$/);
  await viewMenu.click();
  await page.getByRole("menuitem", { name: /^Week/ }).click();
  await expect(page).toHaveURL(/#\/calendar\/week\/2026-11-20$/);

  // Calendar event dialog: open, fill date/time/text fields, save, inspect details and delete.
  const calendarSide = page.getByRole("complementary", { name: "Calendars" });
  await calendarSide.getByRole("button", { name: "Create", exact: true }).click();
  await calendarSide.getByRole("menuitem", { name: "Event", exact: true }).click();
  const eventDialog = page.getByRole("dialog", { name: "New event", exact: true });
  await expect(eventDialog).toBeVisible();
  await eventDialog.getByLabel("Add title").fill("Cross-browser sync");
  await eventDialog.getByLabel("Start date").fill("2026-11-20");
  await eventDialog.getByLabel("Start time").fill("10:00");
  await eventDialog.getByLabel("End time").fill("11:00");
  await eventDialog.getByRole("button", { name: "Save", exact: true }).click();

  const chip = page.getByRole("button", { name: /^Cross-browser sync, / });
  await expect(chip).toBeVisible();
  await chip.click();
  const detailsDialog = page.getByRole("dialog", { name: "Cross-browser sync", exact: true });
  await expect(detailsDialog).toBeVisible();
  await detailsDialog.getByRole("button", { name: "Delete event" }).click();
  await expect(chip).toHaveCount(0);

  // Chat renders cleanly without runtime errors on the local server (built-in Chat works out of the box).
  await page.goto("/#/chat");
  await expect(page.getByRole("navigation", { name: "Chat" })).toBeVisible();

  await errors.assertClean();
});

test("RTL logical layout and narrow viewport avoid horizontal overflow across desktop browsers", async ({ page }) => {
  const errors = await recordRuntimeErrors(page);

  await page.goto("/#/files");
  await expect(page.getByRole("heading", { name: "My files" })).toBeVisible();
  const nav = page.getByRole("navigation", { name: "Drive" });
  const panel = page.locator("main.dr-panel");
  await expect(nav).toBeVisible();
  await expect(panel).toBeVisible();

  // In LTR, logical inline-start places the navigation rail to the left of the main content panel.
  const ltrNav = (await nav.boundingBox())!;
  const ltrPanel = (await panel.boundingBox())!;
  expect(ltrNav.x).toBeLessThan(ltrPanel.x);

  // In RTL (as tests/text.spec.ts sets documentElement.dir until RTL catalogs ship), logical inline-start flips it right.
  await page.evaluate(() => {
    document.documentElement.dir = "rtl";
  });
  await expect(page.locator("html")).toHaveAttribute("dir", "rtl");
  const rtlNav = (await nav.boundingBox())!;
  const rtlPanel = (await panel.boundingBox())!;
  expect(rtlNav.x).toBeGreaterThan(rtlPanel.x);
  await expect.poll(() =>
    page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth),
  ).toBe(true);

  // Narrow viewport keeps layout within bounds without horizontal overflow.
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(panel).toBeVisible();
  await expect.poll(() =>
    page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth),
  ).toBe(true);

  await errors.assertClean();
});
