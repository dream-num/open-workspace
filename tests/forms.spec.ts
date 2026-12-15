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
  await expect(page.getByLabel("Question type").first()).toHaveValue("multiple_choice");
  await page.getByRole("button", { name: "Add option", exact: true }).click();

  // Add second section and question in section 2
  await page.getByRole("button", { name: "Add section" }).first().click();
  await expect(page.getByText("Section 2 of 2")).toBeVisible();
  await page.getByLabel("Section title").nth(1).fill("Dietary Notes");
  await page.locator('[data-section-id]').nth(1).getByRole("button", { name: "Add question" }).click();
  await page.locator('[data-section-id]').nth(1).getByLabel("Question title").fill("Dietary requirement");

  await page.getByLabel("Question type").nth(1).selectOption("short_answer");
  await page.getByLabel("Question title").first().click();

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
  const linkControls = await dialog.locator(".fm-copy-row > :is(input, button)").evaluateAll(items => items.map(item => {
    const { y, height } = item.getBoundingClientRect();
    return { y, height };
  }));
  expect(linkControls).toHaveLength(2);
  expect(linkControls[0]).toEqual(linkControls[1]);
  const respondentLink = await dialog.locator("#fm-respond-link").inputValue();
  expect(respondentLink).toMatch(/#\/forms\/[^/]+\/respond$/);
  await page.evaluate(() => {
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: () => Promise.reject() } });
  });
  await dialog.getByRole("button", { name: "Copy", exact: true }).click();
  await expect(dialog.getByRole("alert")).toContainText("blocked access to the clipboard");
  await expect(dialog.getByRole("button", { name: "Copied" })).toHaveCount(0);
  await page.evaluate(() => { Reflect.deleteProperty(navigator, "clipboard"); });
  await dialog.getByRole("button", { name: "Close" }).last().click();

  // Follow the same link a recipient gets, including both sections.
  await page.goto(respondentLink);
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
  const legend = page.locator(".fm-pie-legend-row").first();
  await legend.hover();
  await legend.click();
  await expect(legend).toHaveAttribute("aria-pressed", "true");
  await legend.press("Space");
  await expect(legend).toHaveAttribute("aria-pressed", "false");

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

  const answerKey = page.getByRole("button", { name: /Answer key/ }).first();
  await answerKey.click();
  await expect(answerKey).toHaveAttribute("aria-expanded", "true");
  await answerKey.click();
  await expect(page.getByText("Correct answers (comma-separated)")).toHaveCount(0);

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

