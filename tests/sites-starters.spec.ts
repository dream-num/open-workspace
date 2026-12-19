import { expect, test, type APIRequestContext } from "@playwright/test";
import { resetPreferences, setLanguage } from "./support/localization";
import { CORE, freshServer, makeAdministrator, skipStarterPack } from "./support/first-run";

async function capability<T>(request: APIRequestContext, id: string, input: object): Promise<T> {
  const response = await request.post(`/workspace-api/capabilities/${id}`, { data: input });
  expect(response.ok(), `${id}: ${await response.text()}`).toBe(true);
  return response.json() as Promise<T>;
}

test("the gallery opens its bundled examples in a workspace without a Sites hostname", async ({ page }) => {
  test.setTimeout(120_000);
  const server = await freshServer(`${CORE},files,drive,office,exchange,sites`, "off", { WORKSPACE_SITES_ORIGIN: "" });
  try {
    await page.goto(server.link);
    await makeAdministrator(page);
    await skipStarterPack(page);
    await page.getByRole("button", { name: "Open the workspace" }).click();
    const frame = page.frameLocator("iframe.ss-frame");
    for (const name of ["Audience growth", "Architecture studio", "Employee services"]) {
      await page.goto(server.origin + "/#/sites");
      await page.getByRole("button", { name: "Template gallery" }).click();
      const gallery = page.getByRole("region", { name: "Start a new site" });
      if (name === "Audience growth") {
        await gallery.getByRole("button", { name: "Preview Audience growth" }).click();
        await page.getByRole("dialog").getByRole("button", { name: "Use template" }).click();
      } else {
        await gallery.getByRole("button", { name }).filter({ hasText: name }).click();
      }
      await expect(page.getByText(/^Template preview\./)).toBeVisible();
      await expect(frame.locator("h1").first()).toBeVisible();
      expect(await frame.locator("body").evaluate(() => [window.origin, "workspace" in window])).toEqual(["null", false]);
      if (name === "Audience growth") await expect(frame.locator(".metrics strong").first()).toHaveText("93,391");
      if (name === "Architecture studio") {
        await expect(frame.locator(".cover")).toHaveCSS("background-image", /data:image\/webp/);
        await frame.locator("header nav a").first().click();
        await expect(frame.locator("#house")).toBeInViewport();
        await expect.poll(() => frame.locator("#house img").evaluate(image => (image as HTMLImageElement).naturalWidth)).toBeGreaterThan(0);
      }
    }
    await frame.getByRole("searchbox").fill("badge");
    await expect(frame.getByText("Pick up a badge", { exact: false })).toBeVisible();
  } finally { await server.stop(); }
});

