import { expect, test } from "@playwright/test";
import { SERVER, startEmpty } from "./support/workspace";
import { resetOrganizationLanguage, resetPreferences, setLanguage } from "./support/localization";

/*
 * BP82 RD.3 & RD.4 Chrome E2E — Account-Menu "Send feedback" with Editable Screenshot Canvas
 * & Zero Unintended Personal Data (RDY-BP-AT-02 / AC 19) + Localized Help Centre & First-Run Guides
 * (`en` and `zh-CN`, RDY-BP-004).
 */

test.beforeEach(startEmpty);
test.beforeEach(resetOrganizationLanguage);
test.beforeEach(resetPreferences);
test.afterEach(resetPreferences);

test("BP82: Send feedback redacts screenshot with zero personal data, persists feedback-labelled issue, and Help Centre + checklists work in EN & zh-CN", async ({ page, request }) => {
  test.setTimeout(120_000);
  await page.setViewportSize({ width: 1440, height: 900 });

  // -------------------------------------------------------------------------
  // 1. Navigate to Projects with query params in hash (must be sanitized!)
  // -------------------------------------------------------------------------
  await page.goto("/#/projects?token=secret-query-token&email=test@example.com");
  await expect(page.getByRole("heading", { name: "My projects" })).toBeVisible({ timeout: 30_000 });

  // Open Account Menu -> click "Send feedback"
  await page.locator(".popover.account > .popover-trigger").click();
  await expect(page.locator(".account-panel")).toBeVisible();
  await page.getByTestId("account-menu-send-feedback").click();

  const dialog = page.getByTestId("product-feedback-dialog");
  await expect(dialog).toBeVisible();

  // Fill summary & details
  await dialog.getByTestId("feedback-category").selectOption("usability");
  await dialog.getByTestId("feedback-summary").fill("Decision toolbar spacing feedback");
  await dialog.getByTestId("feedback-description").fill("Verified screenshot redaction and anonymous privacy summary.");

  // Draw a redaction box on the screenshot canvas
  const canvas = dialog.getByTestId("feedback-canvas");
  await expect(canvas).toBeVisible();
  const box = await canvas.boundingBox();
  expect(box).not.toBeNull();
  await page.mouse.move(box!.x + 80, box!.y + 60);
  await page.mouse.down();
  await page.mouse.move(box!.x + 260, box!.y + 150, { steps: 6 });
  await page.mouse.up();
  await expect(dialog.getByTestId("feedback-screenshot-edited-badge")).toBeVisible();

  // Confirm opt-in reporter checkbox is OFF by default and inspect "What will be sent"
  await expect(dialog.getByTestId("feedback-include-reporter")).not.toBeChecked();
  const privacyDetails = dialog.getByTestId("feedback-privacy-summary");
  await privacyDetails.locator("summary").click();
  await expect(dialog.getByTestId("feedback-privacy-personal-value")).toContainText("None — anonymous");
  await expect(privacyDetails).toContainText("#/projects");
  await expect(privacyDetails).not.toContainText("secret-query-token");
  await expect(privacyDetails).not.toContainText("test@example.com");

  // Submit feedback
  await dialog.getByTestId("feedback-submit").click();
  await expect(dialog.getByTestId("feedback-confirmation")).toBeVisible({ timeout: 15_000 });
  const createdId = (await dialog.getByTestId("feedback-created-id").textContent())?.trim() ?? "";
  expect(createdId).toMatch(/^fb_/);
  await expect(dialog.getByTestId("feedback-label-feedback")).toBeVisible();
  await expect(dialog.getByTestId("feedback-label-usability")).toBeVisible();

  // Verify persisted feedback issue via API: labels include "feedback", sanitized pagePath, edited PNG, reporterUserId === null
  const getRes = await request.post(`${SERVER}/workspace-api/capabilities/admin.feedback.get`, {
    data: { id: createdId },
  });
  expect(getRes.status()).toBe(200);
  const stored = (await getRes.json()) as {
    id: string;
    labels: string[];
    pagePath: string;
    hasScreenshot: boolean;
    screenshotMime?: string;
    screenshotEdited: boolean;
    screenshotDataUrl?: string;
    reporterIncluded: boolean;
    reporterUserId: string | null;
  };
  expect(stored.id).toBe(createdId);
  expect(stored.labels).toContain("feedback");
  expect(stored.labels).toContain("usability");
  expect(stored.pagePath).toBe("#/projects");
  expect(stored.hasScreenshot).toBe(true);
  expect(stored.screenshotMime).toBe("image/png");
  expect(stored.screenshotEdited).toBe(true);
  expect(stored.screenshotDataUrl?.startsWith("data:image/png;base64,")).toBe(true);
  expect(stored.reporterIncluded).toBe(false);
  expect(stored.reporterUserId).toBeNull();

  // Close dialog and verify Admin › Reporting › Product feedback displays the filed issue & screenshot
  await dialog.getByRole("button", { name: "Close", exact: true }).first().click();
  await page.goto("/#/admin/p/console.feedback");
  await expect(page.getByTestId("admin-product-feedback-page")).toBeVisible({ timeout: 20_000 });
  await page.getByTestId(`admin-feedback-item-${createdId}`).click();
  await expect(page.getByTestId("admin-feedback-screenshot")).toBeVisible();

  // -------------------------------------------------------------------------
  // 2. In-Product Help Centre & First-Run Guides in English
  // -------------------------------------------------------------------------
  await page.goto("/#/help");
  const helpPage = page.getByTestId("help-centre-page");
  await expect(helpPage).toBeVisible({ timeout: 20_000 });
  await expect(helpPage.getByRole("heading", { name: "How Open Workspace works" })).toBeVisible();

  // All 6 core Open Workspace concepts visible
  for (const id of ["projects", "secretary", "pendingChanges", "attention", "flows", "featureSuites"]) {
    await expect(helpPage.getByTestId(`help-concept-${id}`)).toBeVisible();
  }

  // Instant search filtering
  await helpPage.getByTestId("help-search-input").fill("OCEL");
  await expect(helpPage.getByTestId("help-concept-flows")).toBeVisible();
  await expect(helpPage.getByTestId("help-concept-projects")).toHaveCount(0);
  await helpPage.getByTestId("help-search-input").fill("");

  // Toggle Member First Sign-In checklist step & verify progress updates and persists across reload
  const memberGuide = helpPage.getByTestId("help-member-guide");
  await expect(memberGuide).toBeVisible();
  const projectStep = memberGuide.getByRole("listitem").filter({ has: page.getByTestId("help-member-step-decision") });
  await expect(projectStep).toContainText("Add a message to a project");
  await expect(projectStep.getByRole("link")).toHaveAttribute("href", "#/projects");
  await expect(helpPage.getByTestId("help-member-progress")).toContainText("0 of 5");
  await helpPage.getByTestId("help-member-step-decision").check();
  await expect(helpPage.getByTestId("help-member-progress")).toContainText("1 of 5");

  // Admin First Set-Up guide links directly to Feature suites and AI models (`#/admin/p/models.ai`)
  const adminGuide = helpPage.getByTestId("help-admin-guide");
  await expect(adminGuide).toBeVisible();
  await expect(helpPage.getByTestId("help-admin-link-suites")).toHaveAttribute("href", "#/admin/p/workspace.featureSuites");
  await expect(helpPage.getByTestId("help-admin-link-models")).toHaveAttribute("href", "#/admin/p/models.ai");
  await expect(helpPage.getByTestId("help-concept-attention").locator("a")).toHaveAttribute("href", "#/notifications/settings");

  // -------------------------------------------------------------------------
  // 3. Switch to Simplified Chinese (`zh-CN`) and verify 100% localized Help Centre & Send Feedback
  // -------------------------------------------------------------------------
  await setLanguage(request, "zh-CN");
  await page.reload();
  await expect(page.locator("html")).toHaveAttribute("lang", "zh-CN");
  await expect(helpPage.getByRole("heading", { name: "了解 Open Workspace" })).toBeVisible({ timeout: 20_000 });
  await expect(helpPage.getByTestId("help-concept-projects")).toContainText("项目");
  await expect(helpPage.getByTestId("help-concept-featureSuites")).toContainText("功能套件与生效政策");
  await expect(helpPage.getByTestId("help-member-guide")).toContainText("首次登录指南（成员）");
  await expect(helpPage.getByTestId("help-admin-guide")).toContainText("首次配置指南（管理员）");
  await expect(projectStep).toContainText("将消息添加到项目");
  // Persisted checklist state survived reload
  await expect(helpPage.getByTestId("help-member-step-decision")).toBeChecked();

  // Open Send feedback in zh-CN and verify localized modal strings & zero missing translations
  await helpPage.getByTestId("help-send-feedback-btn").click();
  await expect(page.getByTestId("product-feedback-dialog")).toContainText("发送反馈");
  await expect(page.getByTestId("product-feedback-dialog")).toContainText("将发送哪些内容");

  const missingZh = await page.evaluate(() =>
    (globalThis as unknown as { openWorkspaceMessages: { missing: (loc: string) => Array<{ id: string }> } })
      .openWorkspaceMessages.missing("zh-CN"),
  );
  const bp82Missing = missingZh.filter((entry) =>
    entry.id.startsWith("workspace.help.")
    || entry.id.startsWith("workspace.productFeedback.")
    || entry.id.startsWith("admin.feedback."),
  );
  expect(bp82Missing).toEqual([]);
});
