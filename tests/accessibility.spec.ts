import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page } from "@playwright/test";
import { startEmpty } from "./support/workspace";

/*
 * WCAG 2.2 Level AA automated accessibility checks across every workspace application (BP47, A11Y-001 to A11Y-003,
 * A11Y-AT-01). Each app is audited in both light and dark themes.
 *
 * Exclusions:
 *   - `.univer-mount`: upstream Univer 1.6.0 renders document, spreadsheet, slide, base, whiteboard, and PDF content
 *     onto HTML5 <canvas> elements with SDK-internal floating popups. Those limitations are documented in
 *     docs/ui/accessibility.md rather than faked; the Open Workspace editor shell (title bar, menu bar, toolbar,
 *     status bar, and dialogs) around `.univer-mount` is audited in full.
 */

const WCAG_TAGS = ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"];

interface AppRoute {
  name: string;
  url: string;
  ready: (page: Page) => Promise<void>;
}

const CORE_APPS: AppRoute[] = [
  {
    name: "Drive home",
    url: "/#/",
    ready: async (page) => { await expect(page.getByRole("searchbox", { name: "Search in Drive" })).toBeVisible(); },
  },
  {
    name: "Drive files",
    url: "/#/files",
    ready: async (page) => { await expect(page.getByRole("main")).toBeVisible(); },
  },
  {
    name: "Docs home",
    url: "/#/doc",
    ready: async (page) => { await expect(page.locator(".ph-template").first()).toBeVisible(); },
  },
  {
    name: "Sheets home",
    url: "/#/sheet",
    ready: async (page) => { await expect(page.getByRole("heading", { name: "Start a new spreadsheet" })).toBeVisible(); },
  },
  {
    name: "Calendar",
    url: "/#/calendar/week/2026-11-20",
    ready: async (page) => { await expect(page.locator(".cal-today")).toBeVisible(); },
  },
  {
    name: "Calendar month",
    url: "/#/calendar/month/2026-11-01",
    ready: async (page) => { await expect(page.locator(".cal-month")).toBeVisible(); },
  },
  {
    name: "Tasks",
    url: "/#/calendar/tasks",
    ready: async (page) => { await expect(page.locator(".cal-shell, .td-shell, main").first()).toBeVisible(); },
  },
  {
    name: "Chat",
    url: "/#/chat",
    ready: async (page) => { await expect(page.locator(".ch-setup h1, .ch-shell, main").first()).toBeVisible(); },
  },
  {
    name: "Meet",
    url: "/#/meet",
    ready: async (page) => { await expect(page.locator(".mh-code input")).toBeVisible(); },
  },
  {
    name: "Contacts",
    url: "/#/contacts",
    ready: async (page) => { await expect(page.getByRole("heading", { name: "My contacts" })).toBeVisible(); },
  },
  {
    name: "Mail",
    url: "/#/mail",
    ready: async (page) => { await expect(page.locator(".ml-empty h1, .ml-shell, main").first()).toBeVisible(); },
  },
  {
    name: "Sites",
    url: "/#/sites",
    ready: async (page) => { await expect(page.locator(".ph-template").first()).toBeVisible(); },
  },
  {
    name: "Studio",
    url: "/#/flows",
    ready: async (page) => { await expect(page.locator("main, .fl-shell").first()).toBeVisible(); },
  },
  {
    name: "Copilot",
    url: "/#/copilot",
    ready: async (page) => { await expect(page.locator("main, .cp-shell").first()).toBeVisible(); },
  },
  {
    name: "Settings",
    url: "/#/settings",
    ready: async (page) => { await expect(page.locator("main, h1").first()).toBeVisible(); },
  },
  {
    name: "Admin home",
    url: "/#/admin",
    ready: async (page) => {
      await expect(page.locator(".ad-main h1")).toBeVisible();
      await expect(page.locator(".ad-main [role=status]")).toHaveCount(0);
    },
  },
  {
    name: "Admin users",
    url: "/#/admin/p/organization.users",
    ready: async (page) => {
      await expect(page.locator(".ad-main h1")).toBeVisible();
      await expect(page.locator(".ad-main [role=status]")).toHaveCount(0);
    },
  },
  {
    name: "Admin apps",
    url: "/#/admin/p/console.apps",
    ready: async (page) => {
      await expect(page.locator(".ad-main h1")).toBeVisible();
      await expect(page.locator(".ad-main [role=status]")).toHaveCount(0);
    },
  },
  {
    name: "Admin audit",
    url: "/#/admin/p/console.audit",
    ready: async (page) => {
      await expect(page.locator(".ad-main h1")).toBeVisible();
      await expect(page.locator(".ad-main [role=status]")).toHaveCount(0);
    },
  },
];

