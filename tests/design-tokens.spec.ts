import { expect, test } from "@playwright/test";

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
    await expect(page.getByRole("searchbox", { name: "Search" })).toHaveCSS("font-family", /Roboto Variable/);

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
