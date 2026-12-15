import { createHmac } from "node:crypto";
import { expect, test, type APIRequestContext } from "@playwright/test";
import { SERVER, startEmpty } from "./support/workspace";

/*
 * BP52 Step C — Incoming-Webhook Flow Starter E2E (2026-12-06 supplement section C.5, Issue #1201):
 * Visually configures an incoming-webhook flow in the Flows editor, inspects the unique webhook URL,
 * verifies the signing secret is shown ONCE on create and hidden on reload, rotates the secret,
 * binds a step referencing `$workflow.input` via the Variable Picker, turns the flow on, verifies
 * old secret (401), invalid schema (400), replay (401), and valid signed Standard Webhooks POST (202),
 * and confirms the completed run appears in Activity and produces the expected Drive folder.
 */

const SECRET_PREFIX = "whsec_";

function signStandardWebhooks(secret: string, id: string, timestamp: number, body: string) {
  const key = Buffer.from(secret.startsWith(SECRET_PREFIX) ? secret.slice(SECRET_PREFIX.length) : secret, "base64");
  const signed = Buffer.concat([Buffer.from(`${id}.${timestamp}.`, "utf8"), Buffer.from(body, "utf8")]);
  return {
    "content-type": "application/json",
    "webhook-id": id,
    "webhook-timestamp": String(timestamp),
    "webhook-signature": `v1,${createHmac("sha256", key).update(signed).digest("base64")}`,
  };
}

async function capability<T = unknown>(request: APIRequestContext, id: string, input: object = {}): Promise<T> {
  const response = await request.post(`${SERVER}/workspace-api/capabilities/${id}`, { data: input });
  expect(response.ok(), `${id}: ${await response.text()}`).toBe(true);
  return response.json() as Promise<T>;
}

async function cleanupFlows(request: APIRequestContext) {
  const flows = await capability<{ id: string }[]>(request, "automation.flow.list", { format: "document" }).catch(() => []);
  for (const flow of flows) {
    await request.post(`${SERVER}/workspace-api/capabilities/automation.flow.delete`, { data: { id: flow.id } }).catch(() => undefined);
  }
}

