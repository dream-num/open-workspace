import { resetPreferences, setLanguage } from "./support/localization";
import { expect, test, type APIRequestContext, type Page } from "@playwright/test";
import { openAdminPage } from "./support/admin";
import { STUB_KEY, startModelStub } from "./support/model-stub.mjs";
import { SERVER } from "./support/workspace";

/*
 * Admin › Apps › AI models (A1, A6), on the server that runs for the tests and so has the fixture module that declares
 * uses of models and three AI features: one the quick set-up proposes, one that runs by itself, one it does not propose. A stand-in provider (support/model-stub.mjs) answers for every model: no real provider is called and
 * no real key is typed. The person of a workspace of one's own administers the deployment, and adds the connection.
 */

let stub: Awaited<ReturnType<typeof startModelStub>>;
test.beforeAll(async () => { stub = await startModelStub(); });
test.afterAll(async ({ request }) => { await clean(request); await stub.close(); });
test.beforeEach(async ({ request }) => {
  await clean(request);
  await fetch(`http://127.0.0.1:${stub.port}/stub/reset`, { method: "POST" });
});

async function capability(request: APIRequestContext, id: string, input: object = {}) {
  const response = await request.post(`${SERVER}/workspace-api/capabilities/${id}`, { data: input });
  return { status: response.status(), body: await response.json() };
}
const policyKeys = ["models.policy.allowedModels", "models.policy.personalChoice", "models.policy.privateData", "models.budget.monthlyLimit",
  "models.budget.personMonthlyLimit", "models.budget.ownWorkMonthlyLimit", "models.budget.conversationMonthlyLimit", "models.budget.meetingLimit", "models.budget.spaceMonthlyLimit", "models.budget.warnPercent", "models.budget.interactive"];
/** Leaves the models as a deployment starts: no connection, every feature off, every use on and unassigned, no policy and no model of one's own. */
async function clean(request: APIRequestContext) {
  await capability(request, "models.personal.set", { model: null });
  for (const setting of (await capability(request, "admin.setting.list", { scope: "organization" })).body as { key: string; own?: { version: number; value?: unknown } }[]) {
    if (policyKeys.includes(setting.key) && setting.own?.value !== undefined) await capability(request, "admin.setting.change", { key: setting.key, expectedVersion: setting.own.version });
  }
  for (const connection of (await capability(request, "models.connection.list")).body as { id: string }[]) await capability(request, "models.connection.remove", { id: connection.id });
  for (const feature of ((await capability(request, "models.feature.list")).body.features ?? []) as { id: string; enabled: boolean; version: number }[]) {
    if (feature.enabled) await capability(request, "models.feature.disable", { feature: feature.id, expectedVersion: feature.version });
  }
  for (const use of ((await capability(request, "models.use.list")).body.uses ?? []) as { id: string; enabled: boolean; followsRole?: boolean; model?: object; fallbacks: object[]; version: number }[]) {
    if (!use.enabled || use.followsRole || use.model || use.fallbacks.length) await capability(request, "models.use.update", { use: use.id, expectedVersion: use.version, enabled: true, followsRole: false, model: null, fallbacks: [] });
  }
}
const script = (model: string, responses: object[]) =>
  fetch(`http://127.0.0.1:${stub.port}/stub/script`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ model, responses }) });
/** Every tool an MCP client is offered, page by page. */
async function toolNames(request: APIRequestContext) {
  const names: string[] = [];
  let cursor: string | undefined;
  do {
    const answer = await (await request.post(`${SERVER}/workspace-api/mcp?toolsets=all`, {
      headers: { Accept: "application/json, text/event-stream" }, data: { jsonrpc: "2.0", id: 1, method: "tools/list", params: cursor ? { cursor } : {} },
    })).json() as { result: { tools: { name: string }[]; nextCursor?: string } };
    names.push(...answer.result.tools.map((tool) => tool.name));
    cursor = answer.result.nextCursor;
  } while (cursor);
  return names;
}
const summarize = (request: APIRequestContext, text = "The team agreed to ship on Friday.") => capability(request, "modelsfixture.text.summarize", { text });

