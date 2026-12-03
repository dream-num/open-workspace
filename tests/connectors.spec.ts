import { expect, test, type APIRequestContext } from "@playwright/test";
import { CLIENT_ID, CLIENT_SECRET, startMcpService } from "./support/mcp-service.mjs";
import { SERVER, startEmpty } from "./support/workspace";

/*
 * Connections for people and agents in the page (X8; AGF-024, AGF-025, AGF-028): an administrator adds an outside MCP
 * server in Admin › Connections › Outside services and agents and allows its tools; a person connects it in Settings › Connections by
 * signing in to the service with their own account, and comes back connected; a tool the server adds waits in Admin
 * until it is allowed; people may add servers of their own once an administrator lets them. The service is the
 * stand-in of tests/support/mcp-service.mjs. AGT-17 to AGT-23 through HTTP and MCP on both databases are in
 * apps/api/src/connectors.test.ts.
 */

async function capability<T = unknown>(request: APIRequestContext, id: string, input: object = {}): Promise<T> {
  const response = await request.post(`${SERVER}/workspace-api/capabilities/${id}`, { data: input });
  expect(response.ok(), `${id}: ${await response.text()}`).toBe(true);
  return response.json() as Promise<T>;
}

test.describe("Connections for people and agents", () => {
  test.beforeEach(startEmpty);
  // Connectors left behind would be in the next case's lists: each case removes its own.
  test.afterEach(async ({ request }) => {
    for (const connector of await capability<{ id: string }[]>(request, "automation.admin.connector.list")) await capability(request, "automation.admin.connector.remove", { id: connector.id });
  });

  test("X9: add a personal OAuth server, check its account and read tools, reconnect, disconnect and remove it", async ({ page, request }, info) => {
    const service = await startMcpService();
    const personal = async () => (await capability<{ key: string; own?: { version: number }; effective: { value: unknown } }[]>(request, "admin.setting.list", { scope: "organization" }))
      .find(row => row.key === "automation.peopleAddServers")!;
    const previous = await personal();
    try {
      if (!previous.effective.value) await capability(request, "admin.setting.change", { key: previous.key, value: true, expectedVersion: previous.own?.version ?? 0 });
      await fetch(`${service.url}/stub/private-catalog`, { method: "POST", body: JSON.stringify({ required: true }) });
      await page.goto("/#/connections");
      await page.getByRole("button", { name: "Add an MCP server" }).click();
      const adding = page.getByRole("dialog", { name: "Add an MCP server" });
      const provider = adding.getByRole("combobox", { name: /^Provider/ });
      await provider.selectOption("Salesforce");
      await expect(adding.getByLabel("MCP server address")).toHaveValue("https://api.salesforce.com/platform/mcp/v1/platform/sobject-reads");
      await provider.selectOption("HubSpot");
      await expect(adding.getByLabel("MCP server address")).toHaveValue("https://mcp.hubspot.com");
      await info.attach("personal-oauth-setup", { body: await adding.screenshot(), contentType: "image/png" });
      await provider.selectOption("");
      await adding.getByLabel("Name", { exact: true }).fill("Private sales");
      await adding.getByLabel("MCP server address").fill(service.mcp);
      await expect(adding.getByLabel("Redirect URL to register with the provider")).toHaveValue(new URL("/workspace-api/automation/connectors/signed-in", page.url()).href);
      await adding.getByLabel("Client ID").fill(CLIENT_ID);
      await adding.getByLabel("Client secret (if required)").fill(CLIENT_SECRET);
      await adding.getByRole("button", { name: "Add", exact: true }).click();
      await page.getByRole("link", { name: "Sign in as ada" }).click();
      const card = page.getByRole("region", { name: "Private sales" });
      await expect(card).toContainText("Connected · ada@sales.example");
      await expect(card.getByRole("listitem")).toHaveCount(2);
      await expect(card).not.toContainText("create_task");
      await card.getByRole("button", { name: "Test connection" }).click();
      await expect(card.getByRole("status")).toContainText("Read-only tools available: 2");
      await info.attach("checked-personal-account", { body: await card.screenshot(), contentType: "image/png" });
      await card.getByRole("button", { name: "Sign in to Private sales again" }).click();
      await page.getByRole("link", { name: "Sign in as bob" }).click();
      await expect(card).toContainText("Connected · bob@sales.example");
      await card.getByRole("button", { name: "Disconnect Private sales" }).click();
      await expect(card).toContainText("Not connected");
      await expect(card.getByRole("button", { name: "Test connection" })).toHaveCount(0);
      await card.getByRole("button", { name: "Remove Private sales" }).click();
      await expect(card).toHaveCount(0);
    } finally {
      if (!previous.effective.value) await capability(request, "admin.setting.change", { key: previous.key, value: false, expectedVersion: (await personal()).own!.version });
      await service.close();
    }
  });

  test("AGT-17, AGT-20, AGT-21: an administrator adds and allows a server; a person connects with their own account; a new tool waits in Admin; people may add their own", async ({ page, request }) => {
    const service = await startMcpService();
    try {
      // Admin › Connections › Outside services and agents: add the server, signed in to with each person's account, offered to everyone.
      await page.goto("/#/admin/p/automation.connectors");
      await expect(page.getByRole("heading", { name: "Outside services and agents", level: 1 })).toBeVisible();
      // It sits in the console's Connections section, beside Chat platforms (the owner, 2026-11-28).
      const section = page.getByRole("navigation", { name: "Admin" }).locator(".ad-nav-section").filter({ has: page.getByRole("heading", { name: "Connections", exact: true }) });
      await expect(section.getByRole("link", { name: "Outside services and agents", exact: true })).toHaveAttribute("aria-current", "page");
      await expect(page.getByText("No connector yet.")).toBeVisible();
      await page.getByRole("button", { name: "Add a connector" }).click();
      const adding = page.getByRole("dialog", { name: "Add a connector" });
      await adding.getByLabel("Name").fill("Sales Cloud");
      await adding.getByLabel("MCP server address").fill(service.mcp);
      await adding.getByLabel("Sign-in").selectOption({ label: "Each person's account (OAuth)" });
      await adding.getByLabel("Client ID").fill(CLIENT_ID);
      await adding.getByLabel("Client secret").fill(CLIENT_SECRET);
      await adding.getByLabel("Everyone in the organization").check();
      await adding.getByRole("button", { name: "Add", exact: true }).click();
      const row = page.getByRole("table", { name: "Connectors", exact: true }).getByRole("row").filter({ hasText: "Sales Cloud" });
      const actions = row.getByRole("button", { name: "Actions" });
      const menu = page.getByRole("menu");
      await expect(row).toContainText(service.mcp);
      await expect(row).toContainText("Each person's account (OAuth)");
      await expect(page.locator("body")).not.toContainText(CLIENT_SECRET);

      // Its tools were read; they start off and are allowed one by one, each a read or a write.
      await expect(row.getByRole("button")).toHaveCount(1);
      await actions.click();
      const entries = menu.locator('[role="menuitem"], [role="separator"]');
      await expect(entries).toHaveText(["Change audience", "View details", "Refresh", "Connections", "Edit", "Remove", "", "Turn off"]);
      await expect(entries.nth(6)).toHaveRole("separator");
      await menu.getByRole("menuitem", { name: "Edit" }).click();
      const editing = page.getByRole("dialog", { name: "Edit Sales Cloud" });
      await expect(editing.getByLabel("create_task · Changes something")).not.toBeChecked();
      await editing.getByLabel("list_opportunities · Reads").check();
      await editing.getByLabel("create_task · Changes something").check();
      await editing.getByRole("button", { name: "Save" }).click();
      await expect(row).toContainText("list_opportunities");
      await expect(row).toContainText("create_task");

      // Settings › Connections: the person sees it, with what it may do, and connects with their own account.
      await page.goto("/#/connections");
      await expect(page.getByRole("heading", { name: "Connections", level: 1 })).toBeVisible();
      const card = page.getByRole("region", { name: "Sales Cloud" });
      await expect(card).toContainText("Not connected");
      await expect(card.getByRole("list", { name: "What Sales Cloud may do" })).toContainText("list_opportunitiesReads");
      await expect(card.getByRole("list", { name: "What Sales Cloud may do" })).toContainText("create_taskChanges something");
      await card.getByRole("button", { name: "Connect Sales Cloud" }).click();
      // The service's own sign-in page, then back to the workspace, connected.
      await page.getByRole("link", { name: "Sign in as ada" }).click();
      await expect(page.getByText("You are connected. Your flows, Copilot and your agent can use it now.")).toBeVisible();
      await expect(page.getByRole("region", { name: "Sales Cloud" })).toContainText("Connected · ada@sales.example");
      await expect(page.getByRole("region", { name: "Sales Cloud" }).getByRole("button", { name: "Sign in to Sales Cloud again" })).toBeVisible();

      // The server adds a tool: read again in Admin, it waits there until an administrator allows it.
      await fetch(`${service.url}/stub/tool`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: "delete_opportunity", description: "Deletes an opportunity.", readOnly: false }) });
      await page.goto("/#/admin/p/automation.connectors");
      await actions.click();
      await menu.getByRole("menuitem", { name: "Refresh" }).click();
      const waiting = page.getByRole("table", { name: "Tools waiting to be allowed" });
      await expect(waiting.getByRole("row").filter({ hasText: "delete_opportunity" })).toContainText("Added by the server");
      await expect(page.getByRole("table", { name: "Connectors" }).getByRole("row").filter({ hasText: "Sales Cloud" })).toContainText("1 waiting");
      await page.getByRole("button", { name: "Allow delete_opportunity of Sales Cloud" }).click();
      await expect(page.getByText("Nothing waits: no server added or changed a tool since it was allowed.")).toBeVisible();

      // One person's connection is listed for administrators without its token, and turned off from there.
      await actions.click();
      await menu.getByRole("menuitem", { name: "Connections" }).click();
      const people = page.getByRole("dialog", { name: "Connections to Sales Cloud" });
      await expect(people).toContainText("ada@sales.example");
      await expect(people).toContainText("Connected");

      // People may add servers of their own only once an administrator lets them.
      await page.goto("/#/connections");
      await expect(page.getByRole("heading", { name: "Your own MCP servers" })).toHaveCount(0);
      await page.goto("/#/admin/p/automation.connectors");
      // The box shows what the server answers once the page has read it, and waits for each change it sends.
      const ownServers = page.getByLabel("People may add their own MCP servers");
      await expect(ownServers).toBeEnabled();
      if (!await ownServers.isChecked()) await ownServers.click();
      await expect(ownServers).toBeChecked();
      await page.goto("/#/connections");
      await expect(page.getByRole("heading", { name: "Your own MCP servers" })).toBeVisible();

      // Disconnecting forgets the sign-in.
      await page.getByRole("button", { name: "Disconnect Sales Cloud" }).click();
      await expect(page.getByRole("region", { name: "Sales Cloud" })).toContainText("Not connected");

      await page.goto("/#/admin/p/automation.connectors");
      await actions.click();
      await menu.getByRole("menuitem", { name: "Remove" }).click();
      const removing = page.getByRole("dialog", { name: "Remove Sales Cloud?" });
      await removing.getByRole("button", { name: "Remove" }).click();
      await expect(page.getByText("No connector yet.")).toBeVisible();
    } finally {
      await service.close();
    }
  });
});