for (const pack of ["slack", "google"]) {
  test(`keeps focus, validation and answer selection independent in ${pack} Forms`, async ({ page }) => {
    await page.goto(`/?pack=${pack}#/forms`);
    await page.getByRole("button", { name: /Blank form/ }).click();
    await page.getByLabel("Question title").fill("Team");
    await page.getByLabel("Question type").selectOption("short_answer");
    await page.getByRole("switch", { name: "Required" }).check();
    const add = page.locator(".fm-floating-rail").getByRole("button", { name: "Add question" });
    for (const type of ["multiple_choice", "checkboxes", "linear_scale", "checkbox_grid", "file_upload"]) {
      await add.click();
      const question = page.locator("[data-builder-question-id]").last();
      await question.getByLabel("Question title").fill(type);
      await question.getByLabel("Question type").selectOption(type);
      if (type === "multiple_choice" || type === "checkboxes") {
        await question.getByRole("button", { name: /Allow "Other"/ }).click();
      }
      if (type === "linear_scale") {
        await question.getByRole("switch", { name: "Required" }).check();
        await question.getByText("Scale minimum", { exact: true }).click();
        await expect(question.getByLabel("Scale minimum")).toBeFocused();
      }
    }
    await page.getByRole("link", { name: "Preview" }).click();
    const team = page.getByRole("textbox", { name: "Team" });
    await team.hover();
    await team.click();
    await expect(team).toBeFocused();
    await expect(team).not.toHaveCSS("box-shadow", "none");
    await team.blur();
    await expect(page.getByRole("alert")).toHaveText("This is a required question.");
    await page.getByRole("button", { name: "Submit", exact: true }).click();
    await expect(page.locator("[data-question-id]").first()).toBeFocused();
    await expect(page.getByRole("alert")).toHaveCount(2);
    await team.fill("Product");
    await expect(page.getByRole("alert")).toHaveCount(1);

    const choice = page.getByRole("radio", { name: "Option 1" });
    await choice.check();
    await expect(choice).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
    await expect(choice).toHaveCSS("border-width", "2px");
    expect(await choice.evaluate(el => getComputedStyle(el, "::after").width)).toBe("10px");
    const other = page.getByRole("textbox", { name: "Other" });
    await other.first().focus();
    await other.first().blur();
    await expect(choice).toBeChecked();
    await other.last().focus();
    await other.last().blur();
    await expect(page.getByRole("checkbox", { name: "Other" })).not.toBeChecked();
    await other.first().fill("Another option");
    await expect(choice).not.toBeChecked();
    await page.getByRole("button", { name: "Clear selection" }).click();
    await expect(other.first()).toHaveValue("");
    await page.getByRole("radio", { name: "2", exact: true }).check();
    await expect(page.getByRole("alert")).toHaveCount(0);
    await page.getByRole("radio", { name: "2", exact: true }).press("ArrowRight");
    await expect(page.getByRole("radio", { name: "3", exact: true })).toBeChecked();
    await page.getByRole("checkbox", { name: "Row 1, Column 1" }).check();
    const upload = page.getByRole("button", { name: "Upload file" });
    await upload.focus();
    await expect(upload).toBeFocused();
    const chooser = page.waitForEvent("filechooser");
    await upload.press("Enter");
    await (await chooser).setFiles([]);
    await other.last().fill("Custom choice");
    await page.getByRole("button", { name: "Clear form" }).click();
    await expect(other.last()).toHaveValue("");
    await expect(page.locator("[data-question-id] input:checked")).toHaveCount(0);
  });

  test(`keeps the Forms gallery, editor and question controls usable in ${pack}`, async ({ page }) => {
    await page.goto(`/?pack=${pack}#/forms`);
    const gallery = page.locator(".fm-gallery-band");
    await expect(gallery).toBeVisible();
    const galleryBox = await gallery.boundingBox();
    const recentBox = await page.locator(".fm-list-band").boundingBox();
    expect(recentBox!.y).toBeGreaterThanOrEqual(galleryBox!.y + galleryBox!.height);

    await page.getByRole("button", { name: /Blank form/ }).click();
    const title = page.getByLabel("Form title", { exact: true });
    await expect(title).toBeInViewport();
    const header = await page.locator(".fm-topbar").boundingBox();
    const stage = await page.locator(".fm-builder-stage").boundingBox();
    expect(stage!.y).toBeGreaterThanOrEqual(header!.y + header!.height);
    expect(Math.abs(stage!.x + stage!.width / 2 - header!.x - header!.width / 2)).toBeLessThan(1);

    const theme = page.getByRole("button", { name: "Customize theme" });
    await theme.click();
    await expect(theme).toHaveAttribute("aria-expanded", "true");
    await expect(page.getByLabel("Font style")).toBeInViewport();
    await theme.click();

    const card = await page.locator(".fm-card-header").boundingBox();
    expect(card!.width).toBe(770);
    expect(card!.height).toBe(138);
    expect(Math.abs(card!.x + card!.width / 2 - header!.x - header!.width / 2)).toBeLessThan(1);
    expect(card!.y - header!.y).toBe(118);
    const toolbar = page.locator(".fm-floating-rail");
    const rail = await toolbar.boundingBox();
    expect(rail!.x - card!.x - card!.width).toBe(8);
    expect(rail!.y - card!.y - card!.height).toBe(20);
    await expect(toolbar.getByRole("button")).toHaveCount(6);
    const picker = page.getByLabel("Question type");
    await expect(picker).toHaveCSS("width", "224px");
    await picker.selectOption("short_answer");
    const more = page.getByRole("button", { name: "More options" });
    const validation = page.getByRole("menuitem", { name: "Validation rules" });
    await more.click();
    await validation.click();
    await expect(page.getByText("Min length", { exact: true })).toBeVisible();
    await more.click();
    await validation.click();
    await expect(page.getByText("Min length", { exact: true })).toBeHidden();
    await page.getByLabel("Question type").selectOption("multiple_choice");
    await more.click();
    await expect(page.getByRole("menuitem", { name: "Shuffle option order" })).toBeVisible();
    await expect(validation).toHaveCount(0);
    await page.keyboard.press("Escape");
    await expect(page.getByRole("menu")).toBeHidden();

    await page.setViewportSize({ width: 390, height: 844 });
    await page.getByRole("button", { name: "Duplicate question" }).click();
    await expect(page.getByLabel("Question title").nth(1)).toBeFocused();
    const required = page.getByRole("switch", { name: "Required" }).first();
    const thumbPosition = () => required.evaluate(el => getComputedStyle(el, "::before").insetInlineStart);
    const off = await thumbPosition();
    await required.click();
    await expect(required).toBeChecked();
    await expect.poll(thumbPosition).not.toBe(off);
    await required.press("Space");
    await expect(required).not.toBeChecked();

    const main = page.locator(".fm-workspace-main");
    expect(await main.evaluate(el => el.scrollWidth - el.clientWidth)).toBe(0);
    await expect(page.getByRole("tab", { name: "Questions", exact: true })).toBeInViewport();
    await page.getByRole("button", { name: "Save", exact: true }).last().click();
    await expect(page.getByRole("status")).toContainText("Form saved");
    // Leaving before the debounce expires must not discard the last edit.
    await page.getByLabel("Question title").first().fill("Team name");
    await page.getByRole("tab", { name: "Responses" }).click();
    await expect(page.getByText("No responses yet.")).toBeInViewport();
    await expect(page.getByRole("button", { name: "Link to spreadsheet" })).toBeVisible();
    await page.getByRole("tab", { name: "Settings" }).click();
    await expect(page.getByRole("switch", { name: "Make this a quiz" })).toBeInViewport();
    await page.getByRole("tab", { name: "Questions", exact: true }).click();
    await expect(page.getByLabel("Question title").first()).toHaveValue("Team name");
  });

  test(`keeps Publish and Submit reachable in compact ${pack} Forms`, async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 700 });
    await page.goto(`/?pack=${pack}#/forms`);
    await page.getByRole("button", { name: /Expense & purchase order/ }).click();
    await page.evaluate(() => { document.documentElement.dataset.theme = "dark"; });
    const publish = page.getByRole("button", { name: "Publish", exact: true });
    await publish.click();
    const dialog = page.getByRole("dialog", { name: "Publish & share" });
    await expect(dialog.getByRole("combobox")).toBeFocused();
    await dialog.getByText("Prefilled link", { exact: true }).click();
    await expect(dialog.getByRole("button", { name: "Publish form" })).toBeInViewport();
    await page.keyboard.press("Escape");
    await expect(publish).toBeFocused();

    await page.getByLabel("Form title", { exact: true }).fill("Team expenses");
    await page.getByRole("link", { name: "Preview" }).click();
    await expect(page.getByRole("heading", { name: "Team expenses" })).toBeVisible();
    await page.getByRole("button", { name: "Add line item" }).click();
    const submit = page.getByRole("button", { name: "Submit", exact: true });
    await expect(submit).toBeVisible();
    await page.mouse.move(180, 320);
    await page.mouse.wheel(0, 1200);
    await expect(submit).toBeInViewport();
    expect(await page.locator(".fm-shell").evaluate(el => el.scrollWidth - el.clientWidth)).toBe(0);
  });
}

