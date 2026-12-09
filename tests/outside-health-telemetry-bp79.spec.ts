import { expect, test, type APIRequestContext } from "@playwright/test";
import { startOutsideService } from "./support/outside-service";
import { SERVER, startEmpty } from "./support/workspace";

/*
 * BP79 (Part Y.6 & Y.7; XSY-BP-006, XSY-BP-007, XSY-BP-AT-04) Chrome E2E:
 * Exercises the GM3 Connection Health & Outside Agent Telemetry panel in Admin › Connections for flows:
 *   - Shows open circuit breaker badge ("Circuit Open"), steward, display-only outside contact card
 *     ("Manual contact only — never emailed automatically"), and held runs count.
 *   - Clicking "Probe now" closes the breaker ("Healthy / Closed") and resumes held runs!
 *   - Shows Outside Agent Telemetry table with "No internal telemetry" chip alongside outcome & feedback rates.
 */

async function capability<T = unknown>(request: APIRequestContext, id: string, input: object = {}): Promise<T> {
  const response = await request.post(`${SERVER}/workspace-api/capabilities/${id}`, { data: input });
  expect(response.ok(), `${id}: ${await response.text()}`).toBe(true);
  return response.json() as Promise<T>;
}

test.use({ locale: "en-US" });

test.describe("Outside path health, circuit breakers & outside-agent telemetry (BP79)", () => {
  test.beforeEach(startEmpty);

  test.afterEach(async ({ request }) => {
    for (const flow of await capability<{ id: string }[]>(request, "automation.flow.list", { format: "document" })) {
      await request.post(`${SERVER}/workspace-api/capabilities/automation.flow.delete`, { data: { id: flow.id } });
    }
    for (const connection of await capability<{ id: string }[]>(request, "automation.admin.connection.list")) {
      await capability(request, "automation.admin.connection.remove", { id: connection.id });
    }
  });

  test("XSY-BP-AT-04 & XSY-BP-007: displays open circuit breaker, steward, display-only outside contact, held runs, Probe now recovery, and No internal telemetry chip", async ({ page, request }) => {
    const service = await startOutsideService();
    try {
      // 1. Create an outside HTTP connection, configure steward + display-only outside contact, threshold = 2.
      const conn = await capability<{ id: string; name: string }>(request, "automation.admin.connection.create", {
        name: "Billing ERP",
        address: service.address,
        proof: { kind: "signed" },
        operations: [
          { name: "orders.sync", method: "POST", path: "/orders" },
          { name: "health.ping", method: "GET", path: "/ping" },
        ],
        users: { everyone: true },
        data: { kinds: ["input"] },
        approval: { firstUse: false },
      });

      await capability(request, "automation.health.configureSteward", {
        connectionId: conn.id,
        stewardUserIds: ["local"],
        outsideContact: {
          name: "Vendor Support Desk",
          email: "support@vendor.example",
          note: "Escalation desk (manual outreach only)",
        },
        failureThreshold: 2,
        openDurationMs: 60_000,
      });

      // 2. Trip the circuit breaker with 2 consecutive failures.
      await capability(request, "automation.health.recordObservation", {
        connectionId: conn.id,
        ok: false,
        latencyMs: 350,
        error: "503 Service Unavailable",
      });
      const tripped = await capability<{ openedNow: boolean; health: { breakerState: string } }>(
        request,
        "automation.health.recordObservation",
        {
          connectionId: conn.id,
          ok: false,
          latencyMs: 410,
          error: "503 Service Unavailable",
        },
      );
      expect(tripped.openedNow).toBe(true);
      expect(tripped.health.breakerState).toBe("open");

      // 3. Start a live flow while breaker is open -> run is cleanly held without calling the outside service.
      const flow = await capability<{ id: string; draftRevision: number }>(request, "automation.flow.create", {
        definition: {
          document: { dsl: "1.0.0", namespace: "default", name: "billing-sync", version: "1.0.0", title: "Billing Sync" },
          do: [{
            sync: {
              call: "automation.connection.call:1@default",
              with: { connection: conn.id, operation: "orders.sync", body: { invoice: "INV-1" } },
            },
          }],
        },
      });
      await capability(request, "automation.flow.turnon", { id: flow.id, revision: flow.draftRevision });
      const started = await capability<{ run: string }>(request, "automation.flow.run", { id: flow.id, mode: "live" });
      await expect.poll(
        async () => (await capability<{ state: string }>(request, "automation.run.get", { id: started.run })).state,
        { timeout: 15_000 },
      ).toBe("waiting");
      expect(service.at("/orders")).toHaveLength(0);

      // 4. Record outside agent telemetry: one opaque agent ("no internal telemetry") + one OTel GenAI agent.
      await capability(request, "automation.outsideAgents.telemetry.record", {
        agentId: "vendor-opaque-agent",
        operationName: "invoice.reconcile",
        channel: "a2a",
        status: "ok",
        gradedOutcome: "completed_in_business_terms",
        feedbackVerdict: "positive",
        durationMs: 420,
      });
      await capability(request, "automation.outsideAgents.telemetry.record", {
        agentId: "partner-otel-agent",
        operationName: "drive.file.list",
        channel: "mcp",
        status: "ok",
        gradedOutcome: "stored",
        feedbackVerdict: "positive",
        meta: {
          "gen_ai.system": "openai",
          "gen_ai.request.model": "gpt-4o",
          "gen_ai.usage.input_tokens": 500,
          "gen_ai.usage.output_tokens": 150,
          "gen_ai.usage.cost": 0.005,
        },
      });

      // 5. Open Admin › Apps › Connections for flows and verify GM3 Connection Health & Outside Agent Telemetry UI!
      await page.goto("/#/admin/p/automation.connections");
      const panel = page.getByTestId("connection-health-panel");
      await expect(panel).toBeVisible();

      const card = page.getByTestId(`health-card-${conn.id}`);
      await expect(card).toBeVisible();
      await expect(page.getByTestId(`breaker-badge-${conn.id}`)).toContainText("Circuit Open");
      await expect(page.getByTestId(`held-runs-${conn.id}`)).toContainText("1 held");

      const contactCard = page.getByTestId(`outside-contact-${conn.id}`);
      await expect(contactCard).toContainText("Vendor Support Desk");
      await expect(contactCard).toContainText("support@vendor.example");
      await expect(contactCard).toContainText("Manual contact only — never emailed automatically");

      // Verify Outside Agent Telemetry table shows "No internal telemetry" chip + outcome & feedback rates!
      const opaqueRow = page.getByTestId("agent-telemetry-vendor-opaque-agent");
      await expect(opaqueRow).toBeVisible();
      await expect(page.getByTestId("telemetry-chip-vendor-opaque-agent")).toContainText("No internal telemetry");
      await expect(opaqueRow).toContainText("Confirmed: 100%");
      await expect(opaqueRow).toContainText("Positive: 100%");

      const otelRow = page.getByTestId("agent-telemetry-partner-otel-agent");
      await expect(otelRow).toBeVisible();
      await expect(page.getByTestId("telemetry-chip-partner-otel-agent")).toContainText("OTel GenAI");
      await expect(otelRow).toContainText("gpt-4o");

      // 6. Click one-click "Probe now" -> outside service answers 202 -> breaker closes -> held run resumes & finishes!
      await page.getByTestId(`probe-now-${conn.id}`).click();
      await expect(page.getByTestId(`breaker-badge-${conn.id}`)).toContainText("Healthy / Closed", { timeout: 15_000 });
      await expect(page.getByTestId(`held-runs-${conn.id}`)).toContainText("0 held");

      await expect.poll(
        async () => (await capability<{ state: string }>(request, "automation.run.get", { id: started.run })).state,
        { timeout: 15_000 },
      ).toBe("done");
      expect(service.at("/orders")).toHaveLength(1);
    } finally {
      await service.stop();
    }
  });
});
