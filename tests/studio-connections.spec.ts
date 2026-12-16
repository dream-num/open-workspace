import { expect, test, type APIRequestContext } from "@playwright/test";
import { resetPreferences, setLanguage } from "./support/localization";
import { startOutsideService } from "./support/outside-service";
import { SERVER, startEmpty } from "./support/workspace";

async function call<T = { id: string }>(request: APIRequestContext, id: string, data: object) {
  const response = await request.post(`${SERVER}/workspace-api/capabilities/${id}`, { data });
  expect(response.ok(), `${id} ${"kind" in data ? data.kind : ""} (${response.status()})`).toBe(true);
  return response.json() as Promise<T>;
}

test.beforeEach(startEmpty);
test.afterEach(resetPreferences);

for (const pack of ["google", "slack"]) {
  test(`BP52: add and test a personal connection without leaving the flow, then run it in ${pack}`, async ({ page, request }) => {
    page.setDefaultTimeout(8_000);
    const service = await startOutsideService();
    const chinese = pack === "slack";
    await setLanguage(request, chinese ? "zh-CN" : "en-US");
    const flow = await call(request, "automation.flow.create", { definition: {
      document: { dsl: "1.0.0", namespace: "default", version: "1.0.0", name: "read-orders", title: "Check orders" },
      do: [{ orders: { call: "automation.datanode.read:1@default", with: {} } }],
    } });
    let connection: string | undefined;
    try {
      const url = `/?pack=${pack}#/flows/f/${flow.id}`;
      await page.goto(url);
      await page.locator('[data-pointer="/do/0/orders"]').click();
      const panel = page.locator(".fl-panel-form");
      await panel.getByRole("button", { name: chinese ? "添加个人数据连接" : "Add personal data connection" }).click();
      const dialog = page.getByRole("dialog");
      const kind = dialog.getByRole("combobox", { name: chinese ? "类型" : "Type" });
      for (const type of ["mysql", "oracle", "clickhouse", "databricks", "snowflake"]) {
        await kind.selectOption(type);
        await expect(dialog.getByRole("button", { name: chinese ? "添加" : "Add", exact: true })).toBeDisabled();
      }
      await kind.selectOption("http");
      await dialog.getByLabel(chinese ? "名称" : "Name", { exact: true }).fill("Orders API");
      await dialog.getByLabel(chinese ? "基础 URL" : "Base URL").fill(service.address);
      await dialog.getByRole("combobox", { name: chinese ? "认证方案" : "Auth scheme" }).selectOption("bearer");
      await dialog.locator('input[type="password"]').fill("test-key");
      await dialog.getByRole("button", { name: chinese ? "添加" : "Add", exact: true }).click();
      const select = panel.getByRole("combobox", { name: chinese ? "个人连接" : "Personal connection", exact: true });
      await expect(select.locator("option:checked")).toContainText("Orders API");
      connection = await select.inputValue();
      service.answer(() => ({ status: 403 }));
      const probe = panel.getByRole("button", { name: chinese ? "测试连接" : "Test connection", exact: true });
      await probe.click();
      await expect(panel.getByRole("alert")).toContainText(chinese ? "连接失败" : "Couldn’t connect");
      service.answer(() => ({ status: 200, body: [{ order: "Confirmed" }] }));
      await probe.click();
      await expect(panel.getByRole("status")).toContainText(chinese ? "连接成功" : "Connected successfully");
      await panel.locator(".fl-ds-step-form input").first().fill("/orders");
      const saved = () => call<{ draftRevision: number; definition: { do: { orders: { with: object } }[] } }>(request, "automation.flow.get", { id: flow.id });
      await expect.poll(async () => (await saved()).definition.do[0].orders.with).toEqual({ connectionId: connection, http: { method: "GET", path: "/orders" } });
      await expect(page).toHaveURL(url);
      const revision = (await saved()).draftRevision;
      await call(request, "automation.flow.turnon", { id: flow.id, revision });
      const run = await call<{ run: string }>(request, "automation.flow.run", { id: flow.id, mode: "live", manualRevision: revision });
      await expect.poll(async () => (await call<{ state: string }>(request, "automation.run.get", { id: run.run })).state, { timeout: 30_000 }).toBe("done");
      expect(service.at("/orders")).toHaveLength(1);
      expect(service.at("/orders")[0].headers.authorization).toBe("Bearer test-key");
      await page.locator('a[href="#/flows/connections"]').first().click();
      await expect(page.getByRole("heading", { level: 1, name: chinese ? "连接" : "Connections" })).toBeVisible();
      await expect(page.locator(".fl-ds-personal-item").filter({ hasText: "Orders API" })).toBeVisible();
      for (const tab of ["shared", "catalog", "nodes", "mine"]) {
        const button = page.locator(`a[href="#/flows/connections/${tab}"]`);
        await button.click();
        await expect(button).toHaveAttribute("aria-current", "page");
      }
      const item = page.locator(".fl-ds-personal-item").filter({ hasText: "Orders API" });
      await item.getByRole("button", { name: chinese ? "编辑" : "Edit" }).click();
      await expect(dialog.locator('input[type="password"]')).toHaveValue("");
      await dialog.locator('input[type="password"]').fill("replacement");
      await dialog.getByRole("button", { name: chinese ? "保存" : "Save" }).click();
      await expect(dialog).toBeHidden();
      await item.getByRole("button", { name: chinese ? "测试" : "Test" }).click();
      await expect(item.getByRole("status")).toContainText(chinese ? "连接成功" : "Connected successfully");
      expect(service.calls.at(-1)?.headers.authorization).toBe("Bearer replacement");
      await item.getByRole("button", { name: chinese ? "删除" : "Delete" }).click();
      await expect(dialog).toContainText("Orders API");
      await dialog.getByRole("button", { name: chinese ? "取消" : "Cancel" }).click();
      await expect(item).toBeVisible();
      await page.setViewportSize({ width: 390, height: 844 });
      await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    } finally {
      await service.stop();
      await call(request, "automation.flow.delete", { id: flow.id });
      if (connection) await call(request, "automation.dataconnection.delete", { id: connection });
    }
  });
}