for (const [template, title] of [["growth", "Audience growth"], ["revenue", "Revenue report"]]) {
  test(`${title} creates a separate sample sheet and follows changes after publication (SITE-03 to SITE-06)`, async ({ page, request }) => {
    test.setTimeout(120_000);
    await page.goto("/#/sites");
    await page.getByRole("region", { name: "Start a new site" }).getByRole("button", { name: title }).click();
    const frame = page.locator("iframe.ss-frame").contentFrame();
    await expect(frame.getByRole("heading", { name: title })).toBeVisible();
    await expect(frame.getByRole("status").first()).toHaveText("Sample data");
    const site = page.url().split("#/file/")[1].split("?")[0];
    await page.getByRole("button", { name: "Link a sheet" }).click();
    await page.getByRole("button", { name: "Create and link a sample sheet" }).click();
    await expect(frame.getByRole("status").first()).toHaveText("Linked sheet", { timeout: 90_000 });
    const { bindings } = await capability<{ bindings: { name: string; source: { id: string }; operations: string[] }[] }>(
      request, "sites.binding.list", { site });
    expect(bindings).toHaveLength(1);
    expect(bindings[0]).toMatchObject({ name: template, operations: ["list"] });

    const address = `report-${site.slice(0, 12)}`;
    await capability(request, "sites.release.publish", { site, address });
    await page.goto(`/s/${address}`);
    await expect(frame.getByRole("status").first()).toHaveText("Linked sheet");
    const totals = frame.locator(".metrics strong");
    const growth = template === "growth";
    await expect(totals.first()).toHaveText(growth ? "93,391" : "$582,813");
    await frame.getByRole("combobox", { name: "Channel" }).selectOption("Direct");
    await capability(request, "office.sheet.write", { id: bindings[0].source.id, cell: "C2", rows: [[5000, 250]] });
    const firstPeriod = frame.getByRole("row").last();
    await expect(firstPeriod.getByRole("cell").nth(1)).toHaveText(growth ? "5,000" : "$4,750", { timeout: 15_000 });
    await expect(firstPeriod.getByRole("cell").last()).toHaveText(growth ? "5%" : "$250");
    await page.reload();
    await expect(totals.first()).toHaveText(growth ? "97,868" : "$574,734");
    const period = growth ? "2026-07-01" : "2027-01";
    await capability(request, "office.sheet.write", {
      id: bindings[0].source.id, cell: growth ? "A92" : "A38", rows: [[period, "Direct", 100, 15]],
    });
    await expect(totals.first()).toHaveText(growth ? "97,968" : "$574,819", { timeout: 15_000 });
    const slider = frame.getByRole("slider");
    await expect(slider).toHaveAttribute("aria-valuetext", growth ? /2026-07-01/ : /2027-01/);
    await slider.press("Home");
    await expect(slider).toHaveAttribute("aria-valuetext", growth ? /2026-06-01/ : /2026-01/);
    await page.setViewportSize({ width: 390, height: 844 });
    await expect.poll(() => frame.locator("body").evaluate(body => body.scrollWidth <= body.clientWidth)).toBe(true);
  });
}

test("a dashboard maps existing sheet columns, includes later pages and clears invalid data", async ({ page, request }) => {
  test.slow();
  const name = `Campaign ${Date.now().toString(36)}`;
  const rows = Array.from({ length: 201 }, () => ["Partner", 3, "2026-04-08", 10]);
  const sheet = await capability<{ id: string }>(request, "office.document.create", {
    kind: "sheet", name, rows: [["Source", "Joined", "On", "Views"], ...rows, ["Search", 0, "2026-04-09", 0]],
  });
  const site = await capability<{ id: string }>(request, "sites.project.create", { name, template: "growth" });
  await page.goto(`/#/file/${site.id}`);
  const frame = page.locator("iframe.ss-frame").contentFrame();
  await page.getByRole("button", { name: "Link a sheet" }).click();
  const bind = page.getByRole("dialog", { name: "Show data from a sheet" });
  await bind.getByLabel("Spreadsheet", { exact: true }).click();
  await page.getByRole("option").filter({ hasText: name }).dblclick();
  await bind.getByLabel("Data", { exact: true }).selectOption("range");
  await bind.getByLabel("Range", { exact: true }).fill("A1:D203");
  await bind.getByRole("button", { name: "Read columns" }).click();
  const submit = bind.getByRole("button", { name: "Bind", exact: true });
  for (const [label, header] of [["Day", "On"], ["Channel", "Source"], ["Visits", "Views"], ["Activations", "Views"]]) {
    await bind.getByRole("combobox", { name: label, exact: true }).selectOption(header, { timeout: 8_000 });
  }
  await expect(submit).toBeDisabled();
  await bind.getByRole("combobox", { name: "Activations" }).selectOption("Joined");
  await submit.click();
  await expect(bind).toBeHidden({ timeout: 45_000 });
  const totals = frame.locator(".metrics strong");
  await expect(totals).toHaveText(["2,010", "603", "30%", "1,005"]);
  await frame.getByRole("combobox", { name: "Period" }).selectOption("recent");
  await expect(totals).toHaveText(["0", "0", "—", "0"]);
  await capability(request, "office.sheet.write", { id: sheet.id, cell: "D203", rows: [[-1]] });
  await expect(frame.getByRole("status").first()).toContainText("Check the period", { timeout: 15_000 });
  await expect(totals).toHaveCount(0);
  await capability(request, "office.sheet.write", { id: sheet.id, cell: "D203", rows: [[450]] });
  await expect(totals.first()).toHaveText("450", { timeout: 15_000 });
});

