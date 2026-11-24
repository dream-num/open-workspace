import { test, expect, type APIRequestContext } from "@playwright/test";
import { api, call, closeAccounts, PAGE, prepareAccounts, remove } from "./support/accounts";

/*
 * A Site bound to sheets, as people meet it (S2; docs/design/sites.md, section 5): an editor binds a list and a form to
 * their spreadsheets from the Sites editor, visitors see the list and add a record through the page in its frame, and
 * someone whose access to the sheet ends sees the data leave the open page. The rules themselves, with every refusal,
 * are tested on the server in apps/api/src/sites-bindings.test.ts.
 */

const capability = async <T,>(request: APIRequestContext, id: string, input: object): Promise<T> => {
  const response = await request.post(`/workspace-api/capabilities/${id}`, { data: input });
  expect(response.ok(), `${id}: ${await response.text()}`).toBe(true);
  return response.json() as Promise<T>;
};

for (const viewport of [{ width: 1440, height: 900 }, { width: 390, height: 844 }]) {
  test(`an editor binds a list and a form to sheets, and the published page shows, adds and downloads at ${viewport.width}×${viewport.height} (SAT-15, SAT-16)`, async ({ page, request }) => {
    test.slow();
    await page.setViewportSize(viewport);
    const tag = `${viewport.width}-${Date.now().toString(36)}`;
    const catalog = await capability<{ id: string }>(request, "office.document.create", { kind: "sheet", name: `Equipment Catalog ${tag}`, rows: [["Device Name", "Availability"], ["Laptop", "Free"], ["Camera", "Out"]] });
    const requests = await capability<{ id: string }>(request, "office.document.create", { kind: "sheet", name: `Borrowing Requests ${tag}`, rows: [["Device", "Days", "Submitted by", "Submitted at"]] });
    const site = await capability<{ id: string }>(request, "sites.project.create", { name: `Equipment Borrowing ${tag}`, files: [{ path: "index.html", content: "<!doctype html><html><head><title>Borrow</title></head><body><h1>Borrow equipment</h1><main></main></body></html>" }] });

    await page.goto(`/#/file/${site.id}`);
    const panel = page.getByRole("complementary", { name: "Insert, pages and themes" });
    const canvas = page.locator("iframe.ss-frame").contentFrame();

    // The list: a range picked by its addresses, which the workspace keeps as a named range.
    await panel.getByRole("button", { name: "Sheets", exact: true }).click();
    let bind = page.getByRole("dialog", { name: "Show data from a sheet" });
    await expect(bind.getByText("Sharing the Site does not share the spreadsheet.", { exact: false })).toBeVisible();
    await bind.getByLabel("Spreadsheet", { exact: true }).selectOption({ label: `Equipment Catalog ${tag}` });
    await bind.getByLabel("Data", { exact: true }).selectOption("range");
    await bind.getByLabel("Range", { exact: true }).fill("A1:B3");
    await bind.getByRole("button", { name: "Read columns" }).click();
    const columns = bind.getByRole("table", { name: "Columns" });
    await expect(columns.getByRole("rowheader")).toHaveText(["Device Name", "Availability"]);
    await bind.getByLabel("Name in the page").fill("equipment");
    await bind.getByLabel("Offer the list as a download").check();
    await bind.getByRole("button", { name: "Bind", exact: true }).click();
    await expect(bind).toBeHidden();
    const list = canvas.locator('[data-workspace-list="equipment"]');
    await expect(list.getByRole("row")).toHaveText(["Device NameAvailability", "LaptopFree", "CameraOut"]);
    const ranges = await capability<{ names: { id: string; name: string; range: string }[] }>(request, "office.range.list", { id: catalog.id });
    expect(ranges.names.map((name) => name.range)).toEqual(["A1:B3"]);

    // The form: who submitted and when are the workspace's to fill.
    await panel.getByRole("button", { name: "Sheets", exact: true }).click();
    bind = page.getByRole("dialog", { name: "Show data from a sheet" });
    await bind.getByLabel("Spreadsheet", { exact: true }).selectOption({ label: `Borrowing Requests ${tag}` });
    await bind.getByLabel("Data", { exact: true }).selectOption("range");
    await bind.getByLabel("Range", { exact: true }).fill("A1:D1");
    await bind.getByRole("button", { name: "Read columns" }).click();
    await expect(bind.getByRole("table", { name: "Columns" }).getByRole("rowheader")).toHaveCount(4);
    await bind.getByLabel("Name in the page").fill("requests");
    await bind.getByLabel("A list of its records").uncheck();
    await bind.getByLabel("A form that adds a record").check();
    await bind.getByLabel("Type of Days").selectOption("number");
    await bind.getByLabel("Device in the form").selectOption("required");
    await bind.getByLabel("Submitted by in the form").selectOption("submitter");
    await bind.getByLabel("Submitted at in the form").selectOption("time");
    await bind.getByRole("button", { name: "Bind", exact: true }).click();
    await expect(bind).toBeHidden();
    await expect(canvas.locator('form[data-workspace-form="requests"]').getByRole("button", { name: "Submit" })).toBeVisible();

    // Published: the page in its frame shows the list, sorted by a click on a header, and holds none of it in its own HTML.
    await page.getByRole("button", { name: "Publish", exact: true }).click();
    const publish = page.getByRole("dialog", { name: "Publish to the web" });
    const address = `borrow-${site.id.slice(0, 12)}`;
    await publish.getByLabel("Web address").fill(address);
    await publish.getByRole("button", { name: "Publish", exact: true }).click();
    await expect(publish).toBeHidden();
    const source = page.waitForResponse((response) => response.request().resourceType() === "document" && new URL(response.url()).pathname.startsWith("/t/"));
    await page.goto(`/s/${address}`);
    expect(await (await source).text()).not.toContain("Laptop");
    const content = page.locator("iframe.ss-frame").contentFrame();
    const shown = content.locator('[data-workspace-list="equipment"]');
    await expect(shown.getByRole("row")).toHaveText(["Device NameAvailability", "LaptopFree", "CameraOut"]);
    await shown.getByRole("button", { name: "Device Name" }).click();
    await expect(shown.getByRole("row")).toHaveText(["Device NameAvailability", "CameraOut", "LaptopFree"]);
    await expect(shown.getByText("1–2 of 2")).toBeVisible();

    // One record is added, with the fields the workspace fills, and the page says so once it is saved.
    const form = content.locator('form[data-workspace-form="requests"]');
    await expect(form.getByLabel("Submitted by")).toHaveCount(0);
    await form.getByLabel("Device *").fill("Camera");
    await form.getByLabel("Days").fill("2");
    await form.getByRole("button", { name: "Submit" }).click();
    await expect(form.getByRole("status")).toHaveText("Saved. Your record was added.");
    const saved = await capability<{ values: unknown[][] }>(request, "office.sheet.read", { id: requests.id });
    expect(saved.values).toHaveLength(2);
    expect(saved.values[1].slice(0, 2)).toEqual(["Camera", 2]);
    expect(String(saved.values[1][2])).not.toBe("");
    expect(Number.isNaN(Date.parse(String(saved.values[1][3])))).toBe(false);

    // The download is saved by the workspace's page, with the list's two fields.
    const download = page.waitForEvent("download");
    await content.getByRole("button", { name: "Download" }).click();
    expect((await download).suggestedFilename()).toBe("equipment.csv");

    // The named range is deleted in the workbook: the preview names the binding to repair, publishing says so first, and visitors see the list as unavailable.
    await capability(request, "office.range.remove", { id: catalog.id, name: ranges.names[0].id });
    const draft = await capability<{ version: number }>(request, "sites.project.get", { site: site.id });
    await page.goto(`/#/sites/preview/${site.id}/${draft.version}`);
    await expect(page.getByRole("alert").filter({ hasText: "Data that needs to be bound again" })).toContainText("equipment: The named range it is bound to was deleted.");
    await page.goto(`/s/${address}`);
    await expect(page.locator("iframe.ss-frame").contentFrame().locator('[data-workspace-list="equipment"]')).toHaveText("This part of the page is unavailable. The Site's editors need to bind it to its sheet again.");
    await page.goto(`/#/file/${site.id}`);
    await page.getByRole("button", { name: "Publish", exact: true }).click();
    const again = page.getByRole("dialog", { name: "Publish to the web" });
    await again.getByRole("button", { name: "Publish", exact: true }).click();
    await expect(again.getByRole("alert")).toContainText("equipment");
    await again.getByRole("button", { name: "Publish anyway" }).click();
    await expect(again).toBeHidden();
    // The editor lists the Site's bindings with where each stands.
    await page.getByRole("button", { name: "More", exact: true }).click();
    await page.getByRole("button", { name: "Data from sheets" }).click();
    const bound = page.getByRole("dialog", { name: "Data from sheets" });
    await expect(bound.getByRole("listitem").filter({ hasText: "equipment" })).toContainText("Needs repair");
    await expect(bound.getByRole("listitem").filter({ hasText: "requests" })).toContainText("Ready");
  });
}

