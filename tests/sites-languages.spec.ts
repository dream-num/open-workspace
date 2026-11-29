import { readFile } from "node:fs/promises";
import { test, expect, type APIRequestContext } from "@playwright/test";

/*
 * A Site in several languages, as people meet it (G8, GAT-29; docs/design/sites.md, "Languages"): its editor declares
 * the languages in Settings, a visitor reads the published Site in one of them, chooses another above the frame and is
 * served that language's page, marked with its language, and bound values are shown in the page's language while the
 * values themselves stay typed. The rules, both databases and the refusals are in apps/api/src/sites-languages.test.ts.
 */

const capability = async <T,>(request: APIRequestContext, id: string, input: object): Promise<T> => {
  const response = await request.post(`/workspace-api/capabilities/${id}`, { data: input });
  expect(response.ok(), `${id}: ${await response.text()}`).toBe(true);
  return response.json() as Promise<T>;
};

test("an editor declares a Site's languages, and a visitor reads it in English or French with bound values in that language (GAT-29)", async ({ page, request }) => {
  test.slow();
  const tag = Date.now().toString(36);
  // 46350 is 24 November 2026 in the workbook's 1900 date system.
  const loans = await capability<{ id: string }>(request, "office.document.create", { kind: "sheet", name: `Loans ${tag}`, rows: [["Device", "Price", "Due"], ["Laptop", 1234.5, 46350]] });
  const list = "<div data-workspace-list=\"loans\"></div>";
  const site = await capability<{ id: string; version: number }>(request, "sites.project.create", { name: `Loans ${tag}`, files: [
    { path: "index.html", content: `<!doctype html><html><head><title>Loans</title></head><body><h1>Loans</h1>${list}</body></html>` },
    { path: "fr-FR/index.html", content: `<!doctype html><html><head><title>Prêts</title></head><body><h1>Prêts</h1>${list}</body></html>` },
  ] });

  // The editor declares English and French in Settings › Languages, English the default.
  await page.goto(`/#/file/${site.id}`);
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  const settings = page.getByRole("dialog", { name: "Settings" });
  await settings.getByRole("button", { name: "Languages", exact: true }).click();
  await settings.getByRole("checkbox", { name: /English/ }).check();
  await settings.getByRole("checkbox", { name: /Français/ }).check();
  await settings.getByLabel("Default language").selectOption("en-US");
  await settings.getByLabel("Pages in other languages").selectOption("prefix");
  await settings.getByRole("button", { name: "Save", exact: true }).click();
  await expect(settings).toBeHidden();
  const project = await capability<{ version: number; languages: unknown }>(request, "sites.project.get", { site: site.id });
  expect(project.languages).toEqual({ supported: ["en-US", "fr-FR"], default: "en-US", routing: "prefix" });

  await capability(request, "sites.binding.create", { site: site.id, baseVersion: project.version, binding: {
    name: "loans", source: loans.id, target: { range: "A1:C2" }, fields: [{ header: "Device" }, { header: "Price", type: "number" }, { header: "Due", type: "date" }],
  } });
  const address = `loans-${site.id.slice(0, 12)}`;
  await capability(request, "sites.release.publish", { site: site.id, address });

  // The visitor's own language is English: the default page, marked as English, with values written the English way.
  await page.goto(`/s/${address}`);
  const content = page.locator("iframe.ss-frame").contentFrame();
  await expect(content.locator("html")).toHaveAttribute("lang", "en-US");
  await expect(content.locator("html")).toHaveAttribute("dir", "ltr");
  const rows = content.locator('[data-workspace-list="loans"]').getByRole("row");
  await expect(rows.nth(1)).toHaveText("Laptop1,234.5Nov 24, 2026");
  // The value itself stays as it is, whatever is shown.
  await expect(rows.nth(1).getByRole("cell").nth(2)).toHaveAttribute("data-value", "2026-11-24");

  // Choosing French above the frame serves the French page, and the same values written the French way.
  const choice = page.getByLabel("Language of this Site");
  await expect(choice.getByRole("option")).toHaveCount(2);
  await choice.selectOption("fr-FR");
  await expect(content.getByRole("heading", { name: "Prêts" })).toBeVisible();
  await expect(content.locator("html")).toHaveAttribute("lang", "fr-FR");
  await expect(rows.nth(1).getByRole("cell").nth(1)).toHaveText(/^1[\u202f\u00a0 ]234,5$/);
  await expect(rows.nth(1).getByRole("cell").nth(2)).toHaveText("24 nov. 2026");
  await expect(rows.nth(1).getByRole("cell").nth(2)).toHaveAttribute("data-value", "2026-11-24");
});