test("keeps the draft open when a save before navigation fails and retries on the next click", async ({ page }) => {
  await page.goto("/?pack=google#/forms");
  await page.getByRole("button", { name: /Blank form/ }).click();
  const question = page.getByLabel("Question title");
  await page.route("**/capabilities/forms.form.update", route => route.abort(), { times: 1 });
  await question.fill("Who will attend?");
  const settings = page.getByRole("tab", { name: "Settings" });
  await settings.click();
  await expect(page.getByRole("alert")).toBeVisible();
  await expect(question).toHaveValue("Who will attend?");
  await settings.click();
  await expect(settings).toHaveAttribute("aria-selected", "true");
  await page.getByRole("tab", { name: "Questions", exact: true }).click();
  await expect(question).toHaveValue("Who will attend?");
});

test("imports only selected questions and keeps the source independent", async ({ page }) => {
  await page.goto("/#/forms");
  await page.getByRole("button", { name: /Blank form/ }).click();
  await page.getByLabel("Form title", { exact: true }).fill("Source form");
  await page.getByLabel("Question title").fill("Original question");
  await page.getByRole("link", { name: "Forms", exact: true }).click();
  await page.getByRole("button", { name: /Blank form/ }).click();

  const rail = page.locator(".fm-floating-rail");
  await rail.getByRole("button", { name: "Import questions" }).click();
  const dialog = page.getByRole("dialog", { name: "Import questions" });
  const source = dialog.getByRole("combobox");
  await expect(source).toBeFocused();
  await expect(source.getByRole("option", { name: "Source form" })).toHaveCount(1);
  await source.selectOption({ label: "Source form" });
  const confirm = dialog.getByRole("button", { name: "Import", exact: true });
  await expect(confirm).toBeDisabled();
  await dialog.getByRole("checkbox", { name: "Original question" }).check();
  await confirm.click();
  const questions = page.getByLabel("Question title");
  await expect(questions).toHaveCount(2);
  await expect(questions.last()).toHaveValue("Original question");
  await questions.last().fill("Imported question");
  await expect(page.locator(".fm-q-footer")).toHaveCount(1);

  for (const kind of ["Image", "Video"]) {
    await rail.getByRole("button", { name: `Add ${kind.toLowerCase()}` }).click();
    if (kind === "Image") await page.getByRole("button", { name: "Image URL" }).click();
    const url = page.getByLabel(`${kind} URL`);
    await expect(url).toBeFocused();
    await url.fill("https://example.invalid/media");
    await page.getByRole("button", { name: "Delete block" }).click();
    await expect(url).toHaveCount(0);
  }
  await page.getByRole("link", { name: "Forms", exact: true }).click();
  await page.getByRole("link", { name: "Source form" }).click();
  await expect(questions).toHaveCount(1);
  await expect(questions).toHaveValue("Original question");
});

