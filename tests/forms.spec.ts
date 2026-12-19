import { expect, test, type Locator } from "@playwright/test";
import { downloadSnapshot, menu, openProduct, startEmpty, tool } from "./support/workspace";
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

// The first form also initializes its backing smart table on a cold server.
async function openStarter(card: Locator) {
  const created = card.page().waitForResponse(response => response.url().endsWith("/forms.form.create"));
  await card.click();
  expect((await created).ok()).toBe(true);
}

// Exercise both crop directions with the gallery's own pictures.
async function headerPicture(image: Locator, width: number, height: number) {
  const data = await image.evaluate(async (img: HTMLImageElement, size) => {
    await img.decode();
    const canvas = document.createElement("canvas");
    canvas.width = size.width;
    canvas.height = size.height;
    const scale = Math.max(canvas.width / img.naturalWidth, canvas.height / img.naturalHeight);
    const w = img.naturalWidth * scale, h = img.naturalHeight * scale;
    canvas.getContext("2d")!.drawImage(img, (canvas.width - w) / 2, (canvas.height - h) / 2, w, h);
    return canvas.toDataURL().split(",")[1];
  }, { width, height });
  return Buffer.from(data, "base64");
}

test("selects existing smart table fields without copying columns, then submits into the selected table", async ({ page, request }) => {
  test.setTimeout(90_000);
  const { id } = await tool(request, "office_document_create", { kind: "base", name: "Recruiting" });
  const reshape = (change: object) => tool(request, "office_base_reshape", { id, table: "Candidates", ...change });
  await reshape({ change: "add_table", name: "Candidates" });
  await reshape({ change: "add_field", name: "Position", type: "singleSelect", options: ["Engineering", "Design"] });
  await reshape({ change: "add_field", name: "Contact", type: "email" });
  await reshape({ change: "add_field", name: "Reviewed", type: "checkbox" });
  const before = await tool(request, "office_base_read", { id, table: "Candidates" });
  const dialog = page.getByRole("dialog");
  const button = (name: string) => page.getByRole("button", { name, exact: true });
  const capture = async (name: string) => test.info().attach(name, { contentType: "image/png", body: await page.screenshot({ animations: "disabled" }) });
  await page.goto("/#/forms");
  await expect(button("From a smart table")).toBeVisible();
  await capture("forms-home");
  await button("From a smart table").click();
  await expect(dialog.getByRole("option", { name: /Recruiting/ })).toBeVisible();
  await capture("choose-file");
  await dialog.getByRole("option", { name: /Recruiting/ }).dblclick();
  await dialog.getByLabel("Select all visible fields").check();
  await dialog.getByLabel("Data table").selectOption({ label: "Candidates" });
  await expect(dialog.getByLabel(/Reviewed/)).toBeDisabled();
  await expect(button("Create form")).toBeDisabled();
  await dialog.getByLabel("Form title").fill("Join our team");
  const search = dialog.getByRole("searchbox");
  const top = (await search.boundingBox())!.y;
  await search.fill("missing");
  await expect(dialog.getByText("No matching fields")).toBeVisible();
  expect((await search.boundingBox())!.y).toBe(top);
  await capture("no-matches");
  await search.fill("pos");
  await dialog.getByLabel("Select all visible fields").check();
  await dialog.getByLabel("Select all visible fields").uncheck();
  await expect(button("Create form")).toBeDisabled();
  await dialog.getByLabel("Select all visible fields").check();
  await capture("filtered-selection");
  await search.clear();
  await dialog.getByRole("checkbox", { name: /^Name / }).check();
  await expect(dialog.getByText("2 selected")).toBeVisible();
  await capture("select-fields");
  await button("Create form").click();
  await expect(page.getByLabel("Question title")).toHaveText(["Name", "Position"]);
  await page.getByLabel("Question title").first().fill("Your name");
  await expect(page.getByLabel("Question type").nth(1).locator("option")).toHaveText(["Multiple choice", "Dropdown"]);
  await page.getByLabel("Question type").nth(1).selectOption("dropdown");
  await page.getByLabel("Question type").nth(1).selectOption("multiple_choice");
  await button("Save").click();
  await expect(page.getByRole("status")).toContainText("Form saved");
  await capture("linked-questions");
  await button("Add smart table fields").click();
  await expect(dialog.getByRole("checkbox", { name: /Position Already added/ })).toBeDisabled();
  await dialog.getByLabel(/Contact/).check();
  await capture("add-fields");
  await button("Insert selected (1)").click();
  const contact = page.locator("[data-builder-question-id]").filter({ hasText: "Contact" });
  await expect(contact.getByLabel("Question type")).toHaveValue("email");
  await contact.getByRole("button", { name: "Delete question" }).click();
  await button("Save").click();
  await expect(page.getByRole("status")).toContainText("Form saved");
  await button("Import questions").click();
  await dialog.getByRole("button", { name: "Add smart table fields" }).click();
  await expect(dialog.getByLabel(/Contact/)).toBeEnabled();
  await page.keyboard.press("Escape");
  await button("Publish").click();
  await button("Publish form").click();
  await expect(dialog.getByRole("status")).toContainText("Form published.");
  await dialog.getByRole("button", { name: "Close" }).last().click();
  await page.getByRole("link", { name: "Preview" }).click();
  await page.getByLabel("Your name").fill("Taylor");
  await page.getByLabel("Design", { exact: true }).check();
  await capture("respond");
  await button("Submit").click();
  await expect(page.getByRole("status")).toContainText("recorded");
  await capture("submitted");
  const after = await tool(request, "office_base_read", { id, table: "Candidates" });
  expect(after.fields).toEqual(before.fields);
  expect(after.records.at(-1).values).toEqual({ Name: "Taylor", Position: "Design" });
  await page.goto(`/#/file/${id}`);
  await expect(button("Open form")).toBeVisible({ timeout: 30_000 });
  await page.getByText("Candidates", { exact: true }).first().click();
  // Grid cells are drawn on a canvas. Verify the editor's actual snapshot as well as the server record.
  expect(JSON.stringify(await downloadSnapshot(page))).toContain("Taylor");
  await capture("written-record");
});

test("reloading a changed table keeps the title, search and remaining choices", async ({ page, request }) => {
  const { id } = await tool(request, "office_document_create", { kind: "base", name: "Attendees" });
  await tool(request, "office_base_reshape", { id, change: "add_field", name: "Contact", type: "email" });
  await page.goto(`/#/forms?baseFileId=${id}`);
  const dialog = page.getByRole("dialog");
  await dialog.getByLabel("Form title").fill("Guest list");
  await dialog.getByRole("checkbox", { name: /^Name / }).check();
  await dialog.getByLabel(/Contact/).check();
  await dialog.getByRole("searchbox").fill("name");
  await tool(request, "office_base_reshape", { id, change: "delete_field", field: "Contact" });
  const create = dialog.getByRole("button", { name: "Create form", exact: true });
  await create.click();
  await expect(dialog.getByRole("alert")).toContainText("A linked field has changed");
  await dialog.getByRole("button", { name: "Reload fields" }).click();
  await expect(dialog.getByText("1 selected")).toBeVisible();
  await expect(dialog.getByLabel("Form title")).toHaveValue("Guest list");
  await expect(dialog.getByRole("searchbox")).toHaveValue("name");
  await expect(dialog.getByRole("checkbox", { name: /^Name / })).toBeChecked();
  await dialog.getByRole("searchbox").clear();
  await expect(dialog.getByLabel(/Contact/)).toHaveCount(0);
  await create.click();
  await expect(page.getByLabel("Question title")).toHaveText("Name");
  expect((await tool(request, "forms_form_list", {})).forms).toHaveLength(1);
});

