import { chromium, expect } from "@playwright/test";

/** Exercise the optional desktop administration entry against the same mailbox and worker as the native delivery check. */
export async function assignOrganizationSender(origin: string, cookie: string, account: string, address: string, bound: boolean, screenshot?: string) {
  const browser = await chromium.launch({ channel: "chrome" });
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    const [name, value] = cookie.split("=");
    await page.context().addCookies([{ name, value, url: origin, httpOnly: true }]);
    await page.goto(origin + "/#/admin/p/mail.settings");
    const section = page.getByRole("region", { name: "Organization sending addresses" });
    await expect(section).toBeVisible();
    if (bound) {
      await section.getByRole("combobox").selectOption(account);
      await section.getByLabel("Dedicated sending address").fill(address);
      await section.getByRole("button", { name: "Give mailbox" }).click();
      await expect(section.getByText("Operations · " + address)).toBeVisible();
      if (screenshot) await section.screenshot({ path: screenshot });
    } else {
      await section.getByRole("button", { name: "Take away" }).click();
      await expect(section.getByText("Operations · " + address)).toHaveCount(0);
    }
  } finally { await browser.close(); }
}
