import { expect, test, type APIRequestContext } from "@playwright/test";
import { signedCallback, signedWith, startOutsideService } from "./support/outside-service";
import { SERVER, startEmpty } from "./support/workspace";

/*
 * Outside connections for flows in Admin (X6; AGF-013 to AGF-015): an administrator registers an outside service,
 * tests it, approves a flow's first use of it, and the flow's run waits for the service's signed callback (AGT-10
 * and AGT-11 as a person sees them). The outside service is the stand-in of tests/support. The scenarios through HTTP
 * and MCP on both databases are in apps/api/src/connections.test.ts.
 */

async function capability<T = unknown>(request: APIRequestContext, id: string, input: object = {}): Promise<T> {
  const response = await request.post(`${SERVER}/workspace-api/capabilities/${id}`, { data: input });
  expect(response.ok(), `${id}: ${await response.text()}`).toBe(true);
  return response.json() as Promise<T>;
}

test.describe("Connections for flows in Admin", () => {
  test.beforeEach(startEmpty);
  // Connections and flows left behind would be in the next case's lists: each case removes its own.
  test.afterEach(async ({ request }) => {
    for (const flow of await capability<{ id: string }[]>(request, "automation.flow.list", { format: "document" })) await request.post(`${SERVER}/workspace-api/capabilities/automation.flow.delete`, { data: { id: flow.id } });
    for (const connection of await capability<{ id: string }[]>(request, "automation.admin.connection.list")) await capability(request, "automation.admin.connection.remove", { id: connection.id });
  });

  test("AGT-10, AGT-11: an administrator connects a service, approves a flow's first use of it, and the run waits for the signed callback", async ({ page, request }) => {
    const service = await startOutsideService();
    try {
      await page.goto("/#/admin/p/automation.connections");
      await expect(page.getByRole("heading", { name: "Connections for flows", level: 1 })).toBeVisible();
      await expect(page.getByText("No outside service is connected yet.")).toBeVisible();
      await expect(page.getByText("No flow is waiting for approval.")).toBeVisible();

      // Add the service: its address, requests signed, one operation, everyone may use it, a person's input may go to it.
      await page.getByRole("button", { name: "Add connection" }).click();
      const dialog = page.getByRole("dialog", { name: "Add connection" });
      await dialog.getByLabel("Name").fill("ERP");
      await dialog.getByLabel("Address", { exact: true }).fill(service.address);
      await dialog.getByLabel("Proof").selectOption({ label: "Signed requests" });
      await expect(dialog.getByText("Every call is signed with the connection's signing secret")).toBeVisible();
      await dialog.getByLabel("Operations").fill("orders.create POST /orders\norders.list GET /orders");
      const privateReads = dialog.getByRole("group", { name: "Reads available in private secretary chat" });
      await expect(privateReads.getByRole("checkbox")).toHaveCount(1);
      await privateReads.getByLabel("orders.list").check();
      await privateReads.getByLabel("Required query fields for orders.list (comma-separated)").fill("id");
      await dialog.getByLabel("Everyone in the organization").check();
      await dialog.getByLabel("Kinds of data", { exact: true }).fill("input");
      await expect(dialog.getByLabel("A flow's first use waits for an administrator's approval")).toBeChecked();
      await dialog.getByRole("button", { name: "Add", exact: true }).click();

      // The signing secret is shown once, for the administrator to give to the service.
      const shown = page.getByRole("dialog", { name: "The signing secret of ERP" });
      const secret = await shown.getByLabel("Signing secret").inputValue();
      expect(secret).toMatch(/^whsec_/);
      await shown.getByRole("button", { name: "Done" }).click();
      const row = page.getByRole("row").filter({ hasText: "ERP" });
      await expect(row).toContainText(service.address);
      await expect(row).toContainText("Signed requests");
      await expect(row).toContainText("orders.create");
      await expect(row).toContainText("Everyone");
      await expect(row).toContainText("First use of each flow");
      await expect(row).toContainText("Not tested");
      await expect(page.locator("body")).not.toContainText(secret);

      // Test asks the service with the proof.
      await row.getByRole("button", { name: "Test ERP" }).click();
      await expect(row).toContainText("Working");
      expect(signedWith(secret, service.calls.at(-1)!)).toBe(true);

      // A flow that places an order through the connection and waits for the service to confirm it.
      const [erp] = await capability<{ id: string }[]>(request, "automation.admin.connection.list");
      const flow = await capability<{ id: string; draftRevision: number }>(request, "automation.flow.create", { definition: {
        document: { dsl: "1.0.0", namespace: "default", name: "orders", version: "1.0.0", title: "Place an order" },
        input: { schema: { format: "json", document: { type: "object", required: ["item"], properties: { item: { type: "string" } } } } },
        do: [{ order: { call: "automation.connection.wait:1@default", with: { connection: erp.id, operation: "orders.create", body: { item: "${ $workflow.input.item }" }, timeoutSeconds: 300, schema: { type: "object", required: ["order"] } },
          export: { as: "${ $context + { order: . } }" } } }],
      } });
      await capability(request, "automation.flow.turnon", { id: flow.id, revision: flow.draftRevision });
      const started = await capability<{ run: string }>(request, "automation.flow.run", { id: flow.id, mode: "live", input: { item: "Pens" } });

      // The run waits for approval and says so, in Activity and on its own page.
      await page.goto("/#/flows/activity");
      const activity = page.getByRole("row").filter({ hasText: "Place an order" });
      await expect(activity).toContainText("Waiting for an administrator to approve this flow's use of ERP.");
      expect(service.at("/orders")).toHaveLength(0);

      // Admin lists what waits; approving it lets the run go on to the service.
      await page.goto("/#/admin/p/automation.connections");
      const asking = page.getByRole("row").filter({ hasText: "Place an order" });
      await expect(asking).toContainText("To use the connection");
      await asking.getByRole("button", { name: "Approve Place an order to use ERP" }).click();
      await expect(page.getByText("No flow is waiting for approval.")).toBeVisible();
      await expect.poll(() => service.at("/orders").length, { timeout: 20_000 }).toBe(1);
      const [placed] = service.at("/orders");
      expect(signedWith(secret, placed)).toBe(true);
      expect(placed.json?.item).toBe("Pens");

      // The run now waits for the service; its page says so, and goes on by itself when the signed callback comes.
      await page.goto(`/#/flows/r/${started.run}`);
      await expect(page.getByRole("status").filter({ hasText: "Waiting for ERP to call back." }).first()).toBeVisible();
      const address = String(placed.headers["workspace-callback-url"]);
      const path = new URL(address).pathname;
      const body = JSON.stringify({ order: 7 });
      const wrong = await request.post(`${SERVER}${path}`, { data: body, headers: signedCallback("whsec_" + Buffer.from("not the connection's secret....!!").toString("base64"), body) });
      expect(wrong.status()).toBe(401);
      const taken = await request.post(`${SERVER}${path}`, { data: body, headers: signedCallback(secret, body) });
      expect(taken.status()).toBe(202);
      await expect(page.getByRole("status").filter({ hasText: "Done" }).first()).toBeVisible({ timeout: 20_000 });
      expect((await request.post(`${SERVER}${path}`, { data: body, headers: signedCallback(secret, body) })).status()).toBe(409);

      // Turned off, the connection says so; removed, it is gone.
      await page.goto("/#/admin/p/automation.connections");
      await row.getByRole("button", { name: "Edit ERP" }).click();
      const edit = page.getByRole("dialog", { name: "Edit ERP" });
      await expect(edit.getByLabel("Required query fields for orders.list (comma-separated)")).toHaveValue("id");
      const offered = await capability<{ connectorName: string }[]>(request, "automation.connection.operations", { forQuestion: true });
      expect(offered.find(source => source.connectorName === "ERP")).toBeUndefined();
      await edit.getByLabel("On: flows may call through it").uncheck();
      await edit.getByRole("button", { name: "Save" }).click();
      await expect(row).toContainText("Off");
      await row.getByRole("button", { name: "Remove ERP" }).click();
      await page.getByRole("dialog", { name: "Remove ERP?" }).getByRole("button", { name: "Remove" }).click();
      await expect(page.getByText("No outside service is connected yet.")).toBeVisible();
    } finally {
      await service.stop();
    }
  });
});