test("starts on the active smart table, cancels without creating, and keeps Open form", async ({ page, request }) => {
  test.setTimeout(90_000);
  const { id } = await tool(request, "office_document_create", { kind: "base", name: "Event registration" });
  await tool(request, "office_base_reshape", { id, change: "add_table", name: "Guests" });
  await tool(request, "office_base_reshape", { id, table: "Guests", change: "add_field", name: "Email", type: "email" });
  await page.goto(`/#/file/${id}`);
  const button = (name: string) => page.getByRole("button", { name, exact: true });
  await expect(button("Create form")).toBeVisible({ timeout: 30_000 });
  await page.getByText("Guests", { exact: true }).first().click();
  await test.info().attach("smart-table", { contentType: "image/png", body: await page.screenshot({ animations: "disabled" }) });
  await button("Create form").click();
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByLabel(/Email/)).toBeEnabled();
  await test.info().attach("active-table", { contentType: "image/png", body: await page.screenshot({ animations: "disabled" }) });
  await button("Cancel").click();
  await expect(button("Create form")).toBeVisible({ timeout: 30_000 });
  expect((await tool(request, "forms_form_list", {})).forms).toHaveLength(0);
  await menu(page, "Tools", "Create form from table");
  await dialog.getByLabel("Data table").selectOption({ label: "Guests" });
  await dialog.getByLabel(/Email/).check();
  await button("Create form").click();
  await expect(page.getByLabel("Question title")).toHaveText("Email");
  const url = page.url();
  await page.getByRole("link", { name: "Smart table" }).click();
  await expect(button("Open form")).toBeVisible({ timeout: 30_000 });
  await menu(page, "Tools", "Create form from table");
  await expect(dialog.getByLabel("Data table")).toBeVisible();
  await dialog.getByLabel("Data table").selectOption({ index: 0 });
  await dialog.getByLabel("Form title").fill("Mailing list");
  await dialog.getByRole("checkbox", { name: /^Name / }).check();
  await button("Create form").click();
  await expect(page.getByLabel("Question title")).toHaveText("Name");
  await page.getByRole("link", { name: "Smart table" }).click();
  await expect(button("Open form")).toBeVisible({ timeout: 30_000 });
  await page.getByText("Guests", { exact: true }).first().click();
  await button("Open form").click();
  await expect(page).toHaveURL(url);
  await setLanguage(request, "zh-CN");
  await page.setViewportSize({ width: 390, height: 844 });
  await page.reload();
  await button("添加智能表格字段").click();
  await expect(dialog.getByLabel(/Email/)).toBeDisabled();
  await dialog.getByRole("checkbox", { name: /Name/ }).check();
  await test.info().attach("mobile-fields", { contentType: "image/png", body: await page.screenshot({ animations: "disabled" }) });
  await button("取消").click();
  await expect(page.getByLabel("题目标题")).toHaveCount(1);
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.getByRole("link", { name: "智能表格", exact: true }).click();
  await expect(button("打开表单")).toBeVisible({ timeout: 30_000 });
  await menu(page, "工具", "从智能表格创建表单");
  await expect(dialog.getByLabel("数据表", { exact: true })).toBeVisible();
  await test.info().attach("desktop-fields-zh", { contentType: "image/png", body: await page.screenshot({ animations: "disabled" }) });
  await button("取消").click();
  await expect(button("打开表单")).toBeVisible({ timeout: 30_000 });
  await page.goto("/#/forms");
  await button("从智能表格创建").click();
  await expect(dialog.getByRole("heading", { name: "选择智能表格" })).toBeVisible();
  await expect(dialog.getByRole("option", { name: /Event registration/ })).toBeVisible();
  await test.info().attach("choose-file-zh", { contentType: "image/png", body: await page.screenshot({ animations: "disabled" }) });
});

test("an existing form can retry loading, add different field types and re-add a removed field", async ({ page, request }) => {
  test.setTimeout(90_000);
  const form = await tool(request, "forms_form_create", { title: "Workshop survey" });
  const id = form.baseFileId;
  const types = ["number", "currency", "rating", "date", "phone", "multiSelect"];
  const names = ["Attendees", "Budget", "Score", "Visit date", "Phone number", "Topics"];
  for (const [index, type] of types.entries()) {
    await tool(request, "office_base_reshape", {
      id, change: "add_field", name: names[index], type,
      ...(type === "multiSelect" ? { options: ["Art", "Music"] } : {}),
    });
  }
  const before = await tool(request, "office_base_read", { id });
  const dialog = page.getByRole("dialog");
  const button = (name: string) => page.getByRole("button", { name, exact: true });
  for (const chinese of [false, true]) {
    if (chinese) await setLanguage(request, "zh-CN");
    await page.route("**/capabilities/forms.form.fields", (route) => route.fulfill({ status: 500, json: {} }), { times: 1 });
    await page.goto(`/#/forms/${form.id}`);
    if (chinese) await page.reload();
    await button(chinese ? "添加智能表格字段" : "Add smart table fields").click();
    await expect(dialog.getByRole("alert")).toContainText(chinese ? "无法加载字段" : "Couldn’t load the fields");
    await test.info().attach(chinese ? "retry-zh" : "retry-en", { contentType: "image/png", body: await page.screenshot({ animations: "disabled" }) });
    await button(chinese ? "重新加载字段" : "Reload fields").click();
    await expect(dialog.getByLabel(/Topics/)).toBeEnabled();
    if (!chinese) await button("Cancel").click();
  }
  for (const name of names) await dialog.locator("label").filter({ hasText: name }).getByRole("checkbox").check();
  await test.info().attach("field-types", { contentType: "image/png", body: await page.screenshot({ animations: "disabled" }) });
  await button("插入所选题目（6）").click();
  await button("保存").click();
  await expect(page.getByRole("status")).toContainText("表单已保存");
  await setLanguage(request, "en-US");
  await page.reload();
  const card = page.locator("[data-builder-question-id]");
  await expect(card).toHaveCount(7);
  for (const [index, type] of types.entries()) {
    await expect(card.nth(index + 1).getByLabel("Question type")).toHaveValue(type === "multiSelect" ? "checkboxes" : type);
  }
  await expect(card.last().locator(".fm-clean-option").first()).toHaveValue("Art");
  await expect(card.last().locator(".fm-clean-option").first()).not.toBeEditable();
  await card.last().getByRole("button", { name: "Delete question" }).click();
  await button("Save").click();
  await expect(page.getByRole("status")).toContainText("Form saved");
  await button("Add smart table fields").click();
  await dialog.getByLabel(/Topics/).check();
  await button("Insert selected (1)").click();
  await button("Save").click();
  await expect(page.getByRole("status")).toContainText("Form saved");
  const saved = await tool(request, "forms_form_get", { id: form.id });
  expect(saved.form.questions.at(-1).baseFieldId).toBe(before.fields.at(-1).id);
  expect((await tool(request, "office_base_read", { id })).fields).toEqual(before.fields);
});

