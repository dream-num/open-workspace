import { expect, test, type Page } from "@playwright/test";
import { api, call, closeAccounts, PAGE, prepareAccounts, remove, visit } from "./support/accounts";
import { openProduct, SERVER, startEmpty } from "./support/workspace";

/*
 * Sites (S1; docs/design/sites.md). On the workspace of one's own: a Site made from the Sites home, written in its
 * editor, themed, previewed and published; and a Site whose script tries to reach the workspace and to speak on the
 * bridge as what it is not (SAT-12). On the server with accounts: an ordinary employee makes, publishes and shares a
 * Site with two named colleagues, whom the published address shows it, while an uninvited one is refused (SAT-18).
 */

const status = (page: Page) => page.locator(".ss-status");
const canvas = (page: Page) => page.frameLocator("iframe.ss-canvas-frame");
/** A signed-in person's id, as grants name them. */
const idOf = async (page: Page) => (await (await page.request.get(api("session"))).json()).principal.user.id as string;

test.describe("on a workspace of one's own", () => {
  test.beforeEach(startEmpty);

  test("a Site is made from the Sites home, written, themed, previewed and published (SAT-06)", async ({ page }) => {
    test.setTimeout(120_000);
    await openProduct(page, "Sites");
    await expect(page.getByRole("heading", { name: "Start a new site" })).toBeVisible();
    await expect(page.getByRole("heading", { name: "Recent sites" })).toBeVisible();
    for (const name of ["Event", "Club", "Project", "Team", "Help center"]) await expect(page.getByRole("button", { name: new RegExp(`^${name}`) })).toBeVisible();
    await page.getByRole("button", { name: "Blank site" }).click();

    // The editor: the page on the left from the Site's origin, Insert, Pages and Themes on the right.
    await expect(page).toHaveURL(/#\/file\//);
    await expect(status(page)).toHaveText("All changes saved in Drafts");
    await expect(canvas(page).getByRole("heading", { name: "Your page title" })).toBeVisible();
    const frameSource = await page.locator("iframe.ss-canvas-frame").getAttribute("src");
    expect(new URL(frameSource!).origin).toBe("http://localhost:3010");
    for (const tab of ["Insert", "Pages", "Themes"]) await expect(page.getByRole("tab", { name: tab })).toBeVisible();
    // What the editor cannot do yet is there, greyed, with why.
    await expect(page.getByRole("button", { name: "Docs", exact: true })).toBeDisabled();
    await expect(page.getByRole("button", { name: "Undo" })).toBeDisabled();

    await page.getByRole("button", { name: "Text box" }).click();
    await expect(canvas(page).getByText("Click Edit HTML to change this text.")).toBeVisible();
    await page.getByRole("button", { name: "Edit HTML" }).click();
    const source = page.getByRole("textbox", { name: "HTML of index.html" });
    await source.fill((await source.inputValue()).replace("Click Edit HTML to change this text.", "Borrow cameras, tripods and lights."));
    await page.getByRole("button", { name: "Save", exact: true }).click();
    await expect(canvas(page).getByText("Borrow cameras, tripods and lights.")).toBeVisible();

    await page.getByRole("tab", { name: "Pages" }).click();
    await page.getByRole("button", { name: "New page" }).click();
    await page.getByRole("textbox", { name: "Page name" }).fill("Opening hours");
    await expect(page.getByText("Saved as opening-hours.html")).toBeVisible();
    await page.getByRole("button", { name: "Done" }).click();
    await expect(page.getByRole("tabpanel").getByText("opening-hours.html")).toBeVisible();
    await expect(canvas(page).getByRole("heading", { name: "Opening hours" })).toBeVisible();

    await page.getByRole("tab", { name: "Themes" }).click();
    await page.getByRole("button", { name: /Level/ }).click();
    await expect(page.getByRole("button", { name: /Level/ })).toHaveAttribute("aria-pressed", "true");
    await expect(status(page)).toHaveText("All changes saved in Drafts");

    // Preview, with Google Sites' device sizes.
    await page.getByRole("link", { name: "Preview" }).click();
    await expect(page.getByRole("toolbar", { name: "Preview" })).toBeVisible();
    await page.getByRole("button", { name: "Phone" }).click();
    await expect(page.locator(".ss-preview-device")).toHaveCSS("width", "412px");
    await expect(page.frameLocator("iframe.ss-preview-frame").getByText("Borrow cameras, tripods and lights.")).toBeVisible();
    // The theme reaches the page as CSS custom properties through the bridge.
    await expect.poll(() => page.frameLocator("iframe.ss-preview-frame").locator("html").evaluate((html) => getComputedStyle(html).getPropertyValue("--ow-site-primary").trim())).toBe("#e37400");
    await page.getByRole("button", { name: "Exit preview" }).click();

    await page.locator(".ss-publish-main").click();
    const dialog = page.getByRole("dialog", { name: "Publish to the web" });
    await expect(dialog.getByRole("textbox", { name: "Web address" })).toHaveValue("untitled-site");
    await expect(dialog.getByRole("checkbox", { name: "Request public search engines to not display my site" })).toBeDisabled();
    await dialog.getByRole("button", { name: "Publish" }).click();
    await expect(page.getByText(/^Published at .*\/s\/untitled-site$/)).toBeVisible();

    // The published address leads to the published site, across the window, from the Site's origin.
    await page.goto("/s/untitled-site");
    await expect(page).toHaveURL(/#\/sites\/view\/untitled-site$/);
    await expect(page.frameLocator("iframe.ss-published-frame").getByText("Borrow cameras, tripods and lights.")).toBeVisible();
    await expect(page.getByRole("link", { name: "Edit this site" })).toBeVisible();
  });

  test("a Site's script cannot reach the workspace, and the bridge refuses what it is not (SAT-12)", async ({ page, request }) => {
    test.setTimeout(90_000);
    const probe = `<!doctype html><html><head><meta charset="utf-8"><title>Probe</title></head><body><h1>Probe</h1><pre id="results">running</pre>
<script>
(async () => {
  const host = document.querySelector("script[data-host]").dataset.host;
  const results = { cookie: document.cookie };
  try { results.parent = parent.document.title ? "reached" : "reached"; } catch { results.parent = "blocked"; }
  try { const answer = await fetch(host + "/workspace-api/session", { credentials: "include" }); results.session = "read " + answer.status; } catch { results.session = "blocked"; }
  try { const answer = await fetch(host + "/workspace-api/capabilities/drive.file.list", { method: "POST", credentials: "include", body: "{}" }); results.files = "read " + answer.status; } catch { results.files = "blocked"; }
  results.info = (await workspace.info()).name;
  results.unknownAction = await workspace.request("drive.file.list", {}).then(() => "answered", (error) => error.code);
  const ask = (id, message, from) => new Promise((resolve) => {
    const on = (event) => { if (event.data && event.data.id === id) { removeEventListener("message", on); resolve(event.data.ok ? "answered" : event.data.error.code); } };
    addEventListener("message", on);
    from(message);
    setTimeout(() => resolve("ignored"), 2500);
  });
  results.otherSite = await ask("forged", { bridge: "open-workspace.sites/1", id: "forged", action: "site.info", site: "another-site" }, (message) => parent.postMessage(message, host));
  // A frame of another origin inside the page speaks to the workspace as if it were the Site.
  const nested = document.createElement("iframe");
  nested.sandbox = "allow-scripts";
  nested.srcdoc = "<script>top.postMessage({ bridge: 'open-workspace.sites/1', id: 'nested', action: 'site.info', site: '" + workspace.site + "' }, '*')<\\/script>";
  results.otherFrame = await ask("nested", null, () => document.body.append(nested));
  try { top.location.href = "https://example.com/"; results.navigate = "navigated"; } catch { results.navigate = "blocked"; }
  document.getElementById("results").textContent = JSON.stringify(results);
})();
</script></body></html>`;
    const made = await request.post(`${SERVER}/workspace-api/capabilities/sites.project.create`, { data: { name: "Probe", files: [{ path: "index.html", content: probe }] } });
    expect(made.ok(), await made.text()).toBe(true);
    const site = (await made.json() as { id: string }).id;
    await page.goto(`/#/file/${site}`);
    const results = canvas(page).locator("#results");
    await expect(results).not.toHaveText("running", { timeout: 20_000 });
    expect(JSON.parse(await results.textContent() ?? "{}")).toEqual({
      cookie: "", parent: "blocked", session: "blocked", files: "blocked", info: "Probe",
      unknownAction: "unsupported", otherSite: "forbidden", otherFrame: "ignored", navigate: "blocked",
    });
    await expect(page).toHaveURL(new RegExp(`#/file/${site}$`));
  });
});

test.describe("on the server with accounts", () => {
  let accounts: Page[];
  test.beforeAll(async ({ browser }) => { accounts = await prepareAccounts(browser, "Grace Hopper", "Ada Lovelace", "Katherine Johnson"); });
  test.afterAll(async () => { await closeAccounts(accounts ?? []); });

  test("an ordinary employee makes, publishes and shares a Site with two colleagues; an uninvited one is refused (SAT-18 steps 1 and 2)", async () => {
    test.setTimeout(180_000);
    const [hedy, grace, ada, katherine] = accounts;
    const name = `Equipment Borrowing ${Date.now()}`;
    await visit(grace, "#/sites");
    await grace.getByRole("button", { name: "Blank site" }).click();
    await expect(status(grace)).toHaveText("All changes saved in Drafts");
    const site = /#\/file\/([^/?]+)/.exec(grace.url())![1];
    await grace.getByRole("textbox", { name: "Site name" }).fill(name);
    await grace.getByRole("textbox", { name: "Site name" }).press("Enter");

    // An outside agent writes the homepage through the capability; the open editor shows it as it arrives.
    const project = await call<{ version: number }>(grace, "sites.project.get", { site });
    const written = await call<{ version: number; preview: string }>(grace, "sites.draft.update", {
      site, baseVersion: project.version, put: [{ path: "index.html", content: "<!doctype html><html><head><title>Borrowing</title></head><body><h1>Borrow equipment</h1><p>Cameras and tripods.</p></body></html>" }],
    });
    expect(written.preview).toBe(`${PAGE}/#/sites/preview/${site}/${written.version}`);
    await expect(canvas(grace).getByRole("heading", { name: "Borrow equipment" })).toBeVisible();
    await grace.getByRole("link", { name: "Preview" }).click();
    await expect(grace.frameLocator("iframe.ss-preview-frame").getByRole("heading", { name: "Borrow equipment" })).toBeVisible();
    await grace.getByRole("button", { name: "Exit preview" }).click();

    // Published with her own permission.
    await grace.locator(".ss-publish-main").click();
    const dialog = grace.getByRole("dialog", { name: "Publish to the web" });
    const address = await dialog.getByRole("textbox", { name: "Web address" }).inputValue();
    await dialog.getByRole("button", { name: "Publish" }).click();
    await expect(grace.getByText(new RegExp(`Published at .*/s/${address}$`))).toBeVisible();

    // Shared with two named colleagues through the Share dialog.
    await grace.getByRole("button", { name: "Share with others" }).click();
    const share = grace.getByRole("dialog");
    await share.getByRole("button", { name: "Manage" }).click();
    await expect(share.getByRole("heading", { name: "Published site" })).toBeVisible();
    for (const colleague of ["Ada Lovelace", "Katherine Johnson"]) {
      await share.getByRole("combobox", { name: "Add people and groups" }).fill(colleague.split(" ")[0]);
      await share.getByRole("option", { name: new RegExp(colleague) }).click();
      await share.getByRole("button", { name: "Share", exact: true }).click();
      await expect(share.getByRole("listitem").filter({ hasText: colleague })).toBeVisible();
    }
    await share.getByRole("button", { name: "Done" }).click();

    for (const colleague of [ada, katherine]) {
      await colleague.goto(`${PAGE}/s/${address}`);
      await expect(colleague.frameLocator("iframe.ss-published-frame").getByRole("heading", { name: "Borrow equipment" })).toBeVisible();
      await expect(colleague.getByRole("link", { name: "Edit this site" })).toHaveCount(0);
    }
    // Hedy administers the organization and was not invited: she does not see it.
    await hedy.goto(`${PAGE}/s/${address}`);
    await expect(hedy.getByRole("alert")).toHaveText("There is no such Site, or it has not been shared with you.");
    // Nor do the colleagues see the draft's previews.
    expect((await ada.request.post(api("sites/frame"), { data: { site, version: written.version } })).status()).toBe(403);

    await remove(grace, site);
  });

  test("a list and a form bound to sheets show and add as each colleague may, and say why not (SAT-15, SAT-16, SAT-18 step 3)", async () => {
    test.setTimeout(240_000);
    const [, grace, ada, katherine] = accounts;
    const stamp = Date.now();
    const catalog = (await call<{ id: string }>(grace, "office.document.create", { kind: "sheet", name: `Equipment Catalog ${stamp}`, rows: [
      ["Device Name", "Type", "Availability"], ["Camera", "Photo", "Yes"], ["Tripod", "Photo", "No"],
    ] })).id;
    const requests = (await call<{ id: string }>(grace, "office.document.create", { kind: "sheet", name: `Borrowing Requests ${stamp}`, rows: [["Device", "From", "Borrower"]] })).id;
    const site = (await call<{ id: string; version: number }>(grace, "sites.project.create", { name: `Borrowing ${stamp}`, files: [{ path: "index.html",
      content: "<!doctype html><html><head><title>Borrowing</title></head><body><h1>Borrow equipment</h1><main></main><form data-ow-form=\"Requests\"></form></body></html>" }] })).id;
    await call(grace, "sites.binding.create", {
      site, name: "Requests", source: requests, sheet: "Sheet1", range: "A1:C1", operations: ["append"], fields: [
        { header: "Device", type: "text", visible: false, writable: true, required: true },
        { header: "From", type: "date", visible: false, writable: true, required: true },
        { header: "Borrower", type: "text", visible: false, writable: false, required: false, filledBy: "submitter" },
      ],
    });

    // The list is bound from the editor: Insert › Sheets, the catalog's cells, then into the page.
    await visit(grace, `#/file/${site}`);
    await grace.getByRole("button", { name: "Sheets" }).click();
    const bind = grace.getByRole("dialog", { name: "Bind to a sheet" });
    await bind.getByRole("combobox", { name: "Spreadsheet" }).selectOption({ label: `Equipment Catalog ${stamp}` });
    await bind.getByRole("textbox", { name: "Cells, such as A1:C20" }).fill("A1:C3");
    await bind.getByRole("button", { name: "Bind" }).click();
    await expect(grace.getByRole("dialog", { name: "Binding Equipment" })).toBeVisible();
    await grace.getByRole("checkbox", { name: "Show Type" }).uncheck();
    await grace.getByRole("button", { name: "Insert into the page" }).click();
    await expect(canvas(grace).getByRole("cell", { name: "Tripod" })).toBeVisible();
    await expect(canvas(grace).getByRole("columnheader", { name: "Type" })).toHaveCount(0);
    await call(grace, "sites.release.publish", { site });
    const [adaId, katherineId] = [await idOf(ada), await idOf(katherine)];
    for (const colleague of [adaId, katherineId]) await call(grace, "sites.access.grant", { site, subject: { kind: "user", id: colleague }, role: "viewer" });
    for (const colleague of [adaId, katherineId]) await call(grace, "drive.access.grant", { id: catalog, subject: { kind: "user", id: colleague }, role: "viewer" });
    await call(grace, "drive.access.grant", { id: requests, subject: { kind: "user", id: adaId }, role: "editor" });
    await call(grace, "drive.access.grant", { id: requests, subject: { kind: "user", id: katherineId }, role: "viewer" });

    // Ada sees the catalog and adds a request, which arrives in the workbook with her name.
    await visit(ada, `#/sites/view/${site}`);
    const page = ada.frameLocator("iframe.ss-published-frame");
    await expect(page.getByRole("cell", { name: "Camera" })).toBeVisible();
    await page.getByLabel("Device").fill("Tripod");
    await page.getByLabel("From").fill("2026-12-01");
    await page.getByRole("button", { name: "Submit" }).click();
    await expect(page.getByRole("status")).toHaveText("Submitted. Thank you.");
    const rows = (await call<{ values: unknown[][] }>(grace, "office.sheet.read", { id: requests })).values;
    expect(rows.length).toBe(2);
    expect(rows[1][0]).toBe("Tripod");
    expect(String(rows[1][2])).toContain("Ada Lovelace");
    // Katherine sees the catalog and is told why she cannot add.
    await visit(katherine, `#/sites/view/${site}`);
    const hers = katherine.frameLocator("iframe.ss-published-frame");
    await expect(hers.getByRole("cell", { name: "Camera" })).toBeVisible();
    await hers.getByLabel("Device").fill("Camera");
    await hers.getByLabel("From").fill("2026-12-02");
    await hers.getByRole("button", { name: "Submit" }).click();
    await expect(hers.getByRole("status")).toContainText(`needs edit access to Borrowing Requests ${stamp}`);
    expect((await call<{ values: unknown[][] }>(grace, "office.sheet.read", { id: requests })).values.length).toBe(2);
    await remove(grace, site, catalog, requests);
  });

  test("an administrator designates the company home; its audience lands on it, others are refused (SAT-13)", async () => {
    test.setTimeout(240_000);
    const [hedy, grace, ada, katherine] = accounts;
    const stamp = Date.now();
    const site = (await call<{ id: string }>(grace, "sites.project.create", { name: `Company Home ${stamp}`, files: [
      { path: "index.html", content: "<!doctype html><html><head><title>Home</title></head><body><h1>Welcome to the company</h1></body></html>" },
      { path: "benefits.html", content: "<!doctype html><html><head><title>Benefits</title></head><body><h1>Benefits</h1></body></html>" },
    ] })).id;
    await visit(hedy, "#/admin/p/sites.home");
    await expect(hedy.getByRole("heading", { name: "Sites", level: 1 })).toBeVisible();
    await hedy.getByRole("combobox", { name: "Site" }).selectOption({ label: `Company Home ${stamp} (Not published yet)` });
    await hedy.getByRole("button", { name: "Designate" }).click();
    await expect(hedy.getByText(`Company Home ${stamp} is the company home.`)).toBeVisible();
    const home = await call<{ drive: string; version: number }>(hedy, "sites.home.get");
    expect(home.drive).toBeTruthy();
    await hedy.getByRole("textbox", { name: "Name" }).fill(`Acme ${stamp}`);
    await hedy.getByRole("button", { name: "Save", exact: true }).first().click();
    await expect(hedy.getByText(`Acme ${stamp} is the company home.`)).toBeVisible();
    await hedy.getByRole("button", { name: "Add item" }).click();
    await hedy.getByRole("textbox", { name: "Label" }).last().fill("Benefits");
    await hedy.getByRole("textbox", { name: "Page, address or file id" }).last().fill("benefits.html");
    await hedy.getByRole("button", { name: "Save navigation" }).click();
    await expect(hedy.getByText("Saved.")).toBeVisible();
    const audience = hedy.getByRole("combobox", { name: "Add people and groups" });
    await audience.fill("Ada");
    await hedy.getByRole("option", { name: /Ada Lovelace/ }).click();
    await hedy.getByRole("button", { name: "Share", exact: true }).click();
    await expect(hedy.getByRole("list", { name: "Audience" }).getByText("Ada Lovelace")).toBeVisible();
    await hedy.getByRole("button", { name: "Publish the latest version" }).click();
    await expect(hedy.getByText("Published.")).toBeVisible();

    // Ada, in the audience, starts on the company home: the workspace's header, the logo's place, the navigation.
    await ada.goto("about:blank");
    await ada.goto(`${PAGE}/`);
    await expect(ada).toHaveURL(/#\/company$/);
    const header = ada.locator(".ss-company-bar");
    await expect(header).toContainText(`Acme ${stamp}`);
    await expect(ada.frameLocator("iframe.ss-company-frame").getByRole("heading", { name: "Welcome to the company" })).toBeVisible();
    await header.getByRole("button", { name: "Benefits" }).click();
    await expect(ada.frameLocator("iframe.ss-company-frame").getByRole("heading", { name: "Benefits" })).toBeVisible();
    // Katherine is outside the audience.
    await katherine.goto(`${PAGE}/company`);
    await expect(katherine.getByRole("heading", { name: `Acme ${stamp} is not shared with you` })).toBeVisible();
    // Landing turned off: Ada starts where she did before, and the entry still works.
    await visit(hedy, "#/admin/p/sites.home");
    await hedy.getByRole("checkbox", { name: "People in the audience start on the company home after signing in" }).uncheck();
    await expect(hedy.getByRole("checkbox", { name: "People in the audience start on the company home after signing in" })).not.toBeChecked();
    await ada.goto("about:blank");
    await ada.goto(`${PAGE}/`);
    await ada.waitForTimeout(1500);
    await expect(ada).not.toHaveURL(/#\/company$/);
    await ada.goto(`${PAGE}/company`);
    await expect(ada.locator(".ss-company-bar")).toContainText(`Acme ${stamp}`);

    // The organization keeps no company home after the test, so the other cases start as before.
    await call(hedy, "sites.home.designate", { site: null });
    await call(hedy, "admin.setting.change", { key: "sites.home.landing", expectedVersion: (await call<{ key: string; own?: { version: number } }[]>(hedy, "admin.setting.list", { scope: "organization" })).find((setting) => setting.key === "sites.home.landing")!.own!.version });
  });

  test("the page and the sheet change the same records live, a reader tries values, and access taken away ends on the open page (SAT-07, SAT-15 step 2, SAT-17 step 2)", async () => {
    test.setTimeout(240_000);
    const [, grace, ada, katherine] = accounts;
    const stamp = Date.now();
    const book = (await call<{ id: string }>(grace, "office.document.create", { kind: "sheet", name: `Stock ${stamp}`, rows: [
      ["Device", "Qty", "Price", "Total"], ["Camera", 2, 100, "=B2*C2"], ["Tripod", 1, 30, "=B3*C3"],
    ] })).id;
    const site = (await call<{ id: string }>(grace, "sites.project.create", { name: `Stock ${stamp}`, files: [{ path: "index.html",
      content: "<!doctype html><html><head><title>Stock</title></head><body><h1>Stock</h1><div data-ow-list=\"Stock\"></div></body></html>" }] })).id;
    await call(grace, "sites.binding.create", { site, name: "Stock", source: book, sheet: "Sheet1", range: "A1:D3", operations: ["list", "update"], fields: [
      { header: "Device", type: "text", visible: true, writable: false, required: false },
      { header: "Qty", type: "number", visible: true, writable: true, required: false },
      { header: "Price", type: "number", visible: true, writable: false, required: false },
      { header: "Total", type: "number", visible: true, writable: false, required: false },
    ] });
    await call(grace, "sites.release.publish", { site });
    const [adaId, katherineId] = [await idOf(ada), await idOf(katherine)];
    for (const colleague of [adaId, katherineId]) await call(grace, "sites.access.grant", { site, subject: { kind: "user", id: colleague }, role: "viewer" });
    await call(grace, "drive.access.grant", { id: book, subject: { kind: "user", id: adaId }, role: "editor" });
    await call(grace, "drive.access.grant", { id: book, subject: { kind: "user", id: katherineId }, role: "viewer" });

    await visit(ada, `#/sites/view/${site}`);
    const page = ada.frameLocator("iframe.ss-published-frame");
    const total = (frame: typeof page, row: number) => frame.locator("tbody tr").nth(row).locator("td").nth(3);
    await expect(total(page, 0)).toHaveText("200");
    // The sheet changes: the open page shows it without a reload.
    await call(grace, "office.sheet.write", { id: book, cell: "B2", rows: [[4]] });
    await expect(total(page, 0)).toHaveText("400", { timeout: 15_000 });
    // The page changes the sheet, as Ada's own change, and the sheet works the total out.
    await page.getByRole("textbox", { name: "Qty 2" }).fill("3");
    await page.getByRole("textbox", { name: "Qty 2" }).press("Tab");
    await expect(total(page, 1)).toHaveText("90");
    expect((await call<{ values: unknown[][] }>(grace, "office.sheet.read", { id: book, range: "B3:D3" })).values).toEqual([[3, 30, 90]]);

    // Katherine may read and not edit: what she changes is tried, worked out, and said not to be saved.
    await visit(katherine, `#/sites/view/${site}`);
    const hers = katherine.frameLocator("iframe.ss-published-frame");
    await expect(total(hers, 0)).toHaveText("400");
    await hers.getByRole("textbox", { name: "Qty 1" }).fill("10");
    await hers.getByRole("textbox", { name: "Qty 1" }).press("Tab");
    await expect(hers.getByText("Trying values: not saved.")).toBeVisible();
    await expect(total(hers, 0)).toHaveText("1000");
    expect((await call<{ values: unknown[][] }>(grace, "office.sheet.read", { id: book, range: "B2" })).values).toEqual([[4]]);
    // Her access to the sheet taken away ends on her open page within seconds.
    await call(grace, "drive.access.revoke", { id: book, subject: { kind: "user", id: katherineId } });
    await expect(hers.getByRole("alert")).toContainText(`You can see this page, not Stock ${stamp}`, { timeout: 6_000 });
    await remove(grace, site, book);
  });
});