test("BP52: five database providers keep credentials sealed and publish only named data nodes", async ({ request, page }) => {
  for (const kind of ["mysql", "oracle", "clickhouse", "databricks", "snowflake"]) {
    const address = kind === "mysql" ? "127.0.0.1" : "https://127.0.0.1" + (kind === "oracle" ? "/ords/analytics/_/sql" : "");
    const config = kind === "mysql" ? { host: address, database: "sales", user: "reader" }
      : kind === "databricks" || kind === "snowflake" ? { warehouse: "sales" } : { user: "reader" };
    const target = { name: kind + " sales", address, config, kind, secret: "test-credential" };
    for (const layer of ["personal", "organization"]) {
      const prefix = layer === "personal" ? "automation.dataconnection." : "automation.dataconnection.admin.";
      const connection = await call(request, prefix + "create", { ...target, layer });
      try {
        expect(connection).toMatchObject({ layer, kind, secretSet: true });
        expect(JSON.stringify(connection)).not.toContain(target.secret);
        if (layer === "personal") continue;
        const node = await call(request, "automation.datanode.create", {
          connectionId: connection.id, kind: "database_query", name: "Orders " + kind, description: "Order numbers",
          spec: { queryTemplate: "SELECT id FROM orders" }, allowedTables: ["orders"], allowedColumns: ["id"],
        });
        await call(request, "automation.datanode.grant.create", { nodeId: node.id, subjectKind: "user", subjectId: "local-user" });
        const granted = await call<{ nodes: { id: string }[] }>(request, "automation.datanode.list", {});
        const visible = granted.nodes.find(entry => entry.id === node.id);
        expect(visible).toMatchObject({ name: "Orders " + kind });
        expect(JSON.stringify(visible)).not.toMatch(/SELECT|127\.0\.0\.1|test-credential/);
      } finally {
        await call(request, prefix + "delete", { id: connection.id });
      }
    }
  }
  await page.goto("/#/admin/p/automation.datasync");
  await expect(page.getByRole("heading", { name: "Data connections & published nodes", level: 1 })).toBeVisible();
  for (const name of ["Outside services and agents", "Connections for flows", "Data connections & nodes"]) {
    await expect(page.getByRole("link", { name, exact: true })).toBeVisible();
  }
});

test("AGF-013: create and test a signed service in the Flow editor and find it in Studio", async ({ page, request }) => {
  page.setDefaultTimeout(10_000);
  const service = await startOutsideService();
  const flow = await call(request, "automation.flow.create", { definition: {
    document: { dsl: "1.0.0", namespace: "default", version: "1.0.0", name: "call-orders", title: "Order service" },
    do: [{ orders: { call: "automation.connection.call:1@default", with: {} } }],
  } });
  let connection: string | undefined;
  try {
    const url = "/#/flows/f/" + flow.id;
    await page.goto(url);
    await page.locator('[data-pointer="/do/0/orders"]').click();
    const panel = page.locator(".fl-panel-form");
    await panel.getByRole("button", { name: "Add connection" }).click();
    const dialog = page.getByRole("dialog", { name: "Add connection" });
    await dialog.getByLabel("Name").fill("Fulfillment");
    await dialog.getByLabel("Address", { exact: true }).fill(service.address);
    await dialog.getByLabel("Proof").selectOption({ label: "Signed requests" });
    await dialog.getByLabel("Operations").fill("orders.list GET /orders");
    await dialog.getByLabel("Everyone in the organization").check();
    await dialog.getByRole("button", { name: "Add", exact: true }).click();
    const shown = page.getByRole("dialog", { name: "The signing secret of Fulfillment" });
    await shown.getByRole("button", { name: "Done" }).click();
    const selected = panel.getByRole("combobox", { name: /Connection/ }).first();
    await expect(selected.locator("option:checked")).toHaveText("Fulfillment");
    connection = await selected.inputValue();
    await panel.getByRole("button", { name: "Test connection" }).click();
    await expect(panel.getByRole("status")).toContainText("Connected successfully");
    await expect(page).toHaveURL(url);
    await page.goto("/#/flows/connections/shared");
    await expect(page.getByRole("heading", { name: "Fulfillment" })).toBeVisible();
  } finally {
    await service.stop();
    await call(request, "automation.flow.delete", { id: flow.id });
    if (connection) await call(request, "automation.admin.connection.remove", { id: connection });
  }
});

