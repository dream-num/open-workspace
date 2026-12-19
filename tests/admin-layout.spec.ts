import { expect, test, type Locator } from "@playwright/test";
import { call, closeAccounts, prepareAccounts, visit, workIn } from "./support/accounts";
import { resetPreferences, setLanguage } from "./support/localization";
import { startEmpty } from "./support/workspace";

// The shell can fit the window even when the page or a dialog scrolls sideways inside it.
async function expectToFit(panel: Locator) {
  await expect.poll(() => panel.evaluate((node) => node.scrollWidth - node.clientWidth)).toBeLessThanOrEqual(1);
}

test("filtering settings and searching the console preserve a draft until Escape cancels it", async ({ page, request }) => {
  await startEmpty({ request });
  await page.goto("/#/admin/files");
  const filter = page.getByRole("searchbox", { name: "Filter settings on this page" });
  const upload = page.getByRole("region", { name: "Largest upload", exact: true });
  const change = upload.getByRole("button", { name: "Change", exact: true });
  const field = upload.getByRole("spinbutton", { name: "Largest upload" });
  const count = page.locator('.ad-setting-filter [aria-live="polite"]');
  await filter.fill("files.maxUploadMegabytes");
  await expect(count).toHaveText("1 setting");
  await expect(page.locator(".ad-setting:visible")).toHaveCount(1);
  await change.click();
  await expect(field).toBeFocused();
  await field.fill("25");
  await filter.fill("no-such-setting");
  await expect(count).toHaveText("0 settings");
  await expect(upload).toBeHidden();
  await page.getByRole("button", { name: "Clear filter" }).click();
  await expect(filter).toBeFocused();
  await expect(field).toHaveValue("25");
  const search = page.getByRole("searchbox", { name: "Search pages and settings" });
  await search.fill("Largest upload");
  await expect(upload).toContainText("Drive");
  await search.clear();
  await expect(field).toHaveValue("25");
  await field.press("Escape");
  await expect(change).toBeFocused();
  await change.click();
  await expect(field).toHaveValue("1024");
});

test("service switches and record actions fit a compact Admin pane", async ({ page, request }) => {
  await startEmpty({ request });
  await page.setViewportSize({ width: 320, height: 640 });
  await page.goto("/#/admin/p/console.apps");
  const filter = page.getByRole("searchbox", { name: "Filter services by name" });
  await filter.fill("Calendar");
  const service = page.getByRole("row").filter({ has: page.getByRole("cell", { name: "Calendar", exact: true }) });
  await expect(service.getByRole("switch")).toBeEnabled();
  await expect(service.getByText("On for everyone")).toBeVisible();
  await expectToFit(service);
  await filter.fill("missing-service");
  await expect(page.getByText("No services match.")).toBeVisible();
  await filter.clear();
  await expect(service).toBeVisible();

  for (const [id, heading] of [
    ["region.operations", "Operations"],
    ["console.storage", "Storage"],
    ["localization.packs", "Language packs"],
    ["notifications.settings/attention", "Notifications and attention"],
  ]) {
    await test.step(id, async () => {
      await page.goto(`/#/admin/p/${id}`);
      await expect(page.getByRole("heading", { level: 1, name: heading, exact: true })).toBeVisible();
      const tables = page.locator("main .ad-records:visible");
      await expect(tables.first()).toBeVisible();
      for (const table of await tables.all()) {
        await expectToFit(table);
        await expectToFit(table.locator(".."));
      }
    });
  }
});

test("Admin forms and tables fit beside the open navigation", async ({ page, request }) => {
  await startEmpty({ request });
  const main = page.getByRole("main");
  for (const [id, table] of [
    ["region.settings", "Regions of this deployment"],
    ["rtc.settings", "Checks"],
    ["console.cluster", "This cluster"],
  ]) {
    await test.step(id, async () => {
      await page.goto(`/#/admin/p/${id}`);
      const records = main.getByRole("table", { name: table, exact: true });
      await expect(records).toBeVisible();
      for (const width of [861, 768, 620]) {
        await page.setViewportSize({ width, height: 768 });
        await expectToFit(main);
        await expectToFit(records.locator(".."));
      }
    });
  }
});

test("Chinese SCIM endpoint names wrap inside their card beside the navigation", async ({ page, request }) => {
  await startEmpty({ request });
  await setLanguage(request, "zh-CN");
  try {
    await page.setViewportSize({ width: 620, height: 768 });
    await page.goto("/#/admin/p/identity.scim");
    const guide = page.getByText(/支持端点.*ServiceProviderConfig/);
    await expect(guide).toBeVisible();
    await expectToFit(guide);
  } finally {
    await resetPreferences({ request });
  }
});

