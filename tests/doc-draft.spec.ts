import { expect, test } from "@playwright/test";
import { turnOnWithDefaults } from "./support/features";
import { freshServer, makeAdministrator, WITH_AI } from "./support/first-run";
import { STUB_KEY, startModelStub } from "./support/model-stub.mjs";
import { downloadSnapshot, saved } from "./support/workspace";

/*
 * A document drafted from instructions, sources and an optional sample document's style, shown as headings and
 * paragraphs before anything changes, and inserted on a click as one change (BP19; GEN-005, GEN-006, GEN-011,
 * GEN-015). The model is the stand-in, told what to answer.
 */

async function setUp(page: import("@playwright/test").Page, enableGeneration = true) {
  const site = await freshServer(WITH_AI, "embedded");
  const model = await startModelStub();
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(site.link);
  await makeAdministrator(page);
  await expect(page.getByRole("heading", { name: "A model that works" })).toBeVisible();
  const call = async (id: string, input: object) => {
    const response = await page.request.post(site.origin + "/workspace-api/capabilities/" + id, { data: input });
    expect(response.status(), id + ": " + (response.ok() ? "" : await response.text())).toBe(200);
    return response.json();
  };
  const connection = await call("models.connection.create", { preset: "openai-compatible", name: "Docs model", address: model.url, key: STUB_KEY });
  await call("models.connection.test", { id: connection.id });
  await call("models.default.set", { kind: "chat", model: { connection: connection.id, model: "gpt-4.1" } });
  await turnOnWithDefaults(call, enableGeneration ? ["copilot.assistant", "office.generation"] : ["copilot.assistant"]);
  const control = "http://127.0.0.1:" + model.port + "/stub/";
  await page.request.post(control + "reset");
  return { site, model, call, control };
}

const openPanelForDoc = async (page: import("@playwright/test").Page) => {
  const ready = page.waitForResponse(async (response) => response.url().endsWith("/capabilities/copilot.context.resolve") && response.ok() &&
    typeof (await response.json()).viewState?.document?.revision === "number");
  await page.locator('button[data-panel="copilot"]').click();
  await ready;
  return page.getByRole("complementary", { name: /^Ask / });
};

test("GEN-AT-06: a Docs author drafts a document from instructions and a source, sees headings and paragraphs before anything changes, and inserts them on a click", async ({ page }, info) => {
  test.setTimeout(120_000);
  const { site, model, call, control } = await setUp(page, false);
  try {
    const source = await call("office.document.create", { kind: "doc", name: "Inspection notes", text: "# Inspection\nLoad test passed on 12 June.\nTwo piers rebuilt." });
    const target = await call("office.document.create", { kind: "doc", name: "East Bridge brief" });
    await page.goto(site.origin + "/#/file/" + target.id);
    await saved(page);

    // While the AI generation feature is off, the entry is shown disabled with the reason.
    const side = await openPanelForDoc(page);
    await expect(side.getByRole("button", { name: "Create a document" })).toBeDisabled();
    await expect(side.getByText(/Generated presentations is turned off for your organization/)).toBeVisible();

    // Turn on the feature and reopen the panel.
    await turnOnWithDefaults(call, ["office.generation"]);
    await page.locator('button[data-panel="copilot"]').click();
    await openPanelForDoc(page);

    await side.getByRole("button", { name: "Create a document" }).click();
    const form = side.getByRole("region", { name: "Create a document" });
    await form.getByLabel("Describe the document").fill("Write a town council brief on reopening the East Bridge.");
    await form.getByLabel("Tone or style (optional)").fill("Concise and formal");
    await form.locator("summary").filter({ hasText: "Sources" }).click();
    await form.getByLabel("Inspection notes").check();

    const drafted = {
      blocks: [
        { kind: "heading", level: 1, text: "East Bridge Reopening" },
        { kind: "paragraph", text: "The bridge passed its load test on 12 June." },
        { kind: "heading", level: 2, text: "Completed Work" },
        { kind: "paragraph", text: "Two piers were rebuilt within budget." },
      ],
    };
    await page.request.post(control + "script", { data: { model: "gpt-4.1", responses: [{ promptIncludes: "Load test passed on 12 June.", text: JSON.stringify(drafted) }] } });

    await form.getByRole("button", { name: "Create", exact: true }).click();
    const preview = form.getByRole("article", { name: "Preview of the document" });
    await expect(preview.getByRole("heading", { name: "East Bridge Reopening" })).toBeVisible();
    await expect(preview.getByRole("heading", { name: "Completed Work" })).toBeVisible();
    await expect(preview).toContainText("The bridge passed its load test on 12 June.");
    await expect(preview).toContainText("Two piers were rebuilt within budget.");
    // Nothing changed in the document before the author clicks Insert.
    expect(await call("office.doc.read", { id: target.id })).toMatch(/is empty/);
    await info.attach("doc-draft-preview", { body: await side.screenshot(), contentType: "image/png" });

    await form.getByRole("button", { name: "Insert", exact: true }).click();
    await expect(form.getByRole("status").filter({ hasText: "The draft was inserted into this document." })).toBeVisible();
    expect(await call("office.doc.read", { id: target.id })).toBe(
      "# East Bridge Reopening\nThe bridge passed its load test on 12 June.\n## Completed Work\nTwo piers were rebuilt within budget.",
    );
    await expect.poll(async () => (await downloadSnapshot(page)).data.body?.dataStream ?? "", { timeout: 20_000 }).toContain("East Bridge Reopening");
    expect(source.id).toBeTruthy();
  } finally {
    try { await model.close(); } finally { await site.stop(); }
  }
});

