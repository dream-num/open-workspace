import { expect, test, type Locator, type Page, type Route } from "@playwright/test";
import { expandAdmin, openAdminPage } from "./support/admin";
import type { CatalogEntry } from "@open-workspace/core/capability";
import type { DeliveryView, SubscriptionView } from "@open-workspace/core/subscription";
import type { TaskView } from "@open-workspace/core/task";
import { startReceiver } from "./support/receiver";
import { SERVER, startEmpty, tool } from "./support/workspace";

/*
 * Admin (modules/admin): the settings of every module, drawn from their definitions; the organization's changed
 * against the version they were read at; the deployment's shown as its environment set them. The person of a
 * workspace of one's own administers it.
 */
test.beforeEach(startEmpty);

for (const outcome of ["success", "failure"]) {
  test(`Admin keeps navigation available and clears the report loading bar on ${outcome}`, async ({ page }) => {
    const resume = Promise.withResolvers<void>();
    const report = "**/workspace-api/capabilities/region.operations.get";
    await page.route(report, async route => {
      await resume.promise;
      if (outcome === "failure") await route.fulfill({ status: 503, json: { code: "unavailable" } });
      else await route.continue();
    });
    const main = page.getByRole("main");
    const bar = main.getByRole("progressbar", { name: "Loading…" });
    try {
      // Wait for the data request so the module import fallback cannot satisfy the assertions.
      await Promise.all([page.waitForRequest(report), page.goto("/#/admin/p/region.operations")]);
      await expect(main.getByRole("heading", { name: "Operations", level: 1 })).toBeVisible();
      await expect(page.getByRole("navigation", { name: "Admin" })).toBeVisible();
      await expect(bar).toHaveCSS("height", "3px");
      await expect(bar).toHaveCSS("opacity", "1");
      await expect(bar).toBeEmpty();
    } finally { resume.resolve(); }
    if (outcome === "failure") await expect(main.getByRole("alert")).toBeVisible();
    else await expect(main.locator("#op-checks")).toBeVisible();
    await expect(bar).toHaveCount(0);
  });
}

