import { test, expect, type APIRequestContext } from "@playwright/test";

/*
 * A Site bound to a sheet, live (S3; docs/design/sites.md, section 5): with the published page open, a change in the
 * sheet reaches the page without a reload; values typed into a form that tries them are worked out by the sheet's
 * formulas before anything is saved; and a record the page adds reaches the sheet and the page's own list once
 * (SAT-07, SAT-15 step 2). The rules, both databases and the refusals are in apps/api/src/sites-live.test.ts.
 */

const capability = async <T,>(request: APIRequestContext, id: string, input: object): Promise<T> => {
  const response = await request.post(`/workspace-api/capabilities/${id}`, { data: input });
  expect(response.ok(), `${id}: ${await response.text()}`).toBe(true);
  return response.json() as Promise<T>;
};

test("the open page follows the sheet without a reload, tries values unsaved, and adds a record once (SAT-07, SAT-15 step 2)", async ({ page, request }) => {
  test.slow();
  const tag = Date.now().toString(36);
  const quotes = await capability<{ id: string }>(request, "office.document.create", {
    kind: "sheet", name: `Quotes ${tag}`, rows: [["Device", "Days", "Rate", "Cost"], ["Laptop", 2, 10, "=B2*C2"]],
  });
  const site = await capability<{ id: string; version: number }>(request, "sites.project.create", {
    name: `Equipment Quotes ${tag}`,
    files: [{ path: "index.html", content: "<!doctype html><html><head><title>Quotes</title></head><body><h1>Quotes</h1><div data-workspace-list=\"quotes\"></div><form data-workspace-form=\"quotes\" data-workspace-try></form></body></html>" }],
  });
  await capability(request, "sites.binding.create", { site: site.id, baseVersion: site.version, binding: {
    name: "quotes", source: quotes.id, target: { range: "A1:D2" }, operations: ["list", "append"],
    fields: [{ header: "Device", required: true }, { header: "Days", type: "number" }, { header: "Rate", type: "number" }, { header: "Cost", type: "number", writable: false }],
  } });
  const address = `quotes-${site.id.slice(0, 12)}`;
  await capability(request, "sites.release.publish", { site: site.id, address });

  await page.goto(`/s/${address}`);
  const content = page.locator("iframe.ss-frame").contentFrame();
  const list = content.locator('[data-workspace-list="quotes"]');
  await expect(list.getByRole("row")).toHaveText(["DeviceDaysRateCost", "Laptop21020"]);

  // The sheet changes while the page stays open: the list shows the new value, worked out by the sheet, without a reload.
  let loads = 0;
  page.on("load", () => { loads++; });
  await capability(request, "office.sheet.write", { id: quotes.id, cell: "B2", rows: [[5]] });
  await expect(list.getByRole("row")).toHaveText(["DeviceDaysRateCost", "Laptop51050"], { timeout: 10_000 });

  // Values typed into the form are tried: the sheet's formula works out the cost, and nothing is saved.
  const form = content.locator('form[data-workspace-form="quotes"]');
  await form.getByLabel("Device *").fill("Camera");
  await form.getByLabel("Days").fill("3");
  await form.getByLabel("Rate").fill("5");
  const preview = form.locator("[data-workspace-preview]");
  await expect(preview).toContainText("Not saved. With these values, the record would be:", { timeout: 10_000 });
  await expect(preview.locator("dd")).toHaveText(["Camera", "3", "5", "15"]);
  expect((await capability<{ values: unknown[][] }>(request, "office.sheet.read", { id: quotes.id })).values).toHaveLength(2);

  // Submitted, the record is in the sheet once, and the page's own list shows it from the same change.
  await form.getByRole("button", { name: "Submit" }).click();
  await expect(form.getByRole("status")).toHaveText("Saved. Your record was added.");
  await expect(preview.locator("dd")).toHaveCount(0);
  await expect(list.getByRole("row")).toHaveText(["DeviceDaysRateCost", "Laptop51050", "Camera3515"], { timeout: 10_000 });
  const saved = await capability<{ values: unknown[][] }>(request, "office.sheet.read", { id: quotes.id });
  expect(saved.values.slice(1).map((row) => row.slice(0, 4))).toEqual([["Laptop", 5, 10, 50], ["Camera", 3, 5, 15]]);
  expect(loads).toBe(0);
});
