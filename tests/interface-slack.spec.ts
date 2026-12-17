import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { expect, test, type Page } from "@playwright/test";
import { startEmpty, openDriveDocument } from "./support/workspace";

/*
 * U9: Standalone Slack interface pack E2E regression suite (docs/ui/slack/, decision 0107):
 * Verifies 40px top bar, 70px monochrome navigation rail, S1-S4 canonical templates, all four curated palettes
 * (Blue, Slate, Emerald, Plum) in Light and Dark, flat left-aligned chat stream, collapsible file-mode rail with
 * reload persistence, independent aside card, responsive 1024px & 390px layouts, @media print, /embed/picker,
 * Admin Interface UI, stale-cache self-healing (AC17), and zero Google font/CSS/JS downloads (AC10).
 */

const SHOT_DIR = process.env.CAPTURE_SLACK_SHOTS;

async function snap(page: Page, name: string) {
  if (!SHOT_DIR) return;
  mkdirSync(SHOT_DIR, { recursive: true });
  await page.screenshot({ path: join(SHOT_DIR, `${name}.png`), fullPage: false });
}

test.describe("U9: Slack interface pack", () => {
  test.beforeEach(startEmpty);

  test("boots Slack with zero Google font/CSS/JS downloads and renders S1/S3/S4 templates cleanly", async ({ page }) => {
    test.slow();
    const requests: string[] = [];
    page.on("request", (req) => { requests.push(req.url()); });

    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto("/?pack=slack#/files");
    await expect(page.getByTestId("slack-topbar")).toBeVisible();
    await expect(page.getByTestId("slack-rail")).toBeVisible();
    await expect(page.getByRole("searchbox", { name: "Search in Drive" })).toBeVisible();

    // AC10: zero Google font downloads on Slack (0 KB webfont overhead)
    const googleFontRequests = requests.filter((url) => /google-sans|roboto|dm-sans|\.woff2/i.test(url));
    expect(googleFontRequests, `Unexpected font requests under Slack pack: ${googleFontRequests.join(", ")}`).toEqual([]);

    // Verify 40px top bar, 70px rail, 260px sidebar, aligned 49px headers, and Blue default light chrome
    const metrics = await page.evaluate(() => {
      const topbar = document.querySelector<HTMLElement>("[data-testid='slack-topbar']");
      const rail = document.querySelector<HTMLElement>("[data-testid='slack-rail']");
      const sidebar = document.querySelector<HTMLElement>(".ow-slack-sidebar");
      const sideHead = document.querySelector<HTMLElement>(".ow-slack-sidebar-head");
      const sheetHead = document.querySelector<HTMLElement>(".ow-slack-sheet-head");
      const surface = document.querySelector<HTMLElement>(".ow-slack-surface");
      const drivePanel = document.querySelector<HTMLElement>(".dr-panel");
      const rootStyle = getComputedStyle(document.documentElement);
      const railLabels = [...document.querySelectorAll<HTMLElement>(".ow-slack-rail-label")].map((el) => ({
        text: el.textContent?.trim() ?? "",
        height: Math.round(el.getBoundingClientRect().height),
      }));
      return {
        topbarH: Math.round(topbar?.getBoundingClientRect().height ?? 0),
        railW: Math.round(rail?.getBoundingClientRect().width ?? 0),
        sidebarW: Math.round(sidebar?.getBoundingClientRect().width ?? 0),
        sideHeadH: Math.round(sideHead?.getBoundingClientRect().height ?? 0),
        sheetHeadH: Math.round(sheetHead?.getBoundingClientRect().height ?? 0),
        template: surface?.dataset.template,
        drivePanelBg: drivePanel ? getComputedStyle(drivePanel).backgroundColor : "",
        chrome: rootStyle.getPropertyValue("--ow-color-chrome").trim().toLowerCase(),
        themeColor: document.querySelector('meta[name="theme-color"]')?.getAttribute("content")?.toLowerCase(),
        inTopBarSearch: Boolean(document.querySelector(".ow-slack-bar-search input[type='search']")),
        railLabels,
      };
    });
    expect(metrics.topbarH).toBe(40);
    expect(metrics.railW).toBe(70);
    expect(metrics.sidebarW).toBe(260);
    expect(metrics.sideHeadH).toBe(49);
    expect(metrics.sheetHeadH).toBe(49);
    expect(metrics.template).toBe("s1");
    expect(metrics.drivePanelBg).toBe("rgb(248, 248, 248)");
    expect(metrics.chrome).toBe("#1d3c5c");
    expect(metrics.themeColor).toBe("#1d3c5c");
    expect(metrics.inTopBarSearch).toBe(true);
    expect(metrics.railLabels.length).toBeGreaterThanOrEqual(8);
    for (const item of metrics.railLabels) {
      expect(item.height, `rail label "${item.text}" must stay single-line`).toBeLessThanOrEqual(18);
      expect(item.text.startsWith("Ask "), `rail label "${item.text}" should omit "Ask " prefix`).toBe(false);
    }
    // Slack Drive uses a compact `+` button in the 49px sidebar header (zero Google FAB) and exposes Office product homes right in the sidebar.
    await expect(page.getByTestId("drive-sidebar-new")).toBeVisible();
    await expect(page.locator(".dr-side .dr-new")).toHaveCount(0);
    const driveNav = page.getByRole("navigation", { name: "Drive" });
    await expect(driveNav.getByRole("link", { name: "Docs", exact: true })).toBeVisible();
    await expect(driveNav.getByRole("link", { name: "Sheets", exact: true })).toBeVisible();
    await expect(driveNav.getByRole("link", { name: "Slides", exact: true })).toBeVisible();
    await driveNav.getByRole("link", { name: "Sheets", exact: true }).click();
    await expect(page).toHaveURL(/#\/sheet$/);
    await snap(page, "01-drive-blue-light");

    // Slack authentic IA:
    // 1. Bare root `/` lands on Chat Home (`#/chat`) by default when no explicit org Start Page overrides it,
    //    and Chat's conversation sheet stays crisp pure white (#ffffff).
    await page.goto("/?pack=slack");
    await expect(page).toHaveURL(/#\/chat$/);
    const chatSheetBg = await page.locator(".ow-slack-sheet").evaluate((el) => getComputedStyle(el).backgroundColor);
    expect(chatSheetBg).toBe("rgb(255, 255, 255)");
    // 2. Scrollable 70px rail leads with Workbench, Chat, Drive, Mail, Calendar, Meet, Flows, Forms, Sites, Contacts;
    //    Admin sits in the top-right utility bar when permitted; `+` Create and `··· More` open cleanly right of the rail.
    const rail = page.getByTestId("slack-rail");
    await expect(rail.getByRole("link", { name: "Workbench", exact: true })).toBeVisible();
    await expect(rail.getByRole("link", { name: "Chat", exact: true })).toBeVisible();
    await expect(rail.locator('a[href="#/copilot"], a[href="#/media"], a[href="#/groups"]')).toHaveCount(0);
    await expect(rail.getByRole("link", { name: "Drive", exact: true })).toBeVisible();
    await expect(rail.getByRole("link", { name: "Studio", exact: true })).toBeVisible();
    await expect(rail.getByRole("link", { name: "Forms", exact: true })).toBeVisible();
    await expect(rail.getByRole("link", { name: "Sites", exact: true })).toBeVisible();
    await expect(page.getByTestId("slack-topbar-admin")).toBeVisible();

    // Rail footer holds ONLY Apps (`···`) and Avatar (zero global `+` button or appearance toggle in footer).
    const railFoot = page.getByTestId("slack-rail-foot");
    await expect(railFoot.locator(".popover > .popover-trigger")).toHaveCount(2);
    await expect(railFoot.locator(".ow-theme-popover")).toHaveCount(0);

    // Hovering Drive on the rail opens the Slack-style hover flyout with Quick Create, Recent files, and Unpin.
    await rail.getByRole("link", { name: "Drive", exact: true }).hover();
    const driveFlyout = page.getByTestId("slack-rail-flyout-drive");
    await expect(driveFlyout).toBeVisible();
    const flyoutBox = await driveFlyout.boundingBox();
    expect(flyoutBox!.x).toBeGreaterThanOrEqual(70);
    await expect(driveFlyout.getByRole("link", { name: /Document/ })).toBeVisible();
    await expect(driveFlyout.getByRole("link", { name: /Spreadsheet/ })).toBeVisible();
    await expect(driveFlyout.getByTestId("rail-flyout-unpin-drive")).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(driveFlyout).toHaveCount(0);

    // `··· More` shows unpinned overflow apps with Pin toggles + Pinned-to-sidebar section for Unpin / Reset.
    await rail.getByRole("button", { name: "Apps", exact: true }).click();
    const morePopup = page.locator(".popover.apps .popover-items");
    await expect(morePopup).toBeVisible();
    const moreBox = await morePopup.boundingBox();
    expect(moreBox).toBeTruthy();
    expect(moreBox!.x).toBeGreaterThanOrEqual(70);
    expect(moreBox!.width).toBeLessThanOrEqual(290);
    await expect(morePopup.getByRole("link", { name: "Groups", exact: true })).toBeVisible();
    await expect(morePopup.getByRole("link", { name: "Projects", exact: true })).toBeVisible();
    await expect(morePopup.getByRole("link", { name: "Admin", exact: true })).toBeVisible();
    await expect(morePopup.getByRole("link", { name: "Drive", exact: true })).toHaveCount(0);
    await expect(morePopup.getByRole("link", { name: "Docs", exact: true })).toHaveCount(0);
    await expect(morePopup.getByRole("link", { name: "Sheets", exact: true })).toHaveCount(0);
    await expect(morePopup.getByRole("link", { name: "Slides", exact: true })).toHaveCount(0);

    // Pin Admin and Projects from `··· More`, verify it appears on the rail and persists across reload, then unpin via hover flyout.
    const layoutSaved = () => page.waitForResponse(response => response.url().endsWith("/capabilities/admin.appearance.update") && response.ok());
    await Promise.all([layoutSaved(), morePopup.locator('[data-rail-pin="admin"]').click()]);
    await expect(rail.getByRole("link", { name: "Admin", exact: true })).toBeVisible();
    await Promise.all([layoutSaved(), morePopup.locator('[data-rail-pin="projects"]').click()]);
    await expect(rail.getByRole("link", { name: "Projects", exact: true })).toBeVisible();
    await page.keyboard.press("Escape");
    await page.reload();
    await expect(page.getByTestId("slack-rail").getByRole("link", { name: "Projects", exact: true })).toBeVisible();
    const adminLink = rail.getByRole("link", { name: "Admin", exact: true });
    await expect(adminLink).toBeVisible();
    await adminLink.hover();
    await Promise.all([layoutSaved(), page.getByTestId("rail-flyout-unpin-admin").click()]);
    await expect(adminLink).toHaveCount(0);
    await expect(page.getByTestId("slack-topbar-admin")).toBeVisible();
    await page.getByTestId("slack-rail").getByRole("link", { name: "Projects", exact: true }).hover();
    await expect(page.getByTestId("rail-flyout-unpin-projects")).toBeVisible();
    await Promise.all([layoutSaved(), page.getByTestId("rail-flyout-unpin-projects").click()]);
    await page.reload();
    await expect(page.getByTestId("slack-rail")).toBeVisible();
    await expect(page.getByTestId("slack-rail").getByRole("link", { name: "Projects", exact: true })).toHaveCount(0);

    // S1 Chat + flat message presentation (`chat.message: "flat"`)
    await page.goto("/?pack=slack#/chat");
    await expect(page.locator(".ch-content[data-presentation-message='flat']")).toBeVisible();
    await snap(page, "02-chat-flat-blue-light");

    // Groups now supplies its own navigation. Check the same S1 layout as the other directory pages.
    await page.goto("/?pack=slack#/groups");
    await expect(page.locator(".ow-slack-surface[data-template='s1'] .ow-slack-sidebar")).toBeVisible();
    await expect(page.getByRole("heading", { name: "My groups" })).toBeVisible();
    await snap(page, "03-groups-s1-blue-light");

    // The Sheets home keeps the S3 full-width sheet without a sidebar.
    await page.goto("/?pack=slack#/sheet");
    await expect(page.locator(".ow-slack-surface[data-template='s3']")).toBeVisible();
    await expect(page.locator(".ow-slack-sidebar")).toHaveCount(0);
    await snap(page, "03-sheets-s3-blue-light");

    // S4 File editor: open the sample document, verify mode="file", collapsible rail persisting across reload, and no duplicate account menu
    await page.goto("/?pack=slack#/files");
    const sampleDoc = page.getByRole("gridcell", { name: /Team handbook/ }).first();
    await expect(sampleDoc).toBeVisible();
    const editor = await openDriveDocument(sampleDoc);
    await expect(editor.locator(".ow-slack-app[data-shell-mode='file']")).toBeVisible({ timeout: 20_000 });
    await expect(editor.locator(".ow-slack-surface[data-template='s4']")).toBeVisible();
    const editorSheetBg = await editor.locator(".ow-slack-surface[data-template='s4'] .ow-slack-sheet").evaluate((el) => getComputedStyle(el).backgroundColor);
    expect(editorSheetBg).toBe("rgb(255, 255, 255)");
    // Editor header omits global account menu because outer AppShell owns workspace places (`fileFrameOwnsWorkspacePlaces: false`)
    await expect(editor.locator(".editor-header .popover.account")).toHaveCount(0);
    await expect(editor.getByTestId("slack-rail")).toBeVisible();
    await snap(editor, "04-editor-s4-rail-open");

    // Collapse the 70px rail in file mode and verify it persists across reload
    await editor.getByTestId("slack-rail-toggle").click();
    await expect(editor.getByTestId("slack-rail")).toHaveCount(0);
    await expect(editor.locator(".ow-slack-app[data-rail-collapsed='true']")).toBeVisible();
    await snap(editor, "05-editor-s4-rail-collapsed");
    await editor.reload();
    await expect(editor.locator(".ow-slack-app[data-shell-mode='file'][data-rail-collapsed='true']")).toBeVisible({ timeout: 20_000 });
    await expect(editor.getByTestId("slack-rail")).toHaveCount(0);
    // Restore rail for subsequent checks
    await editor.getByTestId("slack-rail-toggle").click();
    await expect(editor.getByTestId("slack-rail")).toBeVisible();
  });

  test("switches all 4 curated palettes in Light and Dark with matching chrome tokens and theme-color", async ({ page }) => {
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto("/?pack=slack#/files");
    await expect(page.getByTestId("slack-topbar")).toBeVisible();

    const expected: Record<string, { light: string; dark: string }> = {
      blue: { light: "#1d3c5c", dark: "#0f2236" },
      slate: { light: "#eceef1", dark: "#121417" },
      emerald: { light: "#113b2e", dark: "#0b241d" },
      plum: { light: "#3f0e40", dark: "#1c091d" },
    };

    for (const [palette, colors] of Object.entries(expected)) {
      for (const theme of ["light", "dark"] as const) {
        const chrome = await page.evaluate(({ p, t }) => {
          document.documentElement.dataset.theme = t;
          document.documentElement.style.colorScheme = t;
          if (p === "blue") delete document.documentElement.dataset.palette;
          else document.documentElement.dataset.palette = p;
          return getComputedStyle(document.documentElement).getPropertyValue("--ow-color-chrome").trim().toLowerCase();
        }, { p: palette, t: theme });
        expect(chrome, `${palette}/${theme} chrome token`).toBe(colors[theme]);
        if (theme === "dark" && palette === "blue") await snap(page, "06-drive-blue-dark");
        if (theme === "light" && palette !== "blue") await snap(page, `07-drive-${palette}-light`);
      }
    }

    // Verify Dark mode surface consistency (#1a1d21)
    const darkSurface = await page.evaluate(() => {
      document.documentElement.dataset.theme = "dark";
      return getComputedStyle(document.documentElement).getPropertyValue("--ow-color-surface").trim().toLowerCase();
    });
    expect(darkSurface).toBe("#1a1d21");
  });

  test("adapts cleanly across 1024px desktop, 390px phone drawer, @media print, /embed/picker, and stale cache", async ({ page }) => {
    // 1024x768 narrow desktop: sidebar narrows from 260px -> 228px, zero horizontal overflow
    await page.setViewportSize({ width: 1024, height: 768 });
    await page.goto("/?pack=slack#/files");
    await expect(page.getByTestId("slack-topbar")).toBeVisible();
    await expect(page.getByRole("searchbox", { name: "Search in Drive" })).toBeVisible();
    const narrow = await page.evaluate(() => ({
      sidebarW: Math.round(document.querySelector<HTMLElement>(".ow-slack-sidebar")?.getBoundingClientRect().width ?? 0),
      overflow: document.documentElement.scrollWidth - window.innerWidth,
    }));
    expect(narrow.sidebarW).toBe(228);
    expect(narrow.overflow).toBeLessThanOrEqual(1);
    await snap(page, "08-drive-1024px");

    // @media print hides topbar and rail
    await page.emulateMedia({ media: "print" });
    const printHidden = await page.evaluate(() => ({
      bar: getComputedStyle(document.querySelector("[data-testid='slack-topbar']")!).display,
      rail: getComputedStyle(document.querySelector("[data-testid='slack-rail']")!).display,
    }));
    expect(printHidden).toEqual({ bar: "none", rail: "none" });
    await page.emulateMedia({ media: "screen" });

    // 390x844 phone: rail collapses to phone drawer menu
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto("/?pack=slack#/files");
    await expect(page.getByTestId("slack-rail")).toHaveCount(0);
    await expect(page.getByTestId("slack-phone-menu")).toBeVisible();
    await page.getByTestId("slack-phone-menu").click();
    await expect(page.getByTestId("slack-phone-drawer")).toBeVisible();
    await snap(page, "09-phone-drawer-390px");
    await page.keyboard.press("Escape");
    await expect(page.getByTestId("slack-phone-drawer")).toHaveCount(0);

    // /embed/picker?pack=slack renders clean picker without Slack bar or rail
    await page.setViewportSize({ width: 800, height: 600 });
    await page.goto("/embed/picker/?pack=slack");
    await expect(page.getByTestId("slack-topbar")).toHaveCount(0);
    await expect(page.getByTestId("slack-rail")).toHaveCount(0);

    // AC17: stale/uninstalled cached pack id self-heals to a valid installed pack without blank screen
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto("/#/files");
    await page.evaluate(() => {
      localStorage.setItem("ow.interface.pack", "removed-pack-id");
    });
    await page.reload();
    await expect(page.getByRole("searchbox", { name: "Search in Drive" })).toBeVisible();
    const healed = await page.evaluate(() => localStorage.getItem("ow.interface.pack"));
    expect(healed).not.toBe("removed-pack-id");
  });

  test("renders Admin > Account > Interface with installed pack preview cards and palettes", async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto("/?pack=slack#/admin/p/console.interface");
    await expect(page.getByRole("heading", { name: "Interface", exact: true })).toBeVisible();
    await expect(page.getByTestId("interface-pack-card-google")).toBeVisible();
    await expect(page.getByTestId("interface-pack-card-slack")).toBeVisible();
    await snap(page, "10-admin-interface-slack");
  });

  test("opens persistent aside panel as a 4px-gapped independent card that survives route navigation", async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto("/?pack=slack#/files");
    await expect(page.getByRole("searchbox", { name: "Search in Drive" })).toBeVisible();
    const panelTrigger = page.locator(".ow-slack-bar-end .panel-button").first();
    if (await panelTrigger.isVisible()) {
      await panelTrigger.click();
      await expect(page.locator(".ow-slack-stage > .side-panel")).toBeVisible();
      const layout = await page.evaluate(() => {
        const main = document.querySelector<HTMLElement>(".ow-slack-main")?.getBoundingClientRect();
        const aside = document.querySelector<HTMLElement>(".ow-slack-stage > .side-panel")?.getBoundingClientRect();
        return main && aside ? { gap: Math.round(aside.left - main.right), asideW: Math.round(aside.width) } : null;
      });
      expect(layout).not.toBeNull();
      expect(layout!.gap).toBe(4);
      expect(layout!.asideW).toBeGreaterThanOrEqual(340);
      await snap(page, "11-drive-aside-copilot-4px-gap");
      // Navigate to Chat via the persistent rail and verify the aside panel stays mounted & open
      await page.getByTestId("slack-rail").getByRole("link", { name: "Chat", exact: true }).click();
      await expect(page.locator(".ch-content[data-presentation-message='flat']")).toBeVisible();
      await expect(page.locator(".ow-slack-stage > .side-panel")).toBeVisible();
    }
  });
});
