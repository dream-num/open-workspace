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