test("filters illustrated templates and keeps the chosen artwork through editing and submission", async ({ page }) => {
  const capture = async (name: string) => test.info().attach(name, { contentType: "image/png", body: await page.screenshot({ animations: "disabled" }) });
  const button = (name: string) => page.getByRole("button", { name, exact: true });
  const covers = page.locator(".fm-template-preview img");
  const header = page.locator(".fm-builder-col .fm-header-art, .fm-canvas .fm-header-art");
  const loaded = async () => covers.evaluateAll((images) => images.every((image) => (image as HTMLImageElement).naturalWidth > 0));
  await page.goto("/#/forms");
  await expect(covers).toHaveCount(5);
  const featured = page.locator(".fm-featured .fm-template-card");
  await expect(featured).toHaveCount(6);
  expect(await featured.evaluateAll((cards) => new Set(cards.map((card) => card.getBoundingClientRect().top)).size)).toBe(1);
  const registration = page.getByRole("button", { name: /Event registration/ });
  await expect(registration.locator("canvas")).toBeVisible();
  expect(await covers.first().evaluate((image) => image.clientHeight / image.parentElement!.clientHeight)).toBeLessThan(0.4);
  await expect.poll(loaded).toBeTruthy();
  await capture("featured");
  await page.setViewportSize({ width: 1440, height: 1240 });
  await button("All templates (20)").click();
  await expect(covers).toHaveCount(20);
  await expect.poll(loaded).toBeTruthy();
  expect(await covers.evaluateAll((images) => new Set(images.map((image) => image.getAttribute("src"))).size)).toBe(20);
  await capture("all-templates");
  await page.setViewportSize({ width: 1440, height: 900 });
  await button("Events").click();
  await expect(covers).toHaveCount(4);
  const wedding = page.getByRole("button", { name: /Wedding RSVP/ });
  const original = await wedding.locator("img").getAttribute("src");
  const address = await wedding.locator("img").evaluate((img: HTMLImageElement) => img.src);
  await openStarter(wedding);
  await expect(header).toHaveAttribute("src", original!);
  await capture("wedding-editor");
  await button("Change header").click();
  const picker = page.getByRole("dialog", { name: "Form header" });
  const thumbnail = picker.locator(".fm-header-thumbnail");
  await expect(thumbnail.locator("canvas")).toBeVisible();
  await expect(thumbnail.locator("img")).toHaveAttribute("src", original!);
  await expect(picker.locator("button[aria-pressed=true]")).toHaveAccessibleName("Wedding RSVP");
  const more = picker.getByRole("button", { name: "More options" });
  const fromUrl = page.getByRole("menuitem", { name: "From URL" });
  const url = picker.getByLabel("Header image URL");
  await expect(picker.getByText("From URL")).toHaveCount(0);
  await expect(url).toHaveCount(0);
  await more.click();
  await expect(fromUrl).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(fromUrl).toBeHidden();
  await expect(picker).toBeVisible();
  await more.press("Enter");
  await fromUrl.press("Enter");
  await expect(url).toBeFocused();
  const save = () => page.waitForResponse((response) => response.url().endsWith("/forms.form.update") && response.ok());
  await url.fill("javascript:bad");
  await expect(picker.getByRole("alert")).toContainText("HTTP");
  await expect(button("Apply header")).toBeDisabled();
  await page.route("**/missing-banner.jpg", route => route.fulfill({ status: 404 }));
  await url.fill(await page.evaluate(() => location.origin + "/missing-banner.jpg"));
  await picker.getByRole("button", { name: "Preview" }).click();
  await expect(picker.getByRole("alert")).toContainText("upload the image");
  await expect(button("Apply header")).toBeDisabled();
  await url.fill(address);
  await picker.getByRole("button", { name: "Preview" }).click();
  await expect(picker.getByRole("img", { name: "Header preview" })).toHaveAttribute("src", /^data:image\//);
  await expect(header).toHaveAttribute("src", original!);
  await Promise.all([save(), button("Apply header").click()]);
  await page.reload();
  await expect(header).toHaveAttribute("src", /^data:image\//);
  await button("Customize theme").click();
  await capture("theme-header");
  await Promise.all([save(), button("Remove header").click()]);
  await expect(header).toHaveCount(0);
  await page.getByRole("complementary").getByRole("button", { name: "Add header" }).click();
  await expect(page.locator(".fm-art-picker button")).toHaveCount(20);
  await expect(thumbnail.locator("img")).toHaveCount(0);
  await button("Group trip").click();
  await picker.getByRole("img", { name: "Header preview" }).evaluate((img: HTMLImageElement) => img.decode());
  await expect(thumbnail.locator("img")).toHaveAttribute("src", (await button("Group trip").locator("img").getAttribute("src"))!);
  await capture("header-picker");
  await more.click();
  await fromUrl.click();
  await url.fill("bad");
  await expect(button("Apply header")).toBeDisabled();
  await picker.getByRole("button", { name: "Close image URL field" }).click();
  await expect(more).toBeFocused();
  await expect(url).toHaveCount(0);
  await expect(picker.getByRole("alert")).toHaveCount(0);
  await expect(picker.locator("button[aria-pressed=true]")).toHaveAccessibleName("Group trip");
  await Promise.all([save(), button("Apply header").click()]);
  await expect(header).not.toHaveAttribute("src", original!);
  const replacement = await header.getAttribute("src");
  await page.reload();
  await expect(header).toHaveAttribute("src", replacement!);
  await button("Publish").click();
  const dialog = page.getByRole("dialog", { name: "Publish & share" });
  await dialog.getByRole("button", { name: "Publish form" }).click();
  await expect(dialog.getByRole("status")).toContainText("Form published.");
  await dialog.getByRole("button", { name: "Close" }).last().click();
  await page.getByRole("link", { name: "Preview" }).click();
  await expect(header).toHaveAttribute("src", replacement!);
  await page.getByLabel("Your name").fill("Alex");
  await page.getByLabel("I can’t make it").check();
  await expect(page.getByLabel("How many people will attend", { exact: false })).toHaveCount(0);
  await button("Submit").click();
  await expect(page.getByRole("status")).toContainText("Thank you for sending your reply!");
  await expect(header).toHaveAttribute("src", replacement!);
});

test("Chinese templates fit a phone and open with matching questions and artwork", async ({ page, request }) => {
  await setLanguage(request, "zh-CN");
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/#/forms");
  const featured = page.locator(".fm-featured .fm-template-card");
  await expect(featured).toHaveCount(6);
  expect(await featured.evaluateAll((cards) => new Set(cards.map((card) => card.getBoundingClientRect().top)).size)).toBe(1);
  await expect(featured.nth(1).locator("canvas")).toBeVisible();
  await page.getByRole("button", { name: "预订", exact: true }).click();
  const cake = page.getByRole("button", { name: /蛋糕定制/ });
  await expect(cake).toBeVisible();
  await expect(page.locator(".fm-template-card")).toHaveCount(4);
  const src = await cake.locator("img").getAttribute("src");
  const overflow = () => page.evaluate(() => document.documentElement.scrollWidth > innerWidth);
  expect(await overflow()).toBe(false);
  await openStarter(cake);
  await expect(page.locator(".fm-header-art")).toHaveAttribute("src", src!);
  await expect(page.getByLabel("题目标题").first()).toHaveText("预计几人分享？");
  await page.getByRole("button", { name: "更换封面" }).click();
  const picker = page.getByRole("dialog", { name: "表单封面" });
  await picker.getByRole("img", { name: "封面预览" }).evaluate((img: HTMLImageElement) => img.decode());
  await picker.locator(".fm-art-picker img").evaluateAll(images =>
    Promise.all(images.slice(0, 8).map(image => (image as HTMLImageElement).decode())));
  await test.info().attach("mobile-header", { contentType: "image/png", body: await page.screenshot() });
  await expect(picker.getByText("上传图片")).toBeVisible();
  await expect(picker.getByRole("button", { name: "从云端硬盘选择" })).toBeVisible();
  await expect(picker.getByText("通过网址添加")).toHaveCount(0);
  await picker.getByRole("button", { name: "更多选项" }).click();
  const fromUrl = page.getByRole("menuitem", { name: "通过网址添加" });
  await expect(fromUrl).toBeVisible();
  await test.info().attach("mobile-header-more", { contentType: "image/png", body: await page.screenshot({ animations: "disabled" }) });
  await fromUrl.click();
  await picker.getByLabel("封面图片网址").fill("bad");
  await expect(picker.getByRole("alert")).toContainText("请输入 HTTP");
  await expect(picker.getByRole("button", { name: "应用封面" })).toBeDisabled();
  expect(await picker.evaluate(el => el.scrollWidth - el.clientWidth)).toBe(0);
  await page.keyboard.press("Escape");
  await expect(picker).toHaveCount(0);
  await expect(page.locator(".fm-header-art")).toHaveAttribute("src", src!);
  const photo = await headerPicture(page.locator(".fm-header-art"), 480, 240);
  await page.getByRole("button", { name: "更换封面" }).click();
  await picker.locator('input[type="file"]').setInputFiles({ name: "banner.png", mimeType: "image/png", buffer: photo });
  await expect(picker.getByRole("img", { name: "封面预览" })).toHaveAttribute("src", /^data:image\//);
  const vertical = picker.getByRole("slider", { name: "封面垂直位置" });
  await vertical.press("End");
  await expect(picker.locator(".fm-header-thumbnail img")).toHaveCSS("object-position", "50% 100%");
  await expect(picker.locator(".fm-header-art")).toHaveCSS("object-position", "50% 100%");
  await picker.getByRole("button", { name: "居中" }).click();
  await expect(vertical).toHaveValue("50");
  await vertical.press("Home");
  await test.info().attach("mobile-header-crop", { contentType: "image/png", body: await page.screenshot() });
  expect(await picker.evaluate(el => el.scrollWidth - el.clientWidth)).toBe(0);
  const saved = page.waitForResponse(response => response.url().endsWith("/forms.form.update") && response.ok());
  await picker.getByRole("button", { name: "应用封面" }).click();
  await saved;
  await setLanguage(request, "en-US");
  await page.reload();
  await expect(page.locator(".fm-header-art")).toHaveAttribute("src", /^data:image\//);
  await expect(page.locator(".fm-header-art")).toHaveCSS("object-position", "50% 0%");
  await expect(page.getByLabel("Question title").first()).toHaveText("预计几人分享？");
  await page.getByRole("button", { name: "Change header" }).click();
  await expect(page.getByRole("slider", { name: "Vertical image position" })).toHaveValue("0");
  await page.getByRole("button", { name: "Center", exact: true }).click();
  await page.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(page.locator(".fm-header-art")).toHaveCSS("object-position", "50% 0%");
  await page.getByRole("button", { name: "Change header" }).click();
  await page.getByRole("dialog").getByRole("button", { name: "Remove header" }).click();
  await expect(page.locator(".fm-header-art")).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Add header" })).toBeVisible();
  expect(await overflow()).toBe(false);
});

test("a linked header can be copied and positioned without keeping the original URL", async ({ page, request }) => {
  await page.goto("/#/forms");
  const body = await headerPicture(page.locator(".fm-template-preview img").first(), 600, 100);
  const url = await page.evaluate(() => location.origin + "/panorama.png");
  await page.route(url, route => route.fulfill({ contentType: "image/png", body }));
  const { id } = await tool(request, "forms_form_create", {
    title: "Registration", templateId: "event-registration", theme: { headerImageUrl: url },
  });
  await page.goto(`/#/forms/${id}`);
  await page.getByRole("button", { name: "Change header" }).click();
  const picker = page.getByRole("dialog", { name: "Form header" });
  await expect(picker.getByLabel("Header image URL")).toHaveCount(0);
  await picker.getByRole("button", { name: "More options" }).click();
  await page.getByRole("menuitem", { name: "From URL" }).click();
  await expect(picker.getByLabel("Header image URL")).toHaveValue(url);
  await expect(picker.locator(".fm-header-thumbnail img")).toHaveCount(0);
  await picker.getByRole("button", { name: "Preview" }).click();
  await picker.getByRole("slider", { name: "Horizontal image position" }).press("End");
  await expect(picker.getByRole("slider")).toHaveCount(1);
  await expect(picker.locator(".fm-header-thumbnail img")).toHaveCSS("object-position", "100% 50%");
  const saved = page.waitForResponse(response => response.url().endsWith("/forms.form.update") && response.ok());
  await picker.getByRole("button", { name: "Apply header" }).click();
  await saved;
  const { form } = await tool(request, "forms_form_get", { id });
  expect(form.theme.headerImageUrl).toBe("");
  expect(form.theme.headerPosition).toEqual({ x: 100, y: 50 });
  await tool(request, "forms_form_publish", { id, audience: { kind: "organization" } });
  await page.goto(`/#/forms/${id}/respond`);
  await expect(page.locator(".fm-header-art")).toHaveAttribute("src", /^data:image\//);
  await expect(page.locator(".fm-header-art")).toHaveCSS("object-position", "100% 50%");
});

test("the submit-another setting describes the confirmation button and respects the response limit", async ({ page, request }) => {
  const form = await tool(request, "forms_form_create", {
    title: "Visitor log",
    questions: [{ id: "name", title: "Visitor", type: "short_answer", sectionId: "sec-1", order: 0, required: true }],
  });
  await page.goto(`/#/forms/${form.id}`);
  await page.getByRole("tab", { name: "Settings" }).click();
  const another = page.getByRole("switch", { name: /Show “Submit another response”/ });
  const limit = page.getByRole("switch", { name: "Limit to 1 response per person" });
  await expect(another).toBeChecked();
  await expect(another).toHaveAccessibleDescription(/blank form/);
  await limit.check();
  await expect(another).toBeDisabled();
  await expect(another).not.toBeChecked();
  await expect(another).toHaveAccessibleDescription(/one per person/);
  await limit.uncheck();
  await expect(another).toBeChecked();
  await another.uncheck();
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page.getByRole("status")).toContainText("Settings saved");
  await page.reload();
  await page.getByRole("tab", { name: "Settings" }).click();
  await expect(another).not.toBeChecked();
  await tool(request, "forms_form_publish", { id: form.id, audience: { kind: "organization" } });
  await page.goto(`/#/forms/${form.id}/respond`);
  await page.getByLabel("Visitor").fill("Alex");
  await page.getByRole("button", { name: "Submit", exact: true }).click();
  await expect(page.getByRole("status")).toContainText("recorded");
  await expect(page.getByRole("button", { name: "Submit another response" })).toHaveCount(0);
});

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
  await page.locator("[data-section-id]").nth(1).getByLabel("Question type").selectOption("short_answer");

  // Configure Option 2 to submit immediately (branching skip)
  await page.getByRole("button", { name: "More options", exact: true }).first().click();
  await page.getByRole("switch", { name: "Show section routing" }).check();
  await page.keyboard.press("Escape");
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
  await page.getByRole("button", { name: "Submit another response" }).click();
  await expect(page.getByLabel("Option 1")).not.toBeChecked();
  await expect(page.getByRole("heading", { name: "Team Retreat Registration" })).toBeVisible();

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
  await expect(page.getByRole("switch", { name: "Make this a quiz" })).toBeChecked();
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
  const opened = page.waitForEvent("popup");
  await page.getByRole("menuitem", { name: /^Forms$/i }).first().click();
  const form = await opened;
  await expect(form.getByRole("tab", { name: "Questions" })).toBeVisible();
  await expect(form.getByRole("link", { name: "Smart table" })).toBeVisible();
  await form.close();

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
  await expect(page.getByLabel("表单说明")).toHaveText(/请选择现场或线上参会/);
  await expect(page.getByLabel("分节标题").first()).toHaveText("参会人信息");
  await expect(page.getByLabel("题目标题").first()).toHaveText("姓名");
  await setLanguage(request, "en-US");
  await page.reload();
  await expect(page.getByLabel("Question title").first()).toHaveText("姓名");
  await setLanguage(request, "zh-CN");
  await page.goto("/#/forms");
  await page.reload();
  await page.getByRole("button", { name: /空白表单/ }).click();
  await expect(page.getByLabel("分节标题").first()).toHaveText("第 1 节");
  await expect(page.getByLabel("题目标题").first()).toHaveText("未命名题目");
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

test("the Forms rail imports selected questions and persists media in the active section", async ({ page, request }) => {
  test.slow();
  const source = await request.post("/workspace-api/capabilities/forms.form.create", {
    data: { title: "Import source", templateId: "event-registration" },
  });
  expect(source.ok()).toBeTruthy();
  const original = await source.json();
  await page.goto("/#/forms");
  await page.getByRole("button", { name: /Blank form/ }).click();
  const rail = page.getByRole("complementary", { name: "Form tools" });
  const tool = (name: string) => rail.getByRole("button", { name, exact: true });
  await expect(rail.getByRole("button")).toHaveCount(7);
  const types = page.getByLabel("Question type").first();
  await expect(types.locator("option")).toHaveText([
    "Short answer", "Paragraph", "Multiple choice", "Checkboxes", "Dropdown", "File upload",
    "Linear scale", "Rating", "Multiple choice grid", "Checkbox grid", "Date", "Time",
    "Person", "Department", "Number", "Currency", "Email", "Phone", "Line items",
  ]);
  await tool("Add section").click();
  await tool("Import questions").click();
  const dialog = page.getByRole("dialog");
  await dialog.getByLabel("Choose a form").selectOption({ label: "Import source" });
  await dialog.getByRole("checkbox", { name: /How will you attend/ }).check();
  await dialog.getByRole("button", { name: "Insert selected (1)" }).click();
  const second = page.locator("[data-section-id]").nth(1);
  await expect(second.getByLabel("Question title")).toHaveText("How will you attend?");
  await tool("Add title and description").click();
  await second.getByLabel("Block heading").fill("Programme");
  await tool("Add image").click();
  await dialog.getByLabel("Image URL").fill("javascript:alert(1)");
  await expect(dialog.getByRole("button", { name: "Insert" })).toBeDisabled();
  const imageUrl = `${await page.evaluate(() => location.origin)}/test-image.svg`;
  await page.route(imageUrl, (route) => route.fulfill({
    contentType: "image/svg+xml", body: '<svg xmlns="http://www.w3.org/2000/svg" width="40" height="40"><circle cx="20" cy="20" r="12"/></svg>',
  }));
  await dialog.getByLabel("Image URL").fill(imageUrl);
  await dialog.getByLabel("Alternative text").fill("Venue map");
  await dialog.getByRole("button", { name: "Insert" }).click();
  await tool("Add video").click();
  await page.route("https://www.youtube-nocookie.com/**", (route) => route.fulfill({ body: "" }));
  await dialog.getByLabel("YouTube or direct video URL").fill("https://youtu.be/abcdefghijk");
  await dialog.getByRole("button", { name: "Insert" }).click();
  await tool("Add question").click();
  await expect(second.getByLabel("Question type").last()).toHaveValue("multiple_choice");
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page.getByRole("status")).toContainText("Form saved");
  await page.reload();
  await expect(second.getByRole("img", { name: "Venue map" })).toHaveJSProperty("naturalWidth", 40);
  await expect(second.locator("iframe")).toHaveAttribute("src", "https://www.youtube-nocookie.com/embed/abcdefghijk");
  const saved = await request.post("/workspace-api/capabilities/forms.form.get", { data: { id: page.url().split("/").at(-1) } });
  const { form } = await saved.json();
  expect(form.questions[1].baseFieldId).toBeTruthy();
  expect(form.questions[1].id).not.toBe(original.questions[2].id);
  expect(form.questions[1].options[0].branch).toBeUndefined();
  expect(form.sections[1].layoutBlocks.map((b: { order: number }) => b.order)).toEqual([1, 2, 3]);
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(tool("Help me write a question")).toBeInViewport();
  await expect(tool("Add section")).toBeInViewport();
  await page.getByRole("button", { name: "Publish" }).click();
  await dialog.getByRole("button", { name: "Publish form" }).click();
  await expect(dialog.getByRole("status")).toContainText("Form published.");
  await dialog.getByRole("button", { name: "Close" }).last().click();
  await page.getByRole("link", { name: "Preview" }).click();
  await page.getByRole("button", { name: "Next", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Programme" })).toBeVisible();
  await expect(page.getByRole("img", { name: "Venue map" })).toBeVisible();
  await expect(page.locator("iframe.fm-media")).toHaveAttribute("src", "https://www.youtube-nocookie.com/embed/abcdefghijk");
});

test("Escape dismisses one editor layer at a time and returns focus to its trigger", async ({ page }) => {
  await page.goto("/#/forms");
  await page.getByRole("button", { name: /Blank form/ }).click();
  const button = (name: string) => page.getByRole("button", { name, exact: true });
  for (const width of [1280, 320]) {
    await page.setViewportSize({ width, height: 844 });
    const publish = button("Publish");
    await publish.click();
    const dialog = page.getByRole("dialog", { name: "Publish & share" });
    const audience = dialog.getByRole("combobox", { name: "Who can respond" });
    await audience.click();
    expect(await audience.evaluate(el => el.matches(":open"))).toBe(true);
    await page.keyboard.press("Escape");
    await expect(dialog).toBeVisible();
    await expect(audience).toBeFocused();
    await audience.selectOption("departments");
    await dialog.getByText("Prefilled link", { exact: true }).click();
    await expect(dialog.getByRole("button", { name: "Publish form" })).toBeInViewport();
    expect(await dialog.evaluate(el => el.scrollWidth - el.clientWidth)).toBe(0);
    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);
    await expect(publish).toBeFocused();

    for (const name of ["Customize theme", "Import questions", "Add image", "Add video", "Create a new form with AI"]) {
      const trigger = button(name);
      await trigger.click();
      const panel = name === "Customize theme" ? page.getByRole("complementary", { name }) : page.getByRole("dialog");
      await expect(panel).toBeVisible();
      await expect.poll(() => panel.evaluate(el => el.contains(document.activeElement))).toBe(true);
      await page.keyboard.press("Escape");
      await expect(panel).toHaveCount(0);
      await expect(trigger).toBeFocused();
    }
  }
});

test("the choice menu exposes relevant settings and persists independent mouse and keyboard changes", async ({ page }) => {
  await page.goto("/#/forms");
  await page.getByRole("button", { name: /Blank form/ }).click();
  await page.getByLabel("Question type").selectOption("multiple_choice");
  const more = page.getByRole("button", { name: "More options", exact: true });
  const other = page.getByRole("button", { name: "Add “Other”" });
  await other.click();
  await expect(page.getByRole("button", { name: "Remove “Other”" })).toBeVisible();
  await page.setViewportSize({ width: 390, height: 844 });
  await more.click();
  await expect(page.getByRole("switch", { name: "Validation rules" })).toHaveCount(0);
  const description = page.getByRole("switch", { name: "Show description" });
  const shuffle = page.getByRole("switch", { name: "Shuffle option order" });
  for (const control of [description, shuffle]) {
    await expect(control).not.toBeChecked();
    const visibleThumb = await control.evaluate((element) => {
      const thumb = getComputedStyle(element, "::before");
      return thumb.content !== "none" && thumb.display !== "none" && thumb.opacity !== "0"
        && parseFloat(thumb.width) > 0 && parseFloat(thumb.height) > 0
        && thumb.backgroundColor !== getComputedStyle(element).backgroundColor;
    });
    expect(visibleThumb).toBe(true);
  }
  await description.check();
  await expect(page.getByLabel("Question description")).toBeVisible();
  await shuffle.press("Space");
  await expect(shuffle).toBeChecked();
  await page.keyboard.press("Escape");
  await expect(more).toBeFocused();
  await page.getByRole("button", { name: "Remove “Other”" }).click();
  await page.getByRole("tab", { name: /Responses/ }).click();
  await page.getByRole("tab", { name: "Questions" }).click();
  await page.reload();
  await expect(other).toBeVisible();
  await more.click();
  await expect(shuffle).toBeChecked();
});

test("AI suggestions use saved edits, let the editor retry, and insert only selected questions", async ({ page }) => {
  await page.goto("/#/forms");
  await page.getByRole("button", { name: /Blank form/ }).click();
  await page.getByLabel("Form title").fill("Retreat itinerary");
  const order: string[] = [];
  page.on("response", (r) => {
    if (r.url().endsWith("/forms.form.update") && r.ok()) order.push("saved");
  });
  await page.route("**/capabilities/forms.ai.suggest", async (route) => {
    order.push(route.request().postDataJSON().goal);
    if (order.length === 2) {
      await route.fulfill({ status: 503, json: { code: "unavailable", message: "Model temporarily unavailable" } });
      return;
    }
    await route.fulfill({ json: { questions: [
      { id: "a", title: "Travel plans", type: "paragraph", required: false },
      { id: "b", title: "Rate the location", type: "rating", ratingMax: 7, ratingIcon: "heart", required: false },
    ] } });
  });
  await page.getByRole("button", { name: "Help me write a question" }).click();
  const inline = page.getByRole("region", { name: "Help me write a question" });
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(inline.getByRole("textbox")).toBeFocused();
  await expect(inline.getByRole("button", { name: "Generate" })).toBeDisabled();
  await inline.getByRole("textbox").fill("Ask about travel");
  await inline.getByRole("textbox").press("Enter");
  await expect(inline.getByRole("alert")).toContainText("Model temporarily unavailable");
  expect(order).toEqual(["saved", "Ask about travel"]);
  await inline.getByRole("button", { name: "Generate" }).click();
  await expect(inline.getByRole("checkbox")).toHaveCount(2);
  await inline.getByRole("button", { name: "Discard" }).click();
  await expect(page.getByLabel("Question title")).toHaveCount(1);
  await page.getByRole("button", { name: "Help me write a question" }).click();
  await inline.getByRole("textbox").fill("Ask about travel");
  await inline.getByRole("textbox").press("Enter");
  await inline.getByRole("checkbox", { name: "Travel plans" }).uncheck();
  await inline.getByRole("button", { name: "Insert (1)" }).click();
  await expect(page.getByLabel("Question title")).toHaveCount(2);
  // Switching tabs immediately must flush the pending insertion before unmounting the editor.
  await page.getByRole("tab", { name: /Responses/ }).click();
  await expect(page.getByRole("button", { name: "Summarize with AI" })).toBeDisabled();
  await page.getByRole("tab", { name: "Questions" }).click();
  await page.reload();
  await expect(page.getByLabel("Question title").last()).toHaveText("Rate the location");
  await expect(page.getByLabel("Question type").last()).toHaveValue("rating");
});

test("dragging a question scrolls at both edges, clears selection and saves a cross-section drop", async ({ page, request }) => {
  await page.setViewportSize({ width: 1100, height: 720 });
  const result = await request.post("/workspace-api/capabilities/forms.form.create", { data: {
    title: "Long questionnaire",
    sections: [
      { id: "first", title: "First", order: 0, nextAction: { kind: "continue" } },
      { id: "last", title: "Last", order: 1, nextAction: { kind: "submit" } },
    ],
    questions: Array.from({ length: 12 }, (_, i) => ({
      id: `q-${i}`, sectionId: i < 6 ? "first" : "last", order: i, type: "short_answer", title: `Prompt ${i + 1}`, required: false,
    })),
  } });
  expect(result.ok()).toBeTruthy();
  const { id } = await result.json();
  await page.goto(`/#/forms/${id}`);
  const card = page.locator('[data-builder-question-id="q-0"]');
  const handle = card.getByLabel("Drag to reorder question");
  const preview = page.locator(".fm-drag-preview");
  const first = page.locator('[data-section-id="first"]');
  const last = page.locator('[data-section-id="last"]');
  const scrollTop = () => page.evaluate(() => window.scrollY);
  await card.getByLabel("Question title").selectText();
  await handle.hover();
  await page.mouse.down();
  await page.mouse.move(550, 685, { steps: 8 });
  await expect(preview).toHaveText("Prompt 1");
  await expect(preview).toBeInViewport();
  await expect.poll(() => page.evaluate(() => window.getSelection()?.toString())).toBe("");
  // No further pointer events. The form must keep scrolling under a stationary cursor.
  await expect.poll(scrollTop).toBeGreaterThan(720);
  await page.mouse.move(550, 95);
  await expect.poll(scrollTop).toBe(0);
  await page.keyboard.press("Escape");
  await page.mouse.up();
  await expect(preview).toBeHidden();
  await expect(first.getByLabel("Question title").first()).toHaveText("Prompt 1");

  await handle.hover();
  await page.mouse.down();
  await page.mouse.move(550, 716, { steps: 8 });
  await expect(last.locator(".fm-section-add.fm-drop-before")).toBeInViewport();
  const saved = page.waitForResponse((response) => response.url().endsWith("/forms.form.update") && response.ok());
  await page.mouse.up();
  await saved;
  await expect(last.getByLabel("Question title").last()).toHaveText("Prompt 1");
  await expect(first.getByLabel("Question title")).toHaveCount(5);
  await expect(page.locator(".fm-topbar-save-state")).toContainText("All changes saved");
  await page.reload();
  await expect(last.getByLabel("Question title").last()).toHaveText("Prompt 1");
  await expect(last.getByLabel("Question title")).toHaveCount(7);
});

test("dragging past a card midpoint moves a block after it and leaves text editable", async ({ page, request }) => {
  await page.setViewportSize({ width: 1100, height: 960 });
  const result = await request.post("/workspace-api/capabilities/forms.form.create", { data: {
    title: "Mixed cards",
    sections: [{ id: "one", title: "", order: 0, nextAction: { kind: "submit" },
      layoutBlocks: [{ id: "intro", kind: "description", title: "About you", order: 0 }] }],
    questions: [{ id: "name", sectionId: "one", order: 0, type: "short_answer", title: "Your name", required: false }],
  } });
  expect(result.ok()).toBeTruthy();
  const { id } = await result.json();
  await page.goto(`/#/forms/${id}`);
  const block = page.locator("[data-block-id]");
  const question = page.locator("[data-builder-question-id]");
  const handle = block.getByLabel("Drag to reorder block");
  await handle.hover();
  const bounds = await question.boundingBox();
  if (!bounds) throw new Error("Missing question card");
  await page.mouse.down();
  await page.mouse.move(bounds.x + 40, bounds.y + bounds.height * 0.75, { steps: 6 });
  await expect(page.locator(".fm-section-add")).toHaveClass(/fm-drop-before/);
  const saved = page.waitForResponse((response) => response.url().endsWith("/forms.form.update") && response.ok());
  await page.mouse.up();
  await saved;
  await expect(page.locator(".fm-card-question").last()).toHaveAttribute("data-block-id", "intro");
  await expect(page.locator(".fm-topbar-save-state")).toContainText("All changes saved");
  await page.reload();
  await expect(page.locator(".fm-card-question").last()).toHaveAttribute("data-block-id", "intro");
  const title = question.getByLabel("Question title");
  await title.selectText();
  await page.keyboard.type("Preferred name");
  await expect(title).toHaveText("Preferred name");
  await question.getByRole("button", { name: "More options" }).click();
  await page.getByRole("button", { name: "Move question down" }).click();
  await expect(page.locator(".fm-card-question").first()).toHaveAttribute("data-block-id", "intro");
  await expect(title).toHaveText("Preferred name");
});

test("an AI preview can be discarded or regenerated without creating files, then accepted exactly once", async ({ page, request }) => {
  const driveFiles = async () => {
    const response = await request.post("/workspace-api/capabilities/drive.file.list", { data: {} });
    expect(response.ok()).toBeTruthy();
    return (await response.json() as { id: string }[]).map((file) => file.id).sort();
  };
  let drafts = 0;
  let creates = 0;
  page.on("request", (req) => {
    if (req.url().endsWith("/forms.form.create")) creates++;
  });
  await page.route("**/capabilities/forms.ai.draft", (route) => {
    const input = route.request().postDataJSON();
    expect(input.create).toBe(false);
    expect(input.quiz).toBe(true);
    drafts++;
    return route.fulfill({ json: { draft: {
      title: `Practice quiz ${drafts}`, description: "Choose one answer.", isQuiz: true,
      sections: [{ id: "s1", title: "Arithmetic", order: 0, nextAction: { kind: "submit" } }],
      questions: [{
        id: "q1", sectionId: "s1", order: 0, type: "multiple_choice", title: "Two plus two?", required: true,
        options: [{ id: "a", label: "Four" }, { id: "b", label: "Five" }], quiz: { points: 2, correctAnswers: ["Four"] },
      }],
    } } });
  });
  await page.goto("/#/forms");
  const prompt = page.getByPlaceholder(/Describe a form/);
  const generate = page.getByRole("button", { name: "Draft with AI" });
  const dialog = page.getByRole("dialog", { name: "Review AI draft" });
  await prompt.fill("A math quiz");
  const before = await driveFiles();
  await page.getByRole("checkbox", { name: "Quiz" }).check();
  await generate.click();
  await expect(dialog).toContainText("Practice quiz 1");
  await expect(dialog.locator(".fm-preview-option")).toHaveText(["Four", "Five"]);
  await dialog.getByRole("button", { name: "Discard" }).click();
  await expect(dialog).toBeHidden();
  await expect(prompt).toHaveValue("A math quiz");
  await generate.click();
  await expect(dialog).toContainText("Practice quiz 2");
  await dialog.getByRole("textbox").fill("A math quiz for primary school");
  await expect(dialog.getByRole("button", { name: "Create form" })).toBeDisabled();
  await dialog.getByRole("textbox").press("Enter");
  await expect(dialog).toContainText("Practice quiz 3");
  expect(creates).toBe(0);
  expect(await driveFiles()).toEqual(before);
  await dialog.getByRole("button", { name: "Create form" }).click();
  await expect(page.getByLabel("Form title")).toHaveText("Practice quiz 3");
  expect(drafts).toBe(3);
  expect(creates).toBe(1);
  const saved = await request.post("/workspace-api/capabilities/forms.form.get", { data: { id: page.url().split("/").at(-1) } });
  const { form } = await saved.json();
  expect(form.quizConfig).toMatchObject({ enabled: true, releaseMode: "after_review" });
  expect(form.questions[0].quiz.correctAnswers).toEqual(["Four"]);
  expect(await driveFiles()).toEqual([...before, form.fileId, form.baseFileId].sort());
});

test("AI option suggestions can be discarded or selectively appended without replacing choices or branches", async ({ page, request }) => {
  const result = await request.post("/workspace-api/capabilities/forms.form.create", { data: {
    title: "Trip",
    sections: [
      { id: "one", title: "Registration", order: 0, nextAction: { kind: "continue" } },
      { id: "two", title: "Details", order: 1, nextAction: { kind: "submit" } },
    ],
    questions: [
      { id: "name", sectionId: "one", order: 0, type: "short_answer", title: "Name", required: true },
      { id: "travel", sectionId: "one", order: 1, type: "multiple_choice", title: "Transport", required: true,
        options: [{ id: "a", label: "Walk", branch: { kind: "submit" } }, { id: "b", label: "Bus" }] },
      { id: "days", sectionId: "two", order: 2, type: "checkboxes", title: "Days", required: false, options: [{ id: "c", label: "Friday" }] },
      { id: "stop", sectionId: "two", order: 3, type: "dropdown", title: "Stop", required: false, options: [{ id: "d", label: "Park" }] },
    ],
  } });
  expect(result.ok()).toBeTruthy();
  const original = await result.json();
  const read = async () => {
    const response = await request.post("/workspace-api/capabilities/forms.form.get", { data: { id: original.id } });
    return (await response.json()).form;
  };
  const calls: string[] = [];
  await page.route("**/capabilities/forms.ai.suggest", (route) => {
    const { formId, questionId, goal } = route.request().postDataJSON();
    expect(formId).toBe(original.id);
    calls.push(questionId);
    const options = questionId === "stop" ? ["Library"] : goal ? ["Train", "Bicycle"] : ["Taxi", "Car"];
    return route.fulfill({ json: { formId, questions: [], options } });
  });
  await page.goto(`/#/forms/${original.id}`);
  const button = page.getByRole("button", { name: "Generate options with AI" });
  await expect(button).toHaveCount(3);
  const group = page.getByRole("group", { name: "Generate options with AI" });
  const choice = (name: string) => group.getByRole("button", { name, exact: true });
  // Opening the suggestions also moves keyboard focus into the card.
  await button.last().click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(choice("Library")).toBeVisible();
  await expect(group).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(button.last()).toBeFocused();
  await button.first().click();
  await expect(choice("Taxi")).toBeVisible();
  await expect(choice("Add all")).toBeVisible();
  await choice("Discard").click();
  expect(calls).toEqual(["stop", "travel"]);
  expect((await read()).version).toBe(original.version);

  await button.first().click();
  await choice("Describe the options you want").click();
  await group.getByRole("textbox").fill("Public transport");
  await group.getByRole("textbox").press("Enter");
  await choice("Regenerate").click();
  const saved = page.waitForResponse((response) => response.url().endsWith("/forms.form.update") && response.ok());
  await choice("Train").click();
  await expect(choice("Train")).toHaveCount(0);
  await expect(choice("Bicycle")).toBeVisible();
  await choice("Discard").click();
  await saved;
  await page.reload();
  const choices = page.locator('[data-builder-question-id="travel"] .fm-clean-option');
  await expect(choices).toHaveCount(3);
  await expect(choices.last()).toHaveValue("Train");
  const form = await read();
  expect(form.questions).toHaveLength(4);
  expect(form.questions[1].options.slice(0, 2)).toEqual(original.questions[1].options);
  expect(form.questions[2].options).toEqual(original.questions[2].options);
  expect(form.questions[3].options).toEqual(original.questions[3].options);

  await page.setViewportSize({ width: 390, height: 844 });
  await button.nth(1).click();
  await expect(choice("Add all")).toBeInViewport();
  const rail = await page.locator(".fm-floating-rail").boundingBox();
  const add = await choice("Add all").boundingBox();
  expect(add!.y + add!.height).toBeLessThan(rail!.y);
  await choice("Add all").click();
  await expect(page.locator('[data-builder-question-id="days"] .fm-clean-option')).toHaveCount(3);
});

test("the editor can preview a new form or suggest questions at the end without changing the current form", async ({ page, request }) => {
  const response = await request.post("/workspace-api/capabilities/forms.form.create", { data: {
    title: "Field trip",
    sections: [{ id: "one", title: "Participants", order: 0, nextAction: { kind: "submit" } }],
    questions: ["Name", "Email"].map((title, order) => ({
      id: `q${order}`, sectionId: "one", title, order, type: "short_answer", required: true,
    })),
  } });
  const original = await response.json();
  await page.goto(`/#/forms/${original.id}`);
  const button = (name: string) => page.getByRole("button", { name, exact: true });
  await button("Create a new form with AI").click();
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByRole("button", { name: "Generate" })).toBeDisabled();
  await dialog.getByRole("button", { name: /cycling trip/ }).click();
  await expect(dialog.getByRole("textbox")).toHaveValue(/cycling trip/);
  await expect(dialog.getByRole("textbox")).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);

  await page.route("**/capabilities/forms.ai.suggest", (route) => {
    expect(route.request().postDataJSON()).toEqual({ formId: original.id });
    return route.fulfill({ json: { questions: [{ id: "more", title: "Diet", type: "paragraph", required: false }] } });
  });
  await button("Suggest questions").click();
  await expect(button("Insert (1)")).toBeVisible();
  await button("Discard").click();
  const read = await request.post("/workspace-api/capabilities/forms.form.get", { data: { id: original.id } });
  expect((await read.json()).form.version).toBe(original.version);
  await button("Suggest questions").click();
  await button("Insert (1)").click();
  await expect(page.getByLabel("Question title").last()).toHaveText("Diet");
});

test("late options cannot appear on a different card or overwrite manual edits", async ({ page, request }) => {
  const response = await request.post("/workspace-api/capabilities/forms.form.create", { data: {
    title: "Course preferences",
    sections: [{ id: "s", title: "Courses", order: 0, nextAction: { kind: "submit" } }],
    questions: ["Language", "Time"].map((title, order) => ({
      id: `q${order}`, sectionId: "s", title, order, type: "dropdown", required: false,
      options: [{ id: "a", label: order ? "Morning" : "English" }],
    })),
  } });
  const { id } = await response.json();
  await page.goto(`/#/forms/${id}`);
  const pending = Promise.withResolvers<void>();
  await page.route("**/capabilities/forms.ai.suggest", async (route) => {
    const first = route.request().postDataJSON().questionId === "q0";
    if (first) await pending.promise;
    await route.fulfill({ json: { formId: id, questions: [], options: first ? ["French"] : ["Evening"] } });
  });
  const generate = page.getByRole("button", { name: "Generate options with AI" });
  await generate.first().click();
  await expect(page.locator(".fm-ai-options [role=status]")).toBeVisible();
  await generate.last().click();
  await expect(page.getByRole("button", { name: "Evening" })).toBeVisible();
  const lateResponse = page.waitForResponse((r) => r.url().endsWith("/forms.ai.suggest"));
  pending.resolve();
  await lateResponse;
  await expect(page.getByRole("button", { name: "French" })).toHaveCount(0);
  await page.locator(".fm-clean-option").last().fill("Afternoon");
  await expect(page.locator(".fm-ai-options")).toHaveCount(0);
  await expect(page.locator(".fm-clean-option").first()).toHaveValue("English");
});

test("moving a branching question removes only routes that would loop back to its new section", async ({ page, request }) => {
  const response = await request.post("/workspace-api/capabilities/forms.form.create", {
    data: { title: "Registration", templateId: "event-registration" },
  });
  expect(response.ok()).toBeTruthy();
  const { id } = await response.json();
  await page.goto(`/#/forms/${id}`);
  const button = (name: string) => page.getByRole("button", { name, exact: true });
  const question = page.locator('[data-builder-question-id="q-mode"]');
  await question.getByRole("button", { name: "More options" }).click();
  const saved = page.waitForResponse((r) => r.url().endsWith("/forms.form.update") && r.ok());
  await button("Move question down").click();
  await saved;
  await page.reload();
  const routes = question.getByLabel("Go to section based on answer");
  await expect(routes.first()).toHaveValue("continue");
  await expect(routes.last()).toHaveValue("goto:sec-remote");
  await button("Publish").click();
  await button("Publish form").click();
  await expect(page.getByRole("dialog").getByRole("status")).toContainText("Form published.");
  await page.keyboard.press("Escape");
  await page.getByRole("link", { name: "Preview" }).click();
  await page.getByLabel("Full name").fill("Test attendee");
  await page.getByLabel("Email address").fill("attendee@example.com");
  await button("Next").click();
  await page.getByRole("radio", { name: "In person" }).check();
  await button("Submit").click();
  await expect(page.getByRole("status")).toContainText("You are registered");
});

test("formatted prompts, lists, theme sizes and single-section instructions survive saving and publishing", async ({ page, request }) => {
  const created = await request.post("/workspace-api/capabilities/forms.form.create", { data: {
    title: "Retreat", sections: [{
      id: "one", title: "Registration", description: "Before Friday", order: 0, nextAction: { kind: "submit" },
      layoutBlocks: [{ id: "notice", kind: "description", title: "Travel details", order: 1 }],
    }],
    questions: ["Your name", "Your flight"].map((title, order) => ({
      id: `q${order}`, sectionId: "one", title, order, type: "short_answer", required: false,
    })),
  } });
  const { id } = await created.json();
  await page.goto(`/#/forms/${id}`);
  const prompt = page.getByLabel("Question title").first();
  const toolbar = page.getByRole("toolbar", { name: "Text formatting" });
  const tool = (name: string) => toolbar.getByRole("button", { name, exact: true });
  await prompt.click();
  await prompt.press("End");
  await prompt.press("Shift+ArrowLeft");
  await prompt.press("Shift+ArrowLeft");
  await prompt.press("Shift+ArrowLeft");
  await prompt.press("Shift+ArrowLeft");
  await tool("Bold").click();
  await tool("Underline").click();
  await expect(prompt.locator("b")).toHaveText("name");
  await expect(prompt.locator("u")).toHaveText("name");
  await tool("Insert link").click();
  const dialog = page.getByRole("dialog");
  await dialog.getByLabel("Link URL").fill("javascript:alert(1)");
  await expect(dialog.getByRole("button", { name: "Insert" })).toBeDisabled();
  await dialog.getByLabel("Link URL").fill("https://example.com/help");
  await dialog.getByRole("button", { name: "Insert" }).click();
  await expect(prompt.getByRole("link")).toHaveText("name");
  const description = page.getByLabel("Form description");
  await description.fill("Passport");
  await description.selectText();
  await tool("Numbered list").click();
  await expect(description.locator("li")).toHaveText("Passport");
  await description.press("ArrowRight");
  await description.press("Enter");
  await page.keyboard.type("Ticket");
  await expect(description.locator("li")).toHaveText(["Passport", "Ticket"]);
  await page.getByRole("button", { name: "Customize theme" }).click();
  await page.getByLabel("Question font size").selectOption("20");
  await expect(prompt).toHaveCSS("font-size", "20px");
  await expect(page.locator(".fm-topbar-save-state")).toContainText("All changes saved");
  await page.reload();
  await expect(prompt.getByRole("link")).toHaveText("name");
  await expect(description.locator("li")).toHaveText(["Passport", "Ticket"]);
  await page.getByRole("button", { name: "Publish", exact: true }).click();
  await dialog.getByRole("button", { name: "Publish form" }).click();
  await expect(dialog.getByRole("status")).toContainText("Form published.");
  await dialog.getByRole("button", { name: "Close" }).last().click();
  await page.getByRole("link", { name: "Preview" }).click();
  await expect(page.getByRole("heading", { name: "Registration" })).toBeVisible();
  await expect(page.getByText("Before Friday")).toBeVisible();
  await expect(page.locator(".fm-card-header li")).toHaveText(["Passport", "Ticket"]);
  const question = page.locator('[data-question-id="q0"]');
  await expect(question.locator(".fm-q-title")).toHaveCSS("font-size", "20px");
  await expect(question.locator("a")).toHaveAttribute("href", "https://example.com/help");
  await expect(question.locator("b")).toHaveText("name");
  await expect(question.locator("u")).toHaveText("name");
  await expect(page.locator(".fm-card-question, .fm-card:has(h3)")).toHaveText(["Your name", "Travel details", "Your flight"]);
});

test("question and option pictures and a Drive attachment remain visible on mobile", async ({ page }) => {
  await page.goto("/#/forms");
  await page.getByRole("button", { name: /Blank form/ }).click();
  await page.getByLabel("Question type").selectOption("multiple_choice");
  const card = page.locator("[data-builder-question-id]");
  const dialog = page.getByRole("dialog");
  await card.getByRole("button", { name: "Insert image" }).first().click();
  const picture = { name: "map.png", mimeType: "image/png", buffer: await card.screenshot() };
  await dialog.locator('input[type="file"]').setInputFiles(picture);
  await dialog.getByLabel("Alternative text").fill("Venue");
  await dialog.getByRole("button", { name: "Insert" }).click();
  await expect(card.getByRole("img", { name: "Venue" })).toBeVisible();
  await card.getByRole("button", { name: "Attach files" }).click();
  await dialog.getByRole("tab", { name: "Upload" }).click();
  await dialog.locator('input[type="file"]').setInputFiles(picture);
  await expect(dialog.getByRole("list", { name: "Uploads" })).toContainText("Uploaded");
  await dialog.getByRole("button", { name: "Insert" }).click();
  await expect(card.getByRole("link", { name: "map.png" })).toHaveAttribute("href", /^#\/file\//);
  await card.locator(".fm-option-row").first().getByRole("button", { name: "Insert image" }).click();
  await dialog.getByRole("button", { name: "Choose from Drive" }).click();
  await dialog.getByRole("option", { name: /map.png/ }).click();
  await dialog.getByRole("button", { name: "Select", exact: true }).click();
  await dialog.getByLabel("Alternative text").fill("North gate");
  await dialog.getByRole("button", { name: "Insert" }).click();
  await expect(card.getByRole("img", { name: "North gate" })).toBeVisible();
  await page.setViewportSize({ width: 320, height: 844 });
  await expect(page.locator(".fm-floating-rail")).toBeInViewport({ ratio: 1 });
  const option = card.locator(".fm-clean-option").first();
  await option.fill("Garden path");
  expect(await option.evaluate((el) => el.scrollWidth - el.clientWidth)).toBe(0);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByLabel("Question title").click();
  expect(await card.evaluate((el) => el.scrollWidth - el.clientWidth)).toBe(0);
  await page.getByRole("button", { name: "Publish", exact: true }).click();
  await dialog.getByRole("button", { name: "Publish form" }).click();
  await expect(dialog.getByRole("status")).toContainText("Form published.");
  await dialog.getByRole("button", { name: "Close" }).last().click();
  await page.getByRole("link", { name: "Preview" }).click();
  await expect(page.getByRole("img", { name: "Venue" })).toBeVisible();
  await expect(page.getByRole("img", { name: "North gate" })).toBeVisible();
  await expect(page.getByRole("link", { name: "map.png" })).toBeVisible();
});

test("formatting can be cleared without changing the title or the question description list", async ({ page }) => {
  await page.goto("/#/forms");
  await page.getByRole("button", { name: /Blank form/ }).click();
  const title = page.getByLabel("Form title");
  await title.fill("Workshop");
  await title.selectText();
  const toolbar = page.getByRole("toolbar", { name: "Text formatting" });
  await expect(toolbar.getByRole("button")).toHaveCount(5);
  await toolbar.getByRole("button", { name: "Italic" }).click();
  await expect(title.locator("i")).toHaveText("Workshop");
  await toolbar.getByRole("button", { name: "Clear formatting" }).click();
  await expect(title.locator("i")).toHaveCount(0);
  await page.getByRole("button", { name: "More options", exact: true }).click();
  await page.getByRole("switch", { name: "Show description" }).check();
  await page.keyboard.press("Escape");
  const description = page.getByLabel("Question description");
  await description.fill("Bring a laptop");
  await description.selectText();
  await expect(toolbar.getByRole("button")).toHaveCount(7);
  await toolbar.getByRole("button", { name: "Bulleted list" }).click();
  await expect(description.locator("ul li")).toHaveText("Bring a laptop");
  await page.getByRole("tab", { name: /Responses/ }).click();
  await page.getByRole("tab", { name: "Questions" }).click();
  await expect(title).toHaveText("Workshop");
  await expect(title.locator("i")).toHaveCount(0);
  await expect(description.locator("ul li")).toHaveText("Bring a laptop");
});

test("restoring a cleared title keeps its formatting and plain replacements discard stale links", async ({ page, request }) => {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  const created = await request.post("/workspace-api/capabilities/forms.form.create", { data: {
    title: "  Art day  ", description: "Welcome",
    theme: { header: {
      titleFormat: [{ runs: [{ end: 2 }, { end: 5, italic: true }, { end: 11 }] }],
      descriptionFormat: [{ runs: [{ end: 7, link: "https://example.com/" }] }],
    } },
  } });
  const { id } = await created.json();
  await page.goto(`/#/forms/${id}`);
  const title = page.getByLabel("Form title");
  await expect(title.locator("i")).toHaveText("Art");
  await expect(title).toHaveCSS("font-synthesis", "weight style");
  const saved = page.waitForResponse((response) => response.url().endsWith("/forms.form.update") && response.ok());
  await title.fill("");
  await title.blur();
  await saved;
  await expect(title).toHaveText("Art day");
  await expect(title.locator("i")).toHaveText("Art");
  await page.reload();
  await expect(title.locator("i")).toHaveText("Art");
  await expect(page.getByLabel("Form description").getByRole("link")).toHaveText("Welcome");
  const updated = await request.post("/workspace-api/capabilities/forms.form.update", { data: {
    id, title: "New name", description: "New copy",
  } });
  expect(updated.ok()).toBeTruthy();
  await page.reload();
  await expect(title).toHaveText("New name");
  await expect(title.locator("i")).toHaveCount(0);
  await expect(page.getByLabel("Form description").getByRole("link")).toHaveCount(0);
  expect(errors).toEqual([]);
});
