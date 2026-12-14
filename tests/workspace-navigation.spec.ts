import { expect, test } from "@playwright/test";
import { startEmpty } from "./support/workspace";

test.beforeEach(startEmpty);

for (const pack of ["google", "slack"]) {
  test(`${pack} reuses the agent picture and only animates a hovered menu face`, async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 455 });
    await page.emulateMedia({ reducedMotion: "no-preference" });
    await page.goto(`/?pack=${pack}#/files`);
    let artwork: string | undefined;
    for (const name of ["Apps", /^Account:/]) {
      const trigger = page.getByRole("button", { name, exact: true });
      const popup = page.getByRole("dialog", { name, exact: true });
      await trigger.click();
      // Slack can put the mark in its pinned section instead of a launcher link.
      const face = popup.locator(".cp-face").first();
      const picture = face.locator("img");
      const canvas = face.locator("canvas");
      await expect(picture).toHaveJSProperty("naturalWidth", 96);
      await expect(canvas).toHaveCount(0);
      artwork ??= await picture.evaluate((img: HTMLImageElement) => img.src);
      await expect(picture).toHaveJSProperty("src", artwork);

      // Finish revealing the row before moving the pointer. A scroll cancels the animation.
      await expect(popup).toHaveCSS("opacity", "1");
      await face.evaluate(el => el.scrollIntoView({ block: "center", behavior: "instant" }));
      await expect(face).toBeInViewport({ ratio: 1 });
      await page.mouse.move(720, 220);
      await face.hover();
      await expect(canvas).toBeVisible();
      await expect(picture).toBeHidden();
      await page.mouse.wheel(0, 4);
      await expect(canvas).toHaveCount(0);
      await expect(picture).toBeVisible();
      await page.mouse.move(720, 220);
      await face.hover();
      await expect(canvas).toBeVisible();
      await page.keyboard.press("Escape");
      await expect(trigger).toBeFocused();

      await trigger.click();
      await expect(face).toHaveAttribute("data-still", "true");
      await expect(picture).toHaveJSProperty("src", artwork);
      await page.emulateMedia({ reducedMotion: "reduce" });
      await face.hover();
      await expect(canvas).toHaveCount(0);
      await expect(picture).toBeVisible();
      await page.keyboard.press("Escape");
      await page.emulateMedia({ reducedMotion: "no-preference" });
    }
  });

  test(`${pack} fades the panel and highlights menu items without moving them`, async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 450 });
    await page.emulateMedia({ reducedMotion: "no-preference" });
    await page.goto(`/?pack=${pack}#/files`);
    const apps = page.getByRole("button", { name: "Apps", exact: true });
    await apps.click();
    const popup = page.getByRole("dialog", { name: "Apps" });
    await expect(popup).toHaveCSS("transition-property", "opacity");
    await expect(popup).toHaveCSS("transition-duration", pack === "google" ? "0.15s" : "0.12s");
    await expect(popup).toHaveCSS("opacity", "1");
    const tile = popup.getByRole("link").first();
    // The grid highlights the tile itself and the list highlights the row including its pin button.
    const highlight = () => tile.evaluate(el => [getComputedStyle(el).backgroundColor, getComputedStyle(el.parentElement!).backgroundColor]);
    const before = await highlight();
    await tile.hover();
    await expect(tile).toHaveCSS("transition-duration", "0s");
    await expect(tile).toHaveCSS("transform", "none");
    await expect(tile).toHaveCSS("box-shadow", "none");
    expect(await highlight()).not.toEqual(before);
    await page.mouse.wheel(0, 240);
    await expect.poll(() => popup.evaluate(el => el.scrollTop)).toBeGreaterThan(0);
    await page.keyboard.press("Escape");
    await expect(apps).toBeFocused();

    await page.getByRole("button", { name: /^Account:/ }).click();
    const account = page.getByRole("dialog", { name: /^Account:/ });
    await expect(account.getByRole("link").first()).toHaveCSS("transition-duration", "0s");
    await page.emulateMedia({ reducedMotion: "reduce" });
    await expect(account).toHaveCSS("transition-duration", "0s");
  });

  test(`${pack} reuses launcher artwork on reopen and restores keyboard focus`, async ({ page }) => {
    await page.goto(`/?pack=${pack}#/files`);
    const apps = page.getByRole("button", { name: "Apps", exact: true });
    const popup = page.getByRole("dialog", { name: "Apps" });
    await apps.press("Enter");
    await expect(popup).toBeVisible();
    const mark = popup.locator("svg use").first();
    await expect.poll(() => mark.evaluate(el => (el as SVGUseElement).getBBox().width)).toBeGreaterThan(0);
    const original = await mark.elementHandle();
    await page.keyboard.press("Escape");
    await expect(popup).toBeHidden();
    await expect(apps).toBeFocused();
    const requests: string[] = [];
    page.on("request", request => {
      if (/\/product-marks?-[^/]+\.svg$/.test(request.url())) requests.push(request.url());
    });
    await apps.click();
    await expect(popup).toBeVisible();
    expect(await mark.evaluate((el, previous) => el === previous, original)).toBe(true);
    expect(requests).toEqual([]);
  });

  test(`${pack} keeps Drive visible until Calendar is ready and follows the active theme`, async ({ page }) => {
    const load = Promise.withResolvers<void>();
    await page.route("**/Calendar-*.js", async route => {
      await load.promise;
      await route.continue();
    });
    await page.goto(`/?pack=${pack}#/files`);
    const search = page.getByRole("searchbox", { name: "Search in Drive" });
    const progress = page.getByRole("progressbar", { name: "Loading page…" });
    await expect(search).toBeVisible();
    const before = await search.boundingBox();
    // Google launcher links open a new tab. Exercise a slow route in the existing tab here.
    if (pack === "google") await page.evaluate(() => { location.hash = "/calendar"; });
    else await page.getByRole("link", { name: "Calendar", exact: true }).click();
    try {
      await expect(progress).toBeVisible();
      await expect(search).toBeVisible();
      expect(await search.boundingBox()).toEqual(before);
      expect(await progress.boundingBox()).toEqual({ x: 0, y: 0, width: 1440, height: 2 });
      await expect(progress).toHaveCSS("pointer-events", "none");
      await expect(progress).toHaveCSS("transition-delay", "0.25s, 0.25s");
      await page.emulateMedia({ reducedMotion: "reduce" });
      for (const palette of pack === "slack" ? ["blue", "slate", "emerald", "plum"] : ["default"]) {
        for (const theme of ["light", "dark"]) {
          const result = await progress.evaluate((el, { palette, theme, pack }) => {
            const root = document.documentElement;
            root.dataset.theme = theme;
            if (palette === "blue" || palette === "default") delete root.dataset.palette;
            else root.dataset.palette = palette;
            const probe = document.createElement("span");
            probe.style.color = pack === "slack" ? "var(--ow-color-on-chrome)" : "var(--ow-color-primary)";
            el.append(probe);
            const expected = getComputedStyle(probe).color;
            probe.remove();
            const bar = getComputedStyle(el, "::before");
            return { color: bar.backgroundColor, expected, animation: bar.animationName };
          }, { palette, theme, pack });
          expect(result.color).toBe(result.expected);
          expect(result.animation).toBe("none");
        }
      }
    } finally {
      load.resolve();
    }
    await expect(page.getByRole("complementary", { name: "Calendars" })).toBeVisible();
    await expect(progress).toBeHidden();
  });
}

