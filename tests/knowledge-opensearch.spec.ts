import { expect, test } from "@playwright/test";
import { CORE, freshServer, makeAdministrator } from "./support/first-run.ts";
import { searchCluster } from "../apps/api/src/testing-opensearch.ts";

test("an administrator verifies the search connection, watches synchronization and returns to local search", async ({ page }) => {
  test.setTimeout(120_000);
  const cluster = await searchCluster();
  const site = await freshServer(CORE + ",files,drive,office,exchange,knowledge", "embedded");
  const region = (name: string) => page.getByRole("region", { name, exact: true });
  async function setting(name: string, value: string | boolean) {
    const control = region(name);
    await control.getByRole("button", { name: "Change" }).click();
    if (typeof value === "boolean") await control.getByRole("checkbox").setChecked(value);
    else await control.locator("input").fill(value);
    await control.getByRole("button", { name: "Save", exact: true }).click();
    await expect(control.getByRole("button", { name: "Change" })).toBeVisible();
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
    const connection = region("Search index connection");
    await expect(connection).toContainText("Keyword searches use the workspace database.");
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
    await expect(connection).toContainText("Keyword searches use the workspace database.");
  } finally { await site.stop(); await cluster.close(); }
});
