import { expect, test } from "@playwright/test";

test("product homes keep a single starter row until the gallery is expanded", async ({ page }) => {
  test.slow();
  for (const product of ["doc", "sheet", "smartdoc", "slide", "board", "pdf", "base", "sites"]) {
    await page.goto(`/#/${product}`);
    const toggle = page.getByRole("button", { name: "Template gallery" });
    await expect(toggle).toHaveAttribute("aria-expanded", "false");
    const starters = page.getByRole("tabpanel").locator(".ph-template");
    // The blank file is separate from the twenty built-ins in each product.
    await expect(starters).toHaveCount(21);
    const lines = () => starters.evaluateAll(items => new Set(items.map(item => item.getBoundingClientRect().top)).size);
    for (const width of [1440, 1000]) {
      await page.setViewportSize({ width, height: 860 });
      await expect.poll(lines).toBe(1);
    }
    await toggle.click();
    await expect.poll(lines).toBeGreaterThan(1);
  }
});
