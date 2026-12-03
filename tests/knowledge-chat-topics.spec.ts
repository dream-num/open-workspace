import { expect, test } from "@playwright/test";
import { conversationRoute } from "../platform/core/src/navigation.ts";
import { CORE, freshServer, makeAdministrator } from "./support/first-run.ts";
import { createHomeserver } from "./support/matrix-homeserver.mjs";
import { startModelStub } from "./support/model-stub.mjs";

test("a member follows a Chat topic to its message and controls recommendations based on their own contribution", async ({ page }) => {
  test.setTimeout(150_000);
  const key = "synthetic-browser-chat-topics";
  const matrix = createHomeserver({ jwtKey: key, jwtIssuer: "open-workspace", jwtAudience: "open-workspace-chat", serverName: "chat.test" });
  const port = await matrix.listen(0);
  const stub = await startModelStub();
  const site = await freshServer(CORE + ",files,drive,chat,copilot,models,knowledge", "embedded",
    { WORKSPACE_CHAT_MATRIX_URL: "http://127.0.0.1:" + port, WORKSPACE_CHAT_MATRIX_JWT_KEY: key });
  async function call(name: string, data: object) {
    const response = await page.request.post(site.origin + "/workspace-api/capabilities/" + name, { data, headers: { origin: site.origin } });
    const body = await response.json(); expect(response.status(), name + " " + JSON.stringify(body)).toBe(200); return body;
  }
  try {
    await page.goto(site.link);
    await makeAdministrator(page);
    await expect(page.getByRole("heading", { name: "The administrator and the organization" })).toHaveCount(0);
    const { id: connection } = await call("models.connection.create", { name: "Private topic model", preset: "openai-compatible", address: stub.url, key: stub.key, private: true });
    expect((await call("models.connection.test", { id: connection })).ok).toBe(true);
    await call("models.use.update", { use: "knowledge.extract", model: { connection, model: "gpt-4.1-mini" }, fallbacks: [], expectedVersion: 0 });
    await call("models.feature.enable", { feature: "knowledge.meetingFacts", expectedVersion: 0 });
    const space = await call("chat.conversation.create", { kind: "space", name: "Materials", people: [] });
    await page.goto(site.origin + "/#/admin/knowledge");
    for (const name of ["Extract topics from shared Chat spaces", "Find colleagues by their contributions"]) {
      const setting = page.getByRole("region", { name, exact: true });
      await setting.getByRole("button", { name: "Change" }).click();
      await setting.getByRole("checkbox").check();
      await setting.getByRole("button", { name: "Save", exact: true }).click();
      await expect(setting.getByRole("button", { name: "Change" })).toBeVisible();
    }
    await page.goto(site.origin + "/#" + conversationRoute(space.id));
    await page.getByRole("button", { name: "More options", exact: true }).first().click();
    await page.getByRole("button", { name: "Space settings" }).click();
    const settings = page.getByRole("dialog", { name: "Space settings" });
    await settings.getByRole("checkbox", { name: "Include messages from this space in knowledge topic extraction" }).check();
    await settings.getByRole("button", { name: "Save", exact: true }).click();
    await expect(settings).toHaveCount(0);
    await fetch(`http://127.0.0.1:${stub.port}/stub/script`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({
      model: "gpt-4.1-mini", responses: [{ text: JSON.stringify({ observations: [{ point: 1, kind: "Topic", quote: "Jasperite", confidence: 0.96 }] }) }],
    }) });
    const quote = "Our next workshop covers Jasperite.";
    const message = await call("chat.message.send", { conversation: space.id, text: quote });
    await expect.poll(async () => (await call("knowledge.entity.search", { type: "Topic", query: "Jasperite" })).entities.length).toBe(1);
    await page.goto(site.origin + "/#/admin/knowledge");
    const catalog = page.getByRole("region", { name: "Knowledge ontology" });
    await catalog.getByLabel("Entity type or relation").selectOption("Topic");
    await catalog.getByLabel("Search your accessible examples").fill("Jasperite");
    await catalog.getByRole("button", { name: "Find examples" }).click();
    await catalog.getByRole("combobox", { name: "Example", exact: true }).selectOption({ label: "Jasperite" });
    await catalog.getByRole("link", { name: "Open cited message" }).click();
    await expect(page.locator(`[data-message="${message.id}"]`)).toContainText(quote);
    await page.goto(site.origin + "/#/copilot");
    await page.getByRole("tab", { name: "Your agent", exact: true }).click();
    const contributions = page.getByRole("region", { name: "My knowledge contributions" });
    await expect(contributions.getByRole("link", { name: quote })).toBeVisible();
    await contributions.getByRole("button", { name: "Hide from suggestions" }).click();
    await expect(contributions.getByRole("button", { name: "Include in suggestions" })).toBeVisible();
    await contributions.getByLabel("Find a colleague by project or topic").fill("Jasperite");
    await contributions.getByRole("button", { name: "Find colleagues" }).click();
    await expect(contributions.getByText("No colleagues found in the sources you can read.")).toBeVisible();
    await contributions.getByRole("button", { name: "Include in suggestions" }).click();
    await contributions.getByRole("button", { name: "Find colleagues" }).click();
    await expect(contributions.getByRole("link", { name: quote })).toHaveCount(2);
    await test.info().attach("employee-knowledge-contributions", { body: await contributions.screenshot(), contentType: "image/png" });
  } finally { await site.stop(); await matrix.close(); await stub.close(); }
});
