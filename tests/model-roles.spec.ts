import { expect, test, type APIRequestContext, type Page } from "@playwright/test";
import { resetPreferences, setLanguage } from "./support/localization";
import { STUB_KEY, startModelStub } from "./support/model-stub.mjs";
import { SERVER } from "./support/workspace";

/*
 * Admin › Apps › AI models › Roles (Part R / BP61; decision 0078):
 * - Roles is the FIRST and default tab (before Connections).
 * - "Images in" (vision) is hidden while Main model already handles images-in, and appears when Main model does not.
 * - Changing a role displays a live pre-save impact summary (affected features, unaffected overrides, 30-day cost delta),
 *   and updates every following feature in one act while keeping explicit overrides untouched.
 * - Overrides expand under their role with who set them and why.
 * - Features tab shows "Follows <role>" vs "Overrides its role" badges and one-click Follow role / Override toggles.
 * - Quick set-up configures Roles first (turning nothing on), then turns on selected features following those roles.
 * - Chinese (zh-CN) UI renders all role tabs, role names, badges, and dialogs cleanly.
 */

let stub: Awaited<ReturnType<typeof startModelStub>>;
test.beforeAll(async () => { stub = await startModelStub(); });
test.afterAll(async ({ request }) => { await clean(request); await resetPreferences({ request }); await stub.close(); });
test.beforeEach(async ({ request }) => {
  await resetPreferences({ request });
  await clean(request);
  await fetch(`http://127.0.0.1:${stub.port}/stub/reset`, { method: "POST" });
});

async function capability(request: APIRequestContext, id: string, input: object = {}) {
  const response = await request.post(`${SERVER}/workspace-api/capabilities/${id}`, { data: input });
  return { status: response.status(), body: await response.json() };
}

async function clean(request: APIRequestContext) {
  await capability(request, "admin.featureSuites.set", { suiteId: "ai.operations", enabled: false });
  await capability(request, "models.personal.set", { model: null });
  for (const connection of (await capability(request, "models.connection.list")).body as { id: string }[]) {
    await capability(request, "models.connection.remove", { id: connection.id });
  }
  for (const feature of ((await capability(request, "models.feature.list")).body.features ?? []) as { id: string; enabled: boolean; version: number }[]) {
    if (feature.enabled) await capability(request, "models.feature.disable", { feature: feature.id, expectedVersion: feature.version });
  }
  for (const use of ((await capability(request, "models.use.list")).body.uses ?? []) as { id: string; enabled: boolean; followsRole?: boolean; model?: object; fallbacks: object[]; version: number }[]) {
    if (!use.enabled || use.followsRole || use.model || use.fallbacks.length) {
      await capability(request, "models.use.update", { use: use.id, expectedVersion: use.version, enabled: true, followsRole: false, model: null, fallbacks: [] });
    }
  }
  const localeSetting = ((await capability(request, "admin.setting.list", { scope: "organization" })).body as { key: string; own?: { version: number; value?: unknown } }[])
    .find((entry) => entry.key === "localization.defaultLanguage");
  if (localeSetting?.own?.value !== undefined) {
    await capability(request, "admin.setting.change", { key: "localization.defaultLanguage", expectedVersion: localeSetting.own.version });
  }
}

async function addStubConnection(request: APIRequestContext) {
  const created = await capability(request, "models.connection.create", {
    preset: "openai-compatible",
    name: "Stand-in",
    address: stub.url,
    key: STUB_KEY,
  });
  expect(created.status).toBe(200);
  const connection = created.body.id as string;
  const tested = await capability(request, "models.connection.test", { id: connection });
  expect(tested.body.ok).toBe(true);
  return connection;
}

const tab = (page: Page, name: string) => page.getByRole("tab", { name, exact: true });

test("direct visits show the active Admin tab on a phone before other modules load", async ({ page, request }) => {
  await capability(request, "admin.featureSuites.set", { suiteId: "ai.operations", enabled: true });
  await addStubConnection(request);
  await page.setViewportSize({ width: 390, height: 844 });
  for (const [route, name] of [["copilot.agents/activity", "Activity"], ["models.ai/releases", "Releases"]]) {
    await page.goto(`/#/admin/p/${route}`);
    const selected = page.getByRole("tab", { name, selected: true, exact: true });
    await expect(selected).toHaveCSS("height", "48px");
    await expect.poll(() => selected.evaluate(element => {
      const tab = element.getBoundingClientRect();
      const strip = element.closest('[role="tablist"]')!.getBoundingClientRect();
      return tab.left >= strip.left && tab.right <= strip.right;
    })).toBe(true);
  }
});

