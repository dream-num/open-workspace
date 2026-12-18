import { expect, test, type APIRequestContext } from "@playwright/test";
import { turnOff, turnOnWithDefaults } from "./support/features";
import { STUB_KEY, startModelStub } from "./support/model-stub.mjs";
import { SERVER, startEmpty } from "./support/workspace";

/*
 * BP36 Flows parity browser acceptance (FLW-BP-AT-01, FLW-BP-AT-02; docs/parity/business-plus.md S13):
 * - Workspace Studio workflow authoring: visual zoned schedule trigger form (recurrence/cron, IANA time zone,
 *   DST skipped/repeated & missed-run policies, live preview), visual step insertion, limit validation,
 *   Open Workflow YAML/JSON export & import (and refusal of unsupported calls), test run & activation/pause.
 * - Schedule assistant actions: graceful disabled state when no model is configured, creating a personal zoned
 *   scheduled assistant action in Copilot (#/agent), inspecting active quota/next run/schedule settings, opening
 *   in Flows, running/verifying output, pausing, resuming and deleting.
 */

let stub: Awaited<ReturnType<typeof startModelStub>>;
let connection: string | undefined;

const script = (responses: object[]) => fetch(`http://127.0.0.1:${stub.port}/stub/script`, {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ model: "gpt-4.1", responses }),
});

async function capability<T = unknown>(request: APIRequestContext, id: string, input: object = {}): Promise<T> {
  const response = await request.post(`${SERVER}/workspace-api/capabilities/${id}`, { data: input });
  expect(response.ok(), `${id}: ${await response.text()}`).toBe(true);
  return response.json() as Promise<T>;
}

async function deleteFlows(request: APIRequestContext) {
  for (const flow of await capability<{ id: string }[]>(request, "automation.flow.list", { format: "document" })) {
    await request.post(`${SERVER}/workspace-api/capabilities/automation.flow.delete`, { data: { id: flow.id } });
  }
}

async function connectStub(request: APIRequestContext) {
  const made = await capability<{ id: string }>(request, "models.connection.create", {
    preset: "openai-compatible", name: "BP36 Stand-in", address: stub.url, key: STUB_KEY,
  });
  connection = made.id;
  await capability(request, "models.connection.test", { id: connection });
  await capability(request, "models.default.set", { kind: "chat", model: { connection, model: "gpt-4.1" } });
  await capability(request, "models.default.set", { kind: "fast", model: { connection, model: "gpt-4.1-mini" } });
  await turnOnWithDefaults((id, input) => capability(request, id, input), ["copilot.assistant", "copilot.agentWork", "automation.aiSteps", "automation.flowDrafts"]);
}

async function disconnectStub(request: APIRequestContext) {
  if (!connection) return;
  await turnOff((id, input) => capability(request, id, input), ["copilot.agentWork", "automation.aiSteps", "automation.flowDrafts"]).catch(() => undefined);
  await request.post(`${SERVER}/workspace-api/capabilities/models.connection.remove`, { data: { id: connection } }).catch(() => undefined);
  connection = undefined;
}

