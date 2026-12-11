import { expect, test, type Page } from "@playwright/test";
import { PAGE as ACCOUNTS_PAGE, closeAccounts, prepareAccounts } from "./support/accounts";
import { resetOrganizationLanguage, resetPreferences, setLanguage } from "./support/localization";
import { SERVER, startEmpty } from "./support/workspace";

/*
 * Comprehensive real-browser UI polish, layout, dark-mode, localization & interactive health suite (BP67 Track B).
 * Guards against regressions across all Workspace apps and Admin console pages:
 *   - Zero console errors, uncaught page errors, or unexpected HTTP >= 400 responses
 *   - Zero horizontal overflow at 1440x900 and 1280x800
 *   - Zero clipped action buttons, colliding inputs, or broken table/chip geometry
 *   - Real click-through state transitions (menus, tabs, dialogs, Escape close)
 *   - Dark-mode semantic token contrast (zero light-mode white cards in dark mode)
 *   - zh-CN localization parity with zero raw message keys
 */

const RAW_KEY_RE = /^(admin|drive|mail|calendar|chat|meet|contacts|organization|forms|approvals|flows|sites|copilot|notifications|models|identity|localization)\.[a-zA-Z0-9_.-]+$/;

interface ErrorCollector {
  consoleErrors: string[];
  pageErrors: string[];
  httpErrors: string[];
  detach(): void;
  assertClean(context: string): void;
}

function trackErrors(page: Page): ErrorCollector {
  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];
  const httpErrors: string[] = [];
  const onConsole = (msg: { type(): string; text(): string }) => {
    if (msg.type() === "error") consoleErrors.push(msg.text());
  };
  const onPageError = (err: Error) => pageErrors.push(err.message);
  const onResponse = (res: { status(): number; url(): string }) => {
    if (res.status() >= 400 && !res.url().includes("favicon")) {
      httpErrors.push(`${res.status()} ${res.url().replace(/^https?:\/\/[^/]+/, "")}`);
    }
  };
  page.on("console", onConsole);
  page.on("pageerror", onPageError);
  page.on("response", onResponse);
  return {
    consoleErrors,
    pageErrors,
    httpErrors,
    detach() {
      page.off("console", onConsole);
      page.off("pageerror", onPageError);
      page.off("response", onResponse);
    },
    assertClean(context: string) {
      expect(pageErrors, `${context}: unexpected page errors`).toEqual([]);
      expect(httpErrors, `${context}: unexpected HTTP >= 400`).toEqual([]);
      expect(consoleErrors, `${context}: unexpected console.error`).toEqual([]);
    },
  };
}

async function assertNoOverflowOrRawKeys(page: Page, label: string) {
  const result = await page.evaluate((patternSource) => {
    const keyRe = new RegExp(patternSource);
    const scrollWidth = document.documentElement.scrollWidth;
    const innerWidth = window.innerWidth;
    const rawKeys: string[] = [];
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    let node: Node | null;
    while ((node = walker.nextNode())) {
      const txt = (node.nodeValue || "").trim();
      if (!txt || txt.length > 80) continue;
      if (keyRe.test(txt)) {
        const parent = node.parentElement;
        if (parent && parent.tagName !== "CODE" && parent.tagName !== "PRE") {
          const rect = parent.getBoundingClientRect();
          if (rect.width > 0 && rect.height > 0) rawKeys.push(txt);
        }
      }
    }
    return { scrollWidth, innerWidth, rawKeys };
  }, RAW_KEY_RE.source);

  expect(result.scrollWidth, `${label}: horizontal overflow (${result.scrollWidth} > ${result.innerWidth})`).toBeLessThanOrEqual(result.innerWidth + 2);
  expect(result.rawKeys, `${label}: raw untranslated message keys rendered`).toEqual([]);
}

