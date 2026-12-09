import { expect, test } from "@playwright/test";
import { readFile } from "node:fs/promises";
import { cell, saved, menu, downloadSnapshot, startEmpty } from "./support/workspace";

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
  await cell(page, "prices").dblclick();
  // Its first opening converts it, as above.
  await saved(page, 20_000);
  const prices = await downloadSnapshot(page);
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
