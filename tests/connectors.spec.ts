import { expect, test, type APIRequestContext } from "@playwright/test";
import { CLIENT_ID, CLIENT_SECRET, startMcpService } from "./support/mcp-service.mjs";
import { startOutsideService } from "./support/outside-service";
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

async function enablePersonalServers(request: APIRequestContext) {
  const key = "automation.peopleAddServers";
  const policy = async () => (await capability<{ key: string; own?: { version: number }; effective: { value: unknown } }[]>(request, "admin.setting.list", { scope: "organization" }))
    .find(row => row.key === key)!;
  const previous = await policy();
  if (!previous.effective.value) await capability(request, "admin.setting.change", { key, value: true, expectedVersion: previous.own?.version ?? 0 });
  return async () => {
    if (!previous.effective.value) await capability(request, "admin.setting.change", { key, value: false, expectedVersion: (await policy()).own!.version });
  };
}

test.describe("Connections for people and agents", () => {
  test.beforeEach(startEmpty);
  // Connectors left behind would be in the next case's lists: each case removes its own.
  test.afterEach(async ({ request }) => {
    for (const connector of await capability<{ id: string }[]>(request, "automation.admin.connector.list")) await capability(request, "automation.admin.connector.remove", { id: connector.id });
  });

  test("AGT-19: grant an account, rotate its key and use the selected account in a flow", async ({ page, request }, info) => {
    const service = await startOutsideService();
    const connector = await capability<{ id: string; version: number }>(request, "automation.admin.connector.create", {
      kind: "http", name: "Accounts", address: service.address, signIn: { kind: "key" },
      audience: { everyone: true }, apiKey: "first-test-key",
    });
    const links = () => capability<{ id: string; version: number; name: string; users: { everyone: boolean; flows: string[] } }[]>(
      request, "automation.admin.connector.connections", { connector: connector.id });
    const [first] = await links();
    const flow = await capability<{ id: string }>(request, "automation.flow.create", { definition: {
      document: { dsl: "1.0.0", namespace: "default", name: "account-check", version: "1.0.0", title: "Account check" },
      do: [{ read: { call: "automation.connection.read:1@default", with: { connector: connector.id, connection: first.id, operation: "read", arguments: { query: "April" } } } }],
    } });
    try {
      await page.goto("/#/admin/p/automation.connectors");
      await page.getByRole("row").filter({ hasText: service.address }).getByRole("button", { name: "Actions" }).click();
      await page.getByRole("menuitem", { name: "Connections", exact: true }).click();
      const accounts = page.getByRole("dialog", { name: "Connections to Accounts" });
      await accounts.getByRole("button", { name: "A connection of the organization" }).click();
      const add = page.getByRole("dialog", { name: "A connection of the organization" });
      await add.getByLabel("Name", { exact: true }).fill("Finance");
      await add.getByLabel("Key", { exact: true }).fill("second-test-key");
      await add.getByLabel(/Account check/).check();
      await add.getByRole("button", { name: "Save" }).click();
      const edit = accounts.getByRole("button", { name: "Edit Finance" });
      await expect(edit).toBeVisible();
      const second = (await links()).find(link => link.name === "Finance")!;
      expect(second.users.flows).toEqual([flow.id]);
      expect(second.users.everyone).toBe(false);
      const ambiguous = await request.post(SERVER + "/workspace-api/capabilities/automation.admin.connector.update", {
        data: { id: connector.id, expectedVersion: connector.version, apiKey: "ambiguous-key" },
      });
      expect(ambiguous.status()).toBe(400);
      await edit.click();
      const change = page.getByRole("dialog", { name: "Edit Finance" });
      await expect(change.getByLabel(/New API key/)).toHaveValue("");
      await expect(change.getByLabel(/Account check/)).toBeChecked();
      await info.attach("organization-access", { body: await change.screenshot(), contentType: "image/png" });
      await change.getByLabel("Everyone in the organization").check();
      await change.getByLabel(/New API key/).fill("replacement-test-key");
      await change.getByRole("button", { name: "Save" }).click();
      await expect(edit).toBeVisible();
      const updated = await links();
      expect(updated.find(link => link.id === first.id)?.version).toBe(first.version);
      expect(updated.find(link => link.id === second.id)?.users.everyone).toBe(true);

      await page.goto(`/#/flows/f/${flow.id}`);
      await page.locator('[data-pointer="/do/0/read"]').click();
      const account = page.getByLabel("App and account");
      await expect(account).toHaveValue(first.id);
      await account.selectOption({ label: "Accounts · Organization · Finance" });
      await page.getByRole("button", { name: "Check access", exact: true }).click();
      await expect(page.locator(".fl-panel-form").getByRole("status")).toContainText("You have access");
      expect(service.calls).toHaveLength(0);
      const operation = page.getByRole("combobox", { name: "Operation" });
      await expect(operation).toHaveValue("read");
      await expect(page.getByLabel("query", { exact: true })).toHaveValue("April");
      await info.attach("flow-account", { body: await page.locator(".fl-panel-form").screenshot(), contentType: "image/png" });
      const saved = () => capability<{ draftRevision: number; definition: { do: { read: { with: object } }[] } }>(request, "automation.flow.get", { id: flow.id });
      await expect.poll(async () => (await saved()).definition.do[0].read.with).toMatchObject({ connector: connector.id, connection: second.id, operation: "read" });
      // Grant this flow alone. Its editor can still inspect the saved reference without a personal grant.
      const current = updated.find(link => link.id === second.id)!;
      await capability(request, "automation.admin.connector.connection.update", {
        id: current.id, expectedVersion: current.version, users: { everyone: false, flows: [flow.id] },
      });
      await page.reload();
      await page.locator('[data-pointer="/do/0/read"]').click();
      await page.getByRole("button", { name: "Use account IDs or variables" }).click();
      await expect(page.getByRole("textbox", { name: "Connection", exact: true })).toHaveValue(second.id);
      await capability(request, "automation.flow.turnon", { id: flow.id, revision: (await saved()).draftRevision });
      await capability(request, "automation.flow.run", { id: flow.id, mode: "live" });
      await expect.poll(() => service.calls.length).toBe(1);
      expect(service.calls[0].headers.authorization).toBe("Bearer replacement-test-key");
      expect(service.calls[0].json).toMatchObject({ query: "April" });

      await page.goto("/#/admin/p/automation.connectors");
      await page.getByRole("row").filter({ hasText: service.address }).getByRole("button", { name: "Actions" }).click();
      await page.getByRole("menuitem", { name: "Connections", exact: true }).click();
      await accounts.getByRole("button", { name: "Turn off Finance" }).click();
      await expect(accounts.getByRole("button", { name: "Turn off Finance" })).toHaveCount(0);
      await edit.click();
      await change.getByLabel(/Account check/).uncheck();
      await change.getByRole("button", { name: "Save" }).click();
      await expect(edit).toBeVisible();
      expect((await links()).find(link => link.id === second.id)).toMatchObject({ state: "off", secretSet: false, users: { flows: [] } });
    } finally {
      await service.stop();
      await capability(request, "automation.flow.delete", { id: flow.id });
    }
  });

  test("AGT-19: an administrator signs in once with an organization OAuth account", async ({ page, request }, info) => {
    const service = await startMcpService();
    try {
      await page.goto("/#/admin/p/automation.connectors");
      await page.getByRole("button", { name: "Add a connector" }).click();
      const adding = page.getByRole("dialog", { name: "Add a connector" });
      const provider = adding.getByRole("combobox", { name: /^Provider/ });
      const automatic = adding.getByRole("checkbox", { name: /Register an OAuth client automatically/ });
      for (const name of ["Atlassian (Jira, Confluence)", "Intercom", "Linear", "monday.com", "Sentry", "Stripe", "Notion"]) {
        await provider.selectOption(name);
        await expect(automatic).toBeChecked();
        await expect(adding.getByLabel("Client ID")).toHaveCount(0);
        await expect(adding.getByRole("button", { name: "Add and sign in" })).toBeEnabled();
      }
      await expect(adding.getByLabel("MCP server address")).toHaveValue("https://mcp.notion.com/mcp");
      await expect(adding.locator(".cn-provider-mark use")).toHaveAttribute("href", /#mcp-notion$/);
      await info.attach("automatic-registration", { body: await adding.screenshot(), contentType: "image/png" });
      await automatic.uncheck();
      await expect(adding.getByLabel("Client ID")).toBeVisible();
      await expect(adding.getByRole("button", { name: "Add and sign in" })).toBeDisabled();
      await provider.selectOption("Linear");
      await expect(automatic).toBeChecked();
      await adding.getByLabel("MCP server address").fill(service.mcp);
      await expect(automatic).toHaveCount(0);
      await expect(adding.locator(".cn-provider-mark")).toHaveCount(0);
      await expect(adding.getByRole("button", { name: "Add and sign in" })).toBeDisabled();
      await provider.selectOption("Asana");
      await expect(adding.getByLabel("MCP server address")).toHaveValue("https://mcp.asana.com/v2");
      await expect(adding.getByLabel("Client ID")).toBeVisible();
      await provider.selectOption("GitHub");
      await expect(adding.getByLabel("MCP server address")).toHaveValue("https://api.githubcopilot.com/mcp/");
      await adding.getByLabel("Everyone in the organization").check();
      await adding.getByLabel("Client ID").fill("previous-client");
      await provider.selectOption("HubSpot");
      await expect(adding.getByLabel("Client ID")).toHaveValue("");
      await expect(adding.getByLabel("MCP server address")).toHaveValue("https://mcp.hubspot.com/");
      await provider.selectOption("Salesforce");
      await expect(adding.getByLabel("MCP server address")).toHaveValue("https://api.salesforce.com/platform/mcp/v1/platform/sobject-reads");
      await expect(adding.getByLabel("Redirect URL to register with the provider")).toHaveValue(/\/workspace-api\/automation\/connectors\/signed-in$/);
      await expect(adding.getByLabel("Everyone in the organization")).not.toBeChecked();
      await info.attach("organization-oauth", { body: await adding.screenshot(), contentType: "image/png" });
      await adding.getByLabel("MCP server address").fill(service.mcp);
      await adding.getByLabel("Client ID").fill(CLIENT_ID);
      await adding.getByLabel("Client secret").fill(CLIENT_SECRET);
      await adding.getByLabel("Everyone in the organization").check();
      await adding.getByRole("button", { name: "Add and sign in" }).click();
      await page.getByRole("link", { name: "Sign in as ada" }).click();
      const accounts = page.getByRole("dialog", { name: "Connections to Salesforce" });
      await expect(accounts).toContainText("ada@sales.example");
      await expect(accounts).toContainText("Connected");
      const [created] = await capability<{ id: string }[]>(request, "automation.admin.connector.list");
      const links = await capability<{ kind: string; users: { everyone: boolean } }[]>(request, "automation.admin.connector.connections", { connector: created.id });
      expect(links).toMatchObject([{ kind: "organization", users: { everyone: true } }]);
      await page.goto("/#/connections");
      await expect(page.getByRole("region", { name: "Salesforce" })).toContainText("Available through your organization");
      expect(await capability(request, "automation.connection.operations")).toEqual([]);
    } finally {
      await service.close();
    }
  });

  test("X9: connect GitHub with a personal token from the service list", async ({ page, request }, info) => {
    const service = await startMcpService();
    const restore = await enablePersonalServers(request);
    try {
      await fetch(`${service.url}/stub/private-catalog`, { method: "POST", body: JSON.stringify({ required: true }) });
      await page.goto("/#/connections");
      const services = page.getByRole("region", { name: "Add a personal connection" });
      await expect(services.getByRole("button", { name: /GitHub/ })).toBeVisible();
      const marks = services.locator("svg.cn-provider-mark");
      await expect(marks).toHaveCount(11);
      await expect.poll(() => marks.evaluateAll(items => items.every(mark => (mark as SVGSVGElement).getBBox().width > 0))).toBe(true);
      await info.attach("personal-services", { body: await services.screenshot(), contentType: "image/png" });
      await page.setViewportSize({ width: 390, height: 844 });
      expect(await services.evaluate(element => element.scrollWidth <= element.clientWidth)).toBe(true);
      await services.getByRole("button", { name: /GitHub/ }).click();
      const github = page.getByRole("dialog", { name: "Connect GitHub" });
      const token = github.getByLabel("Personal access token");
      await expect(github.locator("svg use")).toHaveAttribute("href", /#mcp-github$/);
      await expect(token).toHaveAttribute("type", "password");
      await expect(github.getByRole("link", { name: /fine-grained/ })).toHaveAttribute("href", "https://github.com/settings/personal-access-tokens/new");
      await expect(github.getByLabel("Client ID")).toHaveCount(0);
      await expect(github.getByLabel("MCP server address")).toHaveCount(0);
      const submit = github.getByRole("button", { name: "Verify and connect" });
      await expect(submit).toBeDisabled();
      expect(await github.evaluate(element => element.scrollWidth <= element.clientWidth)).toBe(true);
      await info.attach("github-personal", { body: await github.screenshot(), contentType: "image/png" });
      await token.fill("discarded");
      await github.getByText("More options").click();
      await github.getByRole("button", { name: "Use OAuth instead" }).click();
      await expect(github.getByLabel("Client ID")).toBeVisible();
      await github.getByRole("button", { name: "Use a token instead" }).click();
      await expect(token).toHaveValue("");
      // Route the fixed provider to the local MCP fixture after checking what the form submitted.
      await page.route("**/capabilities/automation.connector.add", async route => {
        const body = route.request().postDataJSON();
        expect(body.address).toBe("https://api.githubcopilot.com/mcp/");
        expect(body.signIn).toEqual({ kind: "key" });
        await route.continue({ postData: JSON.stringify({ ...body, address: service.mcp }) });
      });
      await token.fill("key-ada");
      await submit.click();
      const card = page.getByRole("region", { name: "GitHub", exact: true });
      await expect(card).toContainText("Connected");
      // Its name still says GitHub, but the local fixture address must not receive the provider mark.
      await expect(card.locator(".cn-provider-mark")).toHaveCount(0);
      await card.getByRole("button", { name: "Test connection" }).click();
      await expect(card.getByRole("status")).toContainText("Read-only tools available: 2");
      await expect(page.locator("body")).not.toContainText("key-ada");
      await card.getByRole("button", { name: "Remove GitHub" }).click();
      await expect(card).toHaveCount(0);
    } finally {
      await restore();
      await service.close();
    }
  });

  test("AGF-024: add an MCP account in a flow, authorize in a popup and test the selected account", async ({ page, request }) => {
    page.setDefaultTimeout(15_000);
    const service = await startMcpService();
    const restore = await enablePersonalServers(request);
    const flow = await capability<{ id: string }>(request, "automation.flow.create", { definition: {
      document: { dsl: "1.0.0", namespace: "default", name: "connect-in-flow", version: "1.0.0", title: "Sales" },
      do: [{ read: { call: "automation.connection.read:1@default", with: {} } }],
    } });
    try {
      await fetch(`${service.url}/stub/private-catalog`, { method: "POST", body: JSON.stringify({ required: true }) });
      const url = "/#/flows/f/" + flow.id;
      await page.goto(url);
      await page.locator('[data-pointer="/do/0/read"]').click();
      const panel = page.locator(".fl-panel-form");
      await panel.getByRole("button", { name: "Add or manage accounts" }).click();
      await page.getByRole("button", { name: "Add an MCP server" }).click();
      const adding = page.getByRole("dialog", { name: "Add an MCP server" });
      await adding.getByLabel("Name", { exact: true }).fill("Workspace sales");
      await adding.getByLabel("MCP server address").fill(service.mcp);
      await adding.getByLabel("Client ID").fill(CLIENT_ID);
      await adding.getByLabel("Client secret (if required)").fill(CLIENT_SECRET);
      const popup = page.waitForEvent("popup");
      await adding.getByRole("button", { name: "Add", exact: true }).click();
      await (await popup).getByRole("link", { name: "Sign in as ada" }).click();
      await expect(page.getByRole("region", { name: "Workspace sales" })).toContainText("Connected · ada@sales.example", { timeout: 15_000 });
      await page.getByRole("dialog").getByRole("button", { name: "Close", exact: true }).click();
      await expect(panel.getByLabel("App and account").locator("option:checked")).toContainText("Workspace sales");
      await panel.getByRole("button", { name: "Test connection" }).click();
      await expect(panel.getByRole("status")).toContainText("Connected successfully");
      await expect(page).toHaveURL(url);
      await page.goto("/#/flows/connections/mine");
      const card = page.getByRole("region", { name: "Workspace sales" });
      await expect(card).toContainText("ada@sales.example");
      await card.getByRole("button", { name: "Remove Workspace sales" }).click();
      await expect(card).toHaveCount(0);
    } finally {
      await capability(request, "automation.flow.delete", { id: flow.id });
      await restore();
      await service.close();
    }
  });

  test("X9: add a personal OAuth server, check its account and read tools, reconnect, disconnect and remove it", async ({ page, request }, info) => {
    const service = await startMcpService();
    const restore = await enablePersonalServers(request);
    try {
      await fetch(`${service.url}/stub/private-catalog`, { method: "POST", body: JSON.stringify({ required: true }) });
      await page.goto("/#/connections");
      const services = page.getByRole("region", { name: "Add a personal connection" });
      await services.getByRole("button", { name: /Notion/ }).click();
      const notion = page.getByRole("dialog", { name: "Connect Notion" });
      await expect(notion.getByLabel("Client ID")).toHaveCount(0);
      await expect(notion.getByRole("button", { name: "Continue to Notion" })).toBeEnabled();
      await notion.getByText("More options").click();
      await notion.getByRole("button", { name: "Use a token instead" }).click();
      await expect(notion.getByLabel(/MCP token/)).toBeVisible();
      await notion.getByRole("button", { name: "Cancel" }).click();
      await services.getByRole("button", { name: /HubSpot/ }).click();
      const hubspot = page.getByRole("dialog", { name: "Connect HubSpot" });
      await expect(hubspot.getByRole("link", { name: /register an app/ })).toHaveAttribute("href", "https://developers.hubspot.com/ai-tools/mcp");
      await expect(hubspot.getByLabel("Client ID")).toBeVisible();
      await info.attach("personal-oauth-setup", { body: await hubspot.screenshot(), contentType: "image/png" });
      await hubspot.getByRole("button", { name: "Cancel" }).click();
      await services.getByRole("button", { name: "Add an MCP server" }).click();
      const adding = page.getByRole("dialog", { name: "Add an MCP server" });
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
      await restore();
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
      await expect(row).toContainText("OAuth client");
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
      await expect(page.getByRole("heading", { name: "Add a personal connection" })).toHaveCount(0);
      await page.goto("/#/admin/p/automation.connectors");
      // The box shows what the server answers once the page has read it, and waits for each change it sends.
      const ownServers = page.getByLabel("People may add their own MCP servers");
      await expect(ownServers).toBeEnabled();
      if (!await ownServers.isChecked()) await ownServers.click();
      await expect(ownServers).toBeChecked();
      await page.goto("/#/connections");
      await expect(page.getByRole("heading", { name: "Add a personal connection" })).toBeVisible();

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
