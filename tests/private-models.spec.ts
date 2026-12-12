import { expect, test, type APIRequestContext, type Page } from "@playwright/test";
import { openAdminPage } from "./support/admin";
import { LLM_STUB_KEY, startLlmStub } from "./support/llm-stub.mjs";
import { clearAttention, SERVER } from "./support/workspace";

/*
 * Package A4 (Private models, AI-08) in Chrome against the production build and the real services/llm
 * HTTP server (`tests/support/llm-stub.mjs`):
 * - Adds a Self-hosted model server connection in Admin › Apps › AI models (marked private by default,
 *   showing the 127.0.0.1:3060/v1 hint, bearer key sealed and never shown again).
 * - Tests discovery of qwen2.5-0.5b-instruct and nomic-embed-text-v1.5, assigns them to defaults and
 *   features, enables private-only Documents policy, runs the fast voice-tidying use and private document
 *   summary offline, and checks Usage.
 * - Also verifies adding a keyless self-hosted connection with an explicit initial model list.
 */

let llm: Awaited<ReturnType<typeof startLlmStub>>;
test.beforeAll(async () => { llm = await startLlmStub(); });
test.afterAll(async ({ request }) => { await clean(request); await llm.close(); });
test.beforeEach(async ({ request }) => {
  await clean(request);
  await clearAttention(request);
});

async function capability(request: APIRequestContext, id: string, input: object = {}) {
  const response = await request.post(`${SERVER}/workspace-api/capabilities/${id}`, { data: input });
  return { status: response.status(), body: await response.json() };
}

const managedSettings = ["models.policy.privateData", "models.voice.tidy"];

async function clean(request: APIRequestContext) {
  for (const setting of (await capability(request, "admin.setting.list", { scope: "organization" })).body as { key: string; own?: { version: number; value?: unknown } }[]) {
    if (managedSettings.includes(setting.key) && setting.own?.value !== undefined) {
      await capability(request, "admin.setting.change", { key: setting.key, expectedVersion: setting.own.version });
    }
  }
  for (const connection of (await capability(request, "models.connection.list")).body as { id: string }[]) {
    await capability(request, "models.connection.remove", { id: connection.id });
  }
  for (const feature of ((await capability(request, "models.feature.list")).body.features ?? []) as { id: string; enabled: boolean; version: number }[]) {
    if (feature.enabled) {
      await capability(request, "models.feature.disable", { feature: feature.id, expectedVersion: feature.version });
    }
  }
  for (const use of ((await capability(request, "models.use.list")).body.uses ?? []) as { id: string; enabled: boolean; model?: object; fallbacks: object[]; version: number }[]) {
    if (!use.enabled || use.model || use.fallbacks.length) {
      await capability(request, "models.use.update", { use: use.id, expectedVersion: use.version, enabled: true, model: null, fallbacks: [] });
    }
  }
}

async function openAiModels(page: Page) {
  await page.goto("/#/admin");
  await openAdminPage(page, "Apps", "AI & knowledge", "AI models and policies");
  await expect(page.getByRole("heading", { name: "AI models and policies", level: 1 })).toBeVisible();
}

const tab = (page: Page, name: string) => page.getByRole("tab", { name, exact: true });

