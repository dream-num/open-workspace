import { expect, test } from "@playwright/test";
import { paletteContexts, readTokens, tokenValue } from "../interfaces/tools/tokens.mjs";
import { PAGE } from "./support/accounts";

for (const viewport of [{ width: 1440, height: 900 }, { width: 390, height: 844 }]) {
  test(`the home page resolves its design tokens at ${viewport.width}px`, async ({ page }) => {
    await page.setViewportSize(viewport);
    await page.goto("/#/sheet");
    if (viewport.width === 390) {
      await page.getByRole("button", { name: "Main menu" }).click();
      await page.getByRole("dialog", { name: "Main menu" }).getByRole("button", { name: "Template gallery" }).click();
    }
    const heading = page.getByRole("heading", { name: "Start a new spreadsheet" });
    await expect(heading).toBeVisible();
    await expect(heading).toHaveCSS("color", "rgb(31, 31, 31)");
    await expect(heading).toHaveCSS("font-family", /Google Sans Variable/);
    await expect(page.getByRole("searchbox", { name: "Search", exact: true })).toHaveCSS("font-family", /Roboto Variable/);

    const bundled = await page.evaluate(async () => {
      const loaded = await Promise.all([
        document.fonts.load('400 16px "Google Sans Variable"', "Open Workspace"),
        document.fonts.load('400 16px "Roboto Variable"', "Open Workspace"),
      ]);
      return loaded.every((fonts) => fonts.some((font) => font.status === "loaded"));
    });
    expect(bundled).toBe(true);

    await page.evaluate(() => { document.documentElement.dataset.theme = "dark"; });
    await expect(heading).toHaveCSS("color", "rgb(227, 227, 227)");
    await expect(heading).toHaveCSS("font-family", /Google Sans Variable/);
  });

  test(`Drive search uses the interface palette and control size at ${viewport.width}px`, async ({ page }) => {
    await page.setViewportSize(viewport);
    await page.goto("/");
    const field = page.getByRole("searchbox", { name: "Search in Drive" });
    await expect(field).toBeVisible();
    await expect(field).toHaveCSS("font-family", /Google Sans Variable/);
    await expect(field).toHaveCSS("height", "46px");
    const frame = page.getByRole("search");
    await expect(frame).toHaveCSS("border-radius", "28px");
    await expect(frame).toHaveCSS("background-color", "rgb(233, 238, 246)");
    await page.evaluate(() => { document.documentElement.dataset.theme = "dark"; });
    await expect(frame).toHaveCSS("background-color", "rgb(53, 54, 58)");
    await expect(field).toHaveCSS("color", "rgb(227, 227, 227)");
    await field.focus();
    await expect(frame).toHaveCSS("background-color", "rgb(19, 19, 20)");
  });
}

for (const pack of ["google", "slack"]) {
  test(`the ${pack} account menu shows the personal agent without a tile`, async ({ page }) => {
    await page.goto(`/?pack=${pack}#/files`);
    await page.getByRole("button", { name: "Apps", exact: true }).click();
    const apps = page.getByRole("dialog", { name: "Apps" });
    await expect(apps).toBeVisible();
    await expect(apps.locator('a[href="#/copilot"], a[href="#/media"], .cp-face')).toHaveCount(0);
    await page.keyboard.press("Escape");
    await page.getByRole("button", { name: /^Account:/ }).click();
    const face = page.getByRole("dialog", { name: /^Account:/ }).locator(".cp-face").first();
    await expect(face).toBeVisible();
    await expect(face).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
    await expect(face).toHaveCSS("box-shadow", "none");
  });
}

