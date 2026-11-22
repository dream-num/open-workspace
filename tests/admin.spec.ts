import { expect, test, type Page } from "@playwright/test";
import { SERVER, startEmpty } from "./support/workspace";

/*
 * Admin (modules/admin): the settings of every module, drawn from their definitions; the organization's changed
 * against the version they were read at; the deployment's shown as its environment set them. The person of a
 * workspace of one's own administers it.
 */
test.beforeEach(startEmpty);

const setting = (page: Page, name: string) => page.locator(".ad-setting").filter({ has: page.getByRole("heading", { name, exact: true }) });
const change = (key: string, value: unknown, expectedVersion: number) =>
  fetch(`${SERVER}/workspace-api/capabilities/admin.setting.change`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ key, value, expectedVersion }) });

test("an administrator finds every module's settings and changes the organization's, and a stale save is refused", async ({ page }) => {
  await page.goto("/");
  await page.getByLabel("Apps").click();
  await page.locator(".apps-card").getByRole("link", { name: "Admin", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Welcome to the Admin console" })).toBeVisible();
  // The files module declared its setting; Admin lists it under Drive without having been told.
  await page.getByRole("navigation", { name: "Admin" }).getByRole("link", { name: "Drive", exact: true }).click();
  const uploads = setting(page, "Largest upload");
  await expect(uploads.locator(".ad-value")).toHaveText("1024");
  await expect(uploads.locator(".ad-source")).toContainText("Default");
  await expect(uploads.locator(".ad-source")).toContainText("A limit: here it can only be made stricter");

  await uploads.getByRole("button", { name: "Change" }).click();
  await uploads.getByLabel("Largest upload").fill("10");
  await uploads.getByRole("button", { name: "Save" }).click();
  await expect(uploads.locator(".ad-value")).toHaveText("10");
  await expect(uploads.locator(".ad-source")).toContainText("Set for this organization");

  // Someone else saves after this page read the setting: this page's save is refused, and says so.
  await uploads.getByRole("button", { name: "Change" }).click();
  expect((await change("files.maxUploadMegabytes", 20, 1)).status).toBe(200);
  await uploads.getByLabel("Largest upload").fill("5");
  await uploads.getByRole("button", { name: "Save" }).click();
  await expect(uploads.getByRole("alert")).toContainText("Someone changed this setting after you opened it");
  await uploads.getByRole("button", { name: "Reload" }).click();
  await expect(setting(page, "Largest upload").locator(".ad-value")).toHaveText("20");
  // Back to what the deployment gives, for the cases that follow.
  await setting(page, "Largest upload").getByRole("button", { name: "Use the inherited value" }).click();
  await expect(setting(page, "Largest upload").locator(".ad-value")).toHaveText("1024");
});

test("the server's own settings are shown as its environment set them, and are not changed in Admin", async ({ page }) => {
  await page.goto("/#/admin/workspace");
  await expect(page.getByRole("heading", { name: "Server", exact: true })).toBeVisible();
  // The suite runs once on SQLite and, in CI, once more on PostgreSQL: the row shows whichever the server was given.
  const postgres = process.env.WORKSPACE_DATABASE === "postgres";
  const database = setting(page, "Database");
  await expect(database.locator(".ad-value")).toHaveText(postgres ? "postgres" : "sqlite");
  await expect(database.locator(".ad-source")).toContainText("WORKSPACE_DATABASE");
  await expect(database.getByRole("button", { name: "Change" })).toHaveCount(0);
  // A secret is said to be set or not, never shown.
  const address = setting(page, "PostgreSQL address").locator(".ad-value");
  await expect(address).toHaveText(postgres && process.env.WORKSPACE_DATABASE_URL ? "Set" : "Not set");
  if (process.env.WORKSPACE_DATABASE_URL) await expect(page.locator("body")).not.toContainText(process.env.WORKSPACE_DATABASE_URL);
  // Search finds a setting by its name or what it does, in every module.
  await page.getByLabel("Search settings").fill("upload");
  await expect(page.getByRole("heading", { name: "Search results" })).toBeVisible();
  await expect(setting(page, "Largest upload")).toBeVisible();
});

test("the console is laid out as Google's, with what is not built yet greyed and the services listed with their status", async ({ page }) => {
  await page.goto("/#/admin");
  const nav = page.getByRole("navigation", { name: "Admin" });
  for (const section of ["Directory", "Devices", "Apps", "Security", "Reporting", "Billing", "Account"]) {
    await expect(nav.getByRole("heading", { name: section, exact: true })).toBeVisible();
  }
  // Usage reports are not built: the place is kept, greyed, and says so.
  await expect(nav.getByRole("link", { name: "Reports", exact: true })).toHaveClass(/planned/);
  await nav.getByRole("link", { name: "Reports", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Reports", exact: true })).toBeVisible();
  await expect(page.getByText("No work package brings it yet.")).toBeVisible();
  // Users are the organization module's page, which took the place's id: a workspace of one's own has its one person.
  await expect(nav.getByRole("link", { name: "Users", exact: true })).not.toHaveClass(/planned/);
  await nav.getByRole("link", { name: "Users", exact: true }).click();
  await expect(page.getByRole("table", { name: "Users" }).getByRole("row", { name: /Local user/ })).toContainText("Owner");
  // Apps › Overview lists what this server has: what runs, and what is coming.
  await nav.getByRole("link", { name: "Overview", exact: true }).click();
  const row = (name: string) => page.getByRole("row").filter({ has: page.getByRole("cell", { name, exact: true }) });
  await expect(row("Drive")).toContainText("On");
  await expect(row("Calendar")).toContainText("Coming");
  await expect(row("AI models test fixture")).toContainText("On");
  // A module's settings are a page under Apps, the server's under Account.
  await expect(nav.locator(".ad-nav-section").filter({ hasText: "Account" }).getByRole("link", { name: "Server", exact: true })).toBeVisible();
});