test("the feature suite notice and custom role privileges fit a small phone", async ({ page, request }) => {
  await startEmpty({ request });
  await page.setViewportSize({ width: 320, height: 640 });
  await page.goto("/#/admin/p/workspace.featureSuites");
  const notice = page.getByTestId("feature-suites-no-model-banner");
  await expect(notice.getByRole("link")).toBeInViewport({ ratio: 1 });
  await expectToFit(notice);

  await page.goto("/#/admin/p/console.roles");
  await page.getByRole("button", { name: "Create custom role" }).click();
  const dialog = page.getByRole("dialog", { name: "Create custom role" });
  await expect(dialog.getByRole("checkbox").first()).toBeVisible();
  await expectToFit(dialog);
  await expectToFit(dialog.locator(".og-dept-checklist"));
});

test("populated Admin pages and a rule with multiple deciders fit narrow screens", async ({ browser }) => {
  const pages = await prepareAccounts(browser);
  const [admin] = pages;
  try {
    const org = await call<{ id: string }>(admin, "organization.organization.create", { name: `Admin layout ${Date.now()}` });
    await workIn(admin, org.id);
    await call(admin, "admin.featureSuites.set", { suiteId: "projects.governance", enabled: true });
    const main = admin.getByRole("main");

    const connector = await call<{ id: string }>(admin, "automation.admin.connector.create", {
      kind: "http", name: "Team library", address: "https://example.com", signIn: { kind: "none" }, audience: { everyone: true },
    });
    await admin.setViewportSize({ width: 320, height: 640 });
    await visit(admin, "#/admin/p/automation.connectors");
    const catalog = main.getByRole("table").filter({ has: admin.getByRole("link", { name: "Team library" }) });
    await expectToFit(catalog);
    await expectToFit(catalog.locator(".."));
    await visit(admin, "#/admin/p/automation.connections");
    await expect(admin.getByTestId(`health-card-${connector.id}`)).toBeVisible();
    await expectToFit(admin.getByTestId("connection-health-panel"));
    await expectToFit(main);

    await admin.setViewportSize({ width: 961, height: 768 });
    await call(admin, "admin.feedback.submit", { category: "usability", summary: "Toolbar spacing", description: "Check the spacing between actions.", pagePath: "#/projects" });
    await visit(admin, "#/admin/p/console.feedback");
    await main.getByRole("button", { name: /Toolbar spacing/ }).click();
    await expect(main.getByRole("heading", { name: "Toolbar spacing" })).toBeVisible();
    await expectToFit(main);

    await visit(admin, "#/admin/p/drive.labels");
    await admin.getByLabel("Label name").fill("Confidential");
    await expectToFit(main);
    await admin.setViewportSize({ width: 768, height: 900 });
    await expect(main.getByRole("button", { name: "Remove", exact: true })).toBeInViewport({ ratio: 1 });
    await main.getByRole("button", { name: "Create label" }).click();
    await expect(main.getByRole("table", { name: "Classification labels" })).toContainText("Confidential");
    await admin.setViewportSize({ width: 620, height: 768 });
    await expectToFit(main);
    await expectToFit(main.locator(".ad-scroll").filter({ hasText: "Confidential" }));

    await visit(admin, "#/admin/p/projects.apps");
    await admin.getByTestId("seed-starter-types-btn").click();
    await expect(admin.getByTestId("decision-types-table")).toBeVisible();
    await expectToFit(main);
    await expectToFit(main.locator(".ad-scroll").filter({ has: admin.getByTestId("decision-types-table") }));

    await admin.setViewportSize({ width: 390, height: 844 });
    await visit(admin, "#/admin/p/authorization.decisionRights");
    await admin.getByTestId("dr-add-rule-btn").click();
    const dialog = admin.getByTestId("dr-rule-dialog");
    await dialog.getByRole("button", { name: "Add decider" }).click();
    await expect(dialog.getByTestId("dr-decider-id-1")).toBeVisible();
    const person = dialog.getByTestId("dr-decider-id-0");
    await expect.poll(() => person.evaluate((node) => node.clientWidth)).toBeGreaterThan(180);
    await admin.setViewportSize({ width: 320, height: 640 });
    await expectToFit(dialog);
  } finally {
    await closeAccounts(pages);
  }
});