test("Roles is the first tab, hides Images in when Main model supports vision, previews 30-day cost impact, updates following features in one act, and supports one-click Follow/Override", async ({ page, request }) => {
  // BP93: Enable `ai.operations` (default OFF) so Part R.3 "Replay first" and Releases tab are active.
  await capability(request, "admin.featureSuites.set", { suiteId: "ai.operations", enabled: true });
  const connection = await addStubConnection(request);
  // Give gpt-4.1 vision + higher price ($2/$8), and gpt-4.1-mini text-only + cheaper price ($0.40/$1.60).
  expect((await capability(request, "models.model.update", {
    connection,
    model: "gpt-4.1",
    capabilities: ["chat", "tools", "structured-output", "images-in"],
    price: { input: 2, output: 8 },
  })).status).toBe(200);
  expect((await capability(request, "models.model.update", {
    connection,
    model: "gpt-4.1-mini",
    capabilities: ["chat", "tools", "structured-output"],
    price: { input: 0.4, output: 1.6 },
  })).status).toBe(200);

  // Opening Admin › Apps › AI models lands on Roles as the first tab (before Connections).
  await page.goto("/#/admin/p/models.ai");
  await expect(page.getByRole("heading", { name: "AI models and policies", level: 1 })).toBeVisible();
  const allTabs = page.getByRole("tablist", { name: "AI models and policies" }).getByRole("tab");
  await expect(allTabs.nth(0)).toHaveText("Roles");
  await expect(allTabs.nth(0)).toHaveAttribute("aria-selected", "true");
  await expect(allTabs.nth(1)).toHaveText("Connections");

  // Assign Main model to vision-capable gpt-4.1: "Also handles images in" appears and "Images in" row hides.
  await page.getByRole("button", { name: "Change Main model" }).click();
  const editMain = page.getByRole("dialog", { name: "Change Main model" });
  await editMain.getByLabel("Primary model").selectOption({ label: "gpt-4.1 · Stand-in" });
  await expect(editMain.getByRole("region", { name: "Impact summary" })).toContainText("No enabled features currently follow this role.");
  // Part R.3: "Replay first" is the primary save action; "Save immediately" is secondary.
  await expect(editMain.getByRole("button", { name: "Replay first" })).toHaveClass(/primary/);
  await editMain.getByRole("button", { name: "Save immediately" }).click();
  await expect(editMain).toBeHidden();

  const rolesTable = page.getByRole("table", { name: "Roles" });
  await expect(rolesTable.locator("tr[data-role='chat']")).toContainText("gpt-4.1 · Stand-in");
  await expect(rolesTable.locator("tr[data-role='chat']")).toContainText("Also handles images in");
  await expect(rolesTable.locator("tr[data-role='vision']")).toHaveCount(0);

  // Turn on Copilot and Test summaries following Main model, and Test document summaries with an explicit override.
  await tab(page, "Features").click();
  const summariesRow = page.locator("tbody tr[data-feature='modelsfixture.summaries']");
  await expect(summariesRow).toContainText("Proposed: Follows Main model (gpt-4.1 · Stand-in)");
  await summariesRow.getByRole("switch", { name: "Turn on Test summaries" }).click();
  const turnOnSummaries = page.getByRole("dialog", { name: "Turn on Test summaries" });
  await expect(turnOnSummaries.getByLabel("Model for Test summaries")).toHaveValue("__role__");
  await turnOnSummaries.getByRole("button", { name: "Turn on", exact: true }).click();
  await expect(turnOnSummaries).toBeHidden();
  await expect(summariesRow).toContainText("Follows Main model");

  const copilotRow = page.locator("tbody tr[data-feature='copilot.assistant']");
  await copilotRow.getByRole("switch", { name: "Turn on Copilot" }).click();
  await page.getByRole("dialog", { name: "Turn on Copilot" }).getByRole("button", { name: "Turn on", exact: true }).click();
  await expect(copilotRow).toContainText("Follows Main model");

  const docsRow = page.locator("tbody tr[data-feature='modelsfixture.documents']");
  await docsRow.getByRole("switch", { name: "Turn on Test document summaries" }).click();
  const turnOnDocs = page.getByRole("dialog", { name: "Turn on Test document summaries" });
  await turnOnDocs.getByLabel("Model for Test document summaries").selectOption({ label: "gpt-4.1 · Stand-in" });
  await turnOnDocs.getByLabel("Override reason (optional)").fill("Contract compliance pinning");
  await turnOnDocs.getByRole("button", { name: "Turn on", exact: true }).click();
  await expect(turnOnDocs).toBeHidden();
  await expect(docsRow).toContainText("Overrides its role");
  await expect(docsRow).toContainText("Contract compliance pinning");

  // Record usage on Test summaries so 30-day spend and cost delta preview are non-zero.
  expect((await capability(request, "modelsfixture.text.summarize", { text: "Board packet" })).body.summary).toBe("Answer from gpt-4.1: Board packet");
  expect((await capability(request, "modelsfixture.document.summarize", { text: "MSA clause" })).body.summary).toBe("Answer from gpt-4.1: MSA clause");

  // Back on Roles tab: verify following count, expandable override details (who + reason), and pre-save impact preview.
  await tab(page, "Roles").click();
  const chatRow = rolesTable.locator("tr[data-role='chat']");
  await expect(chatRow).toContainText("2 features");
  await chatRow.getByRole("button", { name: "Show overrides for Main model" }).click();
  const overridesRow = rolesTable.locator("tr[data-role-overrides='chat']");
  await expect(overridesRow).toContainText("Test document summaries");
  await expect(overridesRow).toContainText("gpt-4.1 · Stand-in");
  await expect(overridesRow).toContainText("Set by local-user");
  await expect(overridesRow).toContainText("Contract compliance pinning");

  // Change Main model to text-only cheaper gpt-4.1-mini with fallback gpt-4.1 -> verify preview shows 2 affected,
  // 1 untouched override, and 30-day estimated cost change; after save, Images in reappears!
  await page.getByRole("button", { name: "Change Main model" }).click();
  const swapDialog = page.getByRole("dialog", { name: "Change Main model" });
  await swapDialog.getByLabel("Primary model").selectOption({ label: "gpt-4.1-mini · Stand-in" });
  await swapDialog.getByLabel("Fallback model (optional)").selectOption({ label: "gpt-4.1 · Stand-in" });
  const impact = swapDialog.getByRole("region", { name: "Impact summary" });
  await expect(impact).toContainText("2 enabled features will immediately switch to this model");
  await expect(impact).toContainText("1 explicit override keeps its own model untouched.");
  await expect(impact).toContainText("30-day estimated cost:");
  await swapDialog.getByRole("button", { name: "Save immediately" }).click();
  await expect(swapDialog).toBeHidden();

  await expect(chatRow).toContainText("gpt-4.1-mini · Stand-in");
  await expect(chatRow).toContainText("gpt-4.1 · Stand-in");
  await expect(rolesTable.locator("tr[data-role='vision']")).toBeVisible();

  // Following use switched immediately; explicit override stayed pinned to gpt-4.1.
  expect((await capability(request, "modelsfixture.text.summarize", { text: "Switched" })).body.summary).toBe("Answer from gpt-4.1-mini: Switched");
  expect((await capability(request, "modelsfixture.document.summarize", { text: "Pinned" })).body.summary).toBe("Answer from gpt-4.1: Pinned");

  // One-click "Follow role" resets Test document summaries back to Main model; one-click "Override" pins Test summaries with a reason.
  await tab(page, "Features").click();
  await docsRow.getByRole("button", { name: "Details of Test document summaries" }).click();
  const docUseRow = page.locator("tr[data-use='modelsfixture.document']");
  await expect(docUseRow).toContainText("Overrides its role");
  await docUseRow.getByRole("button", { name: "Reset Test document summaries to follow its role" }).click();
  await expect(docsRow).toContainText("Follows Main model");
  expect((await capability(request, "modelsfixture.document.summarize", { text: "Now follows" })).body.summary).toBe("Answer from gpt-4.1-mini: Now follows");

  await summariesRow.getByRole("button", { name: "Details of Test summaries" }).click();
  const sumUseRow = page.locator("tr[data-use='modelsfixture.summary']");
  await sumUseRow.getByRole("button", { name: "Override role for Test summaries" }).click();
  await sumUseRow.getByLabel("Model for Test summaries").selectOption({ label: "gpt-4.1 · Stand-in" });
  await sumUseRow.getByLabel("Override reason (optional)").fill("Executive brief quality");
  await sumUseRow.getByRole("button", { name: "Save override" }).click();
  await expect(summariesRow).toContainText("Overrides its role");
  await expect(summariesRow).toContainText("Executive brief quality");
  expect((await capability(request, "modelsfixture.text.summarize", { text: "Exec brief" })).body.summary).toBe("Answer from gpt-4.1: Exec brief");

  // Part R.3: Clicking primary "Replay first" in EditRoleDialog proposes a candidate release, runs sandbox replay,
  // switches to the Releases tab, and displays the replay status notice!
  await tab(page, "Roles").click();
  await page.getByRole("button", { name: "Change Main model" }).click();
  const replayDialog = page.getByRole("dialog", { name: "Change Main model" });
  await replayDialog.getByLabel("Primary model").selectOption({ label: "gpt-4.1 · Stand-in" });
  await replayDialog.getByRole("button", { name: "Replay first" }).click();
  await expect(replayDialog).toBeHidden({ timeout: 20_000 });
  const releasesRegion = page.getByRole("region", { name: "Releases", exact: true });
  await expect(releasesRegion).toBeVisible();
  await expect(releasesRegion.getByRole("status")).toContainText(/Candidate release v\d+ (passed|failed) sandbox replay/i);

  // Part M.4 & M.6: Policies tab exposes Monthly sandbox replay budget (USD) and Redacted call trace retention (days)
  await tab(page, "Policies").click();
  await expect(page.getByLabel("Monthly sandbox replay budget (USD)")).toBeVisible();
  await expect(page.getByLabel("Redacted call trace retention (days)")).toBeVisible();
});