test("BP52: create a writable personal connection in a step and probe without sending a write", async ({ request, page }) => {
  page.setDefaultTimeout(10_000);
  const service = await startOutsideService();
  service.answer(() => ({ status: 200, body: [] }));
  const flow = await call(request, "automation.flow.create", { definition: {
    document: { dsl: "1.0.0", namespace: "default", version: "1.0.0", name: "send-orders", title: "Send an order" },
    do: [{ orders: { call: "automation.datanode.write:1@default", with: {} } }],
  } });
  let connection: string | undefined;
  try {
    await page.goto("/#/flows/f/" + flow.id);
    await page.locator('[data-pointer="/do/0/orders"]').click();
    const panel = page.locator(".fl-panel-form");
    await panel.getByRole("button", { name: "Add personal data connection" }).click();
    const dialog = page.getByRole("dialog");
    await expect(dialog).toContainText("Each outbound write requires explicit approval");
    const kind = dialog.getByRole("combobox", { name: "Type" });
    await expect(kind.locator("option")).toHaveCount(3);
    await expect(kind.locator('option[value="mysql"]')).toHaveCount(1);
    await dialog.getByLabel("Name", { exact: true }).fill("Write orders");
    await dialog.getByLabel("Base URL").fill(service.address);
    await dialog.getByRole("button", { name: "Add", exact: true }).click();
    const selected = panel.getByRole("combobox", { name: "Personal connection" });
    await expect(selected.locator("option:checked")).toContainText("Write orders");
    connection = await selected.inputValue();
    await panel.getByRole("button", { name: "Test connection" }).click();
    await expect(panel.getByRole("status")).toContainText("Connected successfully");
    expect(service.calls.map(call => call.method)).toEqual(["GET"]);
  } finally {
    await service.stop();
    await call(request, "automation.flow.delete", { id: flow.id });
    if (connection) await call(request, "automation.dataconnection.delete", { id: connection });
  }
});

test("BP52: ad-hoc SQL picks only databases, keeps the query and offers a database-only dialog", async ({ request, page }) => {
  const connection = await call(request, "automation.dataconnection.create", {
    layer: "personal", name: "Reports", kind: "clickhouse", address: "https://127.0.0.1", config: { user: "reader" },
  });
  const flow = await call(request, "automation.flow.create", { definition: {
    document: { dsl: "1.0.0", namespace: "default", version: "1.0.0", name: "read-stats", title: "Statistics" },
    do: [{ stats: { call: "automation.datasync.adhoc:1@default", with: { query: "SELECT 42" } } }],
  } });
  try {
    await page.goto("/#/flows/f/" + flow.id);
    await page.locator('[data-pointer="/do/0/stats"]').click();
    const panel = page.locator(".fl-panel-form");
    const picker = panel.getByRole("combobox", { name: "Database connection" });
    await picker.selectOption(connection.id);
    await expect(picker.locator("option:checked")).toContainText("Reports");
    await expect(panel.getByRole("button", { name: "Test connection" })).toBeVisible();
    const saved = () => call<{ definition: { do: { stats: { with: object } }[] } }>(request, "automation.flow.get", { id: flow.id });
    await expect.poll(async () => (await saved()).definition.do[0].stats.with).toEqual({ query: "SELECT 42", connectionId: connection.id });
    await panel.getByRole("button", { name: "Add personal data connection" }).click();
    const kind = page.getByRole("dialog").getByRole("combobox", { name: "Type" });
    await expect(kind).toHaveValue("postgres");
    await expect(kind.locator('option[value="http"], option[value="sqlite"]')).toHaveCount(0);
  } finally {
    await call(request, "automation.flow.delete", { id: flow.id });
    await call(request, "automation.dataconnection.delete", { id: connection.id });
  }
});
