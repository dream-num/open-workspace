import { expect, test, type Page } from "@playwright/test";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { menu, resource, SERVER, startEmpty } from "./support/workspace";
import { resetPreferences, setLanguage } from "./support/localization";

const SHOT_DIR = process.env.OW_REVIEW_SHOTS;

async function shot(page: Page, info: { attach: (name: string, opts: { body: Buffer; contentType: string }) => Promise<void> }, name: string) {
  const body = await page.screenshot();
  await info.attach(name, { body, contentType: "image/png" });
  if (SHOT_DIR) {
    await mkdir(SHOT_DIR, { recursive: true });
    await writeFile(path.join(SHOT_DIR, `${name}.png`), body);
  }
}

async function savedZh(page: Page, timeout = 30_000) {
  await expect(page.locator(".save-status")).toContainText(/已保存到云端硬盘|Saved to Drive/, { timeout });
}

test.beforeEach(startEmpty);
test.afterEach(async ({ request }) => {
  await resetPreferences({ request });
});

test("Sheets review items 1–10 in Simplified Chinese: New, Rename, Chart, Drawing, Checkbox/Dropdown, Theme, Icons, Convert to table, Alternating colors, Tools/Spelling", async ({ page, request }, info) => {
  test.setTimeout(180_000);
  await setLanguage(request, "zh-CN");

  // Create a rich spreadsheet with a clean data table for chart, table conversion, alternating colors & spelling tests.
  const created = await request.post(`${SERVER}/workspace-api/capabilities/office.document.create`, {
    data: {
      kind: "sheet",
      name: "功能演示表格",
      rows: [
        ["月份", "华东", "华南", "华北"],
        ["1月", 120, 95, 80],
        ["2月", 150, 110, 90],
        ["3月", 130, 120, 105],
        ["4月", 170, 135, 110],
      ],
    },
  });
  expect(created.ok()).toBeTruthy();
  const { id: sheetId } = await created.json() as { id: string };

  await page.goto(`/#/file/${sheetId}`);
  await savedZh(page);
  const grid = page.locator('.univer-host canvas[id^="univer-sheet-main-canvas_"]');
  await expect(grid).toBeVisible();

  // -------------------------------------------------------------------------
  // Item 1: File > New has ONLY 3 product-scoped entries with icons + Template gallery
  // -------------------------------------------------------------------------
  await page.getByRole("menubar").getByRole("menuitem", { name: "文件", exact: true }).click();
  // Verify File menu items (Settings, Agent changes, Protected parts) all have icons.
  await expect(page.locator(".ow-menu:not(.nested) .ow-menu-item").filter({ hasText: "设置" }).locator(".ow-menu-mark svg")).toHaveCount(1);
  await expect(page.locator(".ow-menu:not(.nested) .ow-menu-item").filter({ hasText: "智能体更改" }).locator(".ow-menu-mark svg")).toHaveCount(1);
  await expect(page.locator(".ow-menu:not(.nested) .ow-menu-item").filter({ hasText: "受保护的部分" }).locator(".ow-menu-mark svg")).toHaveCount(1);
  await page.getByRole("menu").locator(".ow-menu-label").getByText("新建", { exact: true }).hover();
  const newSub = page.locator(".ow-menu.nested");
  await expect(newSub).toBeVisible();
  await expect(newSub.locator(".ow-menu-label")).toHaveText(["电子表格", "秘书帮忙", "来自模板"]);
  await expect(newSub.locator(".ow-menu-item .ow-menu-mark svg")).toHaveCount(3);
  await shot(page, info, "01-sheets-file-new-zh");

  // Open From a template dialog scoped to Sheets.
  await newSub.locator(".ow-menu-label").getByText("来自模板", { exact: true }).click();
  const templateDialog = page.getByRole("dialog", { name: "电子表格模板" });
  await expect(templateDialog).toBeVisible();
  await expect(templateDialog.locator(".office-template-card").first()).toBeVisible();
  await shot(page, info, "01-sheets-template-gallery-zh");
  await page.keyboard.press("Escape");
  await expect(templateDialog).toHaveCount(0);

  // -------------------------------------------------------------------------
  // Item 2: File > Rename works reliably without canvas focus steal
  // -------------------------------------------------------------------------
  await menu(page, "文件", "重命名");
  const titleInput = page.getByRole("textbox", { name: "文件名", exact: true });
  await expect(titleInput).toBeFocused();
  await page.waitForTimeout(350);
  await expect(titleInput).toBeFocused();
  expect(await titleInput.evaluate((el: HTMLInputElement) => ({ start: el.selectionStart, end: el.selectionEnd, len: el.value.length }))).toEqual({
    start: 0, end: "功能演示表格".length, len: "功能演示表格".length,
  });
  await shot(page, info, "02-sheets-rename-focused-zh");
  await page.keyboard.type("季度销售演示表");
  await page.keyboard.press("Enter");
  await expect(titleInput).toHaveValue("季度销售演示表");
  await savedZh(page);
  await page.reload();
  await savedZh(page);
  await expect(page.getByRole("textbox", { name: "文件名", exact: true })).toHaveValue("季度销售演示表");
  await shot(page, info, "02-sheets-renamed-persisted-zh");

  // -------------------------------------------------------------------------
  // Item 3: Insert > Chart opens range-first categorized dialog + opens Chart Editor
  // -------------------------------------------------------------------------
  await grid.click({ position: { x: 80, y: 40 } }); // A1 inside A1:D5
  await menu(page, "插入", "图表");
  const chartDialog = page.getByRole("dialog", { name: "插入图表" });
  await expect(chartDialog).toBeVisible();
  const rangeInput = chartDialog.locator("#office-chart-range-input");
  await expect(rangeInput).toHaveValue("A1:D5");
  await expect(chartDialog.locator(".office-chart-card").count()).resolves.toBeGreaterThan(20);
  await shot(page, info, "03-sheets-chart-dialog-zh");
  await chartDialog.getByRole("button", { name: "插入", exact: true }).click();
  await expect(chartDialog).toHaveCount(0);
  await expect(page.getByRole("alert")).toHaveCount(0);
  await page.waitForTimeout(600);
  await shot(page, info, "03-sheets-chart-inserted-zh");

  // Close Univer chart sidebar if open so canvas stays roomy for the rest.
  const closeChartSidebar = page.locator('[data-u-comp="sidebar"] button').first();
  if (await closeChartSidebar.isVisible().catch(() => false)) {
    await closeChartSidebar.click().catch(() => {});
  }

  // -------------------------------------------------------------------------
  // Item 4: Insert > Drawing opens Univer Pro categorized ShapeGallery
  // -------------------------------------------------------------------------
  await menu(page, "插入", "绘图");
  const shapeGallery = page.locator(".office-shape-gallery");
  await expect(shapeGallery).toBeVisible();
  await expect.poll(() => shapeGallery.locator("button").count()).toBeGreaterThan(50);
  await shot(page, info, "04-sheets-shape-gallery-zh");
  await page.keyboard.press("Escape");
  await page.keyboard.press("Escape");

  // -------------------------------------------------------------------------
  // Item 5: Insert > Checkbox & Insert > Dropdown work with ZERO validation errors!
  // -------------------------------------------------------------------------
  // Click empty cell F2 (~column 6, row 2) and insert Checkbox.
  await grid.click({ position: { x: 470, y: 60 } });
  await menu(page, "插入", "复选框");
  await page.waitForTimeout(400);
  // Click the checkbox cell to toggle it ON and check no invalid tooltip appears.
  await grid.click({ position: { x: 470, y: 60 } });
  await page.waitForTimeout(300);
  await expect(page.locator("text=无效")).toHaveCount(0);

  // Click empty cell G4 (~column 7, row 4) and insert Dropdown.
  await grid.click({ position: { x: 550, y: 105 } });
  await menu(page, "插入", "下拉列表");
  await page.waitForTimeout(500);
  await expect(page.locator("text=无效")).toHaveCount(0);
  await shot(page, info, "05-sheets-checkbox-dropdown-ok-zh");

  // Close Univer validation sidebar before continuing.
  const closeDvSidebar = page.locator('[data-u-comp="sidebar"] button').first();
  if (await closeDvSidebar.isVisible().catch(() => false)) {
    await closeDvSidebar.click().catch(() => {});
  }

  // Verify snapshot validation rules have NO leaked `operator` or `formula1: "100"`.
  const pendingSnap = page.waitForEvent("download", { timeout: 20_000 });
  await menu(page, "文件", "下载", "Univer 快照 (.univer.json)");
  const snapDownload = await pendingSnap;
  const snapshot = JSON.parse(await readFile(await snapDownload.path(), "utf8"));
  expect(resource(snapshot, "SHEET_CHART_PLUGIN").length).toBeGreaterThan(20);
  const dvRaw = resource(snapshot, "SHEET_DATA_VALIDATION_PLUGIN");
  const dvMap = JSON.parse(dvRaw || "{}") as Record<string, { type: string; operator?: unknown; formula1?: string; renderMode?: number }[]>;
  const allRules = Object.values(dvMap).flat();
  const checkboxRule = allRules.find((r) => r.type === "checkbox");
  const listRule = allRules.find((r) => r.type === "list");
  expect(checkboxRule).toBeTruthy();
  expect(checkboxRule?.operator).toBeUndefined();
  expect(checkboxRule?.formula1).toBeUndefined();
  expect(listRule).toBeTruthy();
  expect(listRule?.operator).toBeUndefined();
  expect(listRule?.formula1).toBeTruthy();
  expect(listRule?.formula1).not.toBe("100");
  // DataValidationRenderMode.CUSTOM === 2 (chip style).
  expect(listRule?.renderMode).toBe(2);

  // -------------------------------------------------------------------------
  // Items 6, 7, 8: Format > Theme (disabled), submenu & toolbar icons, Convert to table
  // -------------------------------------------------------------------------
  // First click an empty cell (A15, well below the data table and clear of the floating chart) — Convert to table must be DISABLED!
  await grid.click({ position: { x: 80, y: 360 } });
  await page.getByRole("menubar").getByRole("menuitem", { name: "格式", exact: true }).click();
  await expect(page.getByRole("menuitem", { name: "主题", exact: true })).toHaveAttribute("aria-disabled", "true");
  const convertItem = page.locator(".ow-menu:not(.nested) .ow-menu-item").filter({ hasText: "转换为表格" });
  await expect(convertItem).toBeVisible();
  await expect(convertItem).toHaveAttribute("aria-disabled", "true");
  // Verify Font size now has an icon too!
  await expect(page.locator(".ow-menu:not(.nested) .ow-menu-item").filter({ hasText: "字号" }).locator(".ow-menu-mark svg")).toHaveCount(1);
  await shot(page, info, "06-08-sheets-format-disabled-empty-zh");

  // Hover Format > Text & Format > Alignment to verify all submenu icons!
  await page.getByRole("menu").locator(".ow-menu-label").getByText("文本", { exact: true }).hover();
  await expect(page.locator(".ow-menu.nested .ow-menu-item .ow-menu-mark svg")).toHaveCount(4);
  await shot(page, info, "07-sheets-format-text-icons-zh");
  await page.keyboard.press("Escape");
  await page.getByRole("menu").locator(".ow-menu-label").getByText("对齐", { exact: true }).hover();
  await expect(page.locator(".ow-menu.nested .ow-menu-item .ow-menu-mark svg")).toHaveCount(6);
  await shot(page, info, "07-sheets-format-align-icons-zh");
  await page.keyboard.press("Escape");
  await page.keyboard.press("Escape");

  // Toolbar dropdown icons check (Borders dropdown).
  await page.getByRole("button", { name: "边框", exact: true }).click();
  await expect(page.locator(".ow-list .ow-list-item .ow-list-mark svg")).toHaveCount(10);
  await shot(page, info, "07-sheets-toolbar-borders-icons-zh");
  await page.keyboard.press("Escape");

  // Now select data cell A2 inside A1:D5 — Convert to table must be ENABLED and cancelling must show ZERO alerts!
  await grid.click({ position: { x: 80, y: 60 } });
  await page.getByRole("menubar").getByRole("menuitem", { name: "格式", exact: true }).click();
  await expect(page.locator(".ow-menu:not(.nested) .ow-menu-item").filter({ hasText: "转换为表格" })).not.toHaveAttribute("aria-disabled", "true");
  await shot(page, info, "08-sheets-convert-table-enabled-zh");
  await page.locator(".ow-menu:not(.nested) .ow-menu-label").getByText("转换为表格", { exact: true }).click();
  // Cancel the SDK table selector dialog and confirm NO false error banner appears!
  await page.waitForTimeout(300);
  const cancelBtn = page.locator('[role="dialog"] button').filter({ hasText: /取消|Cancel/ }).first();
  if (await cancelBtn.isVisible().catch(() => false)) {
    await cancelBtn.click();
  } else {
    await page.keyboard.press("Escape");
  }
  await page.waitForTimeout(300);
  await expect(page.getByRole("alert")).toHaveCount(0);

  // -------------------------------------------------------------------------
  // Item 9: Format > Alternating colors Google Sheets-style right-side panel
  // -------------------------------------------------------------------------
  await grid.click({ position: { x: 80, y: 40 } }); // A1
  await page.keyboard.press("Shift+ArrowRight");
  await page.keyboard.press("Shift+ArrowRight");
  await page.keyboard.press("Shift+ArrowDown");
  await page.keyboard.press("Shift+ArrowDown");
  await page.keyboard.press("Shift+ArrowDown");
  await menu(page, "格式", "交替颜色");
  const altPanel = page.getByTestId("office-alt-colors-panel");
  await expect(altPanel).toBeVisible();
  await expect(altPanel.locator(".office-alt-grid .office-alt-swatch")).toHaveCount(12);
  // Pick the green palette (index 2) and toggle Footer on.
  await altPanel.locator(".office-alt-grid .office-alt-swatch").nth(2).click();
  await altPanel.getByLabel("页脚").check();
  await page.waitForTimeout(250);
  await shot(page, info, "09-sheets-alternating-colors-range-zh");
  // Remove alternating colors cleanly before converting the range to a Table.
  await altPanel.getByRole("button", { name: "移除交替颜色", exact: true }).click();
  await expect(altPanel).toHaveCount(0);

  // Now convert A1:D5 into a real Univer Sheet Table, then verify:
  // (a) Format > Convert to table becomes disabled inside the table
  // (b) Format > Alternating colors detects the table & shows Univer Sheet Table themes!
  await grid.click({ position: { x: 80, y: 40 } });
  await menu(page, "格式", "转换为表格");
  await page.waitForTimeout(300);
  const confirmTableBtn = page.locator('[role="dialog"] button').filter({ hasText: /确定|确认|Confirm|OK/ }).first();
  if (await confirmTableBtn.isVisible().catch(() => false)) {
    await confirmTableBtn.click();
    await page.waitForTimeout(500);
    await grid.click({ position: { x: 80, y: 60 } });
    await page.getByRole("menubar").getByRole("menuitem", { name: "格式", exact: true }).click();
    await expect(page.locator(".ow-menu:not(.nested) .ow-menu-item").filter({ hasText: "转换为表格" })).toHaveAttribute("aria-disabled", "true");
    await page.locator(".ow-menu:not(.nested) .ow-menu-label").getByText("交替颜色", { exact: true }).click();
    await expect(altPanel).toBeVisible();
    await expect(altPanel.locator(".office-alt-hint")).toBeVisible();
    await altPanel.locator(".office-alt-grid .office-alt-swatch").nth(1).click();
    await shot(page, info, "09-sheets-alternating-colors-table-zh");
    await altPanel.getByRole("button", { name: "完成", exact: true }).click();
    await expect(altPanel).toHaveCount(0);
  }

  // -------------------------------------------------------------------------
  // Item 10: Tools menu icons & active capabilities + Sheets Spelling panel
  // -------------------------------------------------------------------------
  await page.getByRole("menubar").getByRole("menuitem", { name: "工具", exact: true }).click();
  const toolsMenu = page.locator(".ow-menu:not(.nested)");
  await expect(toolsMenu.getByRole("menuitem", { name: "拼写检查", exact: true })).not.toHaveAttribute("aria-disabled", "true");
  await expect(toolsMenu.getByRole("menuitem", { name: "通知设置", exact: true })).not.toHaveAttribute("aria-disabled", "true");
  await expect(toolsMenu.getByRole("menuitem", { name: "翻译电子表格", exact: true })).not.toHaveAttribute("aria-disabled", "true");
  await expect(toolsMenu.getByRole("menuitem", { name: "无障碍", exact: true })).toHaveAttribute("aria-disabled", "true");
  // Every item in Tools has an icon.
  const toolCount = await toolsMenu.locator(".ow-menu-item").count();
  await expect(toolsMenu.locator(".ow-menu-item .ow-menu-mark svg")).toHaveCount(toolCount);
  await shot(page, info, "10-sheets-tools-menu-zh");

  await page.route("**/workspace-api/capabilities?availability=*office.sheet.proofread*", (route) => route.fulfill({
    json: [{ id: "office.sheet.proofread", availability: { state: "ready" } }],
  }));
  await page.route("**/workspace-api/capabilities/office.sheet.proofread", (route) => route.fulfill({
    json: {
      applied: false,
      sheet: "Sheet1",
      revision: 1,
      changed: true,
      suggestions: [
        { id: "sp-1", sheet: "Sheet1", cell: "A2", category: "spelling", original: "1月", replacement: "一月", explanation: "建议统一月份书写格式。" },
        { id: "sp-2", sheet: "Sheet1", cell: "B1", category: "clarity", original: "华东", replacement: "华东区", explanation: "补充区域后缀更清晰。" },
      ],
    },
  }));
  await toolsMenu.getByRole("menuitem", { name: "拼写检查", exact: true }).click();
  const proofPanel = page.getByTestId("office-proofread-panel");
  await expect(proofPanel).toBeVisible();
  await expect(proofPanel.getByTestId("proofread-counter")).toHaveText("1 / 2");
  await expect(proofPanel.locator(".office-proofread-active .office-proofread-location")).toHaveText("A2");
  await shot(page, info, "10-sheets-spelling-panel-zh");
  await proofPanel.getByRole("button", { name: "关闭", exact: true }).click();
  await expect(proofPanel).toHaveCount(0);
});