test("the compact Admin drawer keeps focus and gives the page the full window width", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/#/admin/p/automation.connectors");
  const menu = page.getByRole("button", { name: "Main menu" });
  const drawer = page.getByRole("dialog", { name: "Main menu" });
  const navigation = page.getByRole("navigation", { name: "Admin" });
  await expect(page.getByRole("main")).toHaveCSS("width", "390px");
  await expect(navigation).toHaveCount(0);

  await menu.click();
  await expect(drawer).toHaveCSS("width", "256px");
  await expect(navigation.locator('[aria-current="page"]')).toHaveCSS("min-height", "48px");
  const close = drawer.getByRole("button", { name: "Close" });
  await close.focus();
  await page.keyboard.press("Shift+Tab");
  await expect(drawer.locator("summary").last()).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(close).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(drawer).toHaveCount(0);
  await expect(menu).toBeFocused();

  await menu.click();
  await expect(drawer).toBeVisible();
  await page.mouse.click(360, 400);
  await expect(drawer).toHaveCount(0);
  await expect(menu).toBeFocused();

  await menu.click();
  await navigation.getByRole("link", { name: "Home", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Welcome to the Admin console" })).toBeVisible();
  await expect(navigation).toHaveCount(0);

  const search = page.getByRole("searchbox", { name: "Search pages and settings" });
  await search.click();
  await search.fill("upload");
  await expect(page.getByRole("heading", { name: "Search results" })).toBeVisible();
});

test("Admin opens the current section and subgroup on direct visits and history changes (ADM-02)", async ({ page }) => {
  await page.goto("/#/admin/files");
  const nav = page.getByRole("navigation", { name: "Admin", exact: true });
  const current = nav.locator('a[aria-current="page"]');
  await expect(current).toBeInViewport();
  await expect(current).toHaveText("Drive");
  await expect(nav.locator("details[open]")).toHaveCount(2);
  const menu = page.getByRole("button", { name: "Main menu" });
  await menu.click();
  await expect(nav).toHaveCount(0);
  await menu.click();
  await expect(current).toBeVisible();

  const directory = nav.locator("summary").filter({ hasText: "Directory" });
  await directory.press("Enter");
  await expect(nav.getByRole("link", { name: "Drive", exact: true })).toHaveCount(0);
  await nav.getByRole("link", { name: "Users", exact: true }).click();
  await expect(current).toHaveText("Users");
  const search = page.getByRole("searchbox", { name: "Search pages and settings" });
  await search.fill("data export");
  await expect(page.getByRole("heading", { name: "Search results" })).toBeVisible();
  await page.getByRole("main").getByRole("link", { name: /Data export/ }).click();
  await expect(search).toHaveValue("");
  await expect(current).toHaveText("Data export");
  await expect(current).toBeVisible();
  await page.goBack();
  await expect(current).toHaveText("Users");
  await expect(current).toBeVisible();
});

test("Admin Home previews each section and keeps the full catalog reachable (ADM-02)", async ({ page }) => {
  await page.goto("/#/admin");
  const nav = page.getByRole("navigation", { name: "Admin", exact: true });
  await expect(nav.getByRole("link")).toHaveCount(1);
  const apps = page.getByRole("main").locator(".ad-card").filter({ has: page.getByRole("heading", { name: "Apps", exact: true }) });
  await expect(apps.getByRole("link")).toHaveCount(3);
  await apps.getByRole("button", { name: /View all/ }).click();
  await expect(apps.getByRole("link", { name: "Drive", exact: true })).toBeVisible();
  await apps.getByRole("button", { name: "Show less" }).click();
  await expect(apps.getByRole("link")).toHaveCount(3);

  // Each registered destination must be reachable exactly once through the disclosures.
  const cards = page.locator(".ad-cards");
  for (const button of await cards.getByRole("button").all()) await button.click();
  const hrefs = (links: Locator) => links.evaluateAll((elements) => elements.map((link) => link.getAttribute("href")!));
  const catalog = await hrefs(cards.getByRole("link"));
  const destinations: string[] = [];
  for (const section of await nav.locator(".ad-nav-section").all()) {
    await section.locator(":scope > summary").click();
    for (const group of await section.locator(".ad-nav-group").all()) {
      await group.locator("summary").click();
      await expect(group.getByRole("link").first()).toBeVisible();
      destinations.push(...await hrefs(group.getByRole("link")));
    }
    destinations.push(...await hrefs(section.locator(":scope > a:visible")));
  }
  expect(new Set(destinations).size).toBe(destinations.length);
  expect(destinations.sort()).toEqual(catalog.sort());
});

const setting = (page: Page, name: string) => page.locator(".ad-setting").filter({ has: page.getByRole("heading", { name, exact: true }) });
const change = (key: string, value: unknown, expectedVersion: number) =>
  fetch(`${SERVER}/workspace-api/capabilities/admin.setting.change`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ key, value, expectedVersion }) });

test("an administrator finds every module's settings and changes the organization's, and a stale save is refused", async ({ page: drive }) => {
  await drive.goto("/");
  await drive.getByLabel("Apps").click();
  const [page] = await Promise.all([drive.waitForEvent("popup"), drive.locator(".apps-card").getByRole("link", { name: "Admin", exact: true }).click()]);
  await expect(page.getByRole("heading", { name: "Welcome to the Admin console" })).toBeVisible();
  // The files module declared its setting; Admin lists it under Drive without having been told.
  await openAdminPage(page, "Apps", "Files & documents", "Drive");
  const uploads = setting(page, "Largest upload");
  await expect(uploads.locator(".ad-value")).toHaveText("1024");
  await expect(uploads.locator(".ad-source")).toContainText("Default");
  await expect(uploads.locator(".ad-source")).toContainText("A limit: here it can only be made stricter");

  await uploads.getByRole("button", { name: "Change" }).click();
  await uploads.getByLabel("Largest upload").fill("10");
  await uploads.getByRole("button", { name: "Save" }).click();
  await expect(uploads.locator(".ad-value")).toHaveText("10");
  await expect(uploads.locator(".ad-source")).toContainText("Set for this organization");

  // Someone else saves after this page read the setting: this page's save is refused, and says so.
  await uploads.getByRole("button", { name: "Change" }).click();
  expect((await change("files.maxUploadMegabytes", 20, 1)).status).toBe(200);
  await uploads.getByLabel("Largest upload").fill("5");
  await uploads.getByRole("button", { name: "Save" }).click();
  await expect(uploads.getByRole("alert")).toContainText("Someone changed this setting after you opened it");
  await uploads.getByRole("button", { name: "Reload" }).click();
  await expect(setting(page, "Largest upload").locator(".ad-value")).toHaveText("20");
  // Back to what the deployment gives, for the cases that follow.
  await setting(page, "Largest upload").getByRole("button", { name: "Use the inherited value" }).click();
  await expect(setting(page, "Largest upload").locator(".ad-value")).toHaveText("1024");
});

