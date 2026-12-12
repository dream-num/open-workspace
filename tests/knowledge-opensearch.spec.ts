import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { expect, test } from "@playwright/test";
import { CORE, freshServer, makeAdministrator } from "./support/first-run.ts";
import { searchCluster } from "../apps/api/src/testing-opensearch.ts";

test("an administrator verifies the search connection, watches synchronization and returns to local search", async ({ page }) => {
  test.setTimeout(120_000);
  const cluster = await searchCluster();
  const site = await freshServer(CORE + ",files,drive,office,exchange,knowledge", "embedded");
  const recognition = createServer((req, res) => {
    const configured = req.method === "GET" && req.url?.startsWith("/documentintelligence/documentModels/prebuilt-read?") &&
      req.headers["ocp-apim-subscription-key"] === "fixture-recognition-key";
    res.writeHead(configured ? 200 : 403, { "Content-Type": "application/json" }).end(JSON.stringify({ modelId: configured ? "prebuilt-read" : undefined }));
  });
  await new Promise<void>(resolve => recognition.listen(0, "127.0.0.1", resolve));
  const region = (name: string) => page.getByRole("region", { name, exact: true });
  async function setting(name: string, value: string | boolean) {
    const control = region(name);
    const previous = await control.locator(".ad-value").innerText();
    await control.getByRole("button", { name: "Change" }).click();
    if (typeof value === "boolean") await control.getByRole("checkbox").setChecked(value);
    else if (await control.getByRole("combobox").count()) await control.getByRole("combobox").selectOption(value);
    else await control.locator("input").fill(value);
    await control.getByRole("button", { name: "Save", exact: true }).click();
    // The editor closes before the refreshed settings and connection controls arrive.
    await expect(control.getByRole("button", { name: "Change" })).toBeVisible();
    await expect(control.locator(".ad-value")).not.toHaveText(previous);
  }
  async function call(name: string, data: object) {
    const response = await page.request.post(site.origin + "/workspace-api/capabilities/" + name, { data, headers: { origin: site.origin } });
    const body = await response.json(); expect(response.status(), name + " " + JSON.stringify(body)).toBe(200); return body;
  }
  try {
    await page.goto(site.link);
    await makeAdministrator(page);
    await expect(page.getByRole("heading", { name: "The administrator and the organization" })).toHaveCount(0);
    await page.goto(site.origin + "/#/admin/knowledge");
    const ocr = region("Scan and image recognition");
    await expect(region("OCR mode").locator(".ad-value")).toHaveText("Off");
    await expect(region("Document Intelligence endpoint")).toHaveCount(0);
    await expect(region("Local OCR model")).toHaveCount(0);
    await expect(ocr.getByRole("button", { name: "Test OCR connection" })).toBeDisabled();
    await setting("OCR mode", "local");
    await expect(region("Local OCR model").locator(".ad-value")).toHaveText("Small");
    await expect(ocr.getByRole("rowheader")).toHaveText(["Tiny", "Small", "Medium"]);
    await expect(ocr.getByRole("row")).toHaveCount(4);
    await expect(ocr.getByRole("columnheader", { name: "Overall accuracy" })).toBeVisible();
    await expect(ocr.getByRole("row").filter({ hasText: "Small" })).toContainText("81.3%");
    await setting("Local OCR model", "medium");
    await expect(region("Local OCR model").locator(".ad-value")).toHaveText("Medium");
    await ocr.getByRole("button", { name: "Test OCR connection" }).click();
    await expect(ocr.getByRole("status")).toHaveText("The selected model has no local service configured on this machine.");
    await test.info().attach("local-OCR", { body: await ocr.screenshot(), contentType: "image/png" });
    await setting("OCR mode", "remote");
    await expect(region("Local OCR model")).toHaveCount(0);
    await ocr.getByRole("button", { name: "Test OCR connection" }).click();
    await expect(ocr.getByRole("status")).toHaveText("Configure the endpoint and credential first.");
    await setting("Document Intelligence endpoint", "http://127.0.0.1:" + (recognition.address() as AddressInfo).port);
    await setting("OCR subscription key", "fixture-recognition-key");
    await expect(page.getByText("fixture-recognition-key", { exact: true })).toHaveCount(0);
    await ocr.getByRole("button", { name: "Test OCR connection" }).click();
    await expect(ocr.getByRole("status")).toHaveText("The Read model is reachable.");
    await test.info().attach("configured-OCR", { body: await ocr.screenshot(), contentType: "image/png" });
    await setting("OCR mode", "off");
    await page.reload();
    await expect(region("OCR mode").locator(".ad-value")).toHaveText("Off");
    await expect(region("OCR subscription key")).toHaveCount(0);
    const connection = region("Search index connection");
    await expect(connection).toContainText(/local Tantivy index|Local keyword searches use the workspace database/);
    await expect(connection).toContainText("pending resources");
    await connection.getByRole("button", { name: "Test OpenSearch connection" }).click();
    await expect(connection.getByRole("status")).toHaveText("Set the cluster URL before testing.");
    await setting("OpenSearch cluster URL", cluster.url);
    await setting("OpenSearch credential", "fixture-search-key");
    await expect(page.getByText("fixture-search-key", { exact: true })).toHaveCount(0);
    await connection.getByRole("button", { name: "Test OpenSearch connection" }).click();
    await expect(connection.getByRole("status")).toHaveText("The cluster indexed, found and removed a test record.");
    expect(cluster.docs.size).toBe(0);
    const file = await call("office.document.create", { name: "Routing briefing", kind: "doc", text: "Jasperite warehouse route" });
    await setting("Use OpenSearch for keyword searches", true);
    await expect.poll(() => cluster.docs.size).toBeGreaterThan(0);
    await expect(async () => {
      await connection.getByRole("button", { name: "Refresh index status" }).click();
      await expect(connection).toContainText("The OpenSearch index is synchronized.", { timeout: 1000 });
    }).toPass({ timeout: 10000 });
    expect((await call("knowledge.search", { query: "Jasperite" })).passages[0].resource.id).toBe(file.id);
    await test.info().attach("configured-search-index", { body: await connection.screenshot(), contentType: "image/png" });
    await setting("Use OpenSearch for keyword searches", false);
    await connection.getByRole("button", { name: "Refresh index status" }).click();
    await expect(connection).toContainText(/local Tantivy index|Local keyword searches use the workspace database/);
    await page.goto(site.origin + "/#/drive");
    const drive = page.getByRole("searchbox", { name: "Search in Drive" });
    await drive.fill("Jasperite");
    await drive.press("Enter");
    await page.getByRole("button", { name: "Search inside files across the workspace" }).click();
    const sources = page.getByRole("dialog", { name: "Search workspace content" });
    await expect(sources.getByLabel("Search in")).toHaveValue("place");
    await expect(sources.getByText("Jasperite warehouse route", { exact: true })).toBeVisible();
    const citation = sources.getByRole("link", { name: "Routing briefing" });
    await expect(citation).toHaveAttribute("href", new RegExp("#/file/" + file.id + "\\?passage="));
    await test.info().attach("drive-content-search", { body: await sources.screenshot(), contentType: "image/png" });
    await citation.click();
    await expect(page).toHaveURL(new RegExp("#/file/" + file.id));
  } finally { await site.stop(); await cluster.close(); await new Promise<void>(done => recognition.close(() => done())); }
});
