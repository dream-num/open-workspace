import { expect, test, type Page } from "@playwright/test";
import type { IDocumentData } from "@univerjs/core";
import { resetPreferences, setLanguage } from "./support/localization";
import { downloadSnapshot, openProduct, saved, startEmpty } from "./support/workspace";

test.beforeEach(startEmpty);
test.describe.configure({ timeout: 120_000 });
test.use({ viewport: { width: 1440, height: 1200 } });

async function openStarter(page: Page, app: string, name: string) {
  await openProduct(page, app);
  await page.getByRole("button", { name: "Template gallery" }).click();
  await page.locator(".ph-template").filter({ has: page.getByText(name, { exact: true }) }).click();
  await saved(page, 30_000);
  const initial: IDocumentData = (await downloadSnapshot(page)).data;
  expect(initial.title).toBe(name);
}

async function reopen(page: Page, app: string): Promise<IDocumentData> {
  const url = page.url();
  await page.getByRole("link", { name: app + " home", exact: true }).click();
  await expect(page.locator(".ph-gallery-button")).toBeVisible({ timeout: 80_000 });
  await page.goto(url);
  await saved(page, 30_000);
  return (await downloadSnapshot(page)).data;
}

test("a paged report retains edits, the page break, a local picture and the results table", async ({ page }) => {
  await openStarter(page, "Docs", "Annual report");
  await page.mouse.click(561, 705);
  await page.keyboard.press("Control+Home");
  await page.keyboard.type("Edited ");
  const doc = await reopen(page, "Docs");
  expect(doc.body?.dataStream).toContain("Edited AXIS");
  expect(doc.body?.dataStream).toContain("More space, less demolition");
  expect(doc.body?.paragraphs?.filter(p => p.paragraphStyle?.pageBreakBefore)).toHaveLength(1);
  expect(doc.body?.tables).toHaveLength(1);
  expect(doc.body?.customBlocks).toHaveLength(1);
  expect(doc.drawingsOrder).toHaveLength(1);
  expect(doc.drawings?.[doc.drawingsOrder![0]]).toMatchObject({
    unitId: doc.id, imageSourceType: "UUID", source: expect.stringMatching(/^[a-f0-9]{64}$/),
  });
});

test("a Smart Docs agenda saves a checked action without changing the remaining tasks", async ({ page }) => {
  await openStarter(page, "Smart Docs", "Team meeting room");
  // The first follow-up checkbox in the centred, pageless editor at 100% zoom.
  await page.mouse.click(314, 889);
  const doc = await reopen(page, "Smart Docs");
  expect(doc.body?.paragraphs?.flatMap(p => p.bullet ? [p.bullet.listType] : [])).toEqual([
    "CHECK_LIST_CHECKED", "CHECK_LIST", "CHECK_LIST_CHECKED",
  ]);
  expect(doc.body?.tables).toHaveLength(1);
  expect(doc.body?.dataStream).toContain("Walk through the route for visitors");
});

test("creating an English starter with a Chinese UI preserves its content across language changes", async ({ page, request }) => {
  await setLanguage(request, "zh-CN");
  try {
    await page.goto("/#/doc");
    const gallery = page.locator(".ph-gallery-button");
    if (await gallery.getAttribute("aria-expanded") === "false") await gallery.click();
    await page.getByText("Operations and outlook", { exact: true }).click();
    await expect(page.getByRole("menubar")).toBeVisible();
    await expect(page.locator(".save-status")).toContainText(/已保存/, { timeout: 30_000 });
  } finally { await resetPreferences({ request }); }
  await page.reload();
  await saved(page, 30_000);
  const doc: IDocumentData = (await downloadSnapshot(page)).data;
  expect(doc.body?.dataStream).toContain("Annual report");
  expect(doc.body?.dataStream).not.toMatch(/\p{Script=Han}/u);
});