test("an unavailable menu image falls back to a still face", async ({ page }) => {
  await page.route("**/workspace-api/agent-faces/**", route => route.abort());
  await page.goto("/#/files");
  await page.getByRole("button", { name: "Apps", exact: true }).click();
  const face = page.getByRole("dialog", { name: "Apps" }).getByRole("link", { name: /^Ask / }).locator(".cp-face");
  await expect(face.locator(".cp-face-still svg")).toBeVisible();
  await expect(face.locator("canvas")).toHaveCount(0);
});

test("back supersedes an unfinished route even when its script arrives later", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const load = Promise.withResolvers<void>();
  await page.route("**/Calendar-*.js", async route => {
    await load.promise;
    await route.continue();
  });
  await page.goto("/#/files");
  const drive = page.getByText("Team handbook", { exact: true }).first();
  const progress = page.getByRole("progressbar", { name: "Loading page…" });
  await expect(drive).toBeVisible();
  await page.evaluate(() => {
    document.documentElement.dir = "rtl";
    location.hash = "/calendar";
  });
  await expect(progress).toBeVisible();
  await expect(drive).toBeVisible();
  await expect(progress).toHaveCSS("transform", "matrix(-1, 0, 0, 1, 0, 0)");
  expect(await progress.boundingBox()).toEqual({ x: 0, y: 0, width: 390, height: 2 });
  await page.goBack();
  await expect(progress).toBeHidden();
  const response = page.waitForResponse("**/Calendar-*.js");
  load.resolve();
  await response;
  await expect(drive).toBeVisible();
  await expect(page).toHaveURL(/#\/files$/);
});

test("a failed page offers reload and still allows back navigation", async ({ page }) => {
  await page.route("**/Calendar-*.js", route => route.abort());
  await page.goto("/#/files");
  const drive = page.getByRole("searchbox", { name: "Search in Drive" });
  await expect(drive).toBeVisible();
  await page.evaluate(() => { location.hash = "/calendar"; });
  await expect(page.getByRole("alert").getByRole("button", { name: "Reload now" })).toBeVisible();
  await expect(page.getByRole("progressbar", { name: "Loading page…" })).toBeHidden();
  await page.goBack();
  await expect(drive).toBeVisible();
});