test.describe("BP52 Step C — Incoming-Webhook Flow Starter", () => {
  test.beforeEach(async ({ request }) => {
    await startEmpty({ request });
  });

  test.afterEach(async ({ request }) => {
    await cleanupFlows(request);
  });

  test("configures an incoming-webhook flow in the UI, reveals & rotates secret once, posts a signed webhook, and shows the completed run in Activity", async ({ page, request }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto("/#/flows/mine");

    // 1. Create a new flow and select the Incoming Webhook starter.
    await page.getByRole("button", { name: "Start from scratch" }).click();
    await expect(page).toHaveURL(/#\/flows\/f\/[0-9a-f-]+$/);
    await page.getByRole("textbox", { name: "Flow name" }).fill("Order Webhook E2E");
    await page.getByRole("textbox", { name: "Flow name" }).press("Enter");

    const panel = page.getByRole("complementary", { name: "Step" });
    await panel.getByRole("combobox", { name: "Starts" }).selectOption({ label: "When an HTTP webhook is received" });
    await expect(page.locator(".fl-starter")).toContainText("When an HTTP webhook is received");

    // 2. Define a payload JSON Schema and create the incoming-webhook endpoint.
    const schema = JSON.stringify({
      type: "object",
      additionalProperties: false,
      required: ["orderId"],
      properties: {
        orderId: { type: "string", minLength: 1 },
      },
    }, null, 2);
    await panel.getByRole("textbox", { name: "Payload JSON Schema" }).fill(schema);
    await panel.getByRole("button", { name: "Create webhook endpoint" }).click();

    // 3. Verify unique URL and one-time secret reveal on creation.
    const urlInput = panel.getByRole("textbox", { name: "Webhook URL" });
    await expect(urlInput).toBeVisible();
    const webhookUrl = await urlInput.inputValue();
    expect(webhookUrl).toContain("/workspace-api/automation/incoming/");

    const secretBox = panel.getByRole("status", { name: "Signing secret (shown once)" });
    await expect(secretBox).toBeVisible();
    const secret1 = await secretBox.getByRole("textbox", { name: "Webhook signing secret" }).inputValue();
    expect(secret1.startsWith(SECRET_PREFIX)).toBe(true);

    // 4. Reload the page — the secret MUST NOT be shown again; only "sealed and hidden" status remains.
    await page.reload();
    await expect(panel.getByRole("textbox", { name: "Webhook URL" })).toHaveValue(webhookUrl);
    await expect(panel.getByRole("status", { name: "Signing secret (shown once)" })).toHaveCount(0);
    await expect(panel.getByText("Signing secret configured (sealed and hidden)")).toBeVisible();

    // 5. Rotate the signing secret — a brand new secret is revealed ONCE.
    await panel.getByRole("button", { name: "Rotate secret" }).click();
    const rotatedBox = panel.getByRole("status", { name: "Signing secret (shown once)" });
    await expect(rotatedBox).toBeVisible();
    const secret2 = await rotatedBox.getByRole("textbox", { name: "Webhook signing secret" }).inputValue();
    expect(secret2.startsWith(SECRET_PREFIX)).toBe(true);
    expect(secret2).not.toBe(secret1);

    // 6. Add a step (`Create folder`) that reads `orderId` from the webhook payload via the Variable Picker.
    await page.getByRole("button", { name: "Choose a step" }).click();
    const picker = page.getByRole("dialog");
    await picker.getByRole("searchbox", { name: "Search steps" }).fill("create folder");
    await picker.getByRole("button", { name: /^Create a folder or shared drive/ }).click();

    await panel.getByRole("button", { name: "Insert a variable" }).first().click();
    await page.locator(".fl-variable-choices summary", { hasText: "Starter" }).click();
    await page.locator(".fl-variable-choices").getByRole("button", { name: "Starter › orderId" }).click();
    await expect(page.getByRole("status").filter({ hasText: "Checks pass" })).toBeVisible();

    // 7. Turn the flow ON.
    const power = page.getByRole("switch");
    await power.click();
    await expect(power).toHaveAttribute("aria-checked", "true");

    // 8. POST directly to the unauthenticated incoming-webhook endpoint on SERVER.
    const endpoint = `${SERVER}${new URL(webhookUrl).pathname}`;
    const nowSec = Math.floor(Date.now() / 1000);
    const validBody = JSON.stringify({ orderId: "ORD-E2E-777" });

    // Old (pre-rotation) secret is rejected with 401.
    const oldSecretRes = await request.post(endpoint, {
      data: validBody,
      headers: signStandardWebhooks(secret1, "e2e_old_1", nowSec, validBody),
    });
    expect(oldSecretRes.status()).toBe(401);

    // Invalid payload (missing required `orderId`) signed with new secret is rejected with 400.
    const badSchemaBody = JSON.stringify({});
    const badSchemaRes = await request.post(endpoint, {
      data: badSchemaBody,
      headers: signStandardWebhooks(secret2, "e2e_bad_schema_1", nowSec, badSchemaBody),
    });
    expect(badSchemaRes.status()).toBe(400);

    // Valid signed Standard Webhooks POST is accepted with 202.
    const validHeaders = signStandardWebhooks(secret2, "e2e_valid_1", nowSec, validBody);
    const validRes = await request.post(endpoint, { data: validBody, headers: validHeaders });
    expect(validRes.status()).toBe(202);
    const accepted = await validRes.json() as { accepted: boolean; runId: string };
    expect(accepted.accepted).toBe(true);
    expect(accepted.runId).toBeTruthy();

    // Replaying the same `webhook-id` is rejected with 401.
    const replayRes = await request.post(endpoint, { data: validBody, headers: validHeaders });
    expect(replayRes.status()).toBe(401);

    // 9. Open Activity UI and verify the triggered run completes (`Done`) and created the Drive folder.
    await page.goto("/#/flows/activity");
    const runRow = page.locator("tr").filter({ hasText: "Order Webhook E2E" }).first();
    await expect(runRow).toBeVisible({ timeout: 15_000 });
    await expect(runRow.locator(".fl-badge.done")).toBeVisible({ timeout: 15_000 });

    const files = await capability<{ name: string; kind: string }[]>(request, "drive.file.list", {});
    expect(files.some((file) => file.name === "ORD-E2E-777" && file.kind === "folder")).toBe(true);
  });
});
