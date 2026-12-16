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
    const canvas = page.locator("iframe.ss-frame").contentFrame();

    // The list: a range picked by its addresses, which the workspace keeps as a named range.
    await page.getByRole("button", { name: "Link a sheet" }).click();
    let bind = page.getByRole("dialog", { name: "Show data from a sheet" });
    await expect(bind.getByText("Sharing the Site does not share the spreadsheet.", { exact: false })).toBeVisible();
    await bind.getByLabel("Spreadsheet", { exact: true }).click();
    await page.getByRole("option").filter({ hasText: `Equipment Catalog ${tag}` }).dblclick();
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
    await page.getByRole("button", { name: "Linked sheets · 1" }).click();
    await page.getByRole("button", { name: "Link another sheet" }).click();
    bind = page.getByRole("dialog", { name: "Show data from a sheet" });
    await bind.getByLabel("Spreadsheet", { exact: true }).click();
    await page.getByRole("option").filter({ hasText: `Borrowing Requests ${tag}` }).dblclick();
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
    const linked = page.getByRole("button", { name: "Linked sheets · 2" });
    await linked.click();
    const sources = page.getByRole("dialog", { name: "Data from sheets" });
    await sources.getByRole("link", { name: `Borrowing Requests ${tag}` }).click();
    await expect(page).toHaveURL(new RegExp(requests.id));
    const back = page.locator(".editor-header-actions").getByRole("link", { name: "Back to site", exact: true });
    const logo = page.locator(".editor-home");
    await expect(logo).toHaveAttribute("href", (await back.getAttribute("href"))!);
    await expect(page.locator(".editor-header-actions > :first-child")).toHaveClass("editor-return");
    await (viewport.width < 600 ? logo : back).click();
    await expect(linked).toBeVisible();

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

test("the draft uses the full canvas when Copilot is unavailable", async ({ page, request }) => {
  const { id } = await capability<{ id: string }>(request, "sites.project.create", { name: "Static page", files: [{ path: "index.html", content: "<h1>Static page</h1>" }] });
  await page.route("**/workspace-api/capabilities?availability=*copilot.run.start*", async route => {
    const response = await route.fetch();
    const entries = await response.json();
    for (const entry of entries) if (entry.id === "copilot.run.start") entry.availability = { state: "not_enabled" };
    await route.fulfill({ response, json: entries });
  });
  await page.goto("/#/sites");
  await expect(page.locator(".ph-logo")).toBeVisible();
  await expect(page.getByRole("button", { name: "Build with AI" })).toHaveCount(0);
  await page.goto(`/#/file/${id}`);
  await expect(page.frameLocator("iframe.ss-frame").getByRole("heading", { name: "Static page" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Select an element" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Copilot", exact: true })).toHaveCount(0);
  await expect(page.locator(".side-panel")).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Edit HTML" })).toBeEnabled();
});