test("a localized editor recognizes English dashboard columns and keeps the binding across language changes", async ({ page, request }) => {
  test.slow();
  const name = `Sales ${Date.now().toString(36)}`;
  await capability(request, "office.document.create", {
    kind: "sheet", name, rows: [["Channel", "Refunds", "Month", "Sales"], ["Direct", 50, "2026-04", 800]],
  });
  const frame = page.locator("iframe.ss-frame").contentFrame();
  await setLanguage(request, "zh-CN");
  try {
    const site = await capability<{ id: string }>(request, "sites.project.create", { name, template: "revenue" });
    await page.goto(`/#/file/${site.id}`);
    await expect(frame.getByRole("heading", { name: "Revenue report" })).toBeVisible();
    await page.getByRole("button", { name: "关联表格", exact: true }).click();
    const bind = page.getByRole("dialog", { name: "显示表格中的数据" });
    await bind.getByLabel("电子表格", { exact: true }).click();
    await page.getByRole("option").filter({ hasText: name }).dblclick();
    await bind.getByLabel("数据", { exact: true }).selectOption("range");
    await bind.getByLabel("范围", { exact: true }).fill("A1:D20");
    await bind.getByRole("button", { name: "读取列" }).click();
    await expect(bind.getByRole("combobox", { name: "退款额" })).toHaveValue("Refunds");
    await bind.getByRole("button", { name: "绑定", exact: true }).click();
    await expect(frame.getByRole("status").first()).toHaveText("Linked sheet", { timeout: 45_000 });
  } finally { await resetPreferences({ request }); }
  await page.reload();
  await expect(frame.locator(".metrics strong").first()).toHaveText("$750", { timeout: 15_000 });
});

test("employee services can be found from the gallery and searched after publication", async ({ page, request }) => {
  await page.goto("/#/sites");
  await page.getByRole("button", { name: "Template gallery" }).click();
  const gallery = page.getByRole("region", { name: "Start a new site" });
  await gallery.getByRole("button", { name: /^Employee services/ }).click();
  const frame = page.locator("iframe.ss-frame").contentFrame();
  await expect(frame.getByRole("searchbox")).toBeVisible();
  const site = page.url().split("#/file/")[1].split("?")[0];
  const address = `guide-${site.slice(0, 12)}`;
  await capability(request, "sites.release.publish", { site, address });
  await page.goto(`/s/${address}`);
  const box = frame.getByRole("searchbox");
  await box.fill("badge");
  await expect(frame.getByText("Pick up a badge", { exact: false })).toBeVisible();
  await expect(frame.getByRole("link", { name: "Travel" })).toBeHidden();
  await box.fill("unmatched");
  await expect(frame.getByRole("status")).toContainText("No matching service");
  await box.fill("");
  await frame.getByRole("link", { name: "Travel" }).click();
  await expect(frame.getByText("Send your destination", { exact: false })).toBeVisible();
});

test("the company, portfolio and intranet starters keep their own images on narrow screens", async ({ page, request }) => {
  test.slow();
  await page.setViewportSize({ width: 390, height: 844 });
  for (const [template, title] of [["studio", "Stillform"], ["folio", "Selected work"], ["hub", "Welcome aboard."]]) {
    const site = await capability<{ id: string }>(request, "sites.project.create", { name: title, template });
    await page.goto(`/#/file/${site.id}`);
    const frame = page.locator("iframe.ss-frame").contentFrame();
    await expect(frame.getByRole("heading", { name: title, exact: false }).first()).toBeVisible();
    await expect.poll(() => frame.locator("body").evaluate(body => body.scrollWidth <= body.clientWidth)).toBe(true);
    const photo = frame.locator(template === "folio" ? ".photo" : ".cover").first();
    await expect(photo).toHaveCSS("background-image", /\.webp/);
    await photo.evaluate(async node => {
      const url = getComputedStyle(node).backgroundImage.match(/url\("([^"]+\.webp)"\)/)?.[1];
      const image = document.createElement("img");
      image.src = url ?? "";
      await image.decode();
    });
    if (template !== "studio") {
      await frame.locator("summary").first().click();
      await expect(frame.locator("details[open] p")).toBeVisible();
    }
  }
});