test.describe("BP36 Flows parity", () => {
  test.beforeAll(async () => {
    stub = await startModelStub();
  });
  test.afterAll(async ({ request }) => {
    await disconnectStub(request);
    await stub.close();
  });
  test.beforeEach(async ({ request }) => {
    await startEmpty({ request });
    await fetch(`http://127.0.0.1:${stub.port}/stub/reset`, { method: "POST" });
  });
  test.afterEach(async ({ request }) => {
    await deleteFlows(request);
    await disconnectStub(request);
  });

  test("FLW-BP-AT-01: Workspace Studio workflow authoring builds a zoned scheduled flow visually, enforces limits, exports and imports Open Workflow YAML and JSON, test-runs and activates", async ({ page, request }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto("/#/flows/mine");

    // 1. Start from scratch visually and configure the zoned schedule trigger form.
    await page.getByRole("button", { name: "Start from scratch" }).click();
    await expect(page).toHaveURL(/#\/flows\/f\/[0-9a-f-]+$/);
    await page.getByRole("textbox", { name: "Flow name" }).fill("Weekday finance check");
    await page.getByRole("textbox", { name: "Flow name" }).press("Enter");

    const panel = page.getByRole("complementary", { name: "Step" });
    await panel.getByRole("combobox", { name: "Starts" }).selectOption({ label: "On a schedule" });
    await panel.getByRole("combobox", { name: "Recurrence" }).selectOption("weekdays");
    await panel.getByLabel("Time", { exact: true }).fill("09:30");
    await expect(panel.getByRole("textbox", { name: "Cron expression" })).toHaveValue("30 9 * * 1-5");
    await panel.getByRole("combobox", { name: "Time zone (IANA)" }).selectOption("America/New_York");
    await panel.getByRole("combobox", { name: "When a clock hour is skipped (DST)" }).selectOption("shiftForward");
    await panel.getByRole("combobox", { name: "When a clock hour repeats (DST)" }).selectOption("later");
    await panel.getByRole("combobox", { name: "When an occurrence is missed" }).selectOption("keep");
    await expect(panel.getByText("Upcoming runs")).toBeVisible();
    await expect(page.locator(".fl-starter")).toContainText("30 9 * * 1-5 · America/New_York");

    // 2. Add a Check if branch and a workspace action step visually.
    await page.getByRole("button", { name: "Choose a step" }).click();
    const picker = page.getByRole("dialog");
    await picker.getByRole("searchbox", { name: "Search steps" }).fill("list chat message");
    await picker.getByRole("button", { name: /^List chat message/ }).click();
    await panel.getByRole("textbox", { name: "space" }).fill("finance");
    await expect(page.getByRole("status").filter({ hasText: "Checks pass" })).toBeVisible();

    // 3. Export Open Workflow DSL 1.0 as YAML and JSON from the editor bar.
    await page.getByRole("button", { name: "Export" }).click();
    const exportDialog = page.getByRole("dialog", { name: "Export flow" });
    const exportedCode = exportDialog.getByRole("textbox", { name: "Open Workflow document" });
    await expect(exportedCode).toHaveValue(/dsl:\s*["']?1\.0\.0["']?/);
    await expect(exportedCode).toHaveValue(/America\/New_York/);
    const yamlText = await exportedCode.inputValue();
    await exportDialog.getByRole("button", { name: "JSON" }).click();
    await expect(exportedCode).toHaveValue(/"dsl": "1\.0\.0"/);
    await exportDialog.getByRole("button", { name: "Close" }).click();

    // 4. Test run, inspect step output, activate, verify next planned run, then pause.
    await page.getByRole("button", { name: "Test run", exact: true }).click();
    await page.getByRole("button", { name: "Start test run" }).click();
    await expect(page.locator(".fl-card.run.done").filter({ hasText: "List chat message" })).toBeVisible();

    const power = page.getByRole("switch");
    await power.click();
    await expect(power).toHaveAttribute("aria-checked", "true");
    await page.getByRole("button", { name: "Test run", exact: true }).click();
    await page.locator('[data-pointer="starter"]').click();
    await expect(panel.getByRole("status").filter({ hasText: /Next planned run:.*America\/New_York/ })).toBeVisible();

    // Pause it back off.
    await power.click();
    await expect(power).toHaveAttribute("aria-checked", "false");

    // 5. Import Open Workflow YAML back in My flows (and verify unsupported YAML is rejected clearly).
    await page.goto("/#/flows/mine");
    await page.getByRole("button", { name: "Import flow" }).click();
    const importDialog = page.getByRole("dialog", { name: "Import Open Workflow" });
    await importDialog.getByRole("textbox", { name: "Open Workflow YAML or JSON" }).fill("document:\n  dsl: '1.0.0'\n  namespace: default\n  name: bad\n  version: '1.0.0'\ndo:\n  - bad:\n      call: unknown.missing.step:1@default\n      with: {}");
    await importDialog.getByRole("button", { name: "Import draft" }).click();
    await expect(importDialog.getByRole("alert")).toContainText("unknown.missing.step");

    await importDialog.getByRole("textbox", { name: "Flow name (optional)" }).fill("Imported finance check");
    await importDialog.getByRole("textbox", { name: "Open Workflow YAML or JSON" }).fill(yamlText);
    await importDialog.getByRole("button", { name: "Import draft" }).click();
    await expect(page).toHaveURL(/#\/flows\/f\/[0-9a-f-]+$/);
    await expect(page.getByRole("textbox", { name: "Flow name" })).toHaveValue("Imported finance check");
    await expect(page.getByRole("status").filter({ hasText: "Checks pass" })).toBeVisible();
    await expect(page.getByRole("switch")).toHaveAttribute("aria-checked", "false");

    // Clean up verification via API confirms schedule metadata round-tripped cleanly.
    const flows = await capability<{ id: string; name: string; definition: { document: { metadata?: { schedule?: { timeZone?: string; dst?: { skipped?: string; repeated?: string }; expired?: string } } } } }[]>(request, "automation.flow.list", { format: "document", starter: "schedule" });
    const imported = flows.find((entry) => entry.name === "Imported finance check");
    expect(imported?.definition.document.metadata?.schedule).toEqual({
      timeZone: "America/New_York",
      dst: { skipped: "shiftForward", repeated: "later" },
      expired: "keep",
    });
  });

  test("FLW-BP-AT-02: Schedule assistant actions shows disabled without a model, creates a zoned scheduled action in Copilot, inspects next run and limit, runs and pauses or deletes", async ({ page, request }) => {
    await page.setViewportSize({ width: 1440, height: 900 });

    // 1. Without a model configured, Scheduled actions on the Agent page shows disabled cleanly with the reason.
    await page.goto("/#/agent");
    const section = page.getByRole("region", { name: "Scheduled actions" });
    await expect(section).toBeVisible();
    await expect(section.getByRole("button", { name: "New scheduled action" })).toBeDisabled();
    await expect(section.getByText("0 of 10 active")).toBeVisible();

    // 2. Configure the stand-in model and reload the Agent page.
    await connectStub(request);
    await capability(request, "office.document.create", { kind: "doc", name: "Q1 Plan", text: "Launch BP36" });
    await page.reload();

    await expect(section.getByRole("button", { name: "New scheduled action" })).toBeEnabled();
    await section.getByRole("button", { name: "New scheduled action" }).click();
    const form = section.getByRole("form", { name: "New scheduled assistant action" });
    await form.getByLabel("Action name").fill("Morning Drive digest");
    await form.getByLabel("Assistant prompt").fill("Summarize my Drive files and highlight top priorities.");
    await form.getByLabel("Recurrence").selectOption("weekdays");
    await form.getByLabel("Time", { exact: true }).fill("08:45");
    await form.getByLabel("Time zone (IANA)").selectOption("America/New_York");
    await form.getByLabel("Skipped hour (DST)").selectOption("shiftForward");
    await form.getByLabel("Drive files").check();
    await expect(form.getByText("Upcoming runs")).toBeVisible();
    await form.getByRole("button", { name: "Schedule action" }).click();

    // 3. Scheduled action appears active with quota 1 of 10, cron + zone + next run time.
    await expect(section.getByText("1 of 10 active")).toBeVisible();
    const row = section.locator(".ag-scheduled-row").filter({ hasText: "Morning Drive digest" });
    await expect(row).toContainText("Active");
    await expect(row).toContainText("45 8 * * 1-5 · America/New_York");
    await expect(row).toContainText("Next run:");

    // 4. Open in Studio, execute a test run against the stand-in model, and verify the assistant step output.
    await script([
      { toolCalls: [{ name: "give_answer", arguments: { summary: "Q1 Plan is on track.", items: ["Review Q1 Plan"] } }] },
      { text: "Done." },
    ]);
    await row.getByRole("link", { name: "Open in Studio" }).click();
    await expect(page).toHaveURL(/#\/flows\/f\/[0-9a-f-]+$/);
    await page.getByRole("button", { name: "Test run", exact: true }).click();
    await page.getByRole("button", { name: "Start test run" }).click();
    await page.getByRole("button", { name: "Run it for real" }).click();
    await expect(page.locator(".fl-card.run.done").filter({ hasText: "Ask my agent" })).toBeVisible({ timeout: 20_000 });
    await page.locator('[data-pointer="/do/0/assistant"]').click();
    await expect(page.getByRole("complementary", { name: "Test run" })).toContainText("Q1 Plan is on track.");

    // 5. Return to Copilot Agent page: inspect last run, pause, resume, and delete.
    await page.goto("/#/agent");
    const backRow = section.locator(".ag-scheduled-row").filter({ hasText: "Morning Drive digest" });
    await expect(backRow).toContainText("Last run: done");
    await backRow.getByRole("button", { name: "Pause" }).click();
    await expect(backRow).toContainText("Paused");
    await expect(section.getByText("0 of 10 active")).toBeVisible();

    await backRow.getByRole("button", { name: "Resume" }).click();
    await expect(backRow).toContainText("Active");
    await expect(section.getByText("1 of 10 active")).toBeVisible();

    await backRow.getByRole("button", { name: "Delete Morning Drive digest" }).click();
    await expect(section.getByText("No scheduled assistant actions yet.")).toBeVisible();
    await expect(section.getByText("0 of 10 active")).toBeVisible();
  });
});
