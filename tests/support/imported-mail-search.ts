import { chromium, expect } from "@playwright/test";

/** Web Mail points to the same native Stalwart instance and the same member as the migration qualification. */
export async function importedMailSearch(options: {
  origin: string; cookie: string; mailbox: string; shared: string; sender: string;
  privateSubject: string; sharedSubject: string; revoke(): Promise<void>;
}) {
  const browser = await chromium.launch({ channel: "chrome" });
  try {
    const page = await browser.newPage();
    const [name, ...value] = options.cookie.split("=");
    await page.context().addCookies([{ name, value: value.join("="), url: options.origin, httpOnly: true }]);
    await page.goto(options.origin + "/#/mail");
    const results = page.getByRole("list", { name: "Messages" });
    async function search(wanted: string) {
      const box = page.getByRole("searchbox", { name: "Search mail" });
      await box.fill(`from:${options.sender} after:2021/03/07 before:2021/03/09 has:attachment`);
      await box.press("Enter");
      await expect(results.getByRole("link")).toHaveCount(1);
      await expect(results).toContainText(wanted);
    }
    await expect(page.getByRole("button", { name: "Mailbox: " + options.mailbox })).toBeVisible();
    await search(options.privateSubject);
    await page.getByRole("button", { name: "Mailbox: " + options.mailbox }).click();
    await page.getByRole("menuitemradio").filter({ hasText: options.shared }).click();
    await expect(page.getByRole("button", { name: "Mailbox: " + options.shared })).toBeVisible();
    await search(options.sharedSubject);
    await expect(results).not.toContainText(options.privateSubject);
    await options.revoke();
    await page.reload();
    await expect(page.getByRole("alert")).toContainText("You may not use the mailbox " + options.shared);
    await expect(results).toHaveCount(0);
    await page.goto(options.origin + "/#/mail/" + encodeURIComponent(options.mailbox) + "/inbox");
    const personal = page.getByRole("button", { name: "Mailbox: " + options.mailbox });
    await expect(personal).toBeVisible();
    await personal.click();
    await expect(page.getByRole("menu", { name: "Mailboxes" })).toBeVisible();
    await expect(page.getByRole("menuitemradio").filter({ hasText: options.shared })).toHaveCount(0);
  } finally { await browser.close(); }
}
