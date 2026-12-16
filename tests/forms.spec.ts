import { expect, test } from "@playwright/test";
import { openProduct, startEmpty } from "./support/workspace";
import { resetOrganizationLanguage, resetPreferences, setLanguage } from "./support/localization";

/*
 * End-to-end tests for Forms bound 1:1 to smart tables (BP56):
 *   1. Template gallery, blank form creation, builder with multi-page conditional branching, publishing,
 *      respondent submission, Responses Summary/Individual, and Link to spreadsheet.
 *   2. Knowledge quiz template, delayed grade release, manual grading + Bases record lock badge,
 *      and full Simplified Chinese (zh-CN) localization with zero missing keys.
 */

test.beforeEach(startEmpty);
test.beforeEach(resetOrganizationLanguage);
test.beforeEach(resetPreferences);
test.afterEach(resetPreferences);

test("builds a branching form, publishes, submits a response, views summary & links a spreadsheet", async ({ page }) => {
  await openProduct(page, "Forms");
  await expect(page.getByRole("heading", { name: "Start a new form" })).toBeVisible();
  await expect(page.getByRole("button", { name: /Knowledge assessment quiz/ })).toBeVisible();

  // Create a blank form
  await page.getByRole("button", { name: /Blank form/ }).click();
  await expect(page.getByRole("tab", { name: "Questions" })).toBeVisible();
  await expect(page.getByRole("link", { name: "Smart table" })).toBeVisible();

  // Configure title, question 1 (multiple choice), section 2, and branching
  await page.getByLabel("Form title").fill("Team Retreat Registration");
  await page.getByLabel("Question title").first().fill("Attendance mode");
  await page.getByLabel("Question type").first().selectOption("multiple_choice");

  // Add second section and question in section 2
  await page.getByRole("button", { name: "Add section" }).first().click();
  await expect(page.getByText("Section 2 of 2")).toBeVisible();
  await page.getByLabel("Section title").nth(1).fill("Dietary Notes");
  await page.locator('[data-section-id]').nth(1).getByRole("button", { name: "Add question" }).click();
  await page.locator('[data-section-id]').nth(1).getByLabel("Question title").fill("Dietary requirement");

  // Configure Option 2 to submit immediately (branching skip)
  const branchSelects = page.getByLabel("Go to section based on answer");
  await branchSelects.nth(1).selectOption("submit");

  // Save form (syncs fields 1:1 to bound smart table)
  await page.getByRole("button", { name: "Save" }).first().click();
  await expect(page.getByRole("status")).toContainText("Form saved and smart table fields synced.");

  // Publish form
  await page.getByRole("button", { name: "Publish" }).click();
  const dialog = page.getByRole("dialog", { name: "Publish & share" });
  await expect(dialog).toBeVisible();
  await dialog.getByRole("button", { name: "Publish form" }).click();
  await expect(dialog.getByRole("status")).toContainText("Form published.");
  await dialog.getByRole("button", { name: "Close" }).last().click();

  // Open respondent preview & submit through both sections (Option 1 -> Section 2 -> Submit)
  await page.getByRole("link", { name: "Preview" }).click();
  await expect(page.getByRole("heading", { name: "Team Retreat Registration" })).toBeVisible();
  await page.getByLabel("Option 1").check();
  await page.getByRole("button", { name: "Next" }).click();
  await expect(page.getByRole("heading", { name: "Dietary Notes" })).toBeVisible();
  await page.getByLabel("Dietary requirement").fill("Vegetarian");
  await page.getByRole("button", { name: "Submit" }).click();
  await expect(page.getByRole("status")).toContainText("recorded");

  // Return to form workspace and inspect Responses Summary, Individual, and Link to spreadsheet
  await page.getByRole("button", { name: "Back" }).click();
  await page.getByRole("link", { name: "Team Retreat Registration" }).click();
  await page.getByRole("tab", { name: /Responses/ }).click();
  await expect(page.getByRole("heading", { name: "1 response" })).toBeVisible();
  await expect(page.locator(".fm-bar-row").first()).toContainText("Option 1");
  await expect(page.locator(".fm-bar-row").first()).toContainText("100%");

  await page.getByRole("tab", { name: "Individual" }).click();
  await expect(page.getByText("Vegetarian")).toBeVisible();

  await page.getByRole("button", { name: "Link to spreadsheet" }).click();
  await expect(page.getByRole("status")).toContainText("Linked spreadsheet synced with 1 responses.");
  await expect(page.getByRole("link", { name: "Open spreadsheet" })).toBeVisible();
});