async function openAiModels(page: Page) {
  await page.goto("/#/admin");
  await openAdminPage(page, "Apps", "AI & knowledge", "AI models and policies");
  await expect(page.getByRole("heading", { name: "AI models and policies", level: 1 })).toBeVisible();
}
const tab = (page: Page, name: string) => page.getByRole("tab", { name, exact: true });

/** Adds the stand-in as a connection and tests it, from the Connections tab. */
async function connect(page: Page) {
  await tab(page, "Connections").click();
  await page.getByRole("button", { name: "Add connection" }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByLabel("Address").fill("https://hosted-provider.example/v1");
  await dialog.getByRole("radio", { name: "Direct connection" }).check();
  await dialog.getByLabel("API key").fill("test-value-from-the-previous-provider");
  await dialog.getByLabel("Provider").selectOption("self-hosted");
  await expect(dialog.getByRole("radio", { name: "Server default" })).toBeChecked();
  await expect(dialog.getByRole("radio", { name: /proxy/i }).first()).toBeDisabled();
  await expect(dialog.getByLabel("Address")).toBeEmpty();
  await expect(dialog.getByLabel("API key")).toBeEmpty();
  await expect(dialog.getByRole("button", { name: "Add", exact: true })).toBeDisabled();
  await expect(dialog.getByRole("checkbox")).toBeChecked();
  await dialog.getByLabel("Provider").selectOption({ label: "OpenAI-compatible server" });
  await expect(dialog.getByRole("checkbox")).not.toBeChecked();
  await dialog.getByLabel("Name").fill("Stand-in");
  await dialog.getByLabel("Address").fill(stub.url);
  await dialog.getByLabel("API key").fill(STUB_KEY);
  await dialog.getByRole("radio", { name: "Direct connection" }).check();
  await dialog.getByLabel("Region").fill("eu-west");
  await dialog.getByRole("button", { name: "Add", exact: true }).click();
  await expect(dialog).toBeHidden();
  const row = page.getByRole("table", { name: "Connections" }).getByRole("row").filter({ hasText: "Stand-in" });
  await expect(row).toContainText("Not tested");
  await expect(row).toContainText("Set");
  await page.getByRole("button", { name: "Test Stand-in" }).click();
  await expect(row).toContainText("Working · 6 models");
  await expect(row).toContainText(/Direct connection · model list in [\d,]+ ms/);
  return row;
}

/** The row of a feature of the test fixture on the Features tab. */
const fixtureRow = (page: Page, name: string) => page.getByRole("table", { name: "AI features of modelsfixture" }).locator("tbody tr[data-feature]").filter({ hasText: name });

test("one connection is added and tested and the defaults are chosen: nothing is on until the quick set-up turns on what it proposes; the key is never shown again (AI-01)", async ({ page, request }) => {
  await openAiModels(page);
  await expect(page.getByText("No model provider is connected yet.")).toBeVisible();
  // Policies are a tab like the others (A2).
  await expect(tab(page, "Policies")).toHaveAttribute("href", "#/admin/p/models.ai/policies");
  const row = await connect(page);
  await expect(row).toContainText("Leaves the company");
  await expect(row).toContainText("eu-west");
  // A connection turns nothing on, and the page says so, offering the quick set-up.
  await expect(page.getByText("Adding a connection turns no AI feature on.")).toBeVisible();

  // The models were fetched with what the catalog says each can do.
  await tab(page, "Models").click();
  const models = page.getByRole("table", { name: "Models" });
  await expect(models.getByRole("row").filter({ hasText: "text-embedding-3-small" })).toContainText("Embeddings");
  await expect(models.getByRole("row").filter({ hasText: "whisper-1" })).toContainText("Transcription");
  await expect(models.getByRole("row").filter({ hasText: /^gpt-4\.1Stand-in/ })).toContainText("ChatToolsStructured outputReads images");

  // The roles, on the first tab, assign models without turning any feature on (decision 0054 point 1, decision 0078).
  await tab(page, "Roles").click();
  for (const [roleName, model] of [["Main model", "gpt-4.1"], ["Fast model", "gpt-4.1-mini"], ["Embeddings", "text-embedding-3-small"], ["Voice input", "whisper-1"]]) {
    await page.getByRole("button", { name: `Change ${roleName}` }).click();
    const editRole = page.getByRole("dialog", { name: `Change ${roleName}` });
    await editRole.getByLabel("Primary model").selectOption({ label: `${model} · Stand-in` });
    await editRole.getByRole("button", { name: "Save immediately" }).click();
    await expect(editRole).toBeHidden();
  }
  await tab(page, "Features").click();
  const summaries = fixtureRow(page, "Test summaries");
  await expect(summaries).toContainText("Proposed: Follows Main model (gpt-4.1 · Stand-in)");
  await expect(summaries).toContainText("When asked");
  await expect(summaries).toContainText("Sends what a person types or says");
  await expect(summaries.getByRole("switch", { name: "Turn on Test summaries" })).not.toBeChecked();
  await expect(fixtureRow(page, "Test indexing")).toContainText("Runs by itself");
  expect((await summarize(request)).status).toBe(403);
  expect(await toolNames(request)).not.toContain("modelsfixture_text_summarize");

  // The quick set-up: step 1 confirms roles, step 2 ticks what modules propose and runs when asked, never what runs by itself.
  await page.getByRole("button", { name: "Quick set-up" }).click();
  const setUp = page.getByRole("dialog", { name: "Quick set-up" });
  await setUp.getByRole("button", { name: "Save roles and continue" }).click();
  await expect(setUp.getByRole("checkbox", { name: /^Test summaries/ })).toBeChecked();
  await expect(setUp.getByRole("checkbox", { name: /^Test indexing/ })).not.toBeChecked();
  await expect(setUp.getByRole("checkbox", { name: /^Test voice input/ })).not.toBeChecked();
  await expect(setUp.getByRole("checkbox", { name: /^Transcripts of voice messages/ })).not.toBeChecked();
  await expect(setUp.getByRole("listitem").filter({ hasText: "Test summaries" })).toContainText("Follows Main model (gpt-4.1 · Stand-in)");
  await setUp.getByRole("button", { name: "Turn on the ticked features" }).click();
  await expect(setUp).toBeHidden();

  // The ticked feature works with the model shown; the one that runs by itself is still off.
  await expect(summaries.getByRole("switch", { name: "Turn on Test summaries" })).toBeChecked();
  await expect(summaries).toContainText("Ready");
  await expect(summaries).toContainText("gpt-4.1 · Stand-in");
  await expect(fixtureRow(page, "Test indexing").getByRole("switch", { name: "Turn on Test indexing" })).not.toBeChecked();
  expect(await summarize(request)).toEqual({ status: 200, body: { summary: "Answer from gpt-4.1: The team agreed to ship on Friday." } });
  // Each feature turned on is in the audit log, as from the list.
  const audited = (await capability(request, "admin.audit.list", { capability: "models.feature.enable", limit: 50 })).body as { operation?: { resource?: { id: string } } }[];
  expect(audited.map((record) => record.operation?.resource?.id)).toContain("modelsfixture.summaries");

  // Its call is in Usage, newest first.
  await tab(page, "Usage").click();
  const newest = page.getByRole("table", { name: "Usage" }).locator("tbody tr").first();
  await expect(newest).toContainText("modelsfixture.summary");
  await expect(newest).toContainText("Answered");
  await expect(newest).toContainText("gpt-4.1");
  // A test fixture is a workspace service, not an inside agent's line (AGP-073).
  await expect(newest).toContainText("Workspace services");

  // The key is never shown again: not on the page, not in the dialog that changes the connection.
  await tab(page, "Connections").click();
  await page.getByRole("button", { name: "Edit Stand-in" }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByLabel("New API key")).toHaveValue("");
  await expect(dialog.getByText("A key is set. Leave this empty to keep it.")).toBeVisible();
  await expect(page.locator("body")).not.toContainText(STUB_KEY);
  expect(JSON.stringify((await capability(request, "models.connection.list")).body)).not.toContain(STUB_KEY);
});

test("the model of a use fails, then rate-limits: the fallback answers, Retry-After is honored, usage records both (AI-02)", async ({ page, request }) => {
  await openAiModels(page);
  await connect(page);
  await tab(page, "Features").click();
  // Test summaries is turned on with gpt-4.1, chosen since no default proposes one, then gets gpt-4.1-mini to fall back on.
  await fixtureRow(page, "Test summaries").getByRole("switch", { name: "Turn on Test summaries" }).click();
  const turnOn = page.getByRole("dialog", { name: "Turn on Test summaries" });
  await expect(turnOn.getByRole("button", { name: "Turn on", exact: true })).toBeDisabled();
  await turnOn.getByLabel("Model for Test summaries").selectOption({ label: "gpt-4.1 · Stand-in" });
  await turnOn.getByRole("button", { name: "Turn on", exact: true }).click();
  await expect(turnOn).toBeHidden();
  await page.getByRole("button", { name: "Details of Test summaries" }).click();
  const use = page.getByRole("table", { name: "AI features of modelsfixture" }).locator("tr.md-use-row").filter({ hasText: "modelsfixture.summary" });
  await expect(use).toContainText("gpt-4.1 · Stand-in");
  await page.getByRole("combobox", { name: "Add a fallback for Test summaries" }).selectOption({ label: "gpt-4.1-mini · Stand-in" });
  await expect(use.getByRole("listitem")).toHaveText(["gpt-4.1-mini · Stand-in"]);

  await script("gpt-4.1", [{ status: 500 }]);
  expect((await summarize(request, "Minutes")).body.summary).toBe("Answer from gpt-4.1-mini: Minutes");
  await script("gpt-4.1", [{ status: 429, retryAfter: 1 }]);
  const started = Date.now();
  expect((await summarize(request, "Minutes")).body.summary).toBe("Answer from gpt-4.1: Minutes");
  expect(Date.now() - started).toBeGreaterThanOrEqual(1000);

  // Usage, newest first: the second call's two attempts, then the first's; earlier calls follow.
  await tab(page, "Usage").click();
  const usage = page.getByRole("table", { name: "Usage" });
  const rows = usage.locator("tbody tr");
  await expect(rows.nth(0)).toContainText("Answered");
  await expect(rows.nth(1)).toContainText("Rate-limited");
  await expect(rows.nth(1)).toContainText("It asked to wait 1 s.");
  await expect(rows.nth(2)).toContainText("Fallback 1");
  await expect(rows.nth(2)).toContainText("gpt-4.1-mini");
  await expect(rows.nth(3)).toContainText("Failed");
  await expect(rows.nth(3)).toContainText("The provider failed (500).");
  await page.getByRole("combobox", { name: "Outcome" }).selectOption({ label: "Rate-limited" });
  await expect(rows.first()).toContainText("It asked to wait 1 s.");
  await expect(rows.filter({ hasNotText: "Rate-limited" })).toHaveCount(0);
});

test("the catalog and a refused call use the reader's language without changing the reason code (GLB-019)", async ({ request }) => {
  try {
    await setLanguage(request, "zh-CN");
    const catalog = await (await request.get(`${SERVER}/workspace-api/capabilities`)).json() as { id: string; availability: object }[];
    const reason = "你的组织尚未开启“测试摘要”。管理员可以前往“管理控制台 › 应用 › AI 模型与策略 › 功能”开启。";
    expect(catalog.find((entry) => entry.id === "modelsfixture.text.summarize")?.availability).toEqual({ state: "not_enabled", reason });
    expect(await summarize(request)).toEqual({ status: 403, body: expect.objectContaining({ code: "not_enabled", message: reason }) });
    await setLanguage(request, "en-US");
    expect((await summarize(request)).body.message).toContain("Test summaries is turned off");
  } finally {
    await resetPreferences({ request });
  }
});

test("a feature turned off is shown off with the reason, and its capability is not offered; on again with the model proposed (AI-03)", async ({ page, request }) => {
  await openAiModels(page);
  await connect(page);
  await tab(page, "Roles").click();
  await page.getByRole("button", { name: "Change Main model" }).click();
  const editMain = page.getByRole("dialog", { name: "Change Main model" });
  await editMain.getByLabel("Primary model").selectOption({ label: "gpt-4.1 · Stand-in" });
  await editMain.getByRole("button", { name: "Save immediately" }).click();
  await expect(editMain).toBeHidden();
  await tab(page, "Features").click();
  const summaries = fixtureRow(page, "Test summaries");
  const toggle = summaries.getByRole("switch", { name: "Turn on Test summaries" });
  await expect(summaries).toContainText("Proposed: Follows Main model (gpt-4.1 · Stand-in)");
  // Turning it on opens its uses with "Follows Main model" proposed, which is confirmed.
  // The switch opens the uses to confirm: it shows on once they are, so it is pressed rather than checked.
  await toggle.click();
  const turnOn = page.getByRole("dialog", { name: "Turn on Test summaries" });
  await expect(turnOn.getByLabel("Model for Test summaries")).toHaveValue("__role__");
  await expect(turnOn).toContainText("It runs when a person or a program asks.");
  await turnOn.getByRole("button", { name: "Turn on", exact: true }).click();
  await expect(toggle).toBeChecked();
  await expect(summaries).toContainText("Ready");
  expect(await toolNames(request)).toContain("modelsfixture_text_summarize");

  await toggle.click();
  await expect(toggle).not.toBeChecked();
  await expect(summaries).toContainText("Off");
  const reason = "Test summaries is turned off for your organization. An administrator can turn it on in Admin › Apps › AI models and policies › Features.";

  // Programs see the same: the capability is not ready, says why, is refused, and MCP does not list it.
  const catalog = await (await request.get(`${SERVER}/workspace-api/capabilities`)).json() as { id: string; availability: object }[];
  expect(catalog.find((entry) => entry.id === "modelsfixture.text.summarize")?.availability).toEqual({ state: "not_enabled", reason });
  expect(await summarize(request)).toEqual({ status: 403, body: expect.objectContaining({ code: "not_enabled", message: reason }) });
  expect(await toolNames(request)).not.toContain("modelsfixture_text_summarize");

  // On again, with the model it held proposed, it is offered again.
  await toggle.click();
  await page.getByRole("dialog", { name: "Turn on Test summaries" }).getByRole("button", { name: "Turn on", exact: true }).click();
  await expect(toggle).toBeChecked();
  expect((await summarize(request)).status).toBe(200);
});

test("the organization's policy: a person's own model falls back when no longer allowed, documents stay on its own servers, and the budget refuses batch work (AI-04 to AI-06)", async ({ page, request }) => {
  await openAiModels(page);
  await connect(page);
  const connection = ((await capability(request, "models.connection.list")).body as { id: string }[])[0].id;
  await capability(request, "models.default.set", { kind: "chat", model: { connection, model: "gpt-4.1-mini" } });
  // The default is proposed and confirmed as each feature is turned on (decision 0054, A6).
  const { features } = (await capability(request, "models.feature.list")).body as { features: { id: string; version: number }[] };
  for (const feature of features.filter((entry) => ["modelsfixture.summaries", "modelsfixture.documents"].includes(entry.id))) {
    expect((await capability(request, "models.feature.enable", { feature: feature.id, expectedVersion: feature.version })).status).toBe(200);
  }
  // The person picks their own model, as Copilot's model menu will (models.personal.set), and it answers for them.
  expect((await capability(request, "models.personal.set", { model: { connection, model: "gpt-4.1" } })).status).toBe(200);
  expect((await summarize(request)).body).toEqual({ summary: "Answer from gpt-4.1: The team agreed to ship on Friday." });

  await tab(page, "Policies").click();
  await expect(page.getByRole("heading", { name: "Models allowed", level: 2 })).toBeVisible();
  const allowAll = page.getByRole("checkbox", { name: "Allow only the models switched on below" });
  await expect(allowAll).not.toBeChecked();
  const allowBig = page.getByRole("switch", { name: "Allow gpt-4.1 of Stand-in" });
  await expect(allowBig).toBeChecked();
  await expect(allowBig).toBeDisabled();
  // Each switch saves as it is pressed, and shows the saved state once the save is answered.
  await allowAll.click();
  await expect(allowAll).toBeChecked();
  await expect(allowBig).toBeEnabled();
  // The organization removes gpt-4.1 from the models it allows (AI-06).
  await allowBig.click();
  await expect(allowBig).not.toBeChecked();
  await expect(page.getByRole("switch", { name: "Allow gpt-4.1-mini of Stand-in" })).toBeChecked();
  const fallen = (await summarize(request)).body;
  expect(fallen.summary).toBe("Answer from gpt-4.1-mini: The team agreed to ship on Friday.");
  expect(fallen.notices[0]).toContain("Your own model, gpt-4.1, cannot be used: gpt-4.1 is not among the models your organization allows.");
  expect(fallen.notices[0]).toContain("Your organization's model answers instead.");
  await expect(page.getByRole("checkbox", { name: "People choose their own model" })).toBeChecked();

  // Documents stay on the company's own servers: the only connection is outside, so the call fails with the reason (AI-04).
  await page.getByRole("checkbox", { name: "Documents" }).click();
  await expect(page.getByRole("checkbox", { name: "Documents" })).toBeChecked();
  const kept = await capability(request, "modelsfixture.document.summarize", { text: "The quarterly report." });
  expect(kept.status).toBe(403);
  expect(kept.body.message).toContain("your organization keeps documents on its own servers, and Stand-in is not one of them.");
  // What sends no documents still goes.
  expect((await summarize(request)).status).toBe(200);

  // The hard budget: a price that makes one call pass a cent (AI-05).
  await capability(request, "models.model.update", { connection, model: "gpt-4.1-mini", price: { input: 1000, output: 1000 } });
  expect((await summarize(request)).status).toBe(200);
  await page.getByLabel("Monthly budget (US dollars)").fill("0.01");
  await page.getByLabel("Autonomous work per person per month (US dollars)").fill("1");
  await page.getByLabel("Conversations per person per month (US dollars)").fill("3");
  await page.getByRole("button", { name: "Save" }).click();
  await expect(page.getByText("Budget reached")).toBeVisible();
  const settings = (await capability(request, "models.policy.get")).body.settings;
  expect(settings.find((entry: { key: string }) => entry.key === "models.budget.ownWorkMonthlyLimit").value).toBe(1);
  expect(settings.find((entry: { key: string }) => entry.key === "models.budget.conversationMonthlyLimit").value).toBe(3);
  const budgetForm = page.locator("form").filter({ has: page.getByLabel("Autonomous work per person per month (US dollars)") });
  const ownField = page.getByLabel("Autonomous work per person per month (US dollars)");
  const chatField = page.getByLabel("Conversations per person per month (US dollars)");
  const [ownBounds, chatBounds] = await Promise.all([ownField.boundingBox(), chatField.boundingBox()]);
  expect(ownBounds && chatBounds && (ownBounds.x + ownBounds.width <= chatBounds.x || ownBounds.y + ownBounds.height <= chatBounds.y)).toBe(true);
  const screenshot = test.info().outputPath("personal-monthly-budgets.png");
  await budgetForm.screenshot({ path: screenshot });
  await test.info().attach("personal-monthly-budgets.png", { path: screenshot, contentType: "image/png" });
  const batch = await capability(request, "modelsfixture.text.summarize", { text: "Overnight", priority: "batch" });
  expect([batch.status, batch.body.code]).toEqual([429, "rate_limited"]);
  expect(batch.body.message).toContain("your organization's AI budget for this month is used up");
  const interactive = (await summarize(request)).body;
  expect(interactive.notices.join(" ")).toContain("Work you wait for goes on for now");
  // As configured: interactive work is refused too.
  await page.getByLabel("Work people wait for, at the budget").selectOption({ label: "Refuse" });
  await page.getByRole("button", { name: "Save" }).click();
  await expect(page.getByLabel("Work people wait for, at the budget")).toHaveValue("refuse");
  await expect.poll(async () => (await summarize(request)).status).toBe(429);
});