test("a visitor sees bound data by their own access to the sheet, and it leaves the open page when that access ends (SAT-15, SAT-17)", async ({ browser }) => {
  test.setTimeout(120_000);
  const pages = await prepareAccounts(browser, "Ada Lovelace", "Grace Hopper");
  const [, ada, grace] = pages;
  const made: string[] = [];
  try {
    const catalog = await call<{ id: string }>(ada, "office.document.create", { kind: "sheet", name: "Equipment Catalog", rows: [["Device Name", "Availability"], ["Laptop", "Free"]] });
    const site = await call<{ id: string; version: number }>(ada, "sites.project.create", {
      name: "Equipment Borrowing", files: [{ path: "index.html", content: "<h1>Borrow equipment</h1><div data-workspace-list=\"equipment\"></div>" }],
    });
    made.push(site.id, catalog.id);
    await call(ada, "sites.binding.create", { site: site.id, baseVersion: site.version, binding: { name: "equipment", source: catalog.id, target: { range: "A1:B2" } } });
    const address = `borrowing-${site.id.slice(0, 12)}`;
    await call(ada, "sites.release.publish", { site: site.id, address });
    const graceId: string = (await (await grace.request.get(api("session"))).json()).principal.user.id;
    const subject = { kind: "user", id: graceId };
    await call(ada, "sites.access.grant", { site: site.id, subject, role: "viewer" });

    // With the Site alone, the page opens and the list says whose access is missing; no data comes.
    await grace.goto(`${PAGE}/s/${address}`);
    const content = grace.locator("iframe.ss-frame").contentFrame();
    await expect(content.getByRole("heading", { name: "Borrow equipment" })).toBeVisible();
    const list = content.locator('[data-workspace-list="equipment"]');
    await expect(list).toContainText("kept in a sheet that has not been shared with you");
    await expect(list.getByRole("table")).toHaveCount(0);
    // Access to the sheet, given and taken away, reaches the page left open within its few seconds, without a reload.
    await call(ada, "drive.access.grant", { id: catalog.id, subject, role: "viewer" });
    await expect(list.getByRole("row")).toHaveText(["Device NameAvailability", "LaptopFree"], { timeout: 6000 });
    await call(ada, "drive.access.revoke", { id: catalog.id, subject });
    await expect(list).toContainText("has not been shared with you", { timeout: 5000 });
    await expect(list.getByRole("table")).toHaveCount(0);
  } finally {
    if (made.length) await remove(ada, ...made).catch(() => undefined);
    await closeAccounts(pages);
  }
});