test("GEN-AT-07: with a sample document the proposal keeps the sample's headings in order and leaves the sample unchanged", async ({ page }, info) => {
  test.setTimeout(120_000);
  const { site, model, call, control } = await setUp(page, true);
  try {
    const sampleText = "# Quarterly Brief\nExecutive summary in crisp prose.\n## Key Wins\nDelivered on time.\n## Open Risks\nWeather delays.";
    const sample = await call("office.document.create", { kind: "doc", name: "Standard quarterly brief", text: sampleText });
    const target = await call("office.document.create", { kind: "smartdoc", name: "Q3 bridge report" });
    await page.goto(site.origin + "/#/file/" + target.id);
    await saved(page);

    const side = await openPanelForDoc(page);
    await side.getByRole("button", { name: "Create a document" }).click();
    const form = side.getByRole("region", { name: "Create a document" });
    await form.getByLabel("Describe the document").fill("Write the Q3 East Bridge report.");
    await form.locator("summary").filter({ hasText: "Match a document's style" }).click();
    await form.getByLabel("Standard quarterly brief").check();

    const drafted = {
      blocks: [
        { kind: "heading", level: 1, text: "Quarterly Brief" },
        { kind: "paragraph", text: "East Bridge operations resumed smoothly in Q3." },
        { kind: "heading", level: 2, text: "Key Wins" },
        { kind: "paragraph", text: "Load tests finished two days ahead of schedule." },
        { kind: "heading", level: 2, text: "Open Risks" },
        { kind: "paragraph", text: "Autumn storms may delay exterior painting." },
      ],
    };
    await page.request.post(control + "script", { data: { model: "gpt-4.1", responses: [{ promptIncludes: "<sample-headings-", text: JSON.stringify(drafted) }] } });

    await form.getByRole("button", { name: "Create", exact: true }).click();
    const preview = form.getByRole("article", { name: "Preview of the document" });
    await expect(preview.getByRole("heading")).toHaveText(["Quarterly Brief", "Key Wins", "Open Risks"]);
    await expect(preview).toContainText("Structured to match Standard quarterly brief. The sample document was not changed.");
    await info.attach("doc-draft-sample", { body: await side.screenshot(), contentType: "image/png" });

    await form.getByRole("button", { name: "Insert", exact: true }).click();
    await expect(form.getByRole("status").filter({ hasText: "The draft was inserted into this document." })).toBeVisible();
    expect(await call("office.doc.read", { id: target.id })).toBe(
      "# Quarterly Brief\nEast Bridge operations resumed smoothly in Q3.\n## Key Wins\nLoad tests finished two days ahead of schedule.\n## Open Risks\nAutumn storms may delay exterior painting.",
    );
    expect(await call("office.doc.read", { id: sample.id })).toBe(sampleText);
    await expect.poll(async () => (await downloadSnapshot(page)).data.body?.dataStream ?? "", { timeout: 20_000 }).toContain("Quarterly Brief");
  } finally {
    try { await model.close(); } finally { await site.stop(); }
  }
});
