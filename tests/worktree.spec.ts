import { expect, test, type Page } from "@playwright/test";
import { actions, cell, saved, startEmpty } from "./support/workspace";

/*
 * Worktree stays off (W12, AT-10): no entry of Drive or of an editor offers a branch of a document, and the server
 * refuses one when asked. The switch that keeps it off is on the server (modules/office/server/worktree.ts).
 */

test.beforeEach(startEmpty);

const BRANCH = /worktree|branch/i;

/** The text of every menu of an editor's menu bar, opened one after another. */
async function menusOf(page: Page) {
  const texts: string[] = [];
  const bar = page.getByRole("menubar");
  const count = await bar.getByRole("menuitem").count();
  for (let index = 0; index < count; index++) {
    await bar.getByRole("menuitem").nth(index).click();
    texts.push(await page.getByRole("menu").first().innerText());
    await page.keyboard.press("Escape");
  }
  return texts.join("\n");
}

test("no entry offers a branch of a document, and the server refuses one (AT-10)", async ({ page, request }) => {
  test.setTimeout(90_000);
  await page.goto("/#/files");
  await page.getByRole("button", { name: "New", exact: true }).click();
  await expect(page.getByRole("menu").first()).toBeVisible();
  expect(await page.getByRole("menu").first().innerText()).not.toMatch(BRANCH);
  await page.keyboard.press("Escape");

  await page.goto("/#/doc");
  await page.getByRole("button", { name: /Blank document/ }).click();
  await saved(page);
  const menus = await menusOf(page);
  expect(menus).toMatch(/Version history/);
  expect(menus).not.toMatch(BRANCH);

  await page.goto("/#/files");
  await actions(page, "Untitled document").click();
  expect(await page.getByRole("menu").first().innerText()).not.toMatch(BRANCH);
  await page.keyboard.press("Escape");
  await expect(cell(page, "Untitled document")).toBeVisible();

  const refused = await request.post("/workspace-api/worktrees", { data: {} });
  expect(refused.status()).toBe(503);
  expect((await refused.json()).code).toBe("not_enabled");
});