test("the server's own settings are shown as its environment set them, and are not changed in Admin", async ({ page }) => {
  await page.goto("/#/admin/workspace");
  await expect(page.getByRole("heading", { name: "Server", exact: true })).toBeVisible();
  // The suite runs once on SQLite and, in CI, once more on PostgreSQL: the row shows whichever the server was given.
  const postgres = process.env.WORKSPACE_DATABASE === "postgres";
  const database = setting(page, "Database");
  await expect(database.locator(".ad-value")).toHaveText(postgres ? "postgres" : "sqlite");
  await expect(database.locator(".ad-source")).toContainText("WORKSPACE_DATABASE");
  await expect(database.getByRole("button", { name: "Change" })).toHaveCount(0);
  // A secret is said to be set or not, never shown.
  const address = setting(page, "PostgreSQL address").locator(".ad-value");
  await expect(address).toHaveText(postgres && process.env.WORKSPACE_DATABASE_URL ? "Set" : "Not set");
  if (process.env.WORKSPACE_DATABASE_URL) await expect(page.locator("body")).not.toContainText(process.env.WORKSPACE_DATABASE_URL);
  // Search finds a setting by its name or what it does, in every module.
  await page.getByLabel("Search pages and settings").fill("upload");
  await expect(page.getByRole("heading", { name: "Search results" })).toBeVisible();
  await expect(setting(page, "Largest upload")).toBeVisible();
});

