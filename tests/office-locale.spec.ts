import { expect, test } from "@playwright/test";
import { saved, startEmpty, tool } from "./support/workspace";

/*
 * Office in every locale (G6), as a person sees it: File › Settings shows the document's own locale, the same for
 * everyone; the content language is saved on the document and set on the editor; what Univer does not apply yet is
 * shown disabled with the reason; a spreadsheet made by a CSV import says how the file was read. GAT-19, GAT-20,
 * GAT-21, GAT-22; GLB-035, GLB-036, GLB-041.
 */
test.beforeEach(startEmpty);

async function openSettings(page: import("@playwright/test").Page) {
  await page.getByRole("menubar").getByRole("menuitem", { name: "File", exact: true }).click();
  await page.getByRole("menuitem", { name: "Settings", exact: true }).click();
  return page.getByRole("dialog", { name: "Settings for this spreadsheet" });
}

test("File › Settings shows a spreadsheet's own locale and keeps a changed content language on it (GAT-19, GAT-21, GAT-22)", async ({ page, request }) => {
  test.setTimeout(90_000);
  await page.setViewportSize({ width: 1440, height: 900 });
  const book = await tool(request, "office_document_create", { kind: "sheet", name: "Budget", rows: [["Item", "Cost"], ["Paper", 1.5]] });
  await page.goto(`/#/file/${book.id}`);
  await saved(page);

  const dialog = await openSettings(page);
  const language = dialog.getByLabel("Language of the content", { exact: true });
  await expect(language).toHaveValue("en-US");
  await expect(dialog.getByLabel("Locale", { exact: true })).toHaveValue("en-US");
  // The calculation time zone is kept and shown, not offered: Univer does not apply it yet.
  const zone = dialog.getByLabel("Time zone", { exact: true });
  await expect(zone).toBeDisabled();
  await expect(zone).toHaveAccessibleDescription(/NOW\(\) and TODAY\(\) follow the time zone of the browser or server/);
  await expect(dialog.locator("output")).toHaveText("1900");
  await expect(dialog.getByLabel("Right-to-left content", { exact: true })).toBeDisabled();
  await test.info().attach("document-settings", { contentType: "image/png", body: await dialog.screenshot() });

  await language.fill("de-DE");
  await dialog.getByRole("button", { name: "Save settings", exact: true }).click();
  await expect(dialog).toBeHidden();
  const settings = await tool(request, "office_document_locale_get", { id: book.id });
  expect([settings.contentLanguage, settings.version]).toEqual(["de-DE", 2]);
  // Nothing in the spreadsheet was rewritten.
  expect((await tool(request, "office_sheet_read", { id: book.id })).values).toEqual([["Item", "Cost"], ["Paper", 1.5]]);

  // Opened again, the editor carries the document's language for spelling, fonts and screen readers.
  await page.reload();
  await saved(page);
  await expect(page.locator("[lang='de-DE']").first()).toBeAttached();
  await expect((await openSettings(page)).getByLabel("Language of the content", { exact: true })).toHaveValue("de-DE");
});

test("a spreadsheet made by a CSV import says how the file was read (GAT-20)", async ({ page, request }) => {
  test.setTimeout(90_000);
  await page.setViewportSize({ width: 1440, height: 900 });
  const imported = await tool(request, "office_sheet_import", {
    text: "Kunde;Code;Betrag;Datum\nMüller;00123;1,5;01/02/2026\n", name: "Kunden", dateOrder: "DMY",
  });
  await page.goto(`/#/file/${imported.file.id}`);
  await saved(page);
  const dialog = await openSettings(page);
  await expect(dialog.getByRole("note")).toHaveText("Imported from a CSV file read as utf-8, fields split at ;, decimals after ,, dates in the order DMY.");
  // The code keeps its leading zeros and the amount is a number.
  expect((await tool(request, "office_sheet_read", { id: imported.file.id })).values[1]).toEqual(["Müller", "00123", 1.5, 46054]);
});
