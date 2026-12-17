import { expect, test } from "@playwright/test";
import { readFile } from "node:fs/promises";
import { cell, saved, menu, downloadSnapshot, startEmpty, openDriveDocument } from "./support/workspace";

// Office files in and out, through the workspace server.
test.beforeEach(startEmpty);

test("opens an uploaded file with an editor and exports a board as PowerPoint", async ({ page, request }) => {
  const status = await request.get("/workspace-api/server").then((response) => response.json());
  expect(status.ok).toBe(true);
  await page.goto("/#/files");
  await page.getByLabel("File upload").setInputFiles({
    name: "stock.csv", mimeType: "text/csv", buffer: Buffer.from("Item,Quantity\nPens,82\nCards,42\n"),
  });
  // The upload stays as it is; editing creates a collaborative copy converted on the server.
  await cell(page, "stock.csv").dblclick();
  await expect(page.locator(".dv-paper pre")).toContainText("Pens,82");
  await page.getByTestId("drive-preview-edit-btn").click();
  await page.getByRole("button", { name: "Create copy & edit" }).click();
  await expect(page.getByLabel("File name")).toHaveValue("stock");
  // Before the first save the editor loads and the server converts the file, which a busy machine takes longer over.
  await saved(page, 20_000);
  const converted = await downloadSnapshot(page);
  const sheet = converted.data.sheets[converted.data.sheetOrder[0]];
  expect(sheet.cellData[2][0].v).toBe("Cards");
  await page.goto("/#/files");
  await expect(cell(page, "stock.csv")).toBeVisible();
  await expect(cell(page, "stock")).toBeVisible();

  // With "Convert uploads" on, an Office file becomes an editor file as it arrives.
  await page.getByRole("button", { name: "Settings" }).click();
  await page.getByLabel(/Convert uploads/).check();
  await page.getByRole("button", { name: "OK", exact: true }).click();
  await page.getByLabel("File upload").setInputFiles("tests/fixtures/prices.xlsx");
  await expect(cell(page, "prices")).toBeVisible();
  await expect(cell(page, "prices.xlsx")).toHaveCount(0);
  const editor = await openDriveDocument(cell(page, "prices"));
  // Its first opening converts it, as above.
  await saved(editor, 20_000);
  const prices = await downloadSnapshot(editor);
  await editor.close();
  expect(prices.kind).toBe("sheet");
  expect(prices.data.sheets[prices.data.sheetOrder[0]].cellData[1][0].v).toBe("Pens");

  // A board is converted by the workspace server itself; an empty one has nothing to convert.
  await page.goto("/#/board");
  await page.getByRole("button", { name: /Blank whiteboard/ }).click();
  await saved(page);
  await menu(page, "File", "Download", "Microsoft PowerPoint (.pptx)");
  await expect(page.getByRole("alert")).toContainText("nothing to export");
  await page.locator(".univer-host").getByRole("button", { name: "Text", exact: true }).click();
  await page.mouse.click(700, 450);
  await page.keyboard.type("Launch plan");
  await page.keyboard.press("Escape");
  await page.mouse.click(1000, 700);
  await saved(page);
  // Without a server license the SDK allows ten exports a month; the export is checked while quota remains.
  if (status.modules.exchange?.exportQuota?.remaining !== 0) {
    const pending = page.waitForEvent("download");
    await menu(page, "File", "Download", "Microsoft PowerPoint (.pptx)");
    const deck = await pending;
    expect(deck.suggestedFilename()).toBe("Untitled whiteboard.pptx");
    expect((await readFile(await deck.path())).subarray(0, 2).toString()).toBe("PK");
  }
});

test("imports and exports Office files through the workspace server", async ({ page, request }) => {
  const status = await request.get("/workspace-api/server").then((response) => response.json());
  expect(status.ok).toBe(true);
  await page.goto("/#/sheet");
  await page.getByRole("button", { name: /Blank spreadsheet/ }).click();
  await saved(page);

  // Import converts the file on the server and opens the result as a new spreadsheet named after it.
  const chooser = page.waitForEvent("filechooser");
  await menu(page, "File", "Import");
  await (await chooser).setFiles({
    name: "stock.csv", mimeType: "text/csv", buffer: Buffer.from("Item,Quantity\nPens,82\nCards,42\n"),
  });
  await expect(page.getByLabel("File name")).toHaveValue("stock");
  // Before the first save the editor loads and the server converts the file, which a busy machine takes longer over.
  await saved(page, 20_000);
  const imported = await downloadSnapshot(page);
  const sheet = imported.data.sheets[imported.data.sheetOrder[0]];
  expect(sheet.cellData[1][0].v).toBe("Pens");
  expect(Number(sheet.cellData[2][1].v)).toBe(42);

  // Without a server license the SDK allows ten exports a month; the export is checked while quota remains.
  if (status.modules.exchange?.exportQuota?.remaining !== 0) {
    const pending = page.waitForEvent("download");
    await menu(page, "File", "Download", "Microsoft Excel (.xlsx)");
    const file = await pending;
    expect(file.suggestedFilename()).toBe("stock.xlsx");
    expect((await readFile(await file.path())).subarray(0, 2).toString()).toBe("PK");
  }
  await expect(page.getByRole("alert")).toHaveCount(0);
});