test("Cross-Office audit in Chinese: Docs, Slides, Base, Board and PDF (New, Rename, ShapeGallery, TableGridPicker, Slides Spelling)", async ({ page, request }, info) => {
  test.setTimeout(180_000);
  await setLanguage(request, "zh-CN");

  // 1. Docs: File > New (3 entries) + Rename
  const doc = await (await request.post(`${SERVER}/workspace-api/capabilities/office.document.create`, {
    data: { kind: "doc", name: "测试文档", text: "产品发布计划" },
  })).json() as { id: string };
  await page.goto(`/#/file/${doc.id}`);
  await savedZh(page);
  await page.getByRole("menubar").getByRole("menuitem", { name: "文件", exact: true }).click();
  await page.getByRole("menu").locator(".ow-menu-label").getByText("新建", { exact: true }).hover();
  await expect(page.locator(".ow-menu.nested .ow-menu-label")).toHaveText(["文档", "秘书帮忙", "来自模板"]);
  await shot(page, info, "01-docs-file-new-zh");
  await page.keyboard.press("Escape");
  await page.keyboard.press("Escape");

  // 2. Slides: File > New (3 entries), Rename, Toolbar Shape split button -> ShapeGallery, Tools > Spelling
  const deck = await (await request.post(`${SERVER}/workspace-api/capabilities/office.document.create`, {
    data: { kind: "slide", name: "季度汇报", slides: [{ title: "Quartely review", body: "Key highlights", notes: "Remeber metrics" }] },
  })).json() as { id: string };
  await page.goto(`/#/file/${deck.id}`);
  await savedZh(page);
  await page.getByRole("menubar").getByRole("menuitem", { name: "文件", exact: true }).click();
  await page.getByRole("menu").locator(".ow-menu-label").getByText("新建", { exact: true }).hover();
  await expect(page.locator(".ow-menu.nested .ow-menu-label")).toHaveText(["演示文稿", "秘书帮忙", "来自模板"]);
  await shot(page, info, "01-slides-file-new-zh");
  await page.keyboard.press("Escape");
  await page.keyboard.press("Escape");

  // Rename in Slides
  await menu(page, "文件", "重命名");
  const slideTitle = page.getByRole("textbox", { name: "文件名", exact: true });
  await expect(slideTitle).toBeFocused();
  await page.keyboard.type("年度业务汇报");
  await page.keyboard.press("Enter");
  await expect(slideTitle).toHaveValue("年度业务汇报");

  // Toolbar Shape dropdown opens Univer ShapeGallery (without text boxes).
  await page.getByRole("button", { name: "形状: 更多选项", exact: true }).click();
  await expect(page.locator(".office-shape-gallery")).toBeVisible();
  await shot(page, info, "04-slides-shape-gallery-zh");
  await page.keyboard.press("Escape");

  // Slides Tools > Spelling
  await page.route("**/workspace-api/capabilities?availability=*office.slide.proofread*", (route) => route.fulfill({
    json: [{ id: "office.slide.proofread", availability: { state: "ready" } }],
  }));
  await page.route("**/workspace-api/capabilities/office.slide.proofread", (route) => route.fulfill({
    json: {
      applied: false,
      revision: 1,
      changed: true,
      suggestions: [
        { id: "sl-1", slideId: "slide-1", slideNumber: 1, elementId: "el-1", category: "spelling", original: "Quartely", replacement: "Quarterly", explanation: "拼写修正。" },
        { id: "sl-2", slideId: "slide-1", slideNumber: 1, elementId: "__notes__", category: "spelling", original: "Remeber", replacement: "Remember", explanation: "备注拼写修正。" },
      ],
    },
  }));
  await menu(page, "工具", "拼写检查");
  const slideProof = page.getByTestId("office-proofread-panel");
  await expect(slideProof).toBeVisible();
  await expect(slideProof.getByTestId("proofread-counter")).toHaveText("1 / 2");
  await expect(slideProof.locator(".office-proofread-active .office-proofread-location")).toHaveText("第 1 页");
  await shot(page, info, "10-slides-spelling-panel-zh");
  await slideProof.getByRole("button", { name: "关闭", exact: true }).click();

  // 3. PDF: File > New (3 entries), Insert > Table interactive grid, Tools icons
  await page.goto("/#/pdf");
  await page.getByRole("button", { name: /空白 PDF|Blank PDF/ }).click();
  await savedZh(page);
  await page.getByRole("menubar").getByRole("menuitem", { name: "文件", exact: true }).click();
  await page.getByRole("menu").locator(".ow-menu-label").getByText("新建", { exact: true }).hover();
  await expect(page.locator(".ow-menu.nested .ow-menu-label")).toHaveText(["PDF", "秘书帮忙", "来自模板"]);
  await page.keyboard.press("Escape");
  await page.keyboard.press("Escape");

  await menu(page, "插入", "表格");
  await expect(page.locator(".office-table-picker")).toBeVisible();
  await page.locator('.office-table-cell[data-row="3"][data-col="4"]').hover();
  await expect(page.locator(".office-table-size")).toHaveText("4 × 3");
  await shot(page, info, "04-pdf-table-picker-zh");
  await page.keyboard.press("Escape");
  await page.keyboard.press("Escape");

  await page.getByRole("menubar").getByRole("menuitem", { name: "工具", exact: true }).click();
  const pdfTools = page.locator(".ow-menu:not(.nested)");
  const pdfToolCount = await pdfTools.locator(".ow-menu-item").count();
  await expect(pdfTools.locator(".ow-menu-item .ow-menu-mark svg")).toHaveCount(pdfToolCount);
  await shot(page, info, "07-pdf-tools-icons-zh");
  await page.keyboard.press("Escape");

  // 4. Smart Tables (Base) & Whiteboard (Board): File > New (3 entries each)
  for (const [kind, expectedLabel] of [["base", "智能表格"], ["board", "白板"]] as const) {
    const file = await (await request.post(`${SERVER}/workspace-api/capabilities/office.document.create`, {
      data: { kind, name: `测试${expectedLabel}` },
    })).json() as { id: string };
    await page.goto(`/#/file/${file.id}`);
    await savedZh(page);
    await page.getByRole("menubar").getByRole("menuitem", { name: "文件", exact: true }).click();
    await page.getByRole("menu").locator(".ow-menu-label").getByText("新建", { exact: true }).hover();
    await expect(page.locator(".ow-menu.nested .ow-menu-label")).toHaveText([expectedLabel, "秘书帮忙", "来自模板"]);
    await page.keyboard.press("Escape");
    await page.keyboard.press("Escape");
  }
});
