import { expect, test } from "@playwright/test";
import type { IPdfUnitData } from "@univerjs-pro/pdfs";
import { readFile } from "node:fs/promises";
import { downloadSnapshot, menu, openProduct, saved, startEmpty } from "./support/workspace";

test.beforeEach(startEmpty);

test("a PDF annual report keeps both pages, editable text and signed pictures after reopening", async ({ page }) => {
  test.setTimeout(180_000);
  await page.setViewportSize({ width: 1520, height: 946 });
  await openProduct(page, "PDF");
  await page.getByRole("button", { name: /^Nonprofit annual report/ }).click();
  await saved(page, 30_000);
  const initial: IPdfUnitData = (await downloadSnapshot(page)).data;
  expect(initial.document.pages).toHaveLength(2);
  const pictures = Object.values(initial.editState.managedResources);
  expect(pictures).toHaveLength(2);
  const url = page.url();
  await page.mouse.dblclick(639, 282);
  await expect(page.locator('[data-u-comp="editor"][contenteditable="true"]:focus')).toBeAttached();
  await page.keyboard.press("Control+a");
  await page.keyboard.type("Hill country");
  await page.mouse.click(508, 429);
  await menu(page, "View", "Zoom", "75%");
  await saved(page, 60_000);
  await menu(page, "Insert", "Page");
  await saved(page, 60_000);
  await page.getByRole("link", { name: "PDF home" }).click();
  await expect(page.locator(".ph-gallery-button")).toBeVisible({ timeout: 90_000 });
  const loaded = pictures.map(({ source }) => page.waitForResponse(response =>
    response.url().includes(`/file/${source}/download`) && response.ok(), { timeout: 35_000 }));
  await page.goto(url);
  await Promise.all(loaded);
  await saved(page, 30_000);
  const reopened: IPdfUnitData = (await downloadSnapshot(page)).data;
  expect(Object.values(reopened.editState.overlayObjects)).toContainEqual(expect.objectContaining({
    object: expect.objectContaining({ runs: expect.arrayContaining([expect.objectContaining({ text: "Hill country" })]) }),
  }));
  const pending = page.waitForEvent("download");
  await menu(page, "File", "Download", "PDF Document (.pdf)");
  const bytes = await readFile(await (await pending).path());
  expect(bytes.subarray(0, 5).toString()).toBe("%PDF-");
  // Inserting a page adds a patch, leaving the two source pages unchanged. Count the exported pages.
  const pdf = bytes.toString("latin1");
  expect(pdf.match(/\/Type\s*\/Page\b/g)).toHaveLength(3);
  expect(pdf.match(/\/Subtype\s*\/Image/g)).toHaveLength(2);
});
