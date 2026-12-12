import { randomBytes } from "node:crypto";
import { expect, test, type Browser, type Page } from "@playwright/test";
import { openAdminPage } from "./support/admin";
import { api, call, closeAccounts, PAGE, prepareAccounts, visit } from "./support/accounts";

/*
 * The organization's password policy and its report, as an administrator sets and reads them in Admin › Security ›
 * Password management and as a member meets them at the next sign-in (BP18; ADP-020, ADP-021). The tests run one at a
 * time on one server, so the scenario puts the organization's policy back as it found it. The same scenario, with
 * reuse and expiry, through HTTP and MCP on both databases is apps/api/src/password-policy.test.ts.
 *
 * Every address and password is made by the test.
 */

const account = (page: Page, name: string) => page.getByRole("button", { name: new RegExp(`^Account: ${name}`) });
/** A password of exactly `length` characters that no rule refuses but its length. */
const madePassword = (length: number) => randomBytes(48).toString("base64url").slice(0, length);
const policyKeys = ["identity.passwordMinLength", "identity.passwordEnforceNextSignIn"];

/** A member with an account of the workspace's own and this password, invited by Hedy, in a browser of their own. */
async function member(browser: Browser, hedy: Page, name: string, password: string) {
  const email = `${name.split(" ")[0].toLowerCase()}.${Date.now()}@example.com`;
  const invited = await call<{ link: string }>(hedy, "organization.invitation.create", { email, role: "member", link: true });
  const token = /#\/join\/([\w-]+)/.exec(invited.link)![1];
  const context = await browser.newContext();
  const page = await context.newPage();
  const made = await page.request.post(api("account/create"), { data: { token, name, password }, headers: { origin: PAGE } });
  expect(made.ok(), await made.text()).toBe(true);
  return { email, password, page, close: () => context.close() };
}
/** Takes the organization's own values of the policy away, so that the workspace's defaults hold again. */
async function restore(hedy: Page) {
  const listed = await call<{ key: string; own?: { version: number } }[]>(hedy, "admin.setting.list", { scope: "organization" });
  for (const key of policyKeys) {
    const version = listed.find((entry) => entry.key === key)?.own?.version;
    if (version) await call(hedy, "admin.setting.change", { key, expectedVersion: version });
  }
}
/** Signs in on the sign-in page with the address and the password. */
async function withPassword(page: Page, email: string, password: string) {
  await page.request.post(api("sign-out"), { headers: { origin: PAGE } });
  await visit(page, "#/files");
  await page.getByLabel("Email").fill(email);
  await page.getByRole("button", { name: "Next" }).click();
  await page.getByRole("button", { name: "Enter your password" }).click();
  await page.getByLabel("Enter your password").fill(password);
  await page.getByRole("button", { name: "Next" }).click();
}

test("an administrator raises the least length, a member's short password must change at sign-in, and the report names who does not comply", async ({ browser }) => {
  test.setTimeout(120_000);
  const pages = await prepareAccounts(browser);
  const [hedy] = pages;
  await restore(hedy);
  // Fourteen characters: enough for the default 8, not for the 20 Hedy will ask.
  const omar = await member(browser, hedy, "Omar Short", madePassword(14));
  try {
    await visit(hedy, "#/admin");
    await openAdminPage(hedy, "Security", "Sign-in & accounts", "Password management");
    await expect(hedy.getByRole("heading", { name: "Password management", level: 1 })).toBeVisible();
    await expect(hedy.getByLabel("Minimum length", { exact: true })).toHaveValue("8");
    await expect(hedy.getByRole("checkbox", { name: /Enforce strong password/ })).toBeChecked();
    await expect(hedy.getByLabel("Expiration", { exact: true })).toHaveValue("0");
    const report = hedy.getByRole("table", { name: "Password report" });
    const omarsRow = report.getByRole("row").filter({ hasText: omar.email });
    await expect(omarsRow).toContainText("Meets the policy");

    // Hedy asks for 20 characters and enforces it at the next sign-in.
    await hedy.getByLabel("Minimum length", { exact: true }).fill("20");
    await hedy.getByRole("button", { name: "Save lengths" }).click();
    await expect(hedy.getByRole("status").filter({ hasText: "Saved." })).toBeVisible();
    await hedy.getByRole("checkbox", { name: /Enforce password policy at next sign-in/ }).check();
    await expect(hedy.getByRole("checkbox", { name: /Enforce password policy at next sign-in/ })).toBeChecked();
    await expect(omarsRow).toContainText("Too short");

    // Omar's next sign-in asks for a new password before anything else; a short one and his old one are refused.
    await withPassword(omar.page, omar.email, omar.password);
    await expect(omar.page.getByRole("heading", { name: "Change your password" })).toBeVisible();
    await expect(omar.page.getByText(/changed its password rules/)).toBeVisible();
    expect((await omar.page.request.get(api("files"))).status()).toBe(401);
    await omar.page.getByLabel("Current password", { exact: true }).fill(omar.password);
    await omar.page.getByLabel("New password", { exact: true }).fill(madePassword(16));
    await omar.page.getByRole("button", { name: "Change password" }).click();
    await expect(omar.page.getByRole("alert")).toContainText("too short for your organization");
    await omar.page.getByLabel("New password", { exact: true }).fill(madePassword(24));
    await omar.page.getByRole("button", { name: "Change password" }).click();
    await expect(account(omar.page, "Omar Short")).toBeVisible();
    expect((await omar.page.request.get(api("files"))).status()).toBe(200);

    // The report says he complies now.
    await hedy.reload();
    await expect(hedy.getByRole("table", { name: "Password report" }).getByRole("row").filter({ hasText: omar.email })).toContainText("Meets the policy");
  } finally {
    await restore(hedy).catch(() => undefined);
    await omar.close();
    await closeAccounts(pages);
  }
});