test("runs a quiz template with delayed review, manual grade release & record lock, and renders Chinese cleanly", async ({ page, request }) => {
  await page.goto("/#/forms");
  await page.getByRole("button", { name: /Knowledge assessment quiz/ }).click();
  await expect(page.getByRole("tab", { name: "Settings" })).toBeVisible();

  // Verify quiz setting and switch to release after manual review
  await page.getByRole("tab", { name: "Settings" }).click();
  await expect(page.getByLabel("Make this a quiz")).toBeChecked();
  await page.getByLabel("Release grades").selectOption("after_review");
  await page.getByRole("button", { name: "Save" }).click();
  await expect(page.getByRole("status")).toContainText("Settings saved.");

  // Publish and submit a quiz response
  await page.getByRole("button", { name: "Publish" }).click();
  const dialog = page.getByRole("dialog", { name: "Publish & share" });
  await dialog.getByRole("button", { name: "Publish form" }).click();
  await expect(dialog.getByRole("status")).toContainText("Form published.");
  await dialog.getByRole("button", { name: "Close" }).last().click();

  await page.getByRole("link", { name: "Preview" }).click();
  await page.locator('input[type="radio"]').first().check();
  await page.locator("textarea").first().fill("Zero-trust least privilege review.");
  await page.getByRole("button", { name: "Submit" }).click();
  await expect(page.getByText("Your quiz score will appear here after review.")).toBeVisible();

  // Open Responses -> Individual -> Save & release grade -> Record locked badge
  await page.getByRole("button", { name: "Back" }).click();
  await page.getByRole("link", { name: "Knowledge assessment quiz" }).click();
  await page.getByRole("tab", { name: /Responses/ }).click();
  await page.getByRole("tab", { name: "Individual" }).click();
  await page.getByRole("button", { name: "Save & release grade" }).click();
  await expect(page.getByRole("status")).toContainText("Grade saved, released, and smart table record locked.");
  await expect(page.getByText("Record locked", { exact: true })).toBeVisible();

  // Verify Drive '+ New -> Forms' creates a real form bound to a smart table (no 'Form not found.')
  await page.goto("/#/drive");
  await page.getByRole("button", { name: /^New$/i }).first().click();
  await page.getByRole("menuitem", { name: /^Forms$/i }).first().click();
  await expect(page.getByRole("tab", { name: "Questions" })).toBeVisible();
  await expect(page.getByRole("link", { name: "Smart table" })).toBeVisible();

  // Switch to Simplified Chinese (zh-CN) and verify zero missing keys
  await setLanguage(request, "zh-CN");
  await page.goto("/#/forms");
  await page.reload();
  await expect(page.locator("html")).toHaveAttribute("lang", "zh-CN");
  await expect(page.getByRole("heading", { name: "创建新表单" })).toBeVisible();
  await expect(page.getByRole("heading", { name: "最近使用的表单" })).toBeVisible();
  const missing = await page.evaluate(() =>
    (globalThis as unknown as { openWorkspaceMessages: { missing: (locale: string) => { id: string }[] } }).openWorkspaceMessages.missing("zh-CN"),
  );
  expect(missing).toEqual([]);
});

test("new forms keep the creator's Chinese content when the display language changes", async ({ page, request }) => {
  await setLanguage(request, "zh-CN");
  await page.goto("/#/forms");
  await page.getByRole("button", { name: /活动报名/ }).click();
  await expect(page.getByLabel("表单说明")).toHaveValue(/收集参会人信息/);
  await expect(page.getByLabel("分节标题").first()).toHaveValue("参会人信息");
  await expect(page.getByLabel("题目标题").first()).toHaveValue("姓名");
  await setLanguage(request, "en-US");
  await page.reload();
  await expect(page.getByLabel("Question title").first()).toHaveValue("姓名");
  await setLanguage(request, "zh-CN");
  await page.goto("/#/forms");
  await page.reload();
  await page.getByRole("button", { name: /空白表单/ }).click();
  await expect(page.getByLabel("分节标题").first()).toHaveValue("第 1 节");
  await expect(page.getByLabel("题目标题").first()).toHaveValue("未命名题目");
});

test("a prefill error without a server message uses the current language", async ({ page, request }) => {
  await page.route("**/forms/*/prefill", route => route.fulfill({ status: 500, json: {} }));
  await page.goto("/#/forms");
  await page.getByRole("button", { name: /Blank form/ }).click();
  await page.getByRole("button", { name: "Publish", exact: true }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByText("Prefilled link", { exact: true }).click();
  await dialog.getByRole("button", { name: "Generate prefilled link" }).click();
  await expect(dialog.getByRole("alert")).toHaveText("Could not create the prefilled link.");

  await setLanguage(request, "zh-CN");
  await page.reload();
  await page.getByRole("button", { name: "发布", exact: true }).click();
  await dialog.getByText("预填链接", { exact: true }).click();
  await dialog.getByRole("button", { name: "生成预填链接" }).click();
  await expect(dialog.getByRole("alert")).toHaveText("无法生成预填链接。");
});

for (const pack of ["google", "slack"]) {
  test(`${pack} keeps Publish readable on light and dark form accents`, async ({ page }) => {
    await page.goto(`/?pack=${pack}#/forms`);
    await page.getByRole("button", { name: /Blank form/ }).click();
    await page.getByRole("button", { name: "Customize theme" }).click();
    const publish = page.getByRole("button", { name: "Publish", exact: true });
    for (const theme of ["light", "dark"]) {
      await page.evaluate(theme => { document.documentElement.dataset.theme = theme; }, theme);
      for (const [accent, fill, label] of [
        ["#e37400", "rgb(227, 116, 0)", "rgb(0, 0, 0)"],
        ["#673ab7", "rgb(103, 58, 183)", "rgb(255, 255, 255)"],
      ]) {
        const swatch = page.getByRole("button", { name: accent, exact: true });
        await swatch.click();
        await expect(swatch).toHaveCSS("color", label);
        await expect(publish).toHaveCSS("background-color", fill);
        await expect(publish).toHaveCSS("color", label);
        await publish.hover();
        await expect(publish).toHaveCSS("background-color", fill);
        await expect(publish).toHaveCSS("color", label);
      }
    }
  });
}