test("the console is laid out as Google's, with what is not built yet greyed and the services listed with their status", async ({ page }) => {
  await page.goto("/#/admin");
  const nav = page.getByRole("navigation", { name: "Admin" });
  for (const section of ["Directory", "Devices", "Apps", "Connections", "Security", "Reporting", "Billing", "Account"]) {
    await expect(nav.getByRole("heading", { name: section, exact: true })).toBeVisible();
  }
  await expandAdmin(page, "Billing");
  // Billing subscriptions are not built: the place is kept, greyed, and says so.
  await expect(nav.getByRole("link", { name: "Subscriptions", exact: true })).toHaveClass(/planned/);
  await nav.getByRole("link", { name: "Subscriptions", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Subscriptions", exact: true })).toBeVisible();
  await expect(page.getByText("No work package brings it yet.")).toBeVisible();
  await expandAdmin(page, "Directory");
  // Users are the organization module's page, which took the place's id: a workspace of one's own has its one person.
  await expect(nav.getByRole("link", { name: "Users", exact: true })).not.toHaveClass(/planned/);
  await nav.getByRole("link", { name: "Users", exact: true }).click();
  await expect(page.getByRole("table", { name: "Users" }).getByRole("row", { name: /Local user/ })).toContainText("Owner");
  // Apps › Overview lists what this server has: what runs, and what is coming.
  await openAdminPage(page, "Apps", "Overview");
  const row = (name: string) => page.getByRole("row").filter({ has: page.getByRole("cell", { name, exact: true }) });
  for (const name of ["Drive", "Calendar", "Contacts", "AI models test fixture"]) {
    await expect(row(name).getByRole("cell", { name: "On", exact: true })).toBeVisible();
  }
  // A module's settings are a page under Apps, the server's under Account.
  await expandAdmin(page, "Account");
  await expect(nav.locator(".ad-nav-section").filter({ hasText: "Account" }).getByRole("link", { name: "Server", exact: true })).toBeVisible();
  // Chat appears once under Apps as "Chat" (never duplicated or labeled with Google's trademark).
  await expandAdmin(page, "Apps", "Mail, chat & calendar");
  const appsNav = nav.locator(".ad-nav-section").filter({ has: page.getByRole("heading", { name: "Apps", exact: true }) });
  await expect(appsNav.getByRole("link", { name: "Chat", exact: true })).toHaveCount(1);
  await expect(appsNav.getByRole("link", { name: "Google Chat", exact: true })).toHaveCount(0);
});

test("Developer tools shows the live capability schemas and why a service is unavailable (AGT-01, AGT-08)", async ({ page, request }) => {
  await page.goto("/#/admin");
  await openAdminPage(page, "Security", "Developer tools");
  const catalog = page.getByRole("table", { name: "Capabilities" });
  const search = page.getByRole("searchbox", { name: "Search capabilities" });
  await search.fill("drive.folder.create");
  const folder = catalog.getByRole("row").filter({ has: page.getByText("drive.folder.create", { exact: true }) });
  await folder.getByText("drive.folder.create", { exact: true }).click();
  await expect(folder.getByRole("heading", { name: "Input schema" })).toBeVisible();
  const listed: CatalogEntry[] = await (await request.get(`${SERVER}/workspace-api/capabilities`)).json();
  const definition = listed.find(({ id }) => id === "drive.folder.create")!;
  await expect(folder.getByLabel("Input schema")).toHaveText(JSON.stringify(definition.input, null, 2));
  await expect(folder.getByLabel("Output schema")).toHaveText(JSON.stringify(definition.output, null, 2));
  await expect(folder.getByRole("list", { name: "Channels" })).toContainText("MCP Available");

  const mcp = async (method: string, params: object = {}) => (await request.post(`${SERVER}/workspace-api/mcp?toolsets=all`, {
    headers: { Accept: "application/json, text/event-stream" }, data: { jsonrpc: "2.0", id: 1, method, params },
  })).json();
  type Tool = { name: string; inputSchema: object };
  async function tools() {
    const all: Tool[] = [];
    let cursor: string | undefined;
    do {
      const { result } = await mcp("tools/list", cursor ? { cursor } : {});
      all.push(...result.tools);
      cursor = result.nextCursor;
    } while (cursor);
    return all;
  }
  expect((await tools()).find(({ name }) => name === "drive_folder_create")?.inputSchema).toEqual({
    ...definition.input,
    properties: { ...definition.input.properties as Record<string, unknown>, idempotencyKey: expect.objectContaining({ type: "string" }) },
  });
  await search.fill("workspace.task.get");
  await catalog.getByText("workspace.task.get", { exact: true }).click();
  await expect(catalog.getByRole("list", { name: "Channels" })).toContainText("Not a step of flows");

  const hasMail = listed.some(({ id }) => id === "mail.mailbox.list");
  const service = hasMail ? { module: "mail", label: "Mail", id: "mail.mailbox.list" } : { module: "automation", label: "Flows", id: "automation.flow.list" };
  const tool = service.id.replaceAll(".", "_");
  const reason = `turned ${service.module} off`;
  const turn = (on: boolean) => request.post(`${SERVER}/workspace-api/capabilities/workspace.module.turn`, { data: { module: service.module, on } });
  try {
    await openAdminPage(page, "Apps", "Overview");
    const row = page.getByRole("row").filter({ has: page.getByRole("cell", { name: service.label, exact: true }) });
    await row.getByRole("switch").click();
    await expect(row).toContainText("Off for everyone");
    await openAdminPage(page, "Security", "Developer tools");
    await search.fill(service.id);
    const unavailable = catalog.getByRole("row").filter({ has: page.getByText(service.id, { exact: true }) });
    await expect(unavailable).toContainText("Turned off");
    await expect(unavailable).toContainText(reason);
    expect((await tools()).some(({ name }) => name === tool)).toBe(false);
    const stale = await mcp("tools/call", { name: tool, arguments: {} });
    expect(stale.result.isError).toBe(true);
    expect(stale.result.content[0].text).toContain(reason);
  } finally {
    expect((await turn(true)).ok()).toBe(true);
  }
});

test("an administrator pauses and resumes a webhook and sees a test delivery reach its destination", async ({ page, request }) => {
  const receiver = await startReceiver();
  let subscription: string | undefined;
  try {
    const title = "Developer tools webhook";
    const created = await tool(request, "workspace_subscription_create", {
      address: receiver.url("/admin-hook"), description: title, types: ["files.file.created"],
    }) as SubscriptionView;
    subscription = created.id;
    await page.goto("/#/admin/p/console.developers");
    await page.getByRole("navigation", { name: "Developer tools" }).getByRole("link", { name: "Subscriptions" }).click();
    await page.getByRole("table", { name: "Subscriptions" }).getByRole("link", { name: title }).click();
    await expect(page.getByRole("heading", { name: title })).toBeVisible();
    await expect(page.getByText("There are no delivery attempts for this subscription yet.")).toBeVisible();
    await page.getByRole("button", { name: "Pause subscription" }).click();
    await expect(page.getByText("Paused", { exact: true })).toBeVisible();
    const read = () => tool(request, "workspace_subscription_get", { id: subscription }) as Promise<SubscriptionView>;
    expect((await read()).state).toBe("paused");
    await page.getByRole("button", { name: "Resume subscription" }).click();
    await expect(page.getByText("Active", { exact: true })).toBeVisible();
    expect((await read()).state).toBe("active");
    const send = page.getByRole("button", { name: "Send test delivery" });
    const testing = page.waitForResponse((response) => response.url().endsWith("/workspace.subscription.test"));
    await send.click();
    const { id: task } = await (await testing).json() as TaskView;
    await expect(page.locator(".ad-main").getByRole("status")).toContainText("Test delivery succeeded.", { timeout: 20_000 });
    const attempt = page.getByRole("table", { name: "Delivery attempts" }).getByRole("row").filter({ hasText: "workspace.subscription.tested" });
    await expect(attempt).toContainText("Delivered");
    await expect(attempt).toContainText("204");
    expect(receiver.at("/admin-hook").map(({ event }) => event.type)).toEqual(["workspace.subscription.tested"]);
    const log = await tool(request, "workspace_delivery_list", { subscription }) as DeliveryView[];
    expect(log).toMatchObject([{ test: true, outcome: "delivered", status: 204 }]);

    await page.clock.install();
    const lookup = "**/workspace-api/capabilities/workspace.task.get";
    const follow = async () => {
      await page.route("**/workspace-api/capabilities/workspace.subscription.test", (route) => route.fulfill({
        json: { id: task, state: "queued" },
      }), { times: 1 });
      await send.click();
      await expect(send).toBeDisabled();
      await page.clock.runFor(1000);
    };
    // A temporary failure should leave this task pending and let its next status check succeed.
    let lookups = 0;
    const temporary = (route: Route) => ++lookups === 1
      ? route.fulfill({ status: 503, json: { code: "unavailable", message: "Temporarily unavailable" } })
      : route.continue();
    await page.route(lookup, temporary);
    await follow();
    await expect(page.locator(".ad-main").getByRole("alert")).toHaveText("Temporarily unavailable");
    await expect(send).toBeDisabled();
    await page.clock.runFor(1500);
    await expect(page.locator(".ad-main").getByRole("status")).toContainText("Test delivery succeeded.");
    await expect(send).toBeEnabled();
    expect(lookups).toBe(2);
    await page.unroute(lookup, temporary);

    // In contrast, a definitive refusal should release the action and stop asking for that task.
    for (const [status, code, message] of [
      [401, "unauthenticated", "Sign in to see this task"],
      [403, "forbidden", "You cannot see this task"],
      [404, "not_found", "There is no such task"],
    ] as const) {
      lookups = 0;
      const refuse = (route: Route) => {
        lookups++;
        return route.fulfill({ status, json: { code, message } });
      };
      await page.route(lookup, refuse);
      await follow();
      await expect(page.locator(".ad-main").getByRole("alert")).toHaveText(message);
      await expect(send).toBeEnabled();
      await page.clock.runFor(4500);
      expect(lookups).toBe(1);
      await page.unroute(lookup, refuse);
    }
  } finally {
    try { if (subscription) await tool(request, "workspace_subscription_delete", { id: subscription }); }
    finally { await receiver.stop(); }
  }
});
