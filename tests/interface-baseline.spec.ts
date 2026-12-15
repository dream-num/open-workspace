import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test, type Page } from "@playwright/test";
import { startEmpty } from "./support/workspace";

/*
 * U5: The Google pack's visual and geometric baseline (docs/design/interface-packs.md, section 5).
 * Captures OS-independent computed styles and bounding-box geometry for core shell, bar, sidebar, and control
 * elements across key screens (light, dark, desktop 1440x900 and phone 390x844), plus optional platform-scoped
 * Playwright screenshot baselines. Migration PRs must keep this baseline unchanged; intentional visual additions
 * (such as U8 step 6 adding theme/palette to the Google account menu) update only their scoped snapshot under
 * an explicit `ui` review label.
 */

const ACTIVE_PACK = (process.env.WORKSPACE_E2E_PACK ?? "google").trim().toLowerCase();
const SNAPSHOT_FILE = join(import.meta.dirname, "interface-baseline.styles.json");
const UPDATE_STYLES = process.env.UPDATE_BASELINE === "1" || process.argv.includes("--update-snapshots");

interface ElementProbe {
  width: number;
  height: number;
  top: number;
  left: number;
  padding: string;
  borderRadius: string;
  fontSize: string;
  lineHeight: string;
  color: string;
  backgroundColor: string;
  borderTopColor: string;
}

type ScreenProbes = Record<string, ElementProbe | null>;
type BaselineSnapshot = Record<string, ScreenProbes>;

const round = (n: number) => Math.round(n);

async function stabilize(page: Page) {
  await page.emulateMedia({ reducedMotion: "reduce", colorScheme: "light" });
  await page.addStyleTag({
    content: "*, *::before, *::after { transition: none !important; animation: none !important; caret-color: transparent !important; }",
  }).catch(() => {});
}

async function probeElements(page: Page, selectors: Record<string, string>): Promise<ScreenProbes> {
  const result: ScreenProbes = {};
  for (const [key, selector] of Object.entries(selectors)) {
    const loc = page.locator(selector).first();
    const count = await loc.count();
    if (!count) {
      result[key] = null;
      continue;
    }
    const visible = await loc.isVisible().catch(() => false);
    if (!visible) {
      result[key] = null;
      continue;
    }
    const measured = await loc.evaluate((el) => {
      const rect = el.getBoundingClientRect();
      const style = getComputedStyle(el);
      return {
        width: rect.width,
        height: rect.height,
        top: rect.top,
        left: rect.left,
        padding: style.padding,
        borderRadius: style.borderRadius,
        fontSize: style.fontSize,
        lineHeight: style.lineHeight,
        color: style.color,
        backgroundColor: style.backgroundColor,
        borderTopColor: style.borderTopColor,
      };
    });
    result[key] = {
      ...measured,
      width: round(measured.width),
      height: round(measured.height),
      top: round(measured.top),
      left: round(measured.left),
    };
  }
  return result;
}

function assertMatchesBaseline(actual: BaselineSnapshot, expected: BaselineSnapshot) {
  const diffs: string[] = [];
  for (const [screen, expectedProbes] of Object.entries(expected)) {
    const actualProbes = actual[screen];
    if (!actualProbes) {
      diffs.push(`Missing screen "${screen}"`);
      continue;
    }
    for (const [elKey, exp] of Object.entries(expectedProbes)) {
      const act = actualProbes[elKey];
      if (exp === null) {
        if (act !== null) diffs.push(`${screen}.${elKey}: expected absent/hidden, got visible`);
        continue;
      }
      if (!act) {
        diffs.push(`${screen}.${elKey}: expected visible element, got missing/hidden`);
        continue;
      }
      for (const dim of ["width", "height", "top", "left"] as const) {
        if (Math.abs(act[dim] - exp[dim]) > 2) {
          diffs.push(`${screen}.${elKey}.${dim}: actual ${act[dim]}px != baseline ${exp[dim]}px`);
        }
      }
      for (const prop of ["padding", "borderRadius", "fontSize", "lineHeight", "color", "backgroundColor", "borderTopColor"] as const) {
        if (act[prop] !== exp[prop]) {
          diffs.push(`${screen}.${elKey}.${prop}: actual "${act[prop]}" != baseline "${exp[prop]}"`);
        }
      }
    }
  }
  expect(diffs, `Google baseline style/geometry regressions detected:\n${diffs.join("\n")}`).toEqual([]);
}

