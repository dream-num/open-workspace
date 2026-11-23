import { expect, test } from "@playwright/test";
import { SERVER, startEmpty } from "./support/workspace";

test.beforeEach(startEmpty);

test("Admin controls indexing for a Drive folder and the organization without opening its content", async ({ page, request }) => {
  const api = async (id: string, input: object) => {
    const response = await request.post(SERVER + "/workspace-api/capabilities/" + id, { data: input });
    expect(response.status()).toBe(200);
    return response.json();
  };
  const folder = await api("drive.folder.create", { name: "Contract archive" });
  const nested = await api("drive.folder.create", { name: "IndexApproval", folder: folder.id });
  const search = async () => (await api("knowledge.search", { query: "IndexApproval" })).passages.map((p: { resource: { id: string } }) => p.resource.id);
  await expect.poll(search, { timeout: 20_000 }).toContain(nested.id);
  await page.goto("/#/admin/knowledge");
  const controls = page.getByRole("region", { name: "Content indexing", exact: true });
  await expect(controls.getByRole("checkbox", { name: "Index content from Drive" })).toBeChecked();
  await controls.getByLabel("Folder or shared drive name").fill("Contract archive");
  await controls.getByRole("button", { name: "Find folders and shared drives" }).click();
  await controls.getByRole("button", { name: "Contract archive", exact: true }).click();
  const scope = controls.getByRole("checkbox", { name: "Index content in Contract archive" });
  await expect(scope).toBeChecked();
  await page.route("**/workspace-api/capabilities/admin.indexing.change", route => route.fulfill({
    status: 409, json: { code: "conflict", message: "This indexing setting changed. Read it again before saving." },
  }), { times: 1 });
  await scope.click();
  await expect(controls.getByRole("alert")).toBeVisible();
  await expect(scope).toBeChecked();
  await expect(scope).toBeEnabled();
  await scope.uncheck();
  await expect.poll(search).toEqual([]);
  await page.reload();
  await controls.getByLabel("Folder or shared drive name").fill("Contract archive");
  await controls.getByRole("button", { name: "Find folders and shared drives" }).click();
  await controls.getByRole("button", { name: "Contract archive", exact: true }).click();
  await expect(scope).toBeEnabled(); await expect(scope).not.toBeChecked();
  await scope.check();
  await expect.poll(search, { timeout: 20_000 }).toContain(nested.id);
  const whole = controls.getByRole("checkbox", { name: "Index content from Drive" });
  await whole.uncheck();
  await expect(controls.getByRole("status")).toContainText("Indexing is off");
  await expect.poll(search).toEqual([]);
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(whole).toBeInViewport();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await whole.check();
  await expect.poll(search, { timeout: 20_000 }).toContain(nested.id);
});
