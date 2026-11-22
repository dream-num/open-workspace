import { expect, test } from "@playwright/test";
import { cell, saved, openProduct, startEmpty } from "./support/workspace";

// The covers the server draws of files.
test.beforeEach(startEmpty);

test("draws a file's cover on the server once the file is left, not when it is opened", async ({ page, request }) => {
  const status = await request.get("/workspace-api/server").then((response) => response.json());
  // Covers need the covers service (services/covers) with its render page (`pnpm build:render`) and a Chromium browser.
  test.skip(!status.modules.covers?.ready, "the workspace server cannot draw covers here");
  const drawn: string[] = [];
  page.on("request", (sent) => { if (sent.url().includes("/workspace-api/cover/")) drawn.push(new URL(sent.url()).pathname); });

  await openProduct(page, "Sheets");
  await page.getByRole("button", { name: /^Budget tracker/ }).click();
  await saved(page);
  const name = page.getByLabel("File name");
  await name.fill("Cover check");
  await name.press("Enter");
  // The tab title follows the catalog, so it changes once the new name is stored.
  await expect(page).toHaveTitle(/Cover check/);
  await saved(page);
  expect(drawn).toEqual([]);

  // Leaving the editor asks for the cover; Drive shows it in place of the drawn miniature when it arrives.
  await page.goto("/");
  const cover = cell(page, "Cover check").locator("img.file-cover");
  // The first cover also starts the server's browser, which takes a few seconds; a busy server is asked once more.
  await expect(cover).toBeVisible({ timeout: 60_000 });
  expect(new Set(drawn)).toEqual(new Set(["/workspace-api/cover/sheet"]));
  const requests = drawn.length;
  // The stored cover is the top-left block of the sheet at the width covers are kept at.
  expect(await cover.evaluate((image: HTMLImageElement) => image.decode().then(() => image.naturalWidth))).toBe(640);

  // A cover belongs to the saved content: opening the file again and leaving it unchanged draws nothing.
  await cell(page, "Cover check").dblclick();
  await saved(page);
  await page.goto("/");
  await expect(cover).toBeVisible();
  await page.waitForTimeout(2500);
  expect(drawn).toHaveLength(requests);
});