test("two accounts see a bound input and a live formula result with their own spreadsheet permissions", async ({ browser }) => {
  test.setTimeout(120_000);
  const pages = await prepareAccounts(browser, "Ada Lovelace", "Grace Hopper");
  const [, ada, grace] = pages;
  const made: string[] = [];
  try {
    const sheet = await call<{ id: string }>(ada, "office.document.create", { kind: "sheet", name: "Live quote", rows: [["Quantity", "Total"], [3, "=A2*5"]] });
    made.push(sheet.id);
    const site = await call<{ id: string }>(ada, "sites.project.create", { name: "Quote calculator" });
    made.push(site.id);
    await ada.goto(PAGE + "/#/file/" + site.id);
    for (const [cell, name, mode] of [["A2", "quantity", "number"], ["B2", "total", "output"]]) {
      if (cell === "A2") await ada.getByRole("button", { name: "Link a sheet" }).click();
      else {
        await ada.getByRole("button", { name: "Linked sheets · 1" }).click();
        await ada.getByRole("button", { name: "Link another sheet" }).click();
      }
      const bind = ada.getByRole("dialog", { name: "Show data from a sheet" });
      await bind.getByLabel("Spreadsheet", { exact: true }).click();
      await ada.locator(`[role="option"][data-file="${sheet.id}"]`).dblclick();
      await bind.getByLabel("Data", { exact: true }).selectOption("cell");
      await bind.getByLabel("Single cell", { exact: true }).fill(cell);
      await bind.getByLabel("Name in the page").fill(name);
      await bind.getByLabel("Display or input").selectOption(mode);
      await bind.getByRole("button", { name: "Bind", exact: true }).click();
      await expect(bind).toBeHidden();
      await expect(ada.locator("iframe.ss-frame").contentFrame().locator(mode === "output" ? "[data-univer-cell-text]" : "[data-univer-cell-model]"))
        .toBeVisible({ timeout: 10000 });
    }
    const address = "quote-" + site.id.slice(0, 12);
    await call(ada, "sites.release.publish", { site: site.id, address });
    const subject = { kind: "user", id: (await (await grace.request.get(api("session"))).json()).principal.user.id };
    await call(ada, "sites.access.grant", { site: site.id, subject, role: "viewer" });
    await call(ada, "drive.access.grant", { id: sheet.id, subject, role: "viewer" });
    await grace.goto(PAGE + "/s/" + address);
    const viewer = grace.locator("iframe.ss-frame").contentFrame();
    const editor = ada.locator("iframe.ss-frame").contentFrame();
    await expect(viewer.getByRole("spinbutton")).toBeDisabled();
    await expect(viewer.locator("output")).toHaveText("15");
    await expect(editor.getByRole("spinbutton")).toBeEnabled();
    await editor.getByRole("spinbutton").fill("4");
    await editor.getByRole("spinbutton").press("Tab");
    await expect(viewer.locator("output")).toHaveText("20", { timeout: 12000 });
    const read = await call<{ values: unknown[][] }>(ada, "office.sheet.read", { id: sheet.id, range: "A2:B2" });
    expect(read.values).toEqual([[4, 20]]);
    await call(ada, "office.sheet.write", { id: sheet.id, cell: "A2", rows: [[7]] });
    await expect(viewer.getByRole("spinbutton")).toHaveValue("7", { timeout: 12000 });
    await expect(editor.locator("output")).toHaveText("35");
    await call(ada, "drive.access.revoke", { id: sheet.id, subject });
    await expect(viewer.getByRole("spinbutton")).toHaveValue("", { timeout: 8000 });
    await expect(viewer.locator("output")).not.toHaveText("35");
    await call(ada, "drive.access.grant", { id: sheet.id, subject, role: "editor" });
    await expect(viewer.getByRole("spinbutton")).toBeEnabled({ timeout: 8000 });
    await expect(viewer.getByRole("spinbutton")).toHaveValue("7");
    await expect(viewer.locator("output")).toHaveText("35");
    await expect(viewer.locator("[data-univer-cell-model] + [role=status]")).toBeEmpty();
  } finally {
    for (const id of made.reverse()) await remove(ada, id);
    await closeAccounts(pages);
  }
});

test("an editor reviews declared cells before they can read a spreadsheet", async ({ browser }) => {
  test.setTimeout(90000);
  const pages = await prepareAccounts(browser, "Ada Lovelace");
  const [, ada] = pages;
  const made: string[] = [];
  try {
    const source = await call<{ id: string }>(ada, "office.document.create", { kind: "sheet", name: "Review quote", rows: [[28]] });
    made.push(source.id);
    const inventory = await call<{ sheets: { id: string }[] }>(ada, "office.range.list", { id: source.id });
    const ref = [source.id, inventory.sheets[0].id, "A1"].map(encodeURIComponent).join(":");
    const files = [{ path: "index.html", content: `<h1>Quote</h1><output data-univer-cell-text="${ref}"></output>` }];
    const site = await call<{ id: string; pendingBindings: number }>(ada, "sites.project.create", { name: "Quote review", files });
    made.push(site.id);
    expect(site.pendingBindings).toBe(1);
    await ada.goto(PAGE + "/#/file/" + site.id);
    const frame = ada.locator("iframe.ss-frame").contentFrame();
    await expect(frame.locator("output")).not.toHaveText("28");
    await ada.getByRole("button", { name: "Review bindings · 1" }).click();
    const proposal = ada.getByRole("dialog");
    await expect(proposal).toContainText("Review quote");
    await expect(proposal).toContainText("A1");
    await proposal.getByRole("button", { name: "Accept", exact: true }).click();
    await proposal.getByRole("button", { name: "Done", exact: true }).click();
    await expect(ada.getByRole("button", { name: "Linked sheets · 1" })).toBeVisible();
    await expect(frame.locator("output")).toHaveText("28", { timeout: 10000 });
  } finally {
    for (const id of made.reverse()) await remove(ada, id);
    await closeAccounts(pages);
  }
});
