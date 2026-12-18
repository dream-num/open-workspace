import { expect, test } from "@playwright/test";
import type { IBoardData } from "@univerjs-pro/boards";
import { downloadSnapshot, openProduct, saved, startEmpty } from "./support/workspace";

test.beforeEach(startEmpty);

test("a launch map keeps its connections when a sticky moves and changes text", async ({ page }) => {
  test.setTimeout(150_000);
  await page.setViewportSize({ width: 1520, height: 946 });
  await openProduct(page, "Whiteboard");
  await page.getByRole("button", { name: /^Launch map/ }).click();
  await saved(page, 30_000);
  const initial: IBoardData = (await downloadSnapshot(page)).data;
  const { elements } = initial.pages[initial.pageOrder[0]];
  const note = Object.values(elements).find(item => item.name === "Weekend hikers")!;
  const edge = Object.values(elements).find(item => item.type === "connector" && item.connectorData.end.kind === "shapeSite"
    && item.connectorData.end.shapeId === note.id)!;
  expect(edge).toBeTruthy();
  // Move the top left sticky into the space above the channels branch.
  await page.mouse.move(327, 302);
  await page.mouse.down();
  await page.mouse.move(425, 482, { steps: 18 });
  await page.mouse.up();
  await page.mouse.dblclick(425, 482);
  await expect(page.locator('[data-u-comp="editor"][contenteditable="true"]:focus')).toBeAttached();
  await page.keyboard.press("Control+a");
  await page.keyboard.type("Bus riders");
  await page.mouse.click(725, 801);
  const url = page.url();
  await page.getByRole("link", { name: "Whiteboard home" }).click();
  await expect(page.locator(".ph-gallery-button")).toBeVisible({ timeout: 90_000 });
  await page.goto(url);
  await saved(page, 30_000);
  const reopened: IBoardData = (await downloadSnapshot(page)).data;
  const result = reopened.pages[initial.pageOrder[0]].elements;
  expect(result[note.id].transform.top).toBeGreaterThan(note.transform.top! + 100);
  expect(result[note.id]).toMatchObject({ shapeData: { shapeText: { text: "Bus riders" } } });
  expect(result[edge.id]).toMatchObject({ connectorData: { end: { kind: "shapeSite", shapeId: note.id } } });
});
