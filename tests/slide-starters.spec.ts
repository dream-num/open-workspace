import { expect, test } from "@playwright/test";
import type { ISlideData } from "@univerjs-pro/slides";
import { downloadSnapshot, openProduct, saved, startEmpty } from "./support/workspace";

test.beforeEach(startEmpty);

test("a presentation keeps the edited headline, image and speaker notes when reopened", async ({ page }) => {
  test.setTimeout(120_000);
  await page.setViewportSize({ width: 1440, height: 900 });
  await openProduct(page, "Slides");
  await page.getByRole("button", { name: /^Monthly business review/ }).click();
  await saved(page, 30_000);
  const initial: ISlideData = (await downloadSnapshot(page)).data;
  expect(initial.slideOrder).toHaveLength(5);
  const first = initial.slides[initial.slideOrder[0]];
  const monthly = first.elementOrder.find(key => first.elements[key].name === "MONTHLY")!;
  expect(monthly).toBeTruthy();
  expect(first.elements[first.elementOrder[0]]).toMatchObject({ type: "image", imageSourceType: "UUID" });
  // Edit the headline on the 960 × 540 stage at 100% zoom.
  await page.mouse.dblclick(600, 390);
  await expect(page.locator('[data-u-comp="editor"][contenteditable="true"]:focus')).toBeAttached();
  await page.keyboard.press("Control+a");
  await page.keyboard.type("WEEKLY");
  await page.mouse.click(1094, 758);
  const url = page.url();
  await page.getByRole("link", { name: "Slides home" }).click();
  await expect(page.locator(".ph-gallery-button")).toBeVisible({ timeout: 80_000 });
  await page.goto(url);
  await saved(page, 30_000);
  const reopened: ISlideData = (await downloadSnapshot(page)).data;
  const edited = reopened.slides[first.id];
  expect(edited.elements[monthly]).toMatchObject({ shapeData: { shapeText: { text: "WEEKLY" } } });
  expect(edited.speakerNotes).toEqual(first.speakerNotes);
  expect(edited.elements[first.elementOrder[0]]).toEqual(first.elements[first.elementOrder[0]]);
  expect(reopened.slideOrder).toEqual(initial.slideOrder);
});
