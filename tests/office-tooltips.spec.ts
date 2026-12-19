import { expect, test, type APIRequestContext, type Page } from "@playwright/test";
import { menu, openProduct, saved } from "./support/workspace";
import type { LocalizationPreferencesView } from "../platform/core/src/localization-settings";

/*
 * Global plain tooltips (`TooltipHost`) must never overlap Univer SDK's own tooltips in any Office editor
 * (Docs, Smart Docs, Sheets, Slides, Smart Tables/Base, Whiteboard/Board, PDF) or Univer body-level portals,
 * while continuing to work on the workspace's own editor shell toolbar in light and dark mode.
 */

async function resetWorkspace({ request }: { request: APIRequestContext }) {
  expect((await request.post("/workspace-api/testing/reset")).status()).toBe(204);
  const view = await (await request.post("/workspace-api/capabilities/localization.preferences.get", { data: {} })).json() as LocalizationPreferencesView;
  const expectedVersions = Object.fromEntries(
    Object.entries(view.preferences).filter(([, { own }]) => own !== undefined).map(([name, setting]) => [name, setting.version]),
  );
  if (Object.keys(expectedVersions).length) {
    const res = await request.post("/workspace-api/capabilities/localization.preferences.reset", { data: { expectedVersions } });
    expect(res.ok()).toBeTruthy();
  }
}

async function setUiLocale(request: APIRequestContext, locale: string) {
  const view = await (await request.post("/workspace-api/capabilities/localization.preferences.get", { data: {} })).json() as LocalizationPreferencesView;
  const res = await request.post("/workspace-api/capabilities/localization.preferences.update", {
    data: { changes: { uiLocale: { value: locale, expectedVersion: view.preferences.uiLocale.version } } },
  });
  expect(res.ok()).toBeTruthy();
}

test.beforeEach(resetWorkspace);
test.afterEach(resetWorkspace);

async function triggerDocFloatToolbar(page: Page) {
  const canvas = page.locator(".univer-host canvas:visible").last();
  await expect(canvas).toBeVisible({ timeout: 20_000 });
  const box = (await canvas.boundingBox())!;
  const clickX = Math.round(box.width * 0.45);
  const clickY = Math.round(Math.min(180, box.height * 0.25));
  await canvas.click({ position: { x: clickX, y: clickY } });
  await page.keyboard.type("WeightedFormula");
  for (let i = 0; i < 8; i++) await page.keyboard.press("Shift+ArrowLeft");
  const floatBar = page.locator("[data-doc-float-toolbar]");
  if (!(await floatBar.isVisible().catch(() => false))) {
    const startX = box.x + clickX + 4;
    const endX = box.x + Math.max(20, clickX - 100);
    const dragY = box.y + clickY;
    await page.mouse.move(startX, dragY);
    await page.mouse.down();
    await page.mouse.move(endX, dragY, { steps: 8 });
    await page.mouse.up();
  }
  await expect(floatBar).toBeVisible({ timeout: 10_000 });
  return floatBar;
}