test("GAT-23: a visitor's RTL Site isolates bound text and downloads the original values", async ({ page, request }, info) => {
  const tag = Date.now().toString(36);
  const names = ["PO-42 (مراجعة)", "گزارش (PO-43)"];
  const sheet = await capability<{ id: string }>(request, "office.document.create", {
    kind: "sheet", name: `Mixed records ${tag}`, rows: [["Reference", "Amount"], [names[0], 1234.5], [names[1], 680]],
  });
  const site = await capability<{ id: string; version: number }>(request, "sites.project.create", {
    name: `Regional records ${tag}`, files: [{ path: "index.html",
      content: '<h1>Records</h1><div data-workspace-list="records"></div><button data-workspace-download="records">CSV</button>' }],
  });
  const version = await capability<{ version: number }>(request, "sites.draft.update", { site: site.id, baseVersion: site.version,
    settings: { languages: { supported: ["en-US", "ar-SA", "fa-IR"], default: "en-US", routing: "single" } } });
  await capability(request, "sites.binding.create", { site: site.id, baseVersion: version.version, binding: {
    name: "records", source: sheet.id, target: { range: "A1:B3" }, allow: { download: true },
    fields: [{ header: "Reference" }, { header: "Amount", type: "number" }],
  } });
  const address = `records-${site.id.slice(0, 12)}`;
  await capability(request, "sites.release.publish", { site: site.id, address });
  await page.goto(`/s/${address}`);
  const frame = page.locator("iframe.ss-frame").contentFrame();
  const rows = frame.getByRole("row");
  for (const locale of ["ar-SA", "fa-IR", "en-US"]) {
    const direction = locale === "en-US" ? "ltr" : "rtl";
    await page.getByLabel("Language of this Site").selectOption(locale);
    await expect(frame.locator("html")).toHaveAttribute("lang", locale);
    await expect(frame.locator("html")).toHaveAttribute("dir", direction);
    await expect(page.locator("html")).toHaveAttribute("dir", "ltr");
    const headers = rows.first().getByRole("columnheader");
    await expect(headers.nth(0).getByText("Reference", { exact: true })).toHaveCSS("direction", "ltr");
    const reference = await headers.nth(0).boundingBox();
    const amount = await headers.nth(1).boundingBox();
    expect(reference && amount && reference.x > amount.x).toBe(direction === "rtl");
    for (const [index, value] of names.entries()) {
      const cell = rows.nth(index + 1).getByRole("cell").first();
      await expect(cell).toHaveAttribute("data-value", value);
      const text = cell.getByText(value, { exact: true });
      await expect(text).toHaveCSS("direction", index ? "rtl" : "ltr");
      await expect(text).toHaveCSS("unicode-bidi", "isolate");
      const [first, last] = await text.evaluate(element => {
        const value = element.firstChild!;
        const position = (start: number) => {
          const range = document.createRange();
          range.setStart(value, start);
          range.setEnd(value, start + 1);
          return range.getBoundingClientRect().x;
        };
        return [position(0), position(value.textContent!.length - 1)];
      });
      expect(first < last).toBe(index === 0);
    }
    const shownAmount = await page.evaluate(tag => new Intl.NumberFormat(tag).format(1234.5), locale);
    const number = rows.nth(1).getByRole("cell").nth(1);
    await expect(number).toHaveText(shownAmount);
    await expect(number).toHaveAttribute("data-value", "1234.5");
    if (locale === "ar-SA") await info.attach("Arabic bound records", { body: await frame.getByRole("table").screenshot(), contentType: "image/png" });
    const download = page.waitForEvent("download");
    await frame.getByRole("button", { name: "CSV" }).click();
    const saved = await (await download).path();
    expect(await readFile(saved!, "utf8")).toBe(`Reference,Amount\r\n${names[0]},1234.5\r\n${names[1]},680\r\n`);
  }
});