test("Quick set-up configures Roles first without turning anything on, and Roles UI renders completely in zh-CN", async ({ page, request }) => {
  await addStubConnection(request);
  await page.goto("/#/admin/p/models.ai/roles");

  // Quick set-up Step 1 sets Main model, turns NOTHING on yet; Step 2 enables proposed features following their roles.
  await page.getByRole("button", { name: "Quick set-up" }).click();
  const dialog = page.getByRole("dialog", { name: "Quick set-up" });
  await expect(dialog).toContainText("Step 1 of 2: Set model roles");
  await dialog.getByLabel("Main model").selectOption({ label: "gpt-4.1 · Stand-in" });
  await dialog.getByRole("button", { name: "Save roles and continue" }).click();
  await expect(dialog).toContainText("Step 2 of 2: Choose features");
  // Before confirming Step 2, still zero features are turned on!
  const midFeatures = ((await capability(request, "models.feature.list")).body.features ?? []) as { enabled: boolean }[];
  expect(midFeatures.filter((entry) => entry.enabled)).toHaveLength(0);
  await expect(dialog.getByRole("listitem").filter({ hasText: "Test summaries" })).toContainText("Follows Main model (gpt-4.1 · Stand-in)");
  await dialog.getByRole("button", { name: "Turn on the ticked features" }).click();
  await expect(dialog).toBeHidden();
  expect((await capability(request, "modelsfixture.text.summarize", { text: "Quick setup" })).body.summary).toBe("Answer from gpt-4.1: Quick setup");

  // Switch UI to zh-CN and verify Chinese Roles tab, labels, and badges.
  await setLanguage(request, "zh-CN");
  await page.goto("/#/admin/p/models.ai");
  await page.reload();
  await expect(page.locator("html")).toHaveAttribute("lang", "zh-CN");
  const zhTabs = page.getByRole("tablist").getByRole("tab");
  await expect(zhTabs.nth(0)).toHaveText("模型角色");
  await expect(zhTabs.nth(0)).toHaveAttribute("aria-selected", "true");
  await expect(page.locator("tr[data-role='chat']")).toContainText("主模型");
  await expect(page.locator("tr[data-role='fast']")).toContainText("快速模型");
  await page.getByRole("tab", { name: "功能", exact: true }).click();
  await expect(page.locator("tbody tr[data-feature='modelsfixture.summaries']")).toContainText("跟随主模型");
  await resetPreferences({ request });
});
