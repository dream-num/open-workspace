import { expect, test } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { SERVER } from "./support/workspace";

test("an administrator reloads an edited or removed model connection after a conflicting save", async ({ page, request }) => {
  const name = "Concurrent " + randomUUID();
  const call = (capability: string, data: object) => request.post(`${SERVER}/workspace-api/capabilities/${capability}`, { data });
  const made = await call("models.connection.create", { preset: "openai-compatible", name, address: "http://127.0.0.1:9/v1" });
  expect(made.ok()).toBe(true);
  const { id, version } = await made.json() as { id: string; version: number };
  try {
    await page.goto("/#/admin/p/models.ai/connections");
    await page.getByRole("button", { name: "Edit " + name, exact: true }).click();
    const dialog = page.getByRole("dialog");
    await dialog.getByLabel("Name", { exact: true }).fill("Old draft");
    expect((await call("models.connection.update", { id, expectedVersion: version, name: name + " updated" })).ok()).toBe(true);
    await dialog.getByRole("button", { name: "Save", exact: true }).click();
    await expect(dialog.getByRole("alert")).toContainText("changed by someone else");
    await dialog.getByRole("button", { name: "Reload connection" }).click();
    await expect(dialog.getByLabel("Name", { exact: true })).toHaveValue(name + " updated");
    expect((await call("models.connection.remove", { id })).ok()).toBe(true);
    await dialog.getByRole("button", { name: "Save", exact: true }).click();
    await dialog.getByRole("button", { name: "Reload connection" }).click();
    await expect(dialog).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Add connection" })).toBeEnabled();
  } finally {
    const cleanup = await call("models.connection.remove", { id });
    expect([200, 404]).toContain(cleanup.status());
  }
});

test("a delayed usage page cannot append old calls after the outcome filter changes", async ({ page }) => {
  const make = (id: string, outcome: string) => ({ id, at: 100, actor: { id: "ada", name: "Ada" }, module: "minutes",
    use: "minutes.summary", connection: "test", model: id, durationMs: 1, attempt: 0, meter: "service", outcome });
  const full = Array.from({ length: 50 }, (_, index) => make("initial-" + index, "done"));
  let release!: () => void;
  const delayed = new Promise<void>((resolve) => { release = resolve; });
  // Control response order independently of table size or connection speed. All other requests reach the workspace server.
  await page.route("**/workspace-api/capabilities/models.usage.list", async (route) => {
    const input = route.request().postDataJSON();
    if (input.before !== undefined) {
      expect(input).toMatchObject({ before: 100, beforeId: "initial-49" });
      await delayed;
      return route.fulfill({ json: [make("old-page", "done")] });
    }
    return route.fulfill({ json: input.outcome === "failed" ? [make("new-filter", "failed")] : full });
  });
  await page.goto("/#/admin/p/models.ai/usage");
  const rows = page.getByRole("table", { name: "Usage" }).locator("tbody tr");
  await expect(rows).toHaveCount(50);
  const paging = page.waitForRequest((request) => request.url().endsWith("/models.usage.list") && request.postDataJSON().before === 100);
  try {
    await page.getByRole("button", { name: "Show more" }).click();
    await paging;
    await page.getByRole("combobox", { name: "Outcome" }).selectOption("failed");
    await expect(rows).toHaveCount(1);
    await expect(rows.first()).toContainText("new-filter");
    const completed = page.waitForResponse((reply) => reply.url().endsWith("/models.usage.list") && reply.request().postDataJSON().before === 100);
    release();
    await (await completed).finished();
    await expect(rows).toHaveCount(1);
    await expect(page.getByRole("button", { name: "Show more" })).toHaveCount(0);
  } finally { release(); }
});
