import assert from "node:assert/strict";
import { chromium, expect } from "@playwright/test";
import { checkCloudImport } from "./mail-import-browser.ts";

/** Use a member's signed-in Web Mail and the same private native worker as the API qualification. */
export async function personalMigrationPage(options: {
  origin: string; cookie: string; source: string; target: string; engine: string; imapPort: number; privatePassword: string; screenshots?: string;
  allowImport(value: boolean): Promise<unknown>;
}) {
  const browser = await chromium.launch({ channel: "chrome" });
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    const [name, ...value] = options.cookie.split("=");
    await page.context().addCookies([{ name, value: value.join("="), url: options.origin, httpOnly: true }]);
    await page.goto(options.origin + "/#/mail");
    const settings = page.getByRole("button", { name: "Mail settings" });
    const dialog = page.getByRole("dialog", { name: "Import old mail" });
    const open = async () => {
      await settings.focus();
      await page.keyboard.press("Enter");
      await page.getByRole("button", { name: "Import old mail" }).focus();
      await page.keyboard.press("Enter");
      await expect(dialog).toBeVisible();
    };
    await open();
    await expect(dialog.getByText("Ended", { exact: true })).toBeVisible();
    await expect(dialog.getByLabel("Old email address")).toHaveCount(0);
    await page.keyboard.press("Escape");
    await expect(settings).toBeFocused();
    await options.allowImport(true);
    await open();
    await expect(dialog.getByText(options.target, { exact: false }).first()).toBeVisible();
    await expect(dialog.getByLabel("Member whose mail is being imported")).toHaveCount(0);
    await expect(dialog.getByLabel("Target mailbox")).toHaveCount(0);
    const desktop = await dialog.boundingBox();
    assert.ok(desktop && desktop.width < 1440);
    if (options.screenshots) await page.screenshot({ path: options.screenshots + "/personal-import-" + options.engine + "-desktop.png" });
    await page.setViewportSize({ width: 390, height: 844 });
    await checkCloudImport(dialog, true, options.target);
    await dialog.getByLabel("Old email address").fill(options.source);
    await dialog.getByLabel("IMAP host").fill("127.0.0.1");
    await dialog.getByLabel("Connection security").selectOption("none");
    await dialog.getByLabel("IMAP port").fill(String(options.imapPort));
    await dialog.getByRole("button", { name: "Continue to private sign-in" }).click();
    const jobs = dialog.getByRole("region", { name: options.source + " → " + options.target });
    const draft = jobs.filter({ hasText: "Waiting for private sign-in" });
    await expect(draft).toHaveCount(1);
    const id = await draft.getAttribute("data-import-id");
    assert.ok(id);
    const job = dialog.locator('[data-import-id="' + id + '"]');
    const secret = job.getByLabel("Private password or token");
    await expect(secret).toHaveAttribute("type", "password");
    await secret.fill(options.privatePassword);
    await job.getByRole("button", { name: "Test both mailboxes" }).click();
    const start = job.getByRole("button", { name: "Start import" });
    await expect(start).toBeVisible();
    await expect(secret).toHaveCount(0);
    const phone = await dialog.boundingBox(), action = await start.boundingBox();
    assert.ok(phone && action && phone.x >= 0 && phone.x + phone.width <= 390 && action.x + action.width <= 390);
    await start.click();
    await expect(job).toContainText("Completed", { timeout: 35_000 });
    await expect(job.getByRole("table")).toBeVisible();
    await job.getByRole("heading").evaluate(element => element.scrollIntoView({ block: "start" }));
    await expect(dialog.getByRole("button", { name: "Dismiss" })).toBeInViewport();
    if (options.screenshots) await page.screenshot({ path: options.screenshots + "/personal-import-" + options.engine + "-phone.png" });
    await job.getByRole("button", { name: "End import" }).click();
    await job.getByRole("button", { name: "Erase working copy and end" }).click();
    await expect(job).toContainText("Ended", { timeout: 30_000 });
    await page.keyboard.press("Escape");
    await expect(settings).toBeFocused();
    console.log("Personal mail import (CSS px)", options.engine, { desktop: desktop.width, phone: phone.width, start: [action.width, action.height] });
  } finally { await browser.close(); }
}
