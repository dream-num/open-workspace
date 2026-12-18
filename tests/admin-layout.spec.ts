import { expect, test, type Locator } from "@playwright/test";
import { call, closeAccounts, prepareAccounts, visit, workIn } from "./support/accounts";
import { resetPreferences, setLanguage } from "./support/localization";
import { startEmpty } from "./support/workspace";

// The shell can fit the window even when the page or a dialog scrolls sideways inside it.
async function expectToFit(panel: Locator) {
  await expect.poll(() => panel.evaluate((node) => node.scrollWidth - node.clientWidth)).toBeLessThanOrEqual(1);
}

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