test("the sign-in page and browser tab share the square workspace mark", async ({ page }) => {
  await page.goto(PAGE);
  const icon = await page.locator('link[rel="icon"]').evaluate(link => new URL((link as HTMLLinkElement).href).pathname);
  const mark = page.locator(".sign-in-brand .product-icon use");
  await expect(mark).toHaveAttribute("href", /#workspace$/);
  expect(await mark.evaluate(use => new URL(use.getAttribute("href")!, document.baseURI).pathname)).toBe(icon);
  await expect.poll(() => mark.evaluate(use => {
    const { width, height } = use.getBoundingClientRect();
    return width > 0 && Math.abs(width - height) < 1;
  })).toBe(true);
});

test("the launcher and product bar render the same app artwork in both themes", async ({ page }) => {
  await page.goto("/#/files");
  const driveMark = page.locator(".dr-logo use");
  await expect(driveMark).toHaveAttribute("href", /#app-drive$/);
  await page.getByRole("button", { name: "Apps", exact: true }).click();
  const launcher = page.locator(".apps-card");
  const drive = launcher.getByRole("link", { name: "Drive", exact: true }).locator("use");
  const docs = launcher.getByRole("link", { name: "Docs", exact: true }).locator(".product-icon");
  const sheets = launcher.getByRole("link", { name: "Sheets", exact: true }).locator(".product-icon");
  await expect(drive).toHaveAttribute("href", /#app-drive$/);
  await expect(docs).toHaveCSS("--product", "#5c99ff");
  await expect(sheets).toHaveCSS("--product", "#33ba70");
  await expect(sheets.locator("use")).toHaveAttribute("href", /#app-sheets$/);
  const inks: string[] = [];
  for (const theme of ["light", "dark"]) {
    await page.evaluate(value => { document.documentElement.dataset.theme = value; }, theme);
    await expect.poll(() => drive.evaluate(mark => (mark as SVGUseElement).getBBox().width)).toBeGreaterThan(0);
    inks.push(await drive.evaluate(mark => getComputedStyle(mark).color));
  }
  expect(inks[0]).not.toBe(inks[1]);
});

test("Decisions, Forms and Sites show their own product marks on their home pages", async ({ page }) => {
  for (const [app, color] of [["projects", "#3267da"], ["forms", "#7746c0"], ["sites", "#5069ca"]]) {
    await page.goto(`/#/${app}`);
    const mark = page.locator(".ph-logo .product-icon");
    await expect(mark).toHaveCSS("--product", color);
    const artwork = mark.locator("use");
    await expect(artwork).toHaveAttribute("href", new RegExp(`#app-${app}$`));
    await expect.poll(() => artwork.evaluate(use => (use as SVGUseElement).getBBox().width)).toBeGreaterThan(0);
  }
});

test("Chat opens a monochrome Studio panel and the launcher opens the colored product", async ({ page }) => {
  const button = page.getByRole("button", { name: "Studio", exact: true });
  for (const route of ["/files", "/mail", "/flows"]) {
    await page.goto(`/#${route}`);
    await expect(page.getByRole("button", { name: "Apps", exact: true })).toBeVisible();
    await expect(button).toHaveCount(0);
  }
  await page.goto("/#/chat");
  const panel = page.getByRole("complementary", { name: "Studio", exact: true });
  await button.hover();
  await expect(page.getByRole("tooltip")).toHaveText("Studio");
  for (const colorScheme of ["light", "dark"] as const) {
    await page.mouse.move(0, 0);
    await page.emulateMedia({ colorScheme, reducedMotion: "reduce" });
    await expect(button.locator("use")).toHaveAttribute("href", /#panel-flows$/);
    await expect(button).toHaveCSS("width", "40px");
    await expect(button).toHaveCSS("height", "40px");
    await expect(button.locator("svg")).toHaveAttribute("width", "24");
    const toolbarColor = colorScheme === "light" ? "rgb(68, 71, 70)" : "rgb(196, 199, 197)";
    await expect(page.getByRole("button", { name: "Apps", exact: true })).toHaveCSS("color", toolbarColor);
    await expect(button).toHaveCSS("color", toolbarColor);
    await button.click();
    await expect(panel.getByRole("heading", { name: "Studio" })).toBeVisible();
    await expect(page).toHaveURL(/#\/chat$/);
    await page.keyboard.press("Escape");
    await expect(panel).toHaveCount(0);
  }
  await page.getByRole("button", { name: "Apps", exact: true }).click();
  const app = page.locator(".apps-card").getByRole("link", { name: "Studio", exact: true });
  await expect(app.locator("use")).toHaveAttribute("href", /#app-flows$/);
  const [flows] = await Promise.all([page.waitForEvent("popup"), app.click()]);
  await expect(flows.locator(".ph-logo use")).toHaveAttribute("href", /#app-flows$/);
  await expect(flows.getByRole("button", { name: "Studio", exact: true })).toHaveCount(0);
  await expect(page).toHaveURL(/#\/chat$/);
  await expect(button).toBeVisible();
  await flows.close();
});

test("My agents and the header's assistant button use the same star artwork", async ({ page }) => {
  await page.goto("/#/agents");
  const header = page.locator('button[data-panel="copilot"] img');
  const pageMark = page.locator(".ph-logo img");
  const navMark = page.getByRole("navigation").getByRole("link", { name: "My agents", exact: true }).locator("img");
  await expect(header).toBeVisible();
  const star = await header.evaluate(image => (image as HTMLImageElement).currentSrc);
  expect(star).toBeTruthy();
  for (const mark of [pageMark, navMark]) {
    await expect(mark).toBeVisible();
    await expect.poll(() => mark.evaluate(image => (image as HTMLImageElement).currentSrc)).toBe(star);
  }
});

test("narrow product bars keep the home link named and the account reachable", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 844 });
  for (const [id, name] of [["projects", "Projects"], ["agents", "My agents"]]) {
    await page.goto(`/#/${id}`);
    const bar = page.locator(".ph-bar");
    await expect(bar.getByRole("link", { name, exact: true })).toBeVisible();
    const account = bar.locator(".account button").first();
    await expect(account).toBeInViewport({ ratio: 1 });
    await account.click();
    await expect(page.locator(".account-row").first()).toBeVisible();
  }
});

test("the phone account drawer keeps its group typography and application colors", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/#/agents");
  await page.locator(".ac-drawer-toggle").click();
  const drawer = page.getByRole("dialog");
  await expect(drawer.locator(".ac-nav-label").first()).toHaveCSS("font-size", "11px");
  const settings = drawer.getByRole("link", { name: "Settings", exact: true });
  const glyph = settings.locator(".product-icon svg");
  await expect(glyph).toHaveCSS("color", await glyph.locator("..").evaluate(el => getComputedStyle(el).color));
  await settings.click();
  await expect(drawer).toHaveCount(0);
  await expect(page.locator(".ph-logo")).toHaveAccessibleName("Settings");
});

test("the decision search can use the full filter width on a phone", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/#/projects/records");
  const filters = page.locator(".dc-list-filters");
  const search = filters.getByRole("searchbox", { name: "Search" });
  await expect(search).toBeVisible();
  const searchWidth = await search.evaluate(input => input.getBoundingClientRect().width);
  const stateWidth = await filters.getByRole("combobox", { name: "State", exact: true }).evaluate(input => input.getBoundingClientRect().width);
  expect(searchWidth).toBeGreaterThan(stateWidth * 2);
  await search.fill("Budget review");
  await expect(search).toHaveValue("Budget review");
});

for (const pack of ["google", "slack"]) {
  test(`${pack} keeps the Save label on its matching fill in the page and confirmation dialog`, async ({ page }) => {
    await page.goto(`/?pack=${pack}#/admin/p/console.interface`);
    // Select a different pack to enable Save without changing the workspace preference.
    await page.getByTestId(/^interface-pack-card-/).and(page.getByRole("radio", { checked: false })).first().click();
    const save = page.getByTestId("interface-save");
    await expect(save).toBeEnabled();
    const palettes = [undefined, ...paletteContexts(pack).map(entry => entry.context)];
    for (const palette of palettes) {
      for (const theme of ["light", "dark"]) {
        await page.evaluate(({ theme, palette }) => {
          document.documentElement.dataset.theme = theme;
          if (palette) document.documentElement.dataset.palette = palette;
          else delete document.documentElement.dataset.palette;
        }, { theme, palette });
        const tokens = readTokens(theme, { palette }, pack);
        const rgb = (role: string) => {
          const color = tokenValue(tokens, "color." + role);
          return `rgb(${color.components.map((value: number) => Math.round(value * 255)).join(", ")})`;
        };
        await expect(save).toHaveCSS("background-color", rgb("primary"));
        await expect(save).toHaveCSS("color", rgb("on-primary"));
        await save.hover();
        await save.focus();
        await expect(save).toHaveCSS("color", rgb("on-primary"));
        await save.click();
        const confirm = page.getByTestId("interface-confirm-save");
        await expect(confirm).toBeVisible();
        await expect(confirm).toHaveCSS("background-color", rgb("primary"));
        await expect(confirm).toHaveCSS("color", rgb("on-primary"));
        await page.keyboard.press("Escape");
        await expect(confirm).toBeHidden();
        await page.mouse.move(0, 0);
      }
    }
  });
}
