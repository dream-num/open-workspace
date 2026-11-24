import { expect, test } from "@playwright/test";
import { api, closeAccounts, prepareAccounts, visit } from "./support/accounts";

/*
 * Mail in Admin (E1; MAIL-010, MAT-01): with no mail server connected, the deployment's administrator finds Mail under
 * Apps, not configured, with the three ways on and its settings under them; a member of the organization reaches none
 * of it, in the page or through its capabilities. The local test with Alice and Bob runs against the JMAP stand-in in
 * apps/api/src/mail.test.ts and apps/server/mail.test.ts, since the servers here have no mail server.
 */

test("MAT-01: an administrator sees Mail not configured in Admin, and a member cannot reach it", async ({ browser }) => {
  const accounts = await prepareAccounts(browser, "Grace Hopper");
  try {
    const [hedy, grace] = accounts;
    await visit(hedy, "#/admin");
    await hedy.getByRole("navigation", { name: "Admin" }).getByRole("link", { name: "Mail", exact: true }).click();
    await expect(hedy).toHaveURL(/#\/admin\/p\/mail\.settings$/);
    await expect(hedy.getByRole("heading", { name: "Mail", level: 1 })).toBeVisible();
    const status = hedy.getByRole("region", { name: "Status" });
    await expect(status).toContainText("Not configured");
    // The three ways on: the local test's command, an instance of the organization's own, and the guide that comes later.
    const local = hedy.getByRole("region", { name: "Start a local test" });
    await expect(local.getByText("open-workspace add mail --test", { exact: true })).toBeVisible();
    await expect(hedy.getByRole("region", { name: "Connect an existing Stalwart" })).toBeVisible();
    const guide = hedy.getByRole("button", { name: "Open the deployment guide" });
    await expect(guide).toBeDisabled();
    await expect(hedy.getByText("The deployment guide and the checks of mail on the internet come with a later step (E5).")).toBeVisible();
    // Nothing to test yet; Mail's settings are drawn under the page, the secret among them without its value.
    await expect(hedy.getByRole("button", { name: "Test the connection" })).toHaveCount(0);
    await expect(hedy.getByRole("heading", { name: "Mail server address" })).toBeVisible();
    await expect(hedy.getByRole("heading", { name: "Mail server administrator's secret" })).toBeVisible();
    // On a phone's width the page stays inside it.
    await hedy.setViewportSize({ width: 390, height: 844 });
    await expect(status).toBeInViewport();
    expect(await hedy.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await hedy.setViewportSize({ width: 1440, height: 900 });

    // A member reaches neither the page nor Mail's administration, and sees only whether Mail works.
    await visit(grace, "#/admin/p/mail.settings");
    await expect(grace.getByRole("alert")).toContainText("You do not have permission to open this Admin page.");
    await expect(grace.getByRole("heading", { name: "Mail", level: 1 })).toHaveCount(0);
    for (const id of ["mail.admin.overview.get", "mail.admin.connection.test"]) {
      const refused = await grace.request.post(api(`capabilities/${id}`), { data: {} });
      expect(refused.status(), id).toBe(403);
    }
    const status2 = await grace.request.post(api("capabilities/mail.status.get"), { data: {} });
    expect(status2.ok()).toBe(true);
    expect(await status2.json()).toMatchObject({ mode: "off", configured: false });
  } finally {
    await closeAccounts(accounts);
  }
});
