import { expect, test, type APIRequestContext } from "@playwright/test";
import { startReceiver } from "./support/receiver";
import { SERVER, startEmpty } from "./support/workspace";

/*
 * Admin › Apps › Developers (X5, AGF-010): the catalog of capabilities with the ways in each is served on or why not,
 * the catalog of events with their schemas, the apps, and the subscriptions with their deliveries (AGT-01); a service
 * the organization turns off shows as off there, as everywhere (AGT-08, with Flows standing in for Mail).
 */

test.beforeEach(startEmpty);

const capability = (id: string) => `${SERVER}/workspace-api/capabilities/${id}`;
async function run<T>(request: APIRequestContext, id: string, input: object): Promise<T> {
  const response = await request.post(capability(id), { data: input });
  expect(response.ok(), `${id}: ${await response.text()}`).toBe(true);
  return response.json() as Promise<T>;
}

test("the developer page lists the capabilities and events, and the subscriptions with their deliveries (AGT-01)", async ({ page, request }) => {
  test.setTimeout(90_000);
  const receiver = await startReceiver();
  let subscription: { id: string } | undefined;
  try {
    subscription = await run<{ id: string }>(request, "workspace.subscription.create", { address: receiver.url("/hooks"), types: ["files.file.created"], description: "The build robot" });
    await run(request, "drive.folder.create", { name: "Followed" });
    await expect.poll(() => receiver.deliveries.length, { timeout: 15_000 }).toBe(1);

    await page.goto("/#/admin");
    await page.getByRole("link", { name: "Developers", exact: true }).click();
    await expect(page.getByRole("heading", { name: "Developers", level: 1 })).toBeVisible();

    // Capabilities: each with the ways in it is on, and why not where it is not.
    const capabilities = page.getByRole("table", { name: "Capabilities" });
    await page.getByLabel("Find a capability").fill("drive.access.grant");
    const grant = capabilities.getByRole("row").filter({ hasText: "drive.access.grant" });
    await expect(grant.getByLabel(/^Not on MCP: .+must not share it/)).toBeVisible();
    await expect(grant.getByLabel("Served on The API")).toBeVisible();
    await page.getByLabel("Find a capability").fill("drive.folder.create");
    await capabilities.getByRole("button", { name: "drive.folder.create" }).click();
    await expect(capabilities.getByRole("heading", { name: "Input" })).toBeVisible();
    await expect(capabilities.locator(".ad-schema").first()).toContainText('"name"');
    await expect(page.getByRole("link", { name: "OpenAPI description" })).toHaveAttribute("href", "/workspace-api/openapi.json");

    // Events: each type with what happened and its data.
    await page.getByRole("tab", { name: "Events" }).click();
    const events = page.getByRole("table", { name: "Events" });
    await events.getByRole("button", { name: "files.file.created" }).click();
    await expect(events.getByRole("heading", { name: "Its data" })).toBeVisible();

    // Apps: a workspace of one's own has no accounts, so no app signs in.
    await page.getByRole("tab", { name: "Apps" }).click();
    await expect(page.getByText("This workspace has no accounts, so no app signs in to it.")).toBeVisible();

    // Subscriptions: whose, what it receives, its deliveries; a test delivery, and pausing.
    await page.getByRole("tab", { name: "Subscriptions" }).click();
    const subscriptions = page.getByRole("table", { name: "Subscriptions" });
    await expect(subscriptions.getByText("The build robot")).toBeVisible();
    await expect(subscriptions.getByText("files.file.created")).toBeVisible();
    await subscriptions.getByRole("button", { name: receiver.url("/hooks") }).click();
    const deliveries = page.getByRole("table", { name: "Deliveries" });
    await expect(deliveries.getByRole("row").filter({ hasText: "files.file.created" })).toContainText("Delivered");
    await page.getByRole("button", { name: "Send a test" }).click();
    await expect.poll(() => receiver.deliveries.length, { timeout: 15_000 }).toBe(2);
    await page.getByRole("button", { name: "Refresh" }).click();
    await expect(deliveries.getByRole("row").filter({ hasText: "Test" })).toContainText("Delivered");
    await page.getByRole("button", { name: "Pause" }).click();
    await expect(subscriptions.getByRole("row").filter({ hasText: "The build robot" })).toContainText("Paused");
    await page.getByRole("button", { name: "Resume" }).click();
    await expect(subscriptions.getByRole("row").filter({ hasText: "The build robot" })).toContainText("Active");
  } finally {
    if (subscription) await run(request, "workspace.subscription.delete", { id: subscription.id });
    await receiver.stop();
  }
});

test("a service the organization turned off shows as off in the catalogs, and its calls say who turns it on (AGT-08)", async ({ page, request }) => {
  await run(request, "workspace.module.turn", { module: "automation", on: false });
  try {
    const refused = await request.post(capability("automation.flow.list"), { data: {} });
    expect(refused.status()).toBe(403);
    expect(await refused.json()).toMatchObject({ code: "not_enabled", hint: "Ask an administrator of the organization to turn the service on (`workspace.module.turn`)." });
    await page.goto("/#/admin/p/console.developer");
    await page.getByLabel("Find a capability").fill("automation.flow.list");
    await expect(page.getByRole("table", { name: "Capabilities" }).getByRole("row").filter({ hasText: "automation.flow.list" })).toContainText("Turned off");
  } finally {
    await run(request, "workspace.module.turn", { module: "automation", on: true });
  }
});
