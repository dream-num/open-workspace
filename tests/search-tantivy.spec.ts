import { expect, test } from "@playwright/test";
import { CORE, freshServer, makeAdministrator } from "./support/first-run.ts";

test("local keyword search stays available during a rebuild and reports database fallback", async ({ page }) => {
  test.setTimeout(120_000);
  const site = await freshServer(CORE + ",files,drive,knowledge", "embedded");
  try {
    await page.goto(site.link);
    await makeAdministrator(page);
    await expect(page.getByRole("heading", { name: "The administrator and the organization" })).toHaveCount(0);
    const invoke = async (name: string, data: object) => {
      const result = await page.request.post(site.origin + "/workspace-api/capabilities/" + name, { data, headers: { origin: site.origin } });
      expect(result.ok(), name).toBeTruthy();
      return result.json();
    };
    const created = await invoke("drive.folder.create", { name: "Cinnabar shipping" });
    const find = async () => (await invoke("knowledge.search", { query: "Cinnabar", ranking: "keyword" })).passages[0]?.resource.id;
    await expect.poll(find, { timeout: 20_000 }).toBe(created.id);
    await page.goto(site.origin + "/#/admin/knowledge");
    const connection = page.getByRole("region", { name: "Search index connection" });
    const rebuild = connection.getByRole("button", { name: "Rebuild local index" });
    await expect(connection).toContainText("pending resource");
    const health = await (await page.request.get(site.origin + "/workspace-api/health/ready")).json();
    expect(health.ready).toBe(true);
    if (health.search.state === "fallback_database") {
      await expect(connection).toContainText("Local keyword searches use the workspace database");
      await expect(rebuild).toHaveCount(0);
    } else {
      const refresh = connection.getByRole("button", { name: "Refresh index status" });
      const current = async () => {
        await refresh.click();
        await expect(rebuild).toBeEnabled({ timeout: 1000 });
        await expect(connection).toContainText("The local Tantivy index is up to date.");
        await expect(connection).toContainText("1 passage · 0 pending resources");
      };
      await expect(current).toPass({ timeout: 20_000 });
      const requested = page.waitForResponse(response => response.url().endsWith("/knowledge.search.rebuild"));
      await rebuild.click();
      expect((await requested).ok()).toBeTruthy();
      expect(await find()).toBe(created.id);
      await expect(current).toPass({ timeout: 20_000 });
    }
    await test.info().attach("local-keyword-search", { body: await connection.screenshot(), contentType: "image/png" });
    expect(await find()).toBe(created.id);
  } finally { await site.stop(); }
});