test("self-hosted services/llm connection discovers models, runs fast and private-only uses offline, and never exposes its key (AI-08)", async ({ page, request }) => {
  // The shared workspace can report an outside connection incident while the model defaults are being edited.
  const incident = page.getByRole("region", { name: /^Operational incident \(P1\): Outside connection/ });
  await page.addLocatorHandler(incident, card => card.getByRole("button", { name: "Dismiss", exact: true }).click());
  await openAiModels(page);
  await tab(page, "Connections").click();
  await page.getByRole("button", { name: "Add connection" }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByLabel("Provider").selectOption("self-hosted");
  await expect(dialog.getByRole("checkbox")).toBeChecked();
  await expect(dialog.getByLabel("Address")).toHaveAttribute("placeholder", "http://127.0.0.1:3060/v1");
  await dialog.getByLabel("Name").fill("Local LLM");
  await dialog.getByLabel("Address").fill(llm.url);
  await dialog.getByLabel("API key").fill(LLM_STUB_KEY);
  await dialog.getByRole("button", { name: "Add", exact: true }).click();
  await expect(dialog).toBeHidden();

  const row = page.getByRole("table", { name: "Connections" }).getByRole("row").filter({ hasText: "Local LLM" });
  await expect(row).toContainText("Stays in the company");
  await expect(row).toContainText("Set");
  await expect(row).toContainText("Not tested");

  await page.getByRole("button", { name: "Test Local LLM" }).click();
  await expect(row).toContainText("Working · 2 models");

  // Models tab lists both catalog models as staying in the company with inferred capabilities.
  await tab(page, "Models").click();
  const models = page.getByRole("table", { name: "Models" });
  const qwenRow = models.getByRole("row").filter({ hasText: "qwen2.5-0.5b-instruct" });
  await expect(qwenRow).toContainText("ChatToolsStructured output");
  await expect(qwenRow).toContainText("Stays in the company");
  const nomicRow = models.getByRole("row").filter({ hasText: "nomic-embed-text-v1.5" });
  await expect(nomicRow).toContainText("Embeddings");
  await expect(nomicRow).toContainText("Stays in the company");

  // Roles tab: assign self-hosted models to roles, then enable features on Features tab.
  await tab(page, "Roles").click();
  for (const [roleName, model] of [["Fast model", "qwen2.5-0.5b-instruct"], ["Main model", "qwen2.5-0.5b-instruct"], ["Embeddings", "nomic-embed-text-v1.5"]]) {
    await page.getByRole("button", { name: `Change ${roleName}` }).click();
    const editRole = page.getByRole("dialog", { name: `Change ${roleName}` });
    await editRole.getByLabel("Primary model").selectOption({ label: `${model} · Local LLM` });
    await editRole.getByRole("button", { name: "Save immediately" }).click();
    await expect(editRole).toBeHidden();
  }
  await tab(page, "Features").click();

  const tidyingRow = page.locator("tbody tr[data-feature='models.tidying']");
  await tidyingRow.getByRole("switch", { name: "Turn on Tidying what was said" }).click();
  await page.getByRole("dialog", { name: "Turn on Tidying what was said" }).getByRole("button", { name: "Turn on", exact: true }).click();
  await expect(tidyingRow).toContainText("Ready");

  const docsRow = page.locator("tbody tr[data-feature='modelsfixture.documents']");
  await docsRow.getByRole("switch", { name: "Turn on Test document summaries" }).click();
  await page.getByRole("dialog", { name: "Turn on Test document summaries" }).getByRole("button", { name: "Turn on", exact: true }).click();
  await expect(docsRow).toContainText("Ready");

  // Policies tab: restrict Documents to private connections only.
  await tab(page, "Policies").click();
  await page.getByRole("checkbox", { name: "Documents" }).click();
  await expect(page.getByRole("checkbox", { name: "Documents" })).toBeChecked();

  // Enable voice tidying for the fixture voice use and verify fast use + private document use work offline.
  const tidySetting = ((await capability(request, "admin.setting.list", { scope: "organization" })).body as { key: string; own?: { version: number } }[])
    .find((entry) => entry.key === "models.voice.tidy");
  const changed = await capability(request, "admin.setting.change", {
    key: "models.voice.tidy",
    value: ["modelsfixture.voice"],
    expectedVersion: tidySetting?.own?.version ?? 0,
  });
  expect(changed.status).toBe(200);

  const tidied = await capability(request, "models.voice.tidy", {
    use: "modelsfixture.voice",
    text: "um ship the offline model release uh today",
  });
  expect(tidied).toEqual({
    status: 200,
    body: {
      text: "Ship the offline model release today.",
      spoken: "um ship the offline model release uh today",
      changed: true,
    },
  });

  const docSummary = await capability(request, "modelsfixture.document.summarize", {
    text: "Private deployment checklist.",
  });
  expect(docSummary.status).toBe(200);
  expect(docSummary.body.summary).toContain("Private answer from qwen2.5-0.5b-instruct: Private deployment checklist.");

  // Usage tab records both private calls; key never appears on screen or in API answers.
  await tab(page, "Usage").click();
  const usageTable = page.getByRole("table", { name: "Usage" });
  await expect(usageTable).toContainText("models.voiceTidy");
  await expect(usageTable).toContainText("modelsfixture.document");
  await expect(usageTable).toContainText("qwen2.5-0.5b-instruct");
  await expect(page.locator("body")).not.toContainText(LLM_STUB_KEY);
  expect(JSON.stringify((await capability(request, "models.connection.list")).body)).not.toContain(LLM_STUB_KEY);

  // Keyless self-hosted server with initial models listed directly on create.
  await tab(page, "Connections").click();
  await page.getByRole("button", { name: "Add connection" }).click();
  const manualDialog = page.getByRole("dialog");
  await manualDialog.getByLabel("Provider").selectOption("self-hosted");
  await manualDialog.getByLabel("Name").fill("Internal Ollama");
  await manualDialog.getByLabel("Address").fill("http://127.0.0.1:11434/v1");
  await manualDialog.getByLabel("Models (optional)").fill("qwen2.5:7b, bge-m3");
  await manualDialog.getByRole("button", { name: "Add", exact: true }).click();
  await expect(manualDialog).toBeHidden();

  const manualRow = page.getByRole("table", { name: "Connections" }).getByRole("row").filter({ hasText: "Internal Ollama" });
  await expect(manualRow).toContainText("Stays in the company");
  await expect(manualRow).toContainText("Not set");

  await tab(page, "Models").click();
  const bgeRow = page.getByRole("table", { name: "Models" }).getByRole("row").filter({ hasText: "bge-m3" });
  await expect(bgeRow).toContainText("Embeddings");
  await expect(bgeRow).toContainText("Stays in the company");
});
