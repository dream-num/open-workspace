import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, test, type APIRequestContext, type Page } from "@playwright/test";
import { SERVER, startEmpty } from "./support/workspace";

/*
 * BP52 — Data Sync in Flows browser acceptance (Issue #1195, 2026-12-06 supplement section 4):
 * - Admin › Connections › Data connections & nodes: create Org SQLite connection, test connectivity,
 *   publish a node with form parameter & BP30 sensitivity label, grant access, inspect versions.
 * - Member Settings › Connections: personal data connections card (policy notice + add personal connection).
 * - Flows Editor: published node step shows ONLY name, description, sensitivity label badge & form fields
 *   (NEVER SQL, credentials, or file path!), runs sync writing 25 rows to a Spreadsheet while run history
 *   displays counts + at most 20 sample rows.
 * - Synced Spreadsheet Editor: GM3 freshness bar ("Last synced ... by ... · 25 rows") + "Sync now" trigger.
 * - Responsive layout (1440×900 desktop & 390×844 mobile zero horizontal overflow) and zh-CN translations.
 */

async function capability<T = unknown>(request: APIRequestContext, id: string, input: object = {}): Promise<T> {
  const response = await request.post(`${SERVER}/workspace-api/capabilities/${id}`, { data: input });
  expect(response.ok(), `${id}: ${await response.text()}`).toBe(true);
  return response.json() as Promise<T>;
}

async function assertNoHorizontalOverflow(page: Page, context: string) {
  const metrics = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    clientWidth: document.documentElement.clientWidth,
  }));
  expect(metrics.scrollWidth, `Horizontal overflow on ${context}`).toBeLessThanOrEqual(metrics.clientWidth + 1);
}

async function setUiLocale(request: APIRequestContext, locale: "en-US" | "zh-CN") {
  const prefs = await request.post(`${SERVER}/workspace-api/capabilities/localization.preferences.get`, { data: {} })
    .then((r) => r.json() as Promise<{ preferences?: { uiLocale?: { version: number; value?: string } } }>)
    .catch(() => undefined);
  const version = prefs?.preferences?.uiLocale?.version;
  if (typeof version === "number") {
    await request.post(`${SERVER}/workspace-api/capabilities/localization.preferences.update`, {
      data: { changes: { uiLocale: { value: locale, expectedVersion: version } } },
    }).catch(() => undefined);
  }
}

