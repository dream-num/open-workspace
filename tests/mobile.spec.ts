import { expect, test } from "@playwright/test";
import { saved, startEmpty } from "./support/workspace";

/*
 * The workspace on a phone (platform/client-core/src/formFactor.ts). Each Office editor registers Univer's mobile
 * interface there, and the editor shell keeps one row above it; the PDF editor, which the SDK gives no mobile
 * interface yet, keeps the desktop frame.
 */
test.beforeEach(startEmpty);
test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });

const kinds = ["sheet", "doc", "smartdoc", "slide", "base", "board"];

for (const kind of kinds) {
  test(`opens a new ${kind} in its mobile interface`, async ({ page }) => {
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await page.goto(`/#/${kind}`);
    await page.locator(".ph-template").first().click();
    const shell = page.locator(".editor-shell.editor-mobile");
    await expect(shell).toBeVisible();
    await saved(page, 60_000);
    // The SDK draws on canvases; Slides on a phone starts with its list of slides, drawn the same way.
    await expect(shell.locator(".univer-host canvas").first()).toBeAttached();
    // The desktop chrome is not drawn: the SDK's mobile controls take its place.
    await expect(page.getByRole("menubar")).toBeHidden();
    await expect(page.getByRole("toolbar", { name: "Editing toolbar" })).toBeHidden();
    expect(errors).toEqual([]);
  });
}

test("a PDF keeps the desktop editor, and a person can ask for the desktop arrangement", async ({ page }) => {
  await page.goto("/#/pdf");
  await page.locator(".ph-template").first().click();
  await expect(page.locator(".editor-shell.editor-desktop")).toBeVisible();
  await saved(page, 60_000);
  await expect(page.getByRole("menubar")).toBeVisible();

  // As Google's phone pages do, the account menu offers the desktop version; it is kept, and offered back.
  await page.goto("/#/sheet");
  await expect(page.locator(".ph-template").first()).toBeVisible();
  await page.getByRole("button", { name: /^Account:/ }).click();
  await page.getByRole("button", { name: "Desktop version" }).click();
  await page.locator(".ph-template").first().click();
  await expect(page.locator(".editor-shell.editor-desktop")).toBeVisible();
  await saved(page, 60_000);
  await expect(page.getByRole("menubar")).toBeVisible();
  await page.reload();
  await expect(page.getByRole("menubar")).toBeVisible();
  await page.goto("/#/sheet");
  await expect(page.locator(".ph-template").first()).toBeVisible();
  await page.getByRole("button", { name: /^Account:/ }).click();
  // The desktop arrangement is wider than the phone, so the menu is tapped where it is drawn rather than aimed at.
  await page.getByRole("button", { name: "Mobile version" }).dispatchEvent("click");
  await expect.poll(() => page.evaluate(() => localStorage.getItem("open-workspace:form-factor"))).toBeNull();
});