test("imports an Excel workbook with a chart and displays the chart in preview, copy-and-edit, and File › Import", async ({ page }, info) => {
  test.setTimeout(120_000);
  const warnings: string[] = [];
  page.on("console", (msg) => {
    const text = msg.text();
    if (/chart header configuration is invalid|cannot find unit|unit.*not found/i.test(text)) warnings.push(text);
  });

  // 1. Upload .xlsx with a chart in Drive and inspect read-only preview.
  await page.goto("/#/files");
  await page.getByLabel("File upload").setInputFiles("tests/fixtures/sales-chart.xlsx");
  await cell(page, "sales-chart.xlsx").dblclick();
  await expect(page.locator('.dv-office-host canvas[id^="univer-sheet-main-canvas_"]')).toBeVisible({ timeout: 30_000 });
  await page.waitForTimeout(1500);
  expect(warnings).toEqual([]);
  await info.attach("xlsx-chart-preview", { body: await page.screenshot(), contentType: "image/png" });

  // 2. Create collaborative copy & edit from preview: chart unitId must be rebound to the new Drive file ID.
  await page.getByTestId("drive-preview-edit-btn").click();
  await page.getByRole("button", { name: "Create copy & edit" }).click();
  await expect(page.getByLabel("File name")).toHaveValue("sales-chart");
  await saved(page, 30_000);
  const copyId = new URL(page.url()).hash.split("/")[2];
  const copySnap = await downloadSnapshot(page);
  const copySheetId = copySnap.data.sheetOrder[0];
  const copyDrawingRes = copySnap.data.resources.find((r: { name: string }) => r.name === "SHEET_DRAWING_PLUGIN");
  const copyChartRes = copySnap.data.resources.find((r: { name: string }) => r.name === "SHEET_CHART_PLUGIN");
  expect(copyDrawingRes).toBeTruthy();
  expect(copyChartRes).toBeTruthy();
  const copyDrawings = JSON.parse(copyDrawingRes.data)[copySheetId]?.data ?? {};
  const copyChartEntries = JSON.parse(copyChartRes.data)[copySheetId] ?? [];
  expect(Object.keys(copyDrawings).length).toBeGreaterThan(0);
  expect(copyChartEntries.length).toBeGreaterThan(0);
  for (const drawing of Object.values(copyDrawings) as { unitId?: string }[]) {
    expect(drawing.unitId).toBe(copyId);
  }
  expect(copyChartEntries[0].rangeInfo?.rangeInfo?.unitId).toBe(copyId);
  await page.waitForTimeout(1500);
  expect(warnings).toEqual([]);
  await info.attach("xlsx-chart-editor", { body: await page.screenshot(), contentType: "image/png" });

  // 3. Also verify File › Import inside Sheets rebinds and renders the chart cleanly.
  const chooser = page.waitForEvent("filechooser");
  await menu(page, "File", "Import");
  await (await chooser).setFiles("tests/fixtures/sales-chart.xlsx");
  await saved(page, 30_000);
  const importedId = new URL(page.url()).hash.split("/")[2];
  expect(importedId).not.toBe(copyId);
  const importedSnap = await downloadSnapshot(page);
  const importedSheetId = importedSnap.data.sheetOrder[0];
  const importedDrawings = JSON.parse(importedSnap.data.resources.find((r: { name: string }) => r.name === "SHEET_DRAWING_PLUGIN").data)[importedSheetId]?.data ?? {};
  const importedCharts = JSON.parse(importedSnap.data.resources.find((r: { name: string }) => r.name === "SHEET_CHART_PLUGIN").data)[importedSheetId] ?? [];
  expect(Object.keys(importedDrawings).length).toBeGreaterThan(0);
  expect(importedCharts.length).toBeGreaterThan(0);
  for (const drawing of Object.values(importedDrawings) as { unitId?: string }[]) {
    expect(drawing.unitId).toBe(importedId);
  }
  expect(importedCharts[0].rangeInfo?.rangeInfo?.unitId).toBe(importedId);
  await page.waitForTimeout(1500);
  expect(warnings).toEqual([]);
  await expect(page.getByRole("alert")).toHaveCount(0);
});
