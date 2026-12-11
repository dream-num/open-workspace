import { expect, test, type Page } from "@playwright/test";
import { call, closeAccounts, make, prepareAccounts, remove, sessionUserId, visit, workIn } from "./support/accounts";
import { menu, saved } from "./support/workspace";

/*
 * What the workspace adds to a comment in the Office editors (modules/office/client/comment-stances.tsx). Comments are
 * people working together, so the card says nothing of decisions: the entries wait in its More menu, in the SDK's own
 * where it gives one and in the workspace's where it does not, and stances show once a decision follows the comment.
 */

let accounts: Page[];
test.beforeAll(async ({ browser }) => { accounts = await prepareAccounts(browser, "Ada Lovelace", "Grace Hopper"); });
test.afterAll(async () => {
  if (accounts?.[0]) await call(accounts[0], "admin.featureSuites.set", { suiteId: "decisions.governance", enabled: false }).catch(() => {});
  await closeAccounts(accounts ?? []);
});

const A1 = { x: 76, y: 35 };
const grid = (page: Page) => page.locator('.univer-host canvas[id^="univer-sheet-main-canvas_"]');
const evidence = (page: Page) => page.getByTestId("office-comment-use-as-evidence").filter({ visible: true });

test("a comment's More menu holds what decisions need, in the panel and beside the cell, for its author and for others", async () => {
  test.setTimeout(180_000);
  const [hedy, ada, grace] = accounts;
  const stamp = Date.now();
  for (const page of accounts) { await page.setViewportSize({ width: 1440, height: 900 }); await workIn(page, "default"); }
  await call(hedy, "admin.featureSuites.set", { suiteId: "decisions.governance", enabled: true });
  const question = `Which week do we launch ${stamp}, given that marketing needs three weeks of notice before it?`;
  const decision = await call<{ id: string }>(hedy, "decisions.decision.create", { question, deciderIds: [await sessionUserId(ada)] });
  await call(hedy, "decisions.option.add", { decisionId: decision.id, title: "The second week of March", summary: "With marketing" });
  await call(hedy, "decisions.decision.update", { id: decision.id, state: "ready" });

  const sheet = await make(ada, "sheet", `Comment menu ${stamp}`);
  await call(ada, "drive.access.grant", { id: sheet, subject: { kind: "user", id: await sessionUserId(grace) }, role: "editor" });
  const text = `Is ${stamp} final?`;
  await visit(ada, `#/file/${sheet}`);
  await saved(ada, 60_000);
  await grid(ada).click({ position: A1 });
  await menu(ada, "Insert", "Comment");
  await ada.keyboard.type(text);
  await ada.getByRole("button", { name: "Comment", exact: true }).click();
  await visit(grace, `#/file/${sheet}`);
  await saved(grace, 60_000);

  for (const page of [ada, grace]) {
    await page.getByRole("button", { name: "Comments", exact: true }).click();
    await expect(page.locator('[id^="PANEL-"]').filter({ hasText: text })).toBeVisible({ timeout: 20_000 });
    await grid(page).click({ position: A1 });
    for (const place of ["PANEL", "CELL"]) {
      const card = page.locator(`[id^="${place}-"]`).filter({ hasText: text });
      await expect(card).toBeVisible({ timeout: 20_000 });
      await expect(card.getByText("Use as evidence…")).toHaveCount(0);
      await card.getByRole("button", { name: "More options" }).first().click();
      await expect(evidence(page)).toHaveCount(1);
      await page.keyboard.press("Escape");
      await expect(evidence(page)).toHaveCount(0);
      if (!await card.isVisible()) await grid(page).click({ position: A1 });
    }
  }

  // Proposing it opens the form in the card and closes the menu, for the author's and for another's alike; the long
  // question stays inside the card.
  const propose = async (page: Page) => {
    const card = page.locator('[id^="PANEL-"]').filter({ hasText: text });
    await card.getByText(text, { exact: true }).click();
    await card.getByRole("button", { name: "More options" }).first().click();
    await page.getByTestId("office-comment-propose-btn").filter({ visible: true }).click();
    const form = card.getByTestId("office-comment-propose-form");
    await expect(form.locator("select").first()).toBeVisible();
    await expect(evidence(page)).toHaveCount(0);
    const [inner, outer] = [await form.getByRole("button", { name: "Propose for decision" }).boundingBox(), await card.boundingBox()];
    expect(inner!.x + inner!.width).toBeLessThanOrEqual(outer!.x + outer!.width);
    return { card, form };
  };
  await (await propose(ada)).form.getByRole("button", { name: "Cancel" }).click();
  const { card, form } = await propose(grace);
  await form.locator("select").first().selectOption(decision.id);
  await form.getByRole("button", { name: "Propose for decision" }).click();
  await expect(card.getByTestId("decision-stance-bar")).toBeVisible();

  await remove(ada, sheet);
});

test("a phone's comment menu holds the entry too", async ({ browser }) => {
  test.setTimeout(120_000);
  const [, ada] = accounts;
  await ada.setViewportSize({ width: 1440, height: 900 });
  const board = await make(ada, "board", "Comment menu on a phone");
  await visit(ada, `#/file/${board}`);
  await saved(ada, 60_000);
  await ada.getByRole("button", { name: "Add comment", exact: true }).click();
  await ada.mouse.click(600, 420);
  await ada.keyboard.type("Is this right?");
  await ada.getByRole("button", { name: "Comment", exact: true }).filter({ visible: true }).last().click();

  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, storageState: await ada.context().storageState() });
  const phone = await context.newPage();
  await visit(phone, `#/file/${board}`);
  await phone.getByRole("button", { name: "Tools", exact: true }).click({ timeout: 60_000 });
  await phone.getByRole("button", { name: "Comments", exact: true }).click();
  const card = phone.locator('[id^="PANEL-"]').filter({ hasText: "Is this right?", visible: true });
  await expect(card).toBeVisible({ timeout: 20_000 });
  await card.getByText("Is this right?", { exact: true }).click();
  await card.getByRole("button", { name: "More options" }).first().click();
  await evidence(phone).click();
  await expect(phone.getByTestId("use-as-evidence-quote")).toContainText("Is this right?");
  await context.close();
  await remove(ada, board);
});
