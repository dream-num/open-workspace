import { expect, test } from "@playwright/test";

for (const viewport of [{ width: 1440, height: 900 }, { width: 390, height: 844 }]) {
  test(`the home page resolves its design tokens at ${viewport.width}px`, async ({ page }) => {
    await page.setViewportSize(viewport);
    await page.goto("/#/sheet");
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
    await expect(heading).toHaveCSS("color", "rgb(232, 234, 237)");
    await expect(heading).toHaveCSS("font-family", /Google Sans Variable/);
  });
}
