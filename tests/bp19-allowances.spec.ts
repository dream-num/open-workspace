import { expect, test } from "@playwright/test";
import { turnOnWithDefaults } from "./support/features";
import { freshServer, makeAdministrator, WITH_AI } from "./support/first-run";
import { STUB_KEY, startModelStub } from "./support/model-stub.mjs";
import { saved } from "./support/workspace";

/*
 * AI monthly allowances in Admin and Docs (BP19 step G; GEN-013, GEN-014, GEN-AT-11): an administrator sets the
 * style-imitation allowance to one in Admin › Apps › AI models › Policies; the first request of the month succeeds
 * and the second is refused in the Docs panel, over HTTP and over MCP with the allowance's name, its number and the
 * day it starts again.
 */

const nextMonthDayUtc = () => {
  const now = new Date();
  const resetsAt = Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1);
  return {
    day: new Intl.DateTimeFormat("en-US", { month: "long", day: "numeric", year: "numeric", timeZone: "UTC" }).format(resetsAt),
    iso: new Date(resetsAt).toISOString().slice(0, 10),
  };
};

test("GEN-AT-11: with an allowance of one, the second request of the month is refused with the allowance's name, its number and the day it starts again, in the page and over HTTP and MCP", async ({ page }, info) => {
  test.setTimeout(120_000);
  const site = await freshServer(WITH_AI, "embedded");
  const model = await startModelStub();
  try {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(site.link);
    await makeAdministrator(page);
    await expect(page.getByRole("heading", { name: "A model that works" })).toBeVisible();

    const call = async (id: string, input: object = {}) => {
      const response = await page.request.post(site.origin + "/workspace-api/capabilities/" + id, { data: input });
      expect(response.status(), id + ": " + (response.ok() ? "" : await response.text())).toBe(200);
      return response.json();
    };
    const connection = await call("models.connection.create", { preset: "openai-compatible", name: "Docs model", address: model.url, key: STUB_KEY });
    await call("models.connection.test", { id: connection.id });
    await call("models.default.set", { kind: "chat", model: { connection: connection.id, model: "gpt-4.1" } });
    await turnOnWithDefaults(call, ["copilot.assistant", "office.generation"]);

    // Administrator lowers the Docs style-imitation allowance from Google's default (30) to 1 in Admin › Apps › AI models › Policies.
    await page.goto(site.origin + "/#/admin/p/models.ai/policies");
    await expect(page.getByRole("heading", { name: "AI allowances" })).toBeVisible();
    const styleInput = page.getByLabel("Imitate document formatting or writing style (per month)");
    await expect(styleInput).toHaveValue("30");
    await styleInput.fill("1");
    await page.getByRole("button", { name: "Save" }).click();
    await expect.poll(async () => (await call("models.allowances.get", { allowance: "docStyleImitation" })).allowances[0].limit).toBe(1);

    // Create sample and target documents, then open the target doc in Docs.
    const sample = await call("office.document.create", {
      kind: "doc", name: "Standard quarterly brief", text: "# Quarterly Brief\nExecutive summary.\n## Key Wins\nDelivered on time.",
    });
    const target = await call("office.document.create", { kind: "doc", name: "Q4 bridge report" });
    await page.goto(site.origin + "/#/file/" + target.id);
    await saved(page);

    const ready = page.waitForResponse(async (response) => response.url().endsWith("/capabilities/copilot.context.resolve") && response.ok() &&
      typeof (await response.json()).viewState?.document?.revision === "number");
    await page.locator('button[data-panel="copilot"]').click();
    await ready;
    const side = page.getByRole("complementary", { name: /^Ask / });
    await side.getByRole("button", { name: "Create a document" }).click();
    const form = side.getByRole("region", { name: "Create a document" });
    await form.getByLabel("Describe the document").fill("Write the Q4 East Bridge report.");
    await form.locator("summary").filter({ hasText: "Match a document's style" }).click();
    await form.getByLabel("Standard quarterly brief").check();

    const drafted = {
      blocks: [
        { kind: "heading", level: 1, text: "Quarterly Brief" },
        { kind: "paragraph", text: "East Bridge operations finished the year ahead of plan." },
        { kind: "heading", level: 2, text: "Key Wins" },
        { kind: "paragraph", text: "Winter maintenance wrapped up early." },
      ],
    };
    const control = "http://127.0.0.1:" + model.port + "/stub/";
    await page.request.post(control + "reset");
    await page.request.post(control + "script", { data: { model: "gpt-4.1", responses: [{ promptIncludes: "<sample-headings-", text: JSON.stringify(drafted) }] } });

    // 1st request of the month succeeds and shows the preview.
    await form.getByRole("button", { name: "Create", exact: true }).click();
    const preview = form.getByRole("article", { name: "Preview of the document" });
    await expect(preview.getByRole("heading")).toHaveText(["Quarterly Brief", "Key Wins"]);

    // 2nd request of the month in the page is refused with the allowance's name, its number and the day it starts again.
    const expectedReset = nextMonthDayUtc();
    await form.getByRole("button", { name: "Try again", exact: true }).click();
    const alert = form.getByRole("alert");
    await expect(alert).toBeVisible();
    await expect(alert).toContainText("Imitate document formatting or writing style");
    await expect(alert).toContainText("1 per month");
    await expect(alert).toContainText(expectedReset.day);
    await info.attach("bp19-allowance-refused", { body: await side.screenshot(), contentType: "image/png" });

    // Same refusal over HTTP (429) with structured details.
    const httpRefused = await page.request.post(site.origin + "/workspace-api/capabilities/office.doc.draft", {
      data: { instructions: "Second attempt over HTTP", sample: sample.id },
    });
    expect(httpRefused.status()).toBe(429);
    const httpBody = await httpRefused.json();
    expect(httpBody.code).toBe("rate_limited");
    expect(httpBody.message).toContain("Imitate document formatting or writing style");
    expect(httpBody.message).toContain("1 per month");
    expect(httpBody.message).toContain(expectedReset.day);
    expect(httpBody.detail).toMatchObject({ state: "allowance", allowance: "docStyleImitation", limit: 1, resetDate: expectedReset.iso });

    // Same refusal over MCP.
    const mcpRefused = await page.request.post(site.origin + "/workspace-api/mcp?toolsets=all", {
      headers: { Accept: "application/json, text/event-stream" },
      data: { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "office_doc_draft", arguments: { instructions: "Second attempt over MCP", sample: sample.id } } },
    });
    expect(mcpRefused.status()).toBe(200);
    const mcpBody = await mcpRefused.json();
    expect(mcpBody.result.isError).toBe(true);
    expect(mcpBody.result.content[0].text).toContain("Imitate document formatting or writing style");
    expect(mcpBody.result.content[0].text).toContain("1 per month");
    expect(mcpBody.result.content[0].text).toContain(expectedReset.day);
  } finally {
    try { await model.close(); } finally { await site.stop(); }
  }
});
