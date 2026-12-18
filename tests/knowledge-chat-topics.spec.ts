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
    for (const name of ["Extract topics from shared Chat spaces", "Find colleagues by their contributions", "Suggest recurring topics as types"]) {
      const setting = page.getByRole("region", { name, exact: true });
      await setting.getByRole("button", { name: "Change" }).click();
      await setting.getByRole("checkbox").check();
      await setting.getByRole("button", { name: "Save", exact: true }).click();
      await expect(setting.getByRole("button", { name: "Change" })).toBeVisible();
    }
    await page.goto(site.origin + "/#" + conversationRoute(space.id));
    await page.locator(".ch-conversation-head").getByRole("button", { name: "More options", exact: true }).click();
    await page.locator(".ch-conversation-menu").getByText("Manage conversation", { exact: true }).click();
    await page.getByRole("button", { name: "Space settings" }).click();
    const settings = page.getByRole("dialog", { name: "Space settings" });
    await settings.getByRole("checkbox", { name: "Include messages from this space in knowledge topic extraction" }).check();
    await settings.getByRole("button", { name: "Save", exact: true }).click();
    await expect(settings).toHaveCount(0);
    async function scriptTopic() {
      const scripted = await fetch(`http://127.0.0.1:${stub.port}/stub/script`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({
        model: "gpt-4.1-mini", responses: [{ text: JSON.stringify({ observations: [{ point: 1, kind: "Topic", quote: "Jasperite", confidence: 0.96 }] }) }],
      }) });
      expect(scripted.ok).toBe(true);
    }
    await scriptTopic();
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
    await page.getByRole("button", { name: "Personal settings", exact: true }).click();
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

    const messages = new Map<string, string>([[message.id, quote]]);
    for (const text of ["We received the Jasperite samples.", "Use Jasperite for the next review."]) {
      await scriptTopic();
      const extra = await call("chat.message.send", { conversation: space.id, text });
      messages.set(extra.id, text);
      await expect.poll(async () => (await call("knowledge.entity.search", { type: "Topic", query: "Jasperite" })).entities.length).toBe(messages.size);
    }
    await page.goto(site.origin + "/#/admin/knowledge");
    const recurring = page.getByRole("region", { name: "Recurring topics", exact: true });
    await expect(recurring).toContainText("3 readable messages");
    const links = recurring.getByRole("link");
    await expect(links).toHaveCount(3);
    const hrefs = await links.evaluateAll(items => items.map(link => link.getAttribute("href")));
    const expected = [...messages.keys()].map(id => "#" + conversationRoute(space.id, undefined, id));
    expect(new Set(hrefs)).toEqual(new Set(expected));
    const picked = [...messages.keys()][expected.indexOf(hrefs[0]!)];
    await links.first().click();
    await expect(page.locator(`[data-message="${picked}"]`)).toContainText(messages.get(picked)!);
    await page.goto(site.origin + "/#/admin/knowledge");
    await expect(recurring).toContainText("3 readable messages");
    await test.info().attach("recurring-topic-sources", { body: await recurring.screenshot(), contentType: "image/png" });
    await recurring.getByRole("button", { name: "Create type draft" }).click();
    const editor = page.getByRole("region", { name: "Organization ontology mappings", exact: true });
    await expect(editor.getByLabel("Organization term")).toHaveValue("org.Jasperite");
    await expect(editor.getByLabel("Matching source topic")).toHaveValue("Jasperite");
    expect((await call("knowledge.ontology.describe", {})).types.some((type: { id: string }) => type.id === "org.Jasperite")).toBe(false);
    await editor.getByLabel("Meaning").fill("A named workshop material");
    await editor.getByRole("button", { name: "Save mapping draft" }).click();
    await expect(editor.getByRole("button", { name: "Save mapping draft" })).toBeDisabled();
    await editor.getByRole("button", { name: "Preview changes" }).click();
    await expect(editor.getByRole("region", { name: "Mapping changes" })).toContainText("org.Jasperite");
    await editor.getByRole("button", { name: "Publish this draft" }).click();
    await expect(editor.getByText(/published version [1-9]/)).toBeVisible();
    expect((await call("knowledge.entity.search", { type: "org.Jasperite", query: "Jasperite" })).entities).toHaveLength(3);
    const { preferences } = await call("localization.preferences.get", {});
    await call("localization.preferences.update", { changes: { uiLocale: { value: "zh-CN", expectedVersion: preferences.uiLocale.version } } });
    await page.reload();
    await expect(page.getByRole("region", { name: "推荐反复出现的主题为组织类型", exact: true })).toBeVisible();
    await expect(page.getByRole("region", { name: "反复出现的主题", exact: true })).toBeVisible();
  } finally { await site.stop(); await matrix.close(); await stub.close(); }
});