test("Docs and Smart Docs floating toolbars show only Univer tooltips without OWS overlap or aria-label leaks", async ({ page, request }, info) => {
  test.setTimeout(120_000);
  await setUiLocale(request, "zh-CN");

  for (const kind of ["doc", "smartdoc"] as const) {
    await page.goto(`/#/${kind}`);
    await expect(page.locator(".ph-template").first()).toBeVisible({ timeout: 20_000 });
    await page.locator(".ph-template").first().click();
    await expect(page.locator(".save-status")).toContainText("已保存到云端硬盘", { timeout: 30_000 });

    const floatBar = await triggerDocFloatToolbar(page);

    // 1. Hover an icon button on Univer's floating toolbar (Insert link):
    // only Univer's single tooltip appears — zero `.ow-tooltip` overlap.
    const linkButton = floatBar.locator('button[data-u-command*="hyper-link"], button[aria-label*="链接"]').first();
    await expect(linkButton).toBeVisible();
    await linkButton.hover();
    await page.waitForTimeout(350);
    await expect(page.locator(".ow-tooltip")).toHaveCount(0);
    const linkTooltips = page.locator('[role="tooltip"]:visible');
    await expect(linkTooltips).toHaveCount(1);
    await expect(linkTooltips.first()).toContainText("链接");
    const linkShot = await page.screenshot();
    await info.attach(`${kind}-link-tooltip`, { body: linkShot, contentType: "image/png" });

    // 2. Hover every split-button dropdown chevron whose aria-label is "<label> 更多"
    // (e.g. "文本颜色 更多" / "文本背景色 更多"): only Univer's tooltip appears, with zero `.ow-tooltip`
    // and no leaked "更多" text.
    const chevronButtons = floatBar.locator('button[aria-label*="更多"]');
    const chevronCount = await chevronButtons.count();
    expect(chevronCount).toBeGreaterThan(0);
    for (let i = 0; i < chevronCount; i++) {
      const chevron = chevronButtons.nth(i);
      await chevron.hover();
      await page.waitForTimeout(350);
      await expect(page.locator(".ow-tooltip")).toHaveCount(0);
      const visibleTips = page.locator('[role="tooltip"]:visible');
      await expect(visibleTips).toHaveCount(1);
      await expect(visibleTips.first()).not.toContainText("更多");
      if (i === chevronCount - 1) {
        await info.attach(`${kind}-color-chevron-tooltip`, { body: await page.screenshot(), contentType: "image/png" });
      }
    }

    // 3. Open a Univer body-level Radix popover portal (color picker from the last chevron) and confirm
    // hovering any icon button inside the portal never spawns `.ow-tooltip`.
    await chevronButtons.last().click();
    const portalPopover = page.locator('[data-slot="popover-content"]:visible').first();
    if (await portalPopover.isVisible().catch(() => false)) {
      const portalButtons = portalPopover.locator("button:visible");
      if ((await portalButtons.count()) > 0) {
        await portalButtons.first().hover();
        await page.waitForTimeout(300);
        await expect(page.locator(".ow-tooltip")).toHaveCount(0);
      }
      await page.keyboard.press("Escape");
    }

    // 4. Workspace's own editor toolbar and popover menus use `data-tooltip` instead of native `title`,
    // render `.ow-tooltip` cleanly (including when `html.univer-dark` is active), and never leak a
    // native `title` attribute before or after clicking open a menu trigger.
    const nativeTitlesOnToolbar = await page.locator(".ow-toolbar-bar button:not(:disabled)[title], .ow-toolbar-bar input[title], .popover-trigger[title]").count();
    expect(nativeTitlesOnToolbar).toBe(0);

    const owFirst = page.locator(".ow-toolbar button.ow-tool").first();
    await expect(owFirst).toBeVisible();
    await owFirst.hover();
    await expect(page.locator(".ow-tooltip")).toBeVisible({ timeout: 5_000 });
    await page.evaluate(() => document.documentElement.classList.add("univer-dark"));
    const owSecond = page.locator(".ow-toolbar button.ow-tool").nth(1);
    await owSecond.hover();
    await expect(page.locator(".ow-tooltip")).toBeVisible({ timeout: 5_000 });
    await page.evaluate(() => document.documentElement.classList.remove("univer-dark"));

    // Hover and click an OWS toolbar dropdown trigger (Editing mode): shows `.ow-tooltip` before click,
    // hides `.ow-tooltip` on click, and never carries a native `title`.
    const modeTrigger = page.locator(".ow-toolbar-side button.ow-mode");
    await expect(modeTrigger).toBeVisible();
    await expect(modeTrigger).not.toHaveAttribute("title");
    await modeTrigger.hover();
    await expect(page.locator(".ow-tooltip")).toBeVisible({ timeout: 5_000 });
    await modeTrigger.click();
    await expect(page.locator(".ow-tooltip")).toHaveCount(0);
    await expect(modeTrigger).not.toHaveAttribute("title");
    await page.keyboard.press("Escape");

    // Header side-panel button (Copilot) uses `data-tooltip` rather than native `title`, shows `.ow-tooltip`
    // on hover, hides it on click, and never leaks a native `title` attribute.
    const panelBtn = page.locator("button.panel-button").first();
    if (await panelBtn.isVisible().catch(() => false)) {
      const tipText = await panelBtn.getAttribute("data-tooltip");
      expect(tipText).toBeTruthy();
      await expect(panelBtn).not.toHaveAttribute("title");
      await panelBtn.hover();
      await expect(page.locator(".ow-tooltip")).toBeVisible({ timeout: 5_000 });
      await expect(panelBtn).not.toHaveAttribute("title");
      await page.mouse.down();
      await page.mouse.up();
      await expect(page.locator(".ow-tooltip")).toHaveCount(0);
      await expect(panelBtn).not.toHaveAttribute("title");
      await page.mouse.move(10, 10);
      await page.keyboard.press("Escape");
    }
  }
});

test("other Univer Office editors (Sheets, Slides, Smart Tables, Whiteboard, PDF) never trigger overlapping .ow-tooltip", async ({ page }) => {
  test.setTimeout(180_000);
  const editors = [
    ["Sheets", /Blank spreadsheet/],
    ["Slides", /^Monthly business review/],
    ["Smart Tables", /Blank smart table/],
    ["Whiteboard", /Blank whiteboard/],
    ["PDF", /Blank PDF/],
  ] as const;

  for (const [product, card] of editors) {
    await openProduct(page, product);
    await page.getByRole("button", { name: card }).click();
    await saved(page, 25_000);

    // Slides and PDF mount their Univer sidebar/inspector icon controls on demand.
    if (product === "Slides") {
      await page.getByRole("button", { name: "Transition", exact: true }).click();
      await page.waitForTimeout(300);
    } else if (product === "PDF") {
      await menu(page, "View", "Properties panel");
      await page.waitForTimeout(300);
    }

    const univerButtons = page.locator(".univer-host button:visible");
    await expect(univerButtons.first()).toBeVisible({ timeout: 20_000 });

    const candidateIndexes = await univerButtons.evaluateAll((buttons) => {
      const indices: number[] = [];
      for (let i = 0; i < buttons.length && indices.length < 4; i++) {
        const btn = buttons[i] as HTMLButtonElement;
        if (btn.disabled) continue;
        const rect = btn.getBoundingClientRect();
        if (rect.width < 4 || rect.height < 4) continue;
        const label = btn.getAttribute("aria-label") || btn.getAttribute("title");
        if (!label || !btn.querySelector("svg")) continue;
        if (btn.textContent?.trim()) continue;
        indices.push(i);
      }
      return indices;
    });

    expect(candidateIndexes.length, `${product} should expose visible Univer icon buttons`).toBeGreaterThan(0);
    for (const idx of candidateIndexes) {
      await univerButtons.nth(idx).hover({ force: true });
      await page.waitForTimeout(300);
      await expect(page.locator(".ow-tooltip"), `${product} Univer button #${idx} must not open .ow-tooltip`).toHaveCount(0);
    }

    // Confirm OWS header icon button still gets its `.ow-tooltip` on the same editor page.
    const starBtn = page.getByRole("button", { name: "Add star", exact: true });
    await starBtn.hover();
    await expect(page.locator(".ow-tooltip")).toBeVisible({ timeout: 5_000 });
    await expect(page.locator(".ow-tooltip")).toHaveText("Add star");
  }
});