async function assertNoDarkModeWhiteSurfaces(page: Page, label: string) {
  await expect.poll(async () => {
    return page.evaluate(() => {
      const bad: string[] = [];
      const nodes = document.querySelectorAll<HTMLElement>("main *, .fm-shell *, .fm-home *, .ap-page *, .ad-main *, [role='dialog'] *, dialog *");
      for (const el of nodes) {
        if (el.closest(".univer-mount") || el.closest("details:not([open])")) continue;
        if (typeof el.checkVisibility === "function" && !el.checkVisibility({ contentVisibilityAuto: true })) continue;
        const rect = el.getBoundingClientRect();
        if (rect.width < 120 || rect.height < 28) continue;
        const style = getComputedStyle(el);
        if (style.display === "none" || style.visibility === "hidden") continue;
        const match = /^rgba?\((\d+),\s*(\d+),\s*(\d+)(?:,\s*([0-9.]+))?\)$/.exec(style.backgroundColor);
        if (!match) continue;
        const alpha = match[4] === undefined ? 1 : parseFloat(match[4]);
        const lum = Number(match[1]) * 0.299 + Number(match[2]) * 0.587 + Number(match[3]) * 0.114;
        if (alpha > 0.7 && lum > 225) {
          const cls = typeof el.className === "string" ? el.className.trim().split(/\s+/).slice(0, 2).join(".") : "";
          bad.push(`${el.tagName.toLowerCase()}${cls ? "." + cls : ""} (${style.backgroundColor})`);
        }
      }
      return bad.slice(0, 6);
    });
  }, { message: `${label}: bright light-mode surfaces leaked in dark mode`, timeout: 2500 }).toEqual([]);
}