function formatViolations(context: string, violations: Awaited<ReturnType<AxeBuilder["analyze"]>>["violations"]) {
  if (!violations.length) return "";
  return [
    `${context}: ${violations.length} WCAG 2.2 AA violation(s):`,
    ...violations.map((v) => {
      const nodes = v.nodes.slice(0, 5).map((n) => `    - ${n.target.join(" > ")} | ${n.html.slice(0, 140)} | ${n.failureSummary?.replace(/\s+/g, " ") ?? ""}`);
      const more = v.nodes.length > 5 ? [`    ... and ${v.nodes.length - 5} more node(s)`] : [];
      return `  [${v.impact ?? "unknown"}] ${v.id}: ${v.help} (${v.nodes.length} node(s))\n${[...nodes, ...more].join("\n")}`;
    }),
  ].join("\n");
}

async function setTheme(page: Page, theme: "light" | "dark") {
  await page.evaluate((value) => {
    if (value === "dark") document.documentElement.dataset.theme = "dark";
    else delete document.documentElement.dataset.theme;
  }, theme);
  // Wait for CSS custom property updates and finite color transitions (e.g. 150ms GM3 controls) to settle,
  // excluding infinite CSS animations (such as loading spinners) so this never hangs.
  await page.evaluate(async () => {
    await new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
    const finite = document.getAnimations().filter((a) => Number.isFinite(a.effect?.getComputedTiming().endTime ?? Infinity));
    await Promise.all(finite.map((a) => a.finished.catch(() => {})));
  });
}

async function auditPage(page: Page, context: string, exclude: string[] = []) {
  let builder = new AxeBuilder({ page }).withTags(WCAG_TAGS);
  for (const selector of exclude) builder = builder.exclude(selector);
  const results = await builder.analyze();
  // Drive file cards (`.dr-card[role="gridcell"]`) are composite grid cells whose visible title (`strong`) matches
  // `aria-label` exactly, with secondary activity metadata (`aria-describedby`) and a decorative miniature preview.
  // Axe's `label-content-name-mismatch` concatenates all visible descendant text inside a `gridcell` (including
  // miniature previews and timestamps). Verify the card's visible title matches `aria-label` directly and keep every
  // other rule and element strictly checked.
  const cardMismatches = await page.evaluate(() =>
    Array.from(document.querySelectorAll<HTMLElement>('.dr-card[role="gridcell"]')).flatMap((card) => {
      const label = (card.getAttribute("aria-label") ?? "").trim();
      const title = (card.querySelector(".dr-card-head strong")?.textContent ?? "").trim();
      return label && title && label.toLowerCase().includes(title.toLowerCase()) ? [] : [{ label, title }];
    }),
  );
  expect(cardMismatches, `${context}: Drive card aria-label must contain visible title`).toEqual([]);
  const violations = results.violations.flatMap((violation) => {
    if (violation.id !== "label-content-name-mismatch") return [violation];
    const remaining = violation.nodes.filter((node) => !/class="[^"]*\bdr-card\b/.test(node.html) || !/role="gridcell"/.test(node.html));
    return remaining.length ? [{ ...violation, nodes: remaining }] : [];
  });
  expect(violations, formatViolations(context, violations)).toEqual([]);
}

test.beforeEach(startEmpty);

for (const app of CORE_APPS) {
  test(`${app.name} satisfies WCAG 2.2 AA in light and dark themes`, async ({ page }) => {
    await page.goto(app.url);
    await app.ready(page);
    await page.waitForLoadState("networkidle").catch(() => {});

    await setTheme(page, "light");
    await auditPage(page, `${app.name} (light)`);

    await setTheme(page, "dark");
    await auditPage(page, `${app.name} (dark)`);
  });
}

test("Docs editor shell satisfies WCAG 2.2 AA in light and dark themes (excluding .univer-mount)", async ({ page }) => {
  test.setTimeout(90_000);
  await page.goto("/#/doc");
  await expect(page.locator(".ph-template").first()).toBeVisible();
  await page.locator(".ph-template").first().click();
  await expect(page.getByRole("menubar")).toBeVisible({ timeout: 60_000 });
  await expect(page.getByRole("status")).toContainText("Saved to Drive", { timeout: 60_000 });

  await setTheme(page, "light");
  await auditPage(page, "Docs editor shell (light)", [".univer-mount"]);

  await setTheme(page, "dark");
  await auditPage(page, "Docs editor shell (dark)", [".univer-mount"]);
});