test("inserts a cropped Drive picture on a question and defaults to sending only the reply link", async ({ page }) => {
  await page.goto("/#/forms");
  await page.getByRole("button", { name: /Blank form/ }).click();
  await page.getByLabel("Question title").fill("Choose a portrait");
  const question = page.locator("[data-builder-question-id]").first();
  const add = question.getByRole("button", { name: "Add image" });
  await add.hover();
  await add.focus();
  await add.click();
  const picker = page.getByRole("dialog", { name: "Choose an image" });
  await picker.getByRole("tab", { name: "Upload" }).click();
  const picture = await page.request.get("/avatars/avatarly/21.webp");
  await picker.locator("input[type=file]").setInputFiles({ name: "portrait.webp", mimeType: "image/webp", buffer: await picture.body() });
  await picker.getByRole("button", { name: "Select", exact: true }).click();
  await page.getByRole("button", { name: "16:9", exact: true }).click();
  await page.getByTestId("image-frame").press("ArrowDown");
  await page.getByTestId("image-done").click();
  await expect(question.locator("img.fm-content-picture")).toBeVisible();
  const options = page.getByRole("button", { name: "Sharing options", exact: true });
  await options.hover();
  await options.focus();
  await options.blur();
  await expect(options).toHaveAttribute("aria-expanded", "false");
  await options.click();
  await page.getByRole("button", { name: "Copy reply link" }).click();
  await expect(page.getByRole("status").filter({ hasText: "Publish the form and accept responses" })).toBeVisible();
  await page.getByRole("button", { name: "Publish", exact: true }).click();
  await page.getByRole("button", { name: "Publish form" }).click();
  const responseLink = await page.locator("#fm-respond-link").inputValue();
  await page.locator(".fm-publish").getByRole("button", { name: "Close", exact: true }).last().click();
  const distribute = page.getByRole("button", { name: "Send questionnaire" });
  await distribute.click();
  await expect(page.locator(".sh-send").getByRole("radio")).toHaveCount(1);
  await expect(page.getByRole("radio", { name: "Respond only" })).toBeChecked();
  await page.locator(".sh-send").getByRole("button", { name: "Cancel" }).click();
  await options.click();
  await expect(page.getByRole("button", { name: "Copy reply link" })).toBeVisible();
  await page.getByRole("button", { name: "Send to chat" }).click();
  const send = page.locator(".sh-send");
  await expect(send.getByRole("radio", { name: "Respond only" })).toBeChecked();
  await send.getByRole("radio", { name: "Edit form and responses" }).check();
  await send.getByRole("button", { name: "Department chat" }).click();
  await expect(send.getByRole("radio", { name: "Respond only" })).toBeChecked();
  await expect(send.getByRole("button", { name: /Copy|Email/ })).toHaveCount(0);
  await expect(send.locator(".sh-filled")).toBeDisabled();
  await send.getByRole("button", { name: "Cancel" }).click();
  await page.getByRole("button", { name: "Share", exact: true }).click();
  await expect(page.getByRole("button", { name: "Copy table link" })).toBeVisible();
  await expect(page.locator(".sh-send")).toHaveCount(0);
  await page.getByRole("dialog").getByRole("button", { name: "Done" }).click();
  await page.getByLabel("Form title", { exact: true }).fill("Edited survey");
  await expect(distribute).toHaveCount(0);
  await options.click();
  await page.getByRole("button", { name: "Send to chat" }).click();
  await expect(send.getByRole("radio", { name: "Respond only" })).toHaveCount(0);
  await expect(send.getByRole("status")).toContainText("Publish the form and accept responses");
  await send.getByRole("button", { name: "Cancel" }).click();
  await page.getByRole("button", { name: "Publish", exact: true }).click();
  await page.getByRole("button", { name: "Publish form" }).click();
  await expect(page.locator("#fm-respond-link")).toHaveValue(responseLink);
  await page.goto(responseLink);
  const image = page.locator("[data-question-id] img.fm-content-picture");
  await expect.poll(() => image.evaluate((element: HTMLImageElement) => element.naturalWidth / element.naturalHeight)).toBeCloseTo(16 / 9, 1);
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
