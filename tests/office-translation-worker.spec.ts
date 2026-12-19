import { expect, test } from "@playwright/test";
import { STUB_KEY, startModelStub } from "./support/model-stub.mjs";

test("AI-07: an interrupted editor request resumes one translated copy through the worker", async ({ page, request }) => {
  test.setTimeout(120_000);
  const catalog = await (await request.get("/workspace-api/capabilities")).json() as { id: string }[];
  test.skip(!catalog.some(entry => entry.id === "translation.document.create"), "This installation has no translation worker.");
  const http = async (id: string, input: object = {}) => {
    const response = await request.post(`/workspace-api/capabilities/${id}`, { data: input });
    const body = await response.json();
    expect(response.ok(), `${id}: ${JSON.stringify(body)}`).toBe(true);
    return body;
  };
  const use = "translation.document";
  const assignment = async () => (await http("models.use.list")).uses.find((entry: { id: string }) => entry.id === use);
  const previous = await assignment();
  // The feature document translation belongs to, turned on with each translator in turn (decision 0054), and left as found.
  const feature = async () => (await http("models.feature.list")).features.find((entry: { id: string }) => entry.id === "translation.documents") as { version: number; enabled: boolean };
  const wasOn = (await feature()).enabled;
  const glossary = "travel-" + Date.now();
  await http("localization.glossary.save", { id: glossary, from: "en", to: "fr", expectedVersion: 0, terms: [{ source: "Rocket", target: "Fusée" }] });
  const source = await http("office.document.create", { kind: "doc", name: "Travel " + glossary, text: "# Rocket" });
  const original = await http("office.doc.read", { id: source.id });
  const stub = await startModelStub();
  const connections: string[] = [];
  try {
    for (const [preset, model, api, width] of [
      ["openai-compatible", "gpt-4.1", "/v1", 1440], ["deepl", "deepl-translation", "/v2", 390],
    ] as const) {
      await page.setViewportSize({ width, height: width === 1440 ? 900 : 844 });
      const connection = await http("models.connection.create", { preset, name: preset + glossary, address: `http://127.0.0.1:${stub.port}${api}`, key: STUB_KEY });
      connections.push(connection.id);
      expect((await http("models.connection.test", { id: connection.id })).ok).toBe(true);
      await http("models.use.update", { use, expectedVersion: (await assignment()).version, enabled: true, model: { connection: connection.id, model }, fallbacks: [] });
      await http("models.feature.enable", { feature: "translation.documents", expectedVersion: (await feature()).version, uses: [{ use, model: { connection: connection.id, model } }] });

      const received: { key: string; task: string }[] = [];
      const endpoint = "**/workspace-api/capabilities/translation.document.create";
      await page.route(endpoint, async route => {
        const response = await route.fetch();
        const job = await response.json();
        expect(response.ok(), JSON.stringify(job)).toBe(true);
        expect(typeof job.id).toBe("string");
        received.push({ key: route.request().headers()["idempotency-key"], task: job.id });
        if (received.length === 1) await route.abort("connectionreset");
        else await route.fulfill({ response });
      });
      try {
        await page.goto(`/#/file/${source.id}`);
        if (width === 1440) {
          await page.getByRole("menubar").getByRole("menuitem", { name: "Tools", exact: true }).click();
          await page.getByRole("menuitem", { name: "Translate document", exact: true }).click();
        } else {
          await page.locator(".editor-header").getByRole("button", { name: "More actions", exact: true }).click();
          await page.getByRole("button", { name: "Translate document", exact: true }).click();
        }
        const dialog = page.getByRole("dialog", { name: "Translate document" });
        const name = preset + " " + glossary;
        await dialog.getByLabel("New file name").fill(name);
        await dialog.getByLabel("Target language").selectOption("fr");
        await dialog.getByRole("combobox", { name: "Organization glossary (optional)" }).selectOption(glossary);
        const submit = dialog.getByRole("button", { name: "Translate", exact: true });
        await submit.click();
        await expect(dialog.getByRole("alert")).toBeVisible();
        await submit.click();
        const output = dialog.getByRole("link", { name, exact: true });
        await expect(output).toBeVisible({ timeout: 30_000 });
        expect(received).toHaveLength(2);
        expect(received[0].key).toBeTruthy();
        expect(received[0]).toEqual(received[1]);
        const translated = (await http("workspace.task.get", { id: received[0].task })).output;
        expect(translated.id).not.toBe(source.id);
        await output.click();
        await expect(page).toHaveURL(new RegExp(`#/file/${translated.id}$`));
        await expect(page.getByRole("textbox", { name: "File name" })).toHaveValue(name);
        expect(await http("office.doc.read", { id: translated.id })).toContain("Fusée");
        expect(await http("office.doc.read", { id: source.id })).toEqual(original);
        const files = await http("drive.file.list", {});
        expect(files.filter((file: { name: string }) => file.name === name)).toHaveLength(1);
      } finally {
        await page.unroute(endpoint);
      }
    }
  } finally {
    if (!wasOn && (await feature()).enabled) await http("models.feature.disable", { feature: "translation.documents", expectedVersion: (await feature()).version });
    await http("models.use.update", { use, expectedVersion: (await assignment()).version, enabled: previous.enabled, model: previous.model ?? null, fallbacks: previous.fallbacks });
    for (const id of connections) await http("models.connection.remove", { id });
    await stub.close();
  }
});