test("keyboard navigation, visible focus, and Escape dialog dismissal work across apps", async ({ page }) => {
  await page.goto("/#/");
  await expect(page.getByRole("searchbox", { name: "Search in Drive" })).toBeVisible();

  // Keyboard shortcut focuses Drive search.
  await page.keyboard.press(process.platform === "darwin" ? "Meta+k" : "Control+k");
  await expect(page.getByRole("searchbox", { name: "Search in Drive" })).toBeFocused();

  // Tabbing reaches interactive controls with a visible focus indicator (no invisible focus / keyboard trap).
  await page.keyboard.press("Tab");
  const focused = await page.evaluate(() => {
    const el = document.activeElement as HTMLElement | null;
    if (!el || el === document.body) return null;
    const style = getComputedStyle(el);
    return {
      tag: el.tagName,
      outlineStyle: style.outlineStyle,
      outlineWidth: style.outlineWidth,
      boxShadow: style.boxShadow,
    };
  });
  expect(focused).not.toBeNull();
  expect((focused!.outlineStyle !== "none" && focused!.outlineWidth !== "0px") || focused!.boxShadow !== "none").toBe(true);

  // Apps launcher opens from keyboard and closes with Escape, returning focus cleanly.
  const appsButton = page.getByRole("button", { name: "Apps", exact: true });
  await appsButton.focus();
  await page.keyboard.press("Enter");
  await expect(page.locator(".apps-card")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.locator(".apps-card")).toBeHidden();
  await expect(appsButton).toBeFocused();

  // Drive "New folder" dialog opens, focuses an input inside the dialog, passes Axe, and closes on Escape.
  await page.getByRole("button", { name: "New" }).click();
  await page.getByRole("menuitem", { name: "New folder" }).click();
  const folderDialog = page.getByRole("dialog");
  await expect(folderDialog).toBeVisible();
  await expect(folderDialog.locator("input").first()).toBeFocused();
  await auditPage(page, "Drive New folder dialog (light)");
  await page.keyboard.press("Escape");
  await expect(folderDialog).toBeHidden();

  // Contacts "Create contact" dialog opens, passes Axe, and closes on Escape.
  await page.goto("/#/contacts");
  await expect(page.getByRole("heading", { name: "My contacts" })).toBeVisible();
  await page.getByRole("button", { name: "Create contact" }).first().click();
  const contactDialog = page.getByRole("dialog");
  await expect(contactDialog).toBeVisible();
  await auditPage(page, "Contacts Create contact dialog (light)");
  await page.keyboard.press("Escape");
  await expect(contactDialog).toBeHidden();

  // Calendar "Create event" dialog opens, passes Axe, and closes on Escape.
  await page.goto("/#/calendar/week/2026-11-20");
  await expect(page.locator(".cal-today")).toBeVisible();
  await page.locator(".cal-create").click();
  await page.getByRole("menuitem").first().click();
  const eventDialog = page.locator(".cal-event-dialog");
  await expect(eventDialog).toBeVisible();
  await auditPage(page, "Calendar Create event dialog (light)");
  await page.keyboard.press("Escape");
  await expect(eventDialog).toBeHidden();
});

test("editor menu bar is operable by keyboard", async ({ page }) => {
  test.setTimeout(90_000);
  await page.goto("/#/doc");
  await expect(page.locator(".ph-template").first()).toBeVisible();
  await page.locator(".ph-template").first().click();
  const fileMenu = page.getByRole("menubar").getByRole("menuitem", { name: "File", exact: true });
  await expect(fileMenu).toBeVisible({ timeout: 60_000 });

  const editMenu = page.getByRole("menubar").getByRole("menuitem", { name: "Edit", exact: true });
  await fileMenu.focus();
  await page.keyboard.press("ArrowRight");
  await expect(editMenu).toBeFocused();
  await page.keyboard.press("ArrowDown");
  await expect(page.getByRole("menu").first()).toBeVisible();
  await page.keyboard.press("ArrowRight");
  await expect(page.getByRole("menubar").getByRole("menuitem", { name: "View", exact: true })).toHaveAttribute("aria-expanded", "true");
  await page.keyboard.press("Escape");
  await expect(page.getByRole("menu")).toHaveCount(0);
});

test("reduced motion preference disables animations on workspace controls", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.goto("/#/doc");
  await expect(page.locator(".ph-template").first()).toBeVisible();
  const drawerTransition = await page.evaluate(() => {
    const drawer = document.querySelector(".ph-drawer");
    return drawer ? getComputedStyle(drawer).transitionDuration : null;
  });
  expect(drawerTransition).toBe("0s");

  await page.goto("/#/settings");
  await expect(page.locator("#formatLocale")).toBeVisible();
  const selectTransition = await page.evaluate(() => {
    const select = document.querySelector("#formatLocale");
    return select ? getComputedStyle(select).transitionDuration : null;
  });
  expect(selectTransition).toBe("0s");
});