test.describe("BP52 Data Sync in Flows", () => {
  test.beforeEach(async ({ request }) => {
    await startEmpty({ request });
    await setUiLocale(request, "en-US");
  });

  test("three-layer connections, published node form-only UX, <=20 sample run history, freshness bar, responsive & zh-CN", async ({ page, request }) => {
    const tmpDir = mkdtempSync(join(tmpdir(), "ow-bp52-e2e-"));
    const dbPath = join(tmpDir, "bp52-e2e.sqlite");
    const db = new DatabaseSync(dbPath);
    db.exec(`
      CREATE TABLE quarterly_metrics (id INTEGER PRIMARY KEY, region TEXT NOT NULL, metric TEXT NOT NULL, amount REAL NOT NULL);
    `);
    const ins = db.prepare("INSERT INTO quarterly_metrics (id, region, metric, amount) VALUES (?, ?, ?, ?)");
    for (let i = 1; i <= 25; i++) {
      ins.run(i, "East", `Deal-${i}`, i * 250);
    }
    db.close();

    const createdFlows: string[] = [];
    const createdConnections: string[] = [];
    const createdNodes: string[] = [];
    const createdLabels: string[] = [];
    const createdFiles: string[] = [];

    try {
      await page.setViewportSize({ width: 1440, height: 900 });

      // 1. Create a BP30 sensitivity label with enforcement rules via Admin Labels UI.
      await page.goto("/#/admin/p/drive.labels");
      await page.getByLabel("Label name", { exact: false }).fill("BP52 Confidential");
      await page.getByLabel("Block external sharing").check();
      await page.getByLabel("Block download, export and print").check();
      await page.getByRole("button", { name: "Create label" }).click();
      await expect(page.getByText("BP52 Confidential").first()).toBeVisible();
      const labels = await capability<{ id: string; name: string }[]>(request, "drive.label.definition.list", { includeArchived: false });
      const confLabel = labels.find((l) => l.name === "BP52 Confidential");
      expect(confLabel).toBeTruthy();
      createdLabels.push(confLabel!.id);

      // 2. Admin › Connections › Data connections & nodes: create Org SQLite connection and test it visually.
      await page.goto("/#/admin/p/automation.datasync");
      await expect(page.getByRole("heading", { name: "Data connections & published nodes" })).toBeVisible();
      await assertNoHorizontalOverflow(page, "Admin Data Sync desktop");

      await page.getByRole("button", { name: "Add data connection" }).click();
      const connDialog = page.getByRole("dialog", { name: "Add data connection" });
      await connDialog.getByLabel("Name", { exact: true }).fill("E2E Analytics SQLite");
      await connDialog.getByLabel("SQLite database path").fill(dbPath);
      await connDialog.getByRole("button", { name: "Add", exact: true }).click();
      await expect(page.getByText("E2E Analytics SQLite")).toBeVisible();

      // Test live connection from the table.
      await page.getByRole("button", { name: "Test" }).first().click();
      await expect(page.getByRole("status").filter({ hasText: /connected|reachable|ok|SQLite/i }).first()).toBeVisible();

      const conns = await capability<{ connections: { id: string; name: string }[] }>(request, "automation.dataconnection.list", {});
      const orgConn = conns.connections.find((c) => c.name === "E2E Analytics SQLite");
      expect(orgConn).toBeTruthy();
      createdConnections.push(orgConn!.id);

      // Publish a data node from the UI with a form field and BP30 sensitivity label!
      await page.getByRole("tab", { name: /Published nodes/ }).click();
      await page.getByRole("button", { name: "Publish node" }).click();
      const nodeDialog = page.getByRole("dialog", { name: "Publish node" });
      await nodeDialog.getByLabel("Name", { exact: true }).fill("Quarterly Regional Deals");
      await nodeDialog.getByLabel("Description").fill("Fetches quarterly regional deals for Flows and Copilot.");
      const secretSql = "SELECT id, region, metric, amount FROM quarterly_metrics WHERE region = :region ORDER BY id";
      await nodeDialog.getByLabel(/Parameterised SQL/).fill(secretSql);
      await nodeDialog.getByLabel(/Form fields/).fill("region:string:Sales region");
      await nodeDialog.getByLabel(/Allowed tables/).fill("quarterly_metrics");
      await nodeDialog.getByLabel(/Allowed columns/).fill("id, region, metric, amount");
      await nodeDialog.getByLabel(/BP30 sensitivity label/).selectOption(confLabel!.id);
      await nodeDialog.getByRole("button", { name: "Publish node" }).click();
      await expect(page.getByText("Quarterly Regional Deals", { exact: true })).toBeVisible();

      const adminNodes = await capability<{ nodes: { id: string; name: string }[] }>(request, "automation.datanode.admin.list", {});
      const publishedNode = adminNodes.nodes.find((n) => n.name === "Quarterly Regional Deals");
      expect(publishedNode).toBeTruthy();
      createdNodes.push(publishedNode!.id);

      // Grant the node to local-user so it appears in the Flow author picker.
      await capability(request, "automation.datanode.grant.create", {
        nodeId: publishedNode!.id,
        subjectKind: "user",
        subjectId: "local-user",
      });

      await page.goto("/#/flows/connections/shared");
      const shared = page.locator(".cn-resources").filter({ hasText: "Quarterly Regional Deals" });
      await expect(shared).toBeVisible();
      await expect(shared).not.toContainText(secretSql);
      await expect(shared).not.toContainText(dbPath);

      // 3. Member Settings › Connections: verify Personal data connections section (no SQLite option!) & add a personal HTTP connection.
      await page.goto("/#/connections");
      await expect(page.getByRole("heading", { name: "Personal data connections" })).toBeVisible();
      await assertNoHorizontalOverflow(page, "Connections desktop");
      await page.getByRole("button", { name: "Add personal data connection" }).click();
      const personalDialog = page.getByRole("dialog", { name: "Add personal data connection" });
      await expect(personalDialog.getByLabel("Type").locator("option[value='sqlite']")).toHaveCount(0);
      await personalDialog.getByLabel("Name", { exact: true }).fill("My Personal API");
      await personalDialog.getByLabel("Type").selectOption("http");
      await personalDialog.getByLabel("Base URL").fill(SERVER);
      await personalDialog.getByRole("button", { name: "Add", exact: true }).click();
      await expect(page.getByText("My Personal API")).toBeVisible();
      const allConnsAfter = await capability<{ connections: { id: string; name: string }[] }>(request, "automation.dataconnection.list", { layer: "personal" });
      const personalConn = allConnsAfter.connections.find((c) => c.name === "My Personal API");
      expect(personalConn).toBeTruthy();
      createdConnections.push(personalConn!.id);

      // 4. Create target Spreadsheet and a Flow using the published node; open Flow editor and verify SQL is NEVER shown!
      const sheet = await capability<{ id: string }>(request, "office.document.create", { kind: "sheet", name: "Synced Deals Sheet" });
      createdFiles.push(sheet.id);
      const flow = await capability<{ id: string; draftRevision: number }>(request, "automation.flow.create", {
        name: "Quarterly Deals Sync",
        definition: {
          document: { dsl: "1.0.0", namespace: "default", name: "deals-sync", version: "1.0.0", title: "Quarterly Deals Sync" },
          do: [{
            syncDeals: {
              call: "automation.datasync.sync:1@default",
              with: {
                nodeId: publishedNode!.id,
                parameters: { region: "East" },
                targetFileId: sheet.id,
              },
              export: { as: "${ . }" },
            },
          }],
        },
      });
      createdFlows.push(flow.id);

      await page.goto(`/#/flows/f/${flow.id}`);
      await page.locator(".fl-card").filter({ hasText: /Sync/i }).first().click();
      const sidePanel = page.getByRole("complementary", { name: "Step" });
      await expect(sidePanel.locator(".fl-ds-node-card")).toContainText("Quarterly Regional Deals");
      await expect(sidePanel.getByText("Label: BP52 Confidential")).toBeVisible();
      await expect(sidePanel.getByLabel("Sales region", { exact: false })).toBeVisible();
      // CRITICAL BP52 INVARIANT: Flow author NEVER sees SQL, table path, or credentials!
      await sidePanel.getByRole("button", { name: "Run a test read" }).click();
      await expect(sidePanel.getByRole("status")).toContainText("Read succeeded");
      const sideText = await sidePanel.innerText();
      expect(sideText).not.toContain("SELECT id, region");
      expect(sideText).not.toContain(dbPath);

      // 5. Turn on & run the Flow, then inspect Run History (counts + <=20 sample rows table!).
      await capability(request, "automation.flow.turnon", { id: flow.id, revision: flow.draftRevision });
      const started = await capability<{ run: string }>(request, "automation.flow.run", { id: flow.id, mode: "live" });
      // Wait for run completion
      let runState = "queued";
      for (let i = 0; i < 60; i++) {
        const view = await capability<{ state: string }>(request, "automation.run.get", { id: started.run });
        runState = view.state;
        if (["done", "failed", "cancelled"].includes(runState)) break;
        await page.waitForTimeout(100);
      }
      expect(runState).toBe("done");

      await page.goto(`/#/flows/r/${started.run}`);
      await page.locator(".fl-card").filter({ hasText: /Sync/i }).first().click();
      await expect(page.getByText("25 rows synced · showing 20 sample rows (max 20 kept in history)")).toBeVisible();
      await expect(page.getByText("Label applied: BP52 Confidential")).toBeVisible();
      const sampleRowsCount = await page.locator(".fl-ds-sample-table tbody tr").count();
      expect(sampleRowsCount).toBe(20);

      // 6. Open the synced Spreadsheet and verify GM3 Freshness Bar + "Sync now" button!
      await page.goto(`/#/file/${sheet.id}`);
      const freshnessBar = page.getByRole("region", { name: "Data sync freshness" });
      await expect(freshnessBar).toBeVisible();
      await expect(freshnessBar).toContainText("Quarterly Deals Sync");
      await expect(freshnessBar).toContainText("25 rows");
      await freshnessBar.getByRole("button", { name: "Sync now" }).click();
      await expect(page.getByRole("note").filter({ hasText: "Data sync triggered." })).toBeVisible();

      // 7. Mobile 390×844 zero horizontal overflow across key BP52 surfaces!
      await page.setViewportSize({ width: 390, height: 844 });
      await page.goto(`/#/file/${sheet.id}`);
      await expect(page.getByRole("region", { name: "Data sync freshness" })).toBeVisible();
      await assertNoHorizontalOverflow(page, "Synced sheet freshness bar mobile");

      await page.goto("/#/admin/p/automation.datasync");
      await expect(page.getByRole("heading", { name: "Data connections & published nodes" })).toBeVisible();
      await assertNoHorizontalOverflow(page, "Admin Data Sync mobile");

      await page.goto("/#/connections");
      await expect(page.getByRole("heading", { name: "Personal data connections" })).toBeVisible();
      await assertNoHorizontalOverflow(page, "Connections mobile");

      // 8. zh-CN locale check: switch language via user preferences and verify translated headings & freshness bar with ZERO raw message keys!
      await page.setViewportSize({ width: 1440, height: 900 });
      await setUiLocale(request, "zh-CN");
      await page.goto("/#/admin/p/automation.datasync");
      await page.reload();
      await expect(page.locator("html")).toHaveAttribute("lang", "zh-CN");
      await expect(page.getByRole("heading", { name: "数据连接与发布节点" })).toBeVisible();
      expect(await page.locator("body").innerText()).not.toMatch(/flows\.datasync\./);

      await page.goto(`/#/file/${sheet.id}`);
      const zhFreshness = page.getByRole("region", { name: "数据同步状态" });
      await expect(zhFreshness).toBeVisible();
      await expect(zhFreshness.getByRole("button", { name: "立即同步" })).toBeVisible();
      expect(await zhFreshness.innerText()).not.toMatch(/workspace\.sync\./);
    } finally {
      await setUiLocale(request, "en-US");
      for (const id of createdFlows) await request.post(`${SERVER}/workspace-api/capabilities/automation.flow.delete`, { data: { id } }).catch(() => undefined);
      for (const id of createdNodes) await request.post(`${SERVER}/workspace-api/capabilities/automation.datanode.delete`, { data: { id } }).catch(() => undefined);
      for (const id of createdConnections) await request.post(`${SERVER}/workspace-api/capabilities/automation.dataconnection.admin.delete`, { data: { id } }).catch(() => undefined);
      for (const id of createdFiles) await request.post(`${SERVER}/workspace-api/capabilities/drive.file.trash`, { data: { id } }).catch(() => undefined);
      for (const id of createdLabels) {
        const list = await request.post(`${SERVER}/workspace-api/capabilities/drive.label.definition.list`, { data: { includeArchived: true } }).then((r) => r.json()).catch(() => []);
        const found = Array.isArray(list) ? list.find((l: { id: string; version: number }) => l.id === id) : undefined;
        if (found) await request.post(`${SERVER}/workspace-api/capabilities/drive.label.definition.archive`, { data: { id, expectedVersion: found.version } }).catch(() => undefined);
      }
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