test.describe("U5: Google interface pack baseline", () => {
  test.skip(ACTIVE_PACK !== "google", `Google baseline applies only when WORKSPACE_E2E_PACK=google (current: ${ACTIVE_PACK})`);

  test.beforeEach(startEmpty);

  test("computed styles and layout geometry match the committed Google baseline across core screens", async ({ page }) => {
    test.slow();
    const measured: BaselineSnapshot = {};

    // 1. Drive desktop light (1440x900)
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto("/#/files");
    await expect(page.getByRole("searchbox", { name: "Search in Drive" })).toBeVisible();
    // Source discovery adds a 40px control inside the existing search bar.
    await expect(page.getByRole("search").getByRole("button", { name: "AI Overview search" })).toBeVisible();
    await stabilize(page);
    measured["drive-desktop-light"] = await probeElements(page, {
      bar: ".dr-bar",
      logo: ".dr-logo",
      search: ".dr-bar [role='search']",
      searchInput: ".dr-bar input[type='search']",
      barEnd: ".dr-bar-end",
      sidebar: ".dr-side",
      newButton: ".dr-new",
      appsButton: "button[aria-label='Apps']",
      accountButton: "button[aria-label^='Account']",
    });

    // 2. Drive desktop dark (1440x900)
    await page.evaluate(() => { document.documentElement.dataset.theme = "dark"; });
    measured["drive-desktop-dark"] = await probeElements(page, {
      bar: ".dr-bar",
      search: ".dr-bar [role='search']",
      searchInput: ".dr-bar input[type='search']",
      sidebar: ".dr-side",
      newButton: ".dr-new",
    });
    await page.evaluate(() => { document.documentElement.dataset.theme = "light"; });

    // 3. Launcher open (1440x900)
    await page.getByRole("button", { name: "Apps", exact: true }).click();
    await expect(page.locator(".apps-card")).toBeVisible();
    // Images are edited in Drive. The launcher no longer has a separate Images entry.
    await expect(page.locator(".apps-card").getByRole("link", { name: "Images", exact: true })).toHaveCount(0);
    await page.locator(".popover.apps .popover-items").screenshot({ path: test.info().outputPath("launcher.png") });
    measured["launcher-open"] = await probeElements(page, {
      popup: ".popover.apps .popover-items",
      card: ".apps-card",
      firstGroup: ".apps-group",
      firstAppLink: ".apps-card a",
    });
    await page.keyboard.press("Escape");

    // 4. Account menu open (1440x900)
    await page.getByRole("button", { name: /^Account/ }).click();
    // The agent entry appears after its availability check and adds one row to the panel.
    await expect(page.locator(".account-panel").getByRole("link", { name: /^Autonomous tasks/ })).toBeVisible();
    measured["account-menu-open"] = await probeElements(page, {
      panel: ".account-panel",
      person: ".account-person",
      footer: ".account-footer",
    });
    await page.keyboard.press("Escape");

    // 5. Sheets product home (1440x900)
    await page.goto("/#/sheet");
    await expect(page.getByRole("heading", { name: "Start a new spreadsheet" })).toBeVisible();
    await stabilize(page);
    measured["sheet-home-desktop"] = await probeElements(page, {
      bar: ".ph-bar",
      barStart: ".ph-bar-start",
      barEnd: ".ph-bar-end",
      logo: ".ph-logo",
      search: ".ph-search",
      templates: ".ph-templates",
      recent: ".ph-recent",
    });

    // 6. Chat desktop (1440x900)
    await page.goto("/#/chat");
    await expect(page.locator(".ch-bar")).toBeVisible();
    await expect(page.locator(".ch-layout > .ml-rail")).toBeVisible();
    await stabilize(page);
    measured["chat-desktop"] = await probeElements(page, {
      bar: ".ch-bar",
      barStart: ".ch-bar-start",
      barEnd: ".ch-bar-end",
      logo: ".ch-logo",
      rail: ".ch-layout > .ml-rail",
      drawer: ".ch-drawer",
    });

    // 7. Calendar desktop (1440x900)
    await page.goto("/#/calendar");
    await expect(page.locator(".cal-page .ph-bar")).toBeVisible();
    await stabilize(page);
    measured["calendar-desktop"] = await probeElements(page, {
      bar: ".cal-page .ph-bar",
      barStart: ".cal-page .ph-bar-start",
      barNav: ".cal-page .ph-bar-navigation",
      barEnd: ".cal-page .ph-bar-end",
      sidebar: ".cal-side",
    });

    // 8. Contacts desktop (1440x900)
    await page.goto("/#/contacts");
    await expect(page.locator(".ct-page .ph-bar")).toBeVisible();
    await stabilize(page);
    measured["contacts-desktop"] = await probeElements(page, {
      bar: ".ct-page .ph-bar",
      layout: ".ct-layout",
    });

    // 9. Notifications desktop (1440x900)
    await page.goto("/#/notifications");
    // Contacts keeps its header visible until Notifications finishes loading.
    await expect(page.getByRole("navigation", { name: "Notifications", exact: true })).toBeVisible();
    await stabilize(page);
    measured["notifications-desktop"] = await probeElements(page, {
      bar: ".ph-bar",
      logo: ".ph-logo",
    });

    // 10. Drive phone light (390x844)
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto("/#/files");
    await expect(page.getByRole("searchbox", { name: "Search in Drive" })).toBeVisible();
    await stabilize(page);
    measured["drive-phone-light"] = await probeElements(page, {
      bar: ".dr-bar",
      search: ".dr-bar [role='search']",
      phoneNew: ".dr-phone-new",
    });

    if (UPDATE_STYLES || !existsSync(SNAPSHOT_FILE)) {
      writeFileSync(SNAPSHOT_FILE, JSON.stringify(measured, null, 2) + "\n", "utf8");
      return;
    }

    const expected = JSON.parse(readFileSync(SNAPSHOT_FILE, "utf8")) as BaselineSnapshot;
    assertMatchesBaseline(measured, expected);
  });
});