test.describe("UI polish, layout & interactive health audit", () => {
  test.beforeEach(startEmpty);
  test.beforeEach(resetOrganizationLanguage);
  test.beforeEach(resetPreferences);
  test.afterEach(resetPreferences);
  test.afterEach(startEmpty);

  test("end-user apps load cleanly with working interactive controls, aligned layouts, and dark mode", async ({ page }) => {
    test.setTimeout(120_000);
    await page.setViewportSize({ width: 1440, height: 900 });
    const errors = trackErrors(page);
    const stubConnRes = await page.request.post(`${SERVER}/workspace-api/capabilities/models.connection.create`, {
      data: { preset: "self-hosted", name: "Audit E2E Stub", address: "http://127.0.0.1:1/v1", models: ["stub-chat"], private: true },
    });
    expect(stubConnRes.ok(), await stubConnRes.text()).toBe(true);
    const stubConnId = ((await stubConnRes.json()) as { id: string }).id;
    await page.request.post(`${SERVER}/workspace-api/capabilities/admin.featureSuites.set`, {
      data: { suiteId: "ai.operations", enabled: true },
    });

    try {
      // 1. Drive shell chrome: App Launcher, Notification Bell filter chips, New menu, Tasks side panel
      await page.goto("/#/");
      await expect(page.getByRole("heading", { name: "Welcome to Drive" })).toBeVisible();
      await assertNoOverflowOrRawKeys(page, "Drive 1440x900");

      await page.getByLabel("Apps").click();
      await expect(page.locator(".apps-card")).toBeVisible();
      await expect(page.locator(".apps-card .apps-group").first()).toBeVisible();
      // Drive uses the same unified soft-tile ProductIcon style as the other apps (both in launcher and top-left header).
      await expect(page.locator(".apps-card").getByRole("link", { name: "Drive", exact: true }).locator(".product-icon > span")).toBeVisible();
      await expect(page.locator(".dr-logo .product-icon > span")).toBeVisible();
      await page.keyboard.press("Escape");
      await expect(page.locator(".apps-card")).toHaveCount(0);

      // Opening the account popover at the far right of the header must not cause a horizontal scroll/resize flicker
      // or internal horizontal overflow of menu rows.
      await page.evaluate(() => {
        const state = { maxScrollX: 0, maxOverflow: 0 };
        const sample = () => {
          state.maxScrollX = Math.max(state.maxScrollX, window.scrollX);
          state.maxOverflow = Math.max(state.maxOverflow, document.documentElement.scrollWidth - window.innerWidth);
        };
        const onScroll = () => sample();
        window.addEventListener("scroll", onScroll, { passive: true });
        const observer = new MutationObserver(sample);
        observer.observe(document.body, { childList: true, subtree: true, attributes: true });
        (window as unknown as { __owPopoverSample?: () => { maxScrollX: number; maxOverflow: number } }).__owPopoverSample = () => {
          sample();
          window.removeEventListener("scroll", onScroll);
          observer.disconnect();
          return state;
        };
      });
      await page.locator(".popover.account > .popover-trigger").click();
      await expect(page.locator(".account-panel")).toBeVisible();
      await expect(page.locator(".popover.account .popover-positioner")).toHaveCSS("position", "fixed");
      const popoverSample = await page.evaluate(() => (window as unknown as { __owPopoverSample?: () => { maxScrollX: number; maxOverflow: number } }).__owPopoverSample!());
      expect(popoverSample.maxScrollX, "Account popover should not scroll the viewport horizontally").toBe(0);
      expect(popoverSample.maxOverflow, "Account popover should not overflow document width").toBeLessThanOrEqual(1);
      const internalOverflow = await page.locator(".popover.account .popover-items").evaluate((el) => el.scrollWidth - el.clientWidth);
      expect(internalOverflow, "Account popover rows should not overflow horizontally inside the panel").toBeLessThanOrEqual(1);
      await page.keyboard.press("Escape");
      await expect(page.locator(".account-panel")).toHaveCount(0);

      await page.locator(".nt-bell > .popover-trigger").click();
      await expect(page.locator(".nt-panel")).toBeVisible();
      const todoChip = page.locator(".nt-bell-filters .nt-filter button").first();
      const doneChip = page.locator(".nt-bell-filters .nt-filter button").nth(1);
      await doneChip.click();
      await expect(doneChip).toHaveAttribute("aria-pressed", "true");
      await todoChip.click();
      await expect(todoChip).toHaveAttribute("aria-pressed", "true");
      // Filter chips should be compact centered pills, not stretched 100%-width menu items
      const todoBox = await todoChip.boundingBox();
      expect(todoBox && todoBox.width).toBeLessThan(110);
      await page.keyboard.press("Escape");

      await page.getByRole("button", { name: /^New$/ }).click();
      await expect(page.getByRole("menu")).toBeVisible();
      await page.keyboard.press("Escape");
      await expect(page.getByRole("menu")).toHaveCount(0);

      // MD3 header icon buttons: uniform 40x40 circular targets, crisp 24px Flows icon, and MD3 plain tooltip on hover
      const flowsBtn = page.getByRole("button", { name: /^Flows$/ });
      await expect(flowsBtn).toHaveCSS("width", "40px");
      await expect(flowsBtn).toHaveCSS("height", "40px");
      const flowsSvgBox = (await flowsBtn.locator("svg").boundingBox())!;
      expect(Math.round(flowsSvgBox.width)).toBe(24);
      expect(Math.round(flowsSvgBox.height)).toBe(24);
      await flowsBtn.hover();
      const tooltip = page.getByRole("tooltip");
      await expect(tooltip).toBeVisible();
      await expect(tooltip).toHaveText("Flows");
      const tipBox = (await tooltip.boundingBox())!;
      expect(tipBox.x).toBeGreaterThanOrEqual(8);
      expect(tipBox.x + tipBox.width).toBeLessThanOrEqual(1440 - 8);

      // Tasks is in the Apps menu by default (not top-right) and can be pinned to the top bar as a 40x40 target
      await expect(page.locator('button[data-panel="calendar"]')).toHaveCount(0);
      await page.getByLabel("Apps").click();
      await page.locator('button[data-panel-pin="calendar"]').click();
      await page.keyboard.press("Escape");
      const tasksToggle = page.locator('button[data-panel="calendar"]');
      await expect(tasksToggle).toHaveCSS("width", "40px");
      await expect(tasksToggle).toHaveCSS("height", "40px");
      await tasksToggle.click();
      await expect(page.locator(".side-panel")).toBeVisible();
      await expect(page.getByTestId("tasks-side-panel")).toBeVisible({ timeout: 10_000 });
      await tasksToggle.click();
      await expect(page.locator(".side-panel")).toHaveCount(0);
      await page.getByLabel("Apps").click();
      await page.locator('button[data-panel-pin="calendar"]').click();
      await page.keyboard.press("Escape");

      // Chat main menu toggle works even before Matrix is configured
      await page.goto("/#/chat");
      const chatMenu = page.getByRole("button", { name: /^Main menu$/ });
      await expect(chatMenu).toBeVisible();
      await expect(chatMenu).toBeEnabled();
      await expect(chatMenu).toHaveCSS("width", "40px");
      await expect(chatMenu).toHaveCSS("height", "40px");
      await expect(page.locator(".ch-drawer")).toBeVisible();
      await chatMenu.click();
      await expect(page.locator(".ch-drawer")).toBeHidden();
      await chatMenu.click();
      await expect(page.locator(".ch-drawer")).toBeVisible();

      // Meet home: centered agenda column (1052px), unified pill code capsule, 40×40 Calendar link, 3D Hairline illustration, and 56px empty-state New pill
      await page.goto("/#/meet");
      await expect(page.getByRole("button", { name: "New meeting", exact: true })).toBeVisible();
      await expect(page.locator(".mh-illustration .atmo-hairline-svg")).toBeVisible();
      await assertNoOverflowOrRawKeys(page, "Meet 1440x900");
      for (const vp of [{ width: 1440, height: 900 }, { width: 1920, height: 1080 }]) {
        await page.setViewportSize(vp);
        const meetLayout = await page.evaluate(() => {
          const main = document.querySelector(".mh-main")?.getBoundingClientRect();
          const day = document.querySelector(".mh-day")?.getBoundingClientRect();
          const code = document.querySelector(".mh-code");
          const codeStyle = code ? getComputedStyle(code) : null;
          const calLink = document.querySelector(".mh-calendar-link")?.getBoundingClientRect();
          const emptyNew = document.querySelector(".mh-empty .mh-pill-large")?.getBoundingClientRect();
          return {
            mainLeft: main?.left ?? 0,
            mainRight: main?.right ?? 0,
            dayLeft: day?.left ?? 0,
            dayRight: day?.right ?? 0,
            codeRadius: parseFloat(codeStyle?.borderRadius ?? "0"),
            calW: Math.round(calLink?.width ?? 0),
            calH: Math.round(calLink?.height ?? 0),
            emptyNewH: Math.round(emptyNew?.height ?? 0),
          };
        });
        const leftMargin = meetLayout.dayLeft - meetLayout.mainLeft;
        const rightMargin = meetLayout.mainRight - meetLayout.dayRight;
        expect(Math.abs(leftMargin - rightMargin), `Meet agenda column centered at ${vp.width}px`).toBeLessThanOrEqual(4);
        expect(meetLayout.codeRadius, "Meet code+Join bar is a full pill capsule").toBeGreaterThanOrEqual(24);
        expect(meetLayout.calW, "Meet calendar shortcut button is 40px wide").toBe(40);
        expect(meetLayout.calH, "Meet calendar shortcut button is 40px tall").toBe(40);
        if (meetLayout.emptyNewH > 0) {
          expect(meetLayout.emptyNewH, "Meet empty-state New button is 56px tall").toBe(56);
        }
      }
      await page.setViewportSize({ width: 1440, height: 900 });
      // Meet New meeting dropdown & Create a meeting for later modal dialog
      await page.getByRole("button", { name: "New meeting", exact: true }).click();
      await expect(page.getByRole("menu")).toBeVisible();
      await page.getByRole("menuitem", { name: "Create a meeting for later" }).click();
      const joinDialog = page.getByRole("dialog");
      await expect(joinDialog).toBeVisible();
      await expect(page.locator(".mh-dialog-backdrop")).toBeVisible();
      await expect(joinDialog.getByTestId("meeting-link")).toContainText("#/meet/");
      await joinDialog.getByRole("button", { name: "Close" }).click();
      await expect(joinDialog).toHaveCount(0);
      // Meet Calls tab: centered 720px elevated search card & clean header
      await page.goto("/#/meet/calls");
      await expect(page.locator(".mh-calls-card")).toBeVisible();
      await expect(page.locator(".mh-bar-center")).toHaveCount(0);
      const callsCenter = await page.evaluate(() => {
        const main = document.querySelector(".mh-main")?.getBoundingClientRect();
        const card = document.querySelector(".mh-calls-card")?.getBoundingClientRect();
        return {
          left: (card?.left ?? 0) - (main?.left ?? 0),
          right: (main?.right ?? 0) - (card?.right ?? 0),
          width: Math.round(card?.width ?? 0),
        };
      });
      expect(Math.abs(callsCenter.left - callsCenter.right), "Meet Calls card is centered").toBeLessThanOrEqual(4);
      expect(callsCenter.width).toBe(720);
      await page.goto("/#/");

      // Drive at 1280x800
      await page.setViewportSize({ width: 1280, height: 800 });
      await assertNoOverflowOrRawKeys(page, "Drive 1280x800");
      await page.setViewportSize({ width: 1440, height: 900 });

      // 2. Calendar: verify sidebar checkboxes & Material 3 View menu work cleanly, and Tasks view loads
      await page.goto("/#/calendar");
      await expect(page.getByRole("button", { name: /Today/i })).toBeVisible();
      await assertNoOverflowOrRawKeys(page, "Calendar");
      const calCheck = page.locator(".cal-list input[type='checkbox']").first();
      await expect(calCheck).toBeVisible();
      await page.getByRole("button", { name: /^View:/ }).click();
      await expect(page.getByRole("menuitemcheckbox", { name: "Completed tasks" })).toBeVisible();
      await page.keyboard.press("Escape");

      await page.goto("/#/calendar/tasks");
      await expect(page.getByRole("button", { name: /Add a task/i })).toBeVisible();
      await assertNoOverflowOrRawKeys(page, "Calendar Tasks");

      // 3. Forms: gallery, blank creation, tabs, Publish dialog Escape close, and Dark Mode contrast
      await page.goto("/#/forms");
      await expect(page.getByRole("heading", { name: "Start a new form" })).toBeVisible();
      await assertNoOverflowOrRawKeys(page, "Forms Home");

      await page.evaluate(() => document.documentElement.setAttribute("data-theme", "dark"));
      await assertNoDarkModeWhiteSurfaces(page, "Forms Home Dark");
      await page.evaluate(() => document.documentElement.removeAttribute("data-theme"));

      await page.getByRole("button", { name: /Blank form/i }).click();
      await expect(page.getByRole("tab", { name: "Questions" })).toBeVisible();
      await assertNoOverflowOrRawKeys(page, "Forms Builder");

      await page.evaluate(() => document.documentElement.setAttribute("data-theme", "dark"));
      await assertNoDarkModeWhiteSurfaces(page, "Forms Builder Dark");
      await page.evaluate(() => document.documentElement.removeAttribute("data-theme"));

      await page.getByRole("tab", { name: /Responses/i }).click();
      await page.getByRole("tab", { name: /Settings/i }).click();
      await page.getByRole("button", { name: /^Publish$/i }).click();
      await expect(page.locator(".fm-dialog")).toBeVisible();
      await page.keyboard.press("Escape");
      await expect(page.locator(".fm-dialog")).toHaveCount(0);

      // 4. Approvals: filter alignment, Template Designer non-overlapping Min/Max fields, New Request modal Escape
      await page.goto("/#/approvals");
      await expect(page.getByRole("heading", { name: "Awaiting me" })).toBeVisible();
      await assertNoOverflowOrRawKeys(page, "Approvals Hub");
      const typeLabelBox = await page.locator(".ap-filters label").first().boundingBox();
      const personBox = await page.locator(".ap-filters .ap-filter-person").boundingBox();
      expect(Math.abs((typeLabelBox?.y ?? 0) - (personBox?.y ?? 0)), "Person filter should align with Type filter").toBeLessThanOrEqual(4);

      await page.getByRole("button", { name: "Templates" }).click();
      await expect(page.getByRole("heading", { name: "Approval templates" })).toBeVisible();
      await page.getByRole("button", { name: /New template/i }).click();
      const minInput = page.locator(".ap-designer-section input[type='number']").first();
      const maxInput = page.locator(".ap-designer-section input[type='number']").nth(1);
      await expect(minInput).toBeVisible();
      await expect(maxInput).toBeVisible();
      const minRect = await minInput.boundingBox();
      const maxRect = await maxInput.boundingBox();
      expect((minRect?.x ?? 0) + (minRect?.width ?? 0), "Min value input must not overlap Max value input").toBeLessThanOrEqual((maxRect?.x ?? 0) + 1);

      await page.getByRole("button", { name: /New request/i }).first().click();
      await expect(page.locator(".ap-modal")).toBeVisible();
      await page.keyboard.press("Escape");
      await expect(page.locator(".ap-modal")).toHaveCount(0);

      // 5. Mail, Meet, Contacts, Flows, Sites, Copilot, Agent, Settings, My Learning, Notifications
      const endUserChecks: Array<[string, () => ReturnType<Page["locator"]>]> = [
        ["#/mail", () => page.getByRole("heading", { name: /Mail is not set up|Inbox/i }).first()],
        ["#/meet", () => page.getByRole("button", { name: /New meeting/i }).first()],
        ["#/contacts", () => page.getByRole("button", { name: /Create contact/i }).first()],
        ["#/flows", () => page.getByRole("region", { name: "Discover", exact: true }).getByRole("heading", { name: "Automate your work", level: 1 })],
        ["#/sites", () => page.getByText("Start a new site").first()],
        ["#/copilot", () => page.getByRole("button", { name: /New conversation/i })],
        ["#/agent", () => page.locator("h1.ag-name, #ag-now").first()],
        ["#/settings", () => page.getByRole("heading", { name: "Language and region" })],
        ["#/my-learning", () => page.getByRole("heading", { name: "What of my work was used for learning" })],
        ["#/notifications", () => page.getByRole("region", { name: "Notifications" })],
      ];
      for (const [route, ready] of endUserChecks) {
        await page.goto(`/${route}`);
        await expect(ready()).toBeVisible();
        await assertNoOverflowOrRawKeys(page, route);
      }

      // Verify Contacts Create contact modal opens and closes with Escape
      await page.goto("/#/contacts");
      await page.getByRole("button", { name: /Create contact/i }).first().click();
      await expect(page.locator(".ct-modal")).toBeVisible();
      await page.keyboard.press("Escape");
      await expect(page.locator(".ct-modal")).toHaveCount(0);

      // Verify My Learning page renders styled GM3 cards and buttons (not unstyled browser defaults)
      // and persistent left Account settings navigation lets the user switch directly to Notifications.
      await page.goto("/#/my-learning");
      const accountNav = page.getByRole("navigation", { name: "Account settings" });
      await expect(accountNav).toBeVisible();
      await expect(page.locator(".md-mine-page .ad-card").first()).toBeVisible();
      const cardBorder = await page.locator(".md-mine-page .ad-card").first().evaluate((el) => getComputedStyle(el).borderTopWidth);
      expect(cardBorder).toBe("1px");
      const eraseBtnRadius = await page.locator(".md-mine-page button.ad-button").last().evaluate((el) => parseFloat(getComputedStyle(el).borderTopLeftRadius));
      expect(eraseBtnRadius).toBeGreaterThanOrEqual(16);
      await accountNav.getByRole("link", { name: "Notifications", exact: true }).click();
      await expect(page).toHaveURL(/#\/notifications$/);
      await expect(page.getByRole("region", { name: "Notifications" })).toBeVisible();

      errors.assertClean("end-user apps");
    } finally {
      await page.request.post(`${SERVER}/workspace-api/capabilities/admin.featureSuites.set`, { data: { suiteId: "ai.operations", enabled: false } }).catch(() => undefined);
      if (stubConnId) {
        await page.request.post(`${SERVER}/workspace-api/capabilities/models.connection.remove`, { data: { id: stubConnId } }).catch(() => undefined);
      }
      errors.detach();
    }
  });

  test("Admin Console, Groups & Chat render cleanly with zero clipping, overlap, or console errors", async ({ browser }) => {
    test.setTimeout(180_000);
    const accounts = await prepareAccounts(browser, "Ada Lovelace");
    const [hedy] = accounts;
    await hedy.setViewportSize({ width: 1440, height: 900 });
    const errors = trackErrors(hedy);
    const stubConnRes = await hedy.request.post(`${ACCOUNTS_PAGE}/workspace-api/capabilities/models.connection.create`, {
      data: { preset: "self-hosted", name: "Audit Admin Stub", address: "http://127.0.0.1:1/v1", models: ["stub-chat"], private: true },
    });
    expect(stubConnRes.ok(), await stubConnRes.text()).toBe(true);
    const stubConnId = ((await stubConnRes.json()) as { id: string }).id;
    await hedy.request.post(`${ACCOUNTS_PAGE}/workspace-api/capabilities/admin.featureSuites.set`, {
      data: { suiteId: "ai.operations", enabled: true },
    });
    await hedy.reload();

    try {
      // 1. Groups App & Chat App
      await hedy.goto(`${ACCOUNTS_PAGE}/#/groups`);
      await expect(hedy.getByRole("heading", { name: "Groups", exact: true })).toBeVisible();
      await assertNoOverflowOrRawKeys(hedy, "#/groups");

      await hedy.goto(`${ACCOUNTS_PAGE}/#/chat`);
      await expect(hedy.getByRole("button", { name: /New chat/i })).toBeVisible();
      await assertNoOverflowOrRawKeys(hedy, "#/chat");

      // 2. Admin Home (1440x900, 1280x800, dark mode)
      await hedy.goto(`${ACCOUNTS_PAGE}/#/admin`);
      await expect(hedy.getByRole("heading", { name: "Welcome to the Admin console" })).toBeVisible();
      await assertNoOverflowOrRawKeys(hedy, "Admin Home 1440");
      await hedy.setViewportSize({ width: 1280, height: 800 });
      await assertNoOverflowOrRawKeys(hedy, "Admin Home 1280");
      await hedy.setViewportSize({ width: 1440, height: 900 });
      await hedy.evaluate(() => document.documentElement.setAttribute("data-theme", "dark"));
      await assertNoDarkModeWhiteSurfaces(hedy, "Admin Home Dark");
      await hedy.evaluate(() => document.documentElement.removeAttribute("data-theme"));

      // 3. Admin Users: verify ZERO right-edge button clipping at 1440x900
      await hedy.goto(`${ACCOUNTS_PAGE}/#/admin/p/organization.users`);
      await expect(hedy.getByRole("heading", { name: "Users", exact: true })).toBeVisible();
      await assertNoOverflowOrRawKeys(hedy, "Admin Users");
      const clippedUserButtons = await hedy.evaluate(() => {
        const bad: string[] = [];
        for (const btn of document.querySelectorAll<HTMLElement>(".og-users-table button")) {
          const r = btn.getBoundingClientRect();
          if (r.width > 0 && r.right > window.innerWidth + 2) {
            bad.push(`${btn.innerText.trim()} (right=${Math.round(r.right)})`);
          }
        }
        return bad;
      });
      expect(clippedUserButtons, "Users table action buttons must not clip past viewport").toEqual([]);

      // 4. Admin Roles: verify All privileges chip is compact (not stretched to 40px by .primary)
      await hedy.goto(`${ACCOUNTS_PAGE}/#/admin/p/console.roles`);
      await expect(hedy.getByRole("heading", { name: "Admin roles", exact: true })).toBeVisible();
      const allPrivChip = hedy.locator(".og-dept-badge.primary").first();
      await expect(allPrivChip).toBeVisible();
      const chipBox = await allPrivChip.boundingBox();
      expect(chipBox && chipBox.height, "All privileges badge must stay compact").toBeLessThanOrEqual(28);

      // 5. Admin Storage: verify unit selects do not overlap adjacent inputs & Save button has GM3 pill styling
      await hedy.goto(`${ACCOUNTS_PAGE}/#/admin/p/console.storage`);
      await expect(hedy.getByRole("heading", { name: "Storage", exact: true })).toBeVisible();
      await assertNoOverflowOrRawKeys(hedy, "Admin Storage");
      const storageCollisions = await hedy.evaluate(() => {
        const fields = Array.from(document.querySelectorAll<HTMLElement>(".stg-form-grid .ad-field"));
        const overlaps: string[] = [];
        for (let i = 0; i < fields.length; i++) {
          const selects = fields[i].querySelectorAll<HTMLElement>("select");
          for (const sel of selects) {
            const sr = sel.getBoundingClientRect();
            const fr = fields[i].getBoundingClientRect();
            if (sr.right > fr.right + 2) overlaps.push(`select overflowed field (${Math.round(sr.right)} > ${Math.round(fr.right)})`);
          }
        }
        return overlaps;
      });
      expect(storageCollisions, "Storage unit selects must fit inside their grid column").toEqual([]);
      const saveStorageBtn = hedy.getByRole("button", { name: "Save storage settings" });
      await expect(saveStorageBtn).toHaveClass(/ad-button/);
      await expect(saveStorageBtn).toHaveClass(/primary/);

      // 6. Admin Knowledge / Ontology / Conflicts: verify Test OCR button is NOT stretched full-width, Conflicts queue renders, and dark mode holds
      await hedy.goto(`${ACCOUNTS_PAGE}/#/admin/knowledge`);
      await expect(hedy.getByRole("heading", { name: "Knowledge", exact: true })).toBeVisible();
      await expect(hedy.getByRole("heading", { name: "Conflicts", exact: true })).toBeVisible();
      await assertNoOverflowOrRawKeys(hedy, "Admin Knowledge");
      const ocrBtn = hedy.getByRole("button", { name: /Test OCR/i });
      await expect(ocrBtn).toBeVisible();
      const ocrBox = await ocrBtn.boundingBox();
      expect(ocrBox && ocrBox.width, "Test OCR button should be auto-width, not stretched full-width").toBeLessThan(300);
      await hedy.evaluate(() => document.documentElement.setAttribute("data-theme", "dark"));
      await assertNoDarkModeWhiteSurfaces(hedy, "Admin Knowledge Dark");
      await hedy.evaluate(() => document.documentElement.removeAttribute("data-theme"));

      // 7. Admin AI Models: cycle every tab cleanly
      await hedy.goto(`${ACCOUNTS_PAGE}/#/admin/p/models.ai`);
      await expect(hedy.getByRole("heading", { name: "AI models", exact: true })).toBeVisible();
      for (const tabName of ["Connections", "Models", "Features", "Policies", "Usage", "Learning", "Releases"]) {
        const tab = hedy.getByRole("tab", { name: new RegExp(tabName, "i") });
        await tab.click();
        await expect(tab).toHaveAttribute("aria-selected", "true");
        await expect(hedy.locator(".ad-main [role='status']", { hasText: /Loading/i })).toHaveCount(0);
        await expect(hedy.locator(".ad-main section, .ad-main .ad-card, .ad-main table").first()).toBeVisible();
        await assertNoOverflowOrRawKeys(hedy, `AI Models › ${tabName}`);
      }

      // 8. Remaining core Admin pages
      const adminRoutes = [
        "#/admin/p/organization.groups",
        "#/admin/p/organization.units",
        "#/admin/p/organization.orgchart",
        "#/admin/p/organization.orgRoles",
        "#/admin/p/organization.directorySettings",
        "#/admin/p/organization.accessReview",
        "#/admin/p/console.access",
        "#/admin/p/models.disclosure",
        "#/admin/p/models.processes",
        "#/admin/p/copilot.agents",
        "#/admin/p/notifications.settings",
        "#/admin/p/chat.settings",
        "#/admin/p/drive.files",
        "#/admin/p/drive.labels",
        "#/admin/p/mail.settings",
        "#/admin/p/rtc.settings",
        "#/admin/p/console.alerts",
        "#/admin/p/console.posture",
        "#/admin/p/console.reports",
        "#/admin/p/automation.connectors",
        "#/admin/p/automation.datasync",
        "#/admin/p/console.brand",
      ];
      let prevAdminHeading = "AI models";
      for (const route of adminRoutes) {
        await hedy.goto(`${ACCOUNTS_PAGE}/${route}`);
        const heading = hedy.locator(".ad-main h1").first();
        await expect(heading).toBeVisible();
        await expect(heading).not.toHaveText(prevAdminHeading);
        prevAdminHeading = (await heading.innerText()).trim();
        await assertNoOverflowOrRawKeys(hedy, route);
      }

      // Dark mode checks across Alert Center and newly combined Batch 48 Admin pages (AI Disclosure & Outside Services / Connectors)
      for (const [route, label] of [
        ["#/admin/p/console.alerts", "Admin Alerts Dark"],
        ["#/admin/p/models.disclosure", "Admin AI Disclosure Dark"],
        ["#/admin/p/automation.connectors", "Admin Connectors Dark"],
      ] as const) {
        await hedy.goto(`${ACCOUNTS_PAGE}/${route}`);
        await expect(hedy.locator(".ad-main h1").first()).toBeVisible();
        await hedy.evaluate(() => document.documentElement.setAttribute("data-theme", "dark"));
        await assertNoDarkModeWhiteSurfaces(hedy, label);
        await hedy.evaluate(() => document.documentElement.removeAttribute("data-theme"));
      }

      errors.assertClean("Admin Console");
    } finally {
      await hedy.request.post(`${ACCOUNTS_PAGE}/workspace-api/capabilities/admin.featureSuites.set`, { data: { suiteId: "ai.operations", enabled: false } }).catch(() => undefined);
      if (stubConnId) {
        await hedy.request.post(`${ACCOUNTS_PAGE}/workspace-api/capabilities/models.connection.remove`, { data: { id: stubConnId } }).catch(() => undefined);
      }
      errors.detach();
      await closeAccounts(accounts);
    }
  });

  test("zh-CN localization renders cleanly across Drive, Forms, Approvals and Admin with zero raw keys", async ({ page, request }) => {
    test.setTimeout(90_000);
    await setLanguage(request, "zh-CN");
    await page.setViewportSize({ width: 1440, height: 900 });
    const errors = trackErrors(page);

    try {
      await page.goto("/#/");
      await expect(page.getByRole("heading", { name: "欢迎使用云端硬盘" })).toBeVisible();
      await assertNoOverflowOrRawKeys(page, "zh-CN Drive");

      await page.goto("/#/forms");
      await expect(page.getByRole("heading", { name: "创建新表单" })).toBeVisible();
      await assertNoOverflowOrRawKeys(page, "zh-CN Forms");

      await page.goto("/#/approvals");
      await expect(page.getByRole("heading", { name: "待我审批" })).toBeVisible();
      await assertNoOverflowOrRawKeys(page, "zh-CN Approvals");

      await page.goto("/#/admin/p/models.ai");
      await expect(page.getByRole("heading", { name: "AI 模型" })).toBeVisible();
      await assertNoOverflowOrRawKeys(page, "zh-CN Admin AI models");

      await page.goto("/#/admin/p/models.disclosure");
      await expect(page.getByRole("heading", { name: "AI 生成内容标识与披露" })).toBeVisible();
      await assertNoOverflowOrRawKeys(page, "zh-CN Admin AI disclosure");

      await page.goto("/#/admin/knowledge");
      await expect(page.getByRole("heading", { name: "知识冲突" })).toBeVisible();
      await assertNoOverflowOrRawKeys(page, "zh-CN Admin Knowledge conflicts");

      await page.goto("/#/admin/p/automation.connectors");
      await expect(page.getByRole("heading", { name: "外部服务和智能体" })).toBeVisible();
      await assertNoOverflowOrRawKeys(page, "zh-CN Admin Connectors");

      await page.goto("/#/admin/p/console.alerts");
      await expect(page.getByRole("heading", { name: "警报中心" })).toBeVisible();
      await assertNoOverflowOrRawKeys(page, "zh-CN Admin Alert center");

      errors.assertClean("zh-CN audit");
    } finally {
      errors.detach();
    }
  });
});
