import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer as createHttpServer, type Server as HttpServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { DatabaseSync } from "node:sqlite";
import { after, before, beforeEach, test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import pg from "pg";
import {
  createTimeService, epochMilliseconds, fixedClock, flowDslVersion,
  type DataConnectionView, type DataNodeAdminView, type DataNodeGrantView, type DataSyncStepSummary,
  type FlowDocument, type FlowRunView, type FlowView, type UsableDataNode,
} from "@open-workspace/automation-server/flows";
import type { FileSyncFreshness } from "@open-workspace/core/data-sync";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { PLATFORM_API, type ServerModule } from "@open-workspace/server-core/module";
import { TASKS, type Tasks } from "@open-workspace/server-core/tasks";
import { TIME } from "@open-workspace/server-core/time";
import { installed } from "./modules.ts";
import { accountsServer, turnOnWithDefaults, type Headers } from "./testing.ts";

/*
 * BP52 — Data Sync in Flows: Three-Layer Connections, Published Nodes & Safeguards (Issue #1195,
 * 2026-12-06 supplement section 4) over HTTP and MCP on BOTH SQLite and PostgreSQL:
 *
 * - Scenario 1: Three-layer Org & Dept connections (SQLite, PostgreSQL, HTTP), published nodes,
 *   spoof-proof server-side caller-bound parameters (caller.department), allowedTables/allowedColumns,
 *   delegated dept admin privileges (`departments.connections`, `departments.nodeGrants`),
 *   hierarchical onward granting (`parentGrantId`), and atomic cascading revocation.
 * - Scenario 2: Personal layer policy (BP51 nobody/selected/everyone), isolation across members,
 *   decision 0042 safety floor requiring explicit approval before personal outbound writes,
 *   org admin personal metadata visibility (NEVER secrets) + kill switch disable,
 *   and immediate cessation upon member suspension (never transferring credentials).
 * - Scenario 3 & Safeguards: BP30 sensitivity labels follow synced data onto Spreadsheets & Smart Tables
 *   (enforcing noExternalSharing & noDownload/noExport), <=20 sample rows in run history + 30-day retention pruning,
 *   maxConcurrentQueries concurrency cap & allowedRunWindow timezone guard, node immutable versioning & upgrade notices,
 *   disabled node actionable stop, ad-hoc SQL off by default, org service-account data-sync templates,
 *   schema drift detection/pause/notify/acknowledge-and-resume, freshness metadata + Sync now,
 *   and Copilot discovering & executing permitted caller-scoped data nodes via DATA_NODES_PORT.
 */

const KEY = "stub-key-for-tests";
const MODULES = "files,drive,office,exchange,admin,organization,authorization,localization,notifications,models,modelsfixture,automation,copilot,bp52clock";
const root = fileURLToPath(new URL("../../../", import.meta.url));

let modelStub: { port: number; url: string; stop(): void };
let mockApi: {
  server: HttpServer;
  url: string;
  posts: { headers: Record<string, string | string[] | undefined>; body: unknown }[];
  slowDelayMs: number;
  reset(): void;
  close(): Promise<void>;
};

before(async () => {
  const child = spawn(process.execPath, [join(root, "tests/support/model-stub.mjs")], { stdio: ["ignore", "pipe", "inherit"] });
  const [line] = await new Promise<string[]>((resolve) => createInterface({ input: child.stdout! }).once("line", (text) => resolve([text])));
  const { port } = JSON.parse(line) as { port: number };
  modelStub = { port, url: `http://127.0.0.1:${port}/v1`, stop: () => child.kill() };

  const posts: { headers: Record<string, string | string[] | undefined>; body: unknown }[] = [];
  const state = { slowDelayMs: 0 };
  const server = createHttpServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const raw = Buffer.concat(chunks).toString("utf8");
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (url.pathname === "/slow") {
      await new Promise((r) => setTimeout(r, state.slowDelayMs || 350));
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ rows: [{ id: 1, label: "slow-ok" }] }));
      return;
    }
    if (req.method === "POST" && url.pathname === "/orders") {
      const auth = req.headers.authorization;
      if (auth !== "Bearer super-secret-personal-token") {
        res.writeHead(401, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "unauthorized" }));
        return;
      }
      const body = raw ? JSON.parse(raw) : {};
      posts.push({ headers: req.headers, body });
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ rows: [{ accepted: true, orderId: "ORD-99", echoed: body }] }));
      return;
    }
    if (["/login", "/broken", "/missing", "/nested", "/empty"].includes(url.pathname)) {
      res.writeHead(200, { "Content-Type": url.pathname === "/login" ? "text/html" : "application/json" });
      if (url.pathname === "/login") res.end("<html>Sign in</html>");
      else if (url.pathname === "/broken") res.end("{");
      else if (url.pathname === "/missing") res.end("{}");
      else res.end(JSON.stringify({ data: { rows: [], pagination: { has_more: url.pathname === "/nested" } } }));
      return;
    }
    if (["/inventory", "/failure", "/partial"].includes(url.pathname)) {
      res.writeHead(200, { "Content-Type": "application/json" });
      const rows = Array.from({ length: 27 }, (_, index) => ({ units: index + 1 }));
      res.end(JSON.stringify(url.pathname === "/failure" ? { error: "upstream failure", rows } : { rows, hasMore: url.pathname === "/partial" }));
      return;
    }
    if (url.pathname === "/items") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ data: { rows: [{ sku: "A-1", qty: 10 }, { sku: "B-2", qty: 20 }] } }));
      return;
    }
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: true }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const addr = server.address();
  const apiPort = typeof addr === "object" && addr ? addr.port : 0;
  mockApi = {
    server,
    url: `http://127.0.0.1:${apiPort}`,
    posts,
    get slowDelayMs() { return state.slowDelayMs; },
    set slowDelayMs(v: number) { state.slowDelayMs = v; },
    reset() { posts.length = 0; state.slowDelayMs = 0; },
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
});

after(async () => {
  modelStub.stop();
  await mockApi.close();
});

beforeEach(async () => {
  mockApi.reset();
  await fetch(`http://127.0.0.1:${modelStub.port}/stub/reset`, { method: "POST" });
});

const scriptModel = (responses: object[]) =>
  fetch(`http://127.0.0.1:${modelStub.port}/stub/script`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ model: "gpt-4.1", responses }),
  });

function createSourceSqliteDb(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "ow-bp52-src-"));
  const path = join(dir, "warehouse.sqlite");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const db = new DatabaseSync(path);
  db.exec(`
    CREATE TABLE orders (
      id INTEGER PRIMARY KEY,
      region TEXT NOT NULL,
      customer TEXT NOT NULL,
      amount REAL NOT NULL,
      cost_basis REAL NOT NULL
    );
    INSERT INTO orders (id, region, customer, amount, cost_basis) VALUES
      (1, 'East', 'Acme East', 1200, 700),
      (2, 'East', 'Beacon East', 2400, 1500),
      (3, 'West', 'Pacific West', 3100, 2000),
      (4, 'West', 'Sierra West', 900, 500);
    CREATE TABLE big_sales (
      id INTEGER PRIMARY KEY,
      region TEXT NOT NULL,
      total REAL NOT NULL
    );
  `);
  const insert = db.prepare("INSERT INTO big_sales (id, region, total) VALUES (?, ?, ?)");
  for (let i = 1; i <= 55; i++) {
    insert.run(i, i % 2 === 0 ? "East" : "West", i * 100);
  }
  db.close();
  return {
    path,
    mutate(sql: string) {
      const handle = new DatabaseSync(path);
      try { handle.exec(sql); } finally { handle.close(); }
    },
  };
}

async function waitForRun(
  ok: <T = Record<string, unknown>>(id: string, input: object, who?: Headers) => Promise<T>,
  runId: string,
  who?: Headers,
  timeoutMs = 15_000,
): Promise<FlowRunView> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const view = await ok<FlowRunView>("automation.run.get", { id: runId }, who);
    if (["done", "failed", "cancelled", "waiting"].includes(view.state)) return view;
    await new Promise((r) => setTimeout(r, 60));
  }
  throw new Error(`Timed out waiting for flow run ${runId}`);
}

async function startWorld(t: TestContext, engine: "sqlite" | "postgres") {
  const pgServer = engine === "postgres" ? await startTestPostgres() : undefined;
  const pgUrl = pgServer ? await pgServer.database() : undefined;
  let currentMs = Date.parse("2026-12-07T10:00:00Z"); // Monday 10:00 UTC
  const clock = { now: () => fixedClock(new Date(currentMs).toISOString()).now() };
  const nowMs = () => epochMilliseconds(clock.now());
  let tasks!: Tasks;
  const clockModule: ServerModule = {
    manifest: { id: "bp52clock", version: "0.0.0", platform: PLATFORM_API, testing: true, provides: [TIME], requires: [TASKS] },
    start(_context, services) {
      tasks = services.get(TASKS);
      services.provide(TIME, createTimeService({ clock }));
      return {};
    },
  };
  const server = await accountsServer(
    t,
    {
      WORKSPACE_TESTING: "1",
      WORKSPACE_WORKER: "embedded",
      WORKSPACE_WORKER_INTERVAL: "50",
      WORKSPACE_MODULES: MODULES,
      ...(pgUrl ? { WORKSPACE_DATABASE: "postgres", WORKSPACE_DATABASE_URL: pgUrl } : {}),
    },
    [...installed, clockModule],
    { clock: nowMs, taskClock: nowMs },
  );
  if (pgServer) t.after(() => pgServer.stop());

  const { capability, database, mcp } = server;
  await database.accounts.addAdministrator("ada@example.com", nowMs());
  const ada = await server.person("ada", "owner");
  await database.accounts.claimAdministrator("ada@example.com", "ada");
  const salesAdmin = await server.person("salesadmin", "member");
  const eastUser = await server.person("eastuser", "member");
  const westUser = await server.person("westuser", "member");
  const engUser = await server.person("enguser", "member");
  const guest = await server.person("outsider", "guest");

  const ok = async <T = Record<string, unknown>>(id: string, input: object, who: Headers = ada): Promise<T> => {
    const result = await capability(id, input, who);
    assert.equal(result.status, 200, `${id}: ${JSON.stringify(result.body)}`);
    return result.body as T;
  };
  const fail = async (id: string, input: object, expectedStatus: number, who: Headers = ada) => {
    const result = await capability(id, input, who);
    assert.equal(result.status, expectedStatus, `${id} expected ${expectedStatus}, got ${result.status}: ${JSON.stringify(result.body)}`);
    return result.body as { code?: string; message?: string; detail?: Record<string, unknown> };
  };
  const tool = async <T = Record<string, unknown>>(name: string, args: object, headers: Headers = ada) => {
    const res = await mcp("tools/call", { name, arguments: args }, headers);
    const result = res.body.result as { isError?: boolean; structuredContent?: unknown; content: { text: string }[] };
    let value: unknown = result.structuredContent;
    if (value === undefined) { try { value = JSON.parse(result.content[0].text); } catch { value = result.content[0].text; } }
    return { value: value as T, isError: Boolean(result.isError), text: result.content[0].text };
  };
  const setOrgSetting = async (key: string, value: unknown) => {
    const list = await ok<{ key: string; own?: { version: number } }[]>("admin.setting.list", { scope: "organization" }, ada);
    const version = list.find((entry) => entry.key === key)?.own?.version ?? 0;
    await ok("admin.setting.change", { key, expectedVersion: version, value }, ada);
  };

  return {
    server, pgUrl, tasks, ada, salesAdmin, eastUser, westUser, engUser, guest,
    ok, fail, tool, setOrgSetting, nowMs,
    advanceDays(days: number) { currentMs += days * 24 * 60 * 60 * 1000; },
    setIso(iso: string) { currentMs = Date.parse(iso); },
  };
}

for (const engine of ["sqlite", "postgres"] as const) {
  test(`BP52 (${engine}): three-layer connections, published nodes, hierarchical grants, safeguards & Copilot`, async (t) => {
    const world = await startWorld(t, engine);
    const { ok, fail, tool, setOrgSetting, ada, salesAdmin, eastUser, westUser, engUser, guest } = world;
    const srcDb = createSourceSqliteDb(t);

    // -------------------------------------------------------------------------
    // Setup BP51 Department Tree: /Sales -> /Sales/East, /Sales/West; /Engineering
    // -------------------------------------------------------------------------
    const sales = await ok<{ id: string }>("organization.department.create", { name: "Sales", code: "SLS" }, ada);
    const east = await ok<{ id: string }>("organization.department.create", { name: "East", parentId: sales.id }, ada);
    const west = await ok<{ id: string }>("organization.department.create", { name: "West", parentId: sales.id }, ada);
    const eng = await ok<{ id: string }>("organization.department.create", { name: "Engineering", code: "ENG" }, ada);

    await ok("organization.member.departments.set", { userId: "salesadmin", primaryDepartmentId: sales.id }, ada);
    await ok("organization.member.departments.set", { userId: "eastuser", primaryDepartmentId: east.id }, ada);
    await ok("organization.member.departments.set", { userId: "westuser", primaryDepartmentId: west.id }, ada);
    await ok("organization.member.departments.set", { userId: "enguser", primaryDepartmentId: eng.id }, ada);

    // Delegate BP51 privileges `departments.connections` and `departments.nodeGrants` to salesAdmin over /Sales subtree
    await ok("organization.adminscope.assign", {
      principalKind: "user",
      principalId: "salesadmin",
      scopes: [{ departmentId: sales.id, includeDescendants: true }],
      privileges: ["departments.connections", "departments.nodeGrants"],
    }, ada);

    // =========================================================================
    // SCENARIO 1: Org & Dept Connections, Caller-Bound Node, Hierarchical Grants & Cascading Revocation
    // =========================================================================
    // Member-only dataconnection.create rejects organization/department layers (must use administrative dataconnection.admin.create)!
    await fail("automation.dataconnection.create", {
      layer: "organization",
      name: "Rejected Via Member Endpoint",
      kind: "sqlite",
      address: srcDb.path,
      config: { sqlitePath: srcDb.path },
    }, 403, ada);
    const orgConn = await ok<DataConnectionView>("automation.dataconnection.admin.create", {
      layer: "organization",
      name: "Sales Warehouse Replica",
      description: "Read-only sales warehouse replica",
      kind: "sqlite",
      address: srcDb.path,
      config: { sqlitePath: srcDb.path },
      accessMode: "read_only",
      maxConcurrentQueries: 2,
    }, ada);
    assert.equal(orgConn.layer, "organization");
    assert.equal(orgConn.maxConcurrentQueries, 2);

    const connTest = await ok<{ ok: boolean; message: string }>("automation.dataconnection.test", { id: orgConn.id }, ada);
    assert.equal(connTest.ok, true);

    // Publish org node with caller.department binding, allowedTables, allowedColumns (hiding cost_basis)
    const ordersNode = await ok<DataNodeAdminView>("automation.datanode.create", {
      connectionId: orgConn.id,
      name: "Monthly Orders",
      description: "Returns regional orders scoped strictly to the caller's department.",
      kind: "database_query",
      accessMode: "read",
      spec: { queryTemplate: "SELECT id, region, customer, amount, cost_basis FROM orders WHERE region = :dept ORDER BY id" },
      parameterSchema: [],
      callerBindings: { dept: "caller.department" },
      allowedTables: ["orders"],
      allowedColumns: ["id", "region", "customer", "amount"],
      rowLimit: 500,
      adminContact: "data-platform@company.example",
    }, ada);
    assert.equal(ordersNode.currentVersion, 1);

    // Grant Monthly Orders to /Sales and below (includeDescendants: true, canRegrant: true)
    const salesGrant = await ok<DataNodeGrantView>("automation.datanode.grant.create", {
      nodeId: ordersNode.id,
      subjectKind: "department",
      subjectId: sales.id,
      includeDescendants: true,
      canRegrant: true,
    }, ada);

    // East user sees node over HTTP & MCP WITHOUT SQL, credentials, or address!
    const eastList = await ok<{ nodes: UsableDataNode[] }>("automation.datanode.list", {}, eastUser);
    assert.equal(eastList.nodes.length, 1);
    assert.equal(eastList.nodes[0].id, ordersNode.id);
    assert.equal("spec" in eastList.nodes[0], false);
    assert.equal("address" in eastList.nodes[0], false);
    assert.equal(eastList.nodes[0].adhocConnectionId, undefined);
    assert.deepEqual(eastList.nodes[0].callerBoundFields, ["dept"]);

    const mcpList = await tool<{ nodes: UsableDataNode[] }>("automation_datanode_list", {}, eastUser);
    assert.equal(mcpList.isError, false);
    assert.equal(mcpList.value.nodes[0].name, "Monthly Orders");

    // East user sees ONLY East rows, West user sees ONLY West rows, and cost_basis column is stripped!
    const eastRead = await ok<DataSyncStepSummary>("automation.datanode.read", { nodeId: ordersNode.id }, eastUser);
    assert.equal(eastRead.rowCount, 2);
    assert.deepEqual(eastRead.columnNames, ["id", "region", "customer", "amount"]);
    assert.ok(eastRead.sampleRows.every((r) => r.region === "East" && !("cost_basis" in r)));

    const firstPage = await ok<DataSyncStepSummary>("automation.datanode.read", { nodeId: ordersNode.id, limit: 1 }, eastUser);
    assert.equal(firstPage.next, 1);
    assert.ok(firstPage.snapshot);
    const more = { nodeId: ordersNode.id, snapshot: firstPage.snapshot, offset: firstPage.next };
    const lastPage = await tool<DataSyncStepSummary>("automation_datanode_read", more, eastUser);
    assert.equal(lastPage.isError, false);
    assert.deepEqual([...firstPage.sampleRows, ...lastPage.value.sampleRows], eastRead.sampleRows);
    assert.equal(lastPage.value.next, undefined);
    await fail("automation.datanode.read", more, 409, westUser);
    const total = await ok<DataSyncStepSummary>("automation.datanode.read", {
      nodeId: ordersNode.id, aggregate: { operation: "sum", column: "amount" },
    }, eastUser);
    assert.equal(total.aggregate?.value, eastRead.sampleRows.reduce((n, row) => n + Number(row.amount), 0));
    assert.deepEqual(total.sampleRows, []);
    await fail("automation.datanode.read", { nodeId: ordersNode.id, aggregate: { operation: "sum", column: "cost_basis" } }, 400, eastUser);

    const westRead = await ok<DataSyncStepSummary>("automation.datanode.read", { nodeId: ordersNode.id }, westUser);
    assert.equal(westRead.rowCount, 2);
    assert.ok(westRead.sampleRows.every((r) => r.region === "West"));

    // Spoofing caller-bound parameter fails with 403 forbidden!
    await fail("automation.datanode.read", { nodeId: ordersNode.id, parameters: { dept: "West" } }, 403, eastUser);

    // Engineering user outside /Sales cannot see or read the node!
    const engList = await ok<{ nodes: UsableDataNode[] }>("automation.datanode.list", {}, engUser);
    assert.equal(engList.nodes.length, 0);
    await fail("automation.datanode.read", { nodeId: ordersNode.id }, 403, engUser);

    // Delegated dept admin (`departments.connections`): creates Layer 2 department connection & node strictly inside /Sales
    await fail("automation.dataconnection.create", {
      layer: "department",
      name: "Rejected Dept Via Member Endpoint",
      kind: "sqlite",
      address: srcDb.path,
      config: { sqlitePath: srcDb.path },
    }, 403, salesAdmin);
    const deptConn = await ok<DataConnectionView>("automation.dataconnection.admin.create", {
      layer: "department",
      departmentId: sales.id,
      name: "Sales Regional SQLite",
      kind: "sqlite",
      address: srcDb.path,
      config: { sqlitePath: srcDb.path },
    }, salesAdmin);
    assert.equal(deptConn.layer, "department");
    assert.equal(deptConn.departmentId, sales.id);
    // Out-of-scope Engineering department connection is refused!
    await fail("automation.dataconnection.admin.create", {
      layer: "department",
      departmentId: eng.id,
      name: "Unauthorized Eng DB",
      kind: "sqlite",
      address: srcDb.path,
      config: { sqlitePath: srcDb.path },
    }, 403, salesAdmin);

    // Hierarchical onward grant + cascading revocation (`departments.nodeGrants`):
    // Replace /Sales grant with includeDescendants: false, canRegrant: true so salesAdmin explicitly grants onward to /Sales/East
    await ok("automation.datanode.grant.revoke", { grantId: salesGrant.id }, ada);
    await fail("automation.datanode.read", more, 403, eastUser);
    await fail("automation.datanode.read", { nodeId: ordersNode.id }, 403, eastUser);
    const parentSalesGrant = await ok<DataNodeGrantView>("automation.datanode.grant.create", {
      nodeId: ordersNode.id,
      subjectKind: "department",
      subjectId: sales.id,
      includeDescendants: true,
      canRegrant: true,
    }, ada);
    // salesAdmin grants onward to /Sales/East (inside scope) -> succeeds with parentGrantId!
    const childEastGrant = await ok<DataNodeGrantView>("automation.datanode.grant.create", {
      nodeId: ordersNode.id,
      subjectKind: "department",
      subjectId: east.id,
      includeDescendants: false,
    }, salesAdmin);
    assert.equal(childEastGrant.parentGrantId, parentSalesGrant.id);
    // salesAdmin CANNOT grant onward to /Engineering (outside scope)!
    await fail("automation.datanode.grant.create", {
      nodeId: ordersNode.id,
      subjectKind: "department",
      subjectId: eng.id,
    }, 403, salesAdmin);
    // East user can read via delegated child grant!
    const eastReadViaChild = await ok<DataSyncStepSummary>("automation.datanode.read", { nodeId: ordersNode.id }, eastUser);
    assert.equal(eastReadViaChild.rowCount, 2);
    // Withdrawing upper /Sales grant ATOMICALLY cascades and revokes child /Sales/East grant!
    const cascaded = await ok<{ nodeId: string; revokedIds: string[] }>("automation.datanode.grant.revoke", { grantId: parentSalesGrant.id }, ada);
    assert.equal(cascaded.revokedIds.length, 2);
    assert.ok(cascaded.revokedIds.includes(parentSalesGrant.id));
    assert.ok(cascaded.revokedIds.includes(childEastGrant.id));
    await fail("automation.datanode.read", { nodeId: ordersNode.id }, 403, eastUser);

    // Re-grant /Sales and below for later Copilot & version tests
    await ok("automation.datanode.grant.create", {
      nodeId: ordersNode.id,
      subjectKind: "department",
      subjectId: sales.id,
      includeDescendants: true,
    }, ada);

    // Sales Admin views org node in admin.list for onward granting, with raw SQL/HTTP spec & allowedTables REDACTED (Finding 6)!
    const deptAdminNodes = await ok<{ nodes: DataNodeAdminView[] }>("automation.datanode.admin.list", {}, salesAdmin);
    const orgNodeAsDeptAdmin = deptAdminNodes.nodes.find((n) => n.id === ordersNode.id);
    assert.ok(orgNodeAsDeptAdmin, "dept admin with regrantable parent grant sees org node metadata");
    assert.equal(orgNodeAsDeptAdmin.spec, undefined, "org node raw SQL/HTTP spec must be redacted from non-org-admins");
    assert.deepEqual(orgNodeAsDeptAdmin.allowedTables, [], "org node allowedTables must be redacted from non-org-admins");

    // MCP administration gate (Finding 7): admin-only BP52 tools are NOT exposed over MCP when workspace.mcpAdministration is off!
    const mcpToolsRes = await world.server.mcp("tools/list", {}, ada);
    const mcpTools = (mcpToolsRes.body.result as { tools: { name: string }[] }).tools;
    const mcpToolNames = new Set(mcpTools.map((entry) => entry.name));
    assert.equal(mcpToolNames.has("automation_datanode_admin_list"), false);
    assert.equal(mcpToolNames.has("automation_datanode_create"), false);
    assert.equal(mcpToolNames.has("automation_dataconnection_admin_create"), false);
    assert.equal(mcpToolNames.has("automation_dataconnection_admin_update"), false);
    assert.equal(mcpToolNames.has("automation_dataconnection_admin_delete"), false);
    assert.equal(mcpToolNames.has("automation_dataconnection_personal_list"), false);
    assert.equal(mcpToolNames.has("automation_dataconnection_personal_disable"), false);
    assert.equal(mcpToolNames.has("automation_template_datasync_create"), false);

    // Member-only dataconnection.update/delete strictly reject org/dept connections!
    await fail("automation.dataconnection.update", { id: orgConn.id, name: "Blocked" }, 403, ada);
    await fail("automation.dataconnection.delete", { id: orgConn.id }, 403, ada);

    // Fail-closed caller.department / caller.departmentPath (Finding 5): member with NO primary department gets 412!
    const noDeptUser = await world.server.person("nodeptuser", "member");
    await ok("automation.datanode.grant.create", {
      nodeId: ordersNode.id,
      subjectKind: "user",
      subjectId: "nodeptuser",
    }, ada);
    await fail("automation.datanode.read", { nodeId: ordersNode.id }, 412, noDeptUser);

    // Polish Note 1: non-admin running a node with a broken SQL query receives sanitized error without leaking table/SQL!
    const brokenNode = await ok<DataNodeAdminView>("automation.datanode.create", {
      connectionId: orgConn.id,
      name: "Broken Query Node",
      description: "References missing table to test error sanitization",
      kind: "database_query",
      accessMode: "read",
      spec: { queryTemplate: "SELECT secret_col FROM nonexistent_internal_table_xyz" },
      parameterSchema: [],
      callerBindings: {},
      allowedTables: ["nonexistent_internal_table_xyz"],
      allowedColumns: [],
      rowLimit: 10,
    }, ada);
    await ok("automation.datanode.grant.create", { nodeId: brokenNode.id, subjectKind: "user", subjectId: "eastuser" }, ada);
    const sanitizedErr = await fail("automation.datanode.read", { nodeId: brokenNode.id }, 503, eastUser);
    assert.equal(sanitizedErr.message?.includes("nonexistent_internal_table_xyz"), false, "driver error must not leak table names to non-admins");
    await ok("automation.datanode.delete", { id: brokenNode.id }, ada);

    // Finding 4: dataconnection.admin.update MUST re-validate SSRF whenever config OR secret changes (even without address)!
    const pgUpdateTest = await ok<DataConnectionView>("automation.dataconnection.admin.create", {
      layer: "organization",
      name: "SSRF Update Guard Test",
      kind: "postgres",
      address: "127.0.0.1:5432/postgres",
      config: { host: "127.0.0.1", port: 5432, database: "postgres" },
    }, ada);
    await fail("automation.dataconnection.admin.update", {
      id: pgUpdateTest.id,
      config: { host: "169.254.169.254", port: 5432, database: "postgres" },
    }, 403, ada);
    await fail("automation.dataconnection.admin.update", {
      id: pgUpdateTest.id,
      secret: "postgres://user:pass@169.254.169.254:5432/postgres",
    }, 403, ada);
    await ok("automation.dataconnection.admin.delete", { id: pgUpdateTest.id }, ada);

    // =========================================================================
    // SCENARIO 2: Personal Connections, BP51 Policy, 0042 Outbound Approval Floor, Kill Switch & Offboarding
    // =========================================================================
    const defaultPolicy = await ok<{ allowed: boolean; policy: string; outboundWritePolicy: string }>("automation.dataconnection.personal.policy", {}, eastUser);
    assert.equal(defaultPolicy.allowed, true);
    assert.equal(defaultPolicy.policy, "everyone");
    assert.equal(defaultPolicy.outboundWritePolicy, "ask_first");

    // Finding 1: Personal connections NEVER allow local host SQLite files!
    await fail("automation.dataconnection.create", {
      layer: "personal", name: "Disallowed Personal SQLite", kind: "sqlite", address: srcDb.path, config: { sqlitePath: srcDb.path },
    }, 403, eastUser);

    // Test BP51 personal connection policies: nobody -> blocks; selected(east) -> allows east, blocks west; restore everyone
    await setOrgSetting("automation.personalConnections.policy", "nobody");
    await fail("automation.dataconnection.create", {
      layer: "personal", name: "Blocked", kind: "http", address: mockApi.url, config: { authKind: "none" },
    }, 403, eastUser);

    await setOrgSetting("automation.personalConnections.policy", "selected");
    await setOrgSetting("automation.personalConnections.departmentIds", [east.id]);
    await fail("automation.dataconnection.create", {
      layer: "personal", name: "West Blocked", kind: "http", address: mockApi.url, config: { authKind: "none" },
    }, 403, westUser);

    // East is allowed to create a personal HTTP connection!
    const eastPersonalHttp = await ok<DataConnectionView>("automation.dataconnection.create", {
      layer: "personal",
      name: "East Personal CRM API",
      kind: "http",
      address: mockApi.url,
      config: { authKind: "bearer" },
      secret: "super-secret-personal-token",
    }, eastUser);
    assert.equal(eastPersonalHttp.accessMode, "read_only");
    assert.equal(eastPersonalHttp.secretSet, true);
    assert.equal(JSON.stringify(eastPersonalHttp).includes("super-secret-personal-token"), false);

    // A grant to manage a connection must not confer the ability to redirect its stored credential.
    const warehouse = await ok<DataConnectionView>("automation.dataconnection.admin.create", {
      layer: "organization", name: "Reports", kind: "databricks", address: "https://127.0.0.1",
      config: { warehouse: "reports" }, secret: "fixture-warehouse-key",
    }, ada);
    const move = { id: warehouse.id, address: "https://127.0.0.1:8443" };
    await fail("automation.dataconnection.admin.update", move, 400, ada);
    const changed = await ok<DataConnectionView>("automation.dataconnection.admin.update", {
      ...move, secret: "fixture-replacement-key",
    }, ada);
    assert.equal(changed.address, move.address + "/");
    assert.equal(changed.secretSet, true);
    await ok("automation.dataconnection.admin.delete", { id: warehouse.id }, ada);

    const personalSql = await ok<DataConnectionView>("automation.dataconnection.create", {
      layer: "personal", name: "Sales", kind: "mysql", address: "127.0.0.1",
      config: { host: "127.0.0.1", database: "sales", user: "reader" }, secret: "fixture-reader-key",
    }, eastUser);
    await fail("automation.dataconnection.update", { id: personalSql.id, config: { port: 3307 } }, 400, eastUser);
    await ok("automation.dataconnection.update", { id: personalSql.id, config: { timeoutMs: 5000 } }, eastUser);
    await setOrgSetting("automation.personalConnections.policy", "nobody");
    await fail("automation.dataconnection.test", { id: eastPersonalHttp.id }, 403, eastUser);
    await fail("automation.datasync.adhoc", { connectionId: personalSql.id, query: "SELECT 1" }, 403, eastUser);
    await ok("automation.dataconnection.delete", { id: personalSql.id }, eastUser);

    // Restore everyone so westUser can also create a personal connection for offboarding check
    await setOrgSetting("automation.personalConnections.policy", "everyone");
    const westPersonalHttp = await ok<DataConnectionView>("automation.dataconnection.create", {
      layer: "personal",
      name: "West Personal API",
      kind: "http",
      address: mockApi.url,
      config: { authKind: "none" },
    }, westUser);

    // Personal connection isolation: westUser cannot see or use eastUser's personal connections!
    const westPersonalList = await ok<{ connections: DataConnectionView[] }>("automation.dataconnection.list", { layer: "personal" }, westUser);
    assert.equal(westPersonalList.connections.some((c) => c.id === eastPersonalHttp.id), false);
    await fail("automation.datanode.read", {
      connectionId: eastPersonalHttp.id,
      http: { method: "GET", path: "/items", rowsPath: "data.rows" },
    }, 403, westUser);

    // East reads from personal read-only HTTP API directly (allowed without approval!)
    const personalHttpRead = await ok<DataSyncStepSummary>("automation.datanode.read", {
      connectionId: eastPersonalHttp.id,
      http: { method: "GET", path: "/items", rowsPath: "data.rows" },
    }, eastUser);
    assert.equal(personalHttpRead.rowCount, 2);
    const inventory = { connectionId: eastPersonalHttp.id, http: { method: "GET", path: "/inventory" } };
    const inventoryPage = await ok<DataSyncStepSummary>("automation.datanode.read", inventory, eastUser);
    assert.equal(inventoryPage.next, 20);
    const rest = await ok<DataSyncStepSummary>("automation.datanode.read", {
      ...inventory, offset: inventoryPage.next, snapshot: inventoryPage.snapshot,
    }, eastUser);
    assert.equal(rest.sampleRows.length, 7);
    assert.deepEqual(rest.sampleRows.at(-1), { units: 27 });
    const aggregate = { operation: "sum", column: "units" };
    const sum = await ok<DataSyncStepSummary>("automation.datanode.read", { ...inventory, aggregate }, eastUser);
    assert.deepEqual(sum.aggregate, { ...aggregate, value: 378, count: 27 });
    await fail("automation.datanode.read", { ...inventory, aggregate, rowLimit: 10 }, 412, eastUser);
    await fail("automation.datanode.read", { ...inventory, aggregate, http: { method: "GET", path: "/partial" } }, 412, eastUser);
    await fail("automation.datanode.read", { ...inventory, http: { method: "GET", path: "/failure" } }, 503, eastUser);

    const countRows = (path: string) => ({
      ...inventory, http: { method: "GET", path, rowsPath: "data.rows" }, aggregate: { operation: "count" },
    });
    for (const path of ["/login", "/broken", "/missing"]) {
      await fail("automation.datanode.read", countRows(path), 503, eastUser);
    }
    await fail("automation.datanode.read", countRows("/nested"), 412, eastUser);
    assert.equal((await ok<DataSyncStepSummary>("automation.datanode.read", countRows("/empty"), eastUser)).aggregate?.value, 0);

    // Decision 0042 safety floor (Finding 3): outbound write via personal HTTP connection REQUIRES payload-bound explicit approval!
    const blockedWrite = await fail("automation.datanode.write", {
      connectionId: eastPersonalHttp.id,
      http: { method: "POST", path: "/orders", bodyTemplate: { item: "Widget", qty: 5 } },
    }, 403, eastUser);
    assert.equal(blockedWrite.detail?.resolution, "approve_yourself");
    const reqInfo = blockedWrite.detail?.request as { id: string; state: string };
    assert.equal(reqInfo.state, "waiting");
    assert.equal(mockApi.posts.length, 0, "outbound POST must NOT have fired before explicit approval");

    // Approve the confirmation request
    await ok("workspace.request.decide", { id: reqInfo.id, decision: "approve" }, eastUser);

    // Finding 3A: Tampering with bodyTemplate while reusing reqInfo.id MUST BE REJECTED!
    await fail("automation.datanode.write", {
      connectionId: eastPersonalHttp.id,
      http: { method: "POST", path: "/orders", bodyTemplate: { item: "Tampered", qty: 999 } },
      approvalRequestId: reqInfo.id,
    }, 403, eastUser);
    assert.equal(mockApi.posts.length, 0, "tampered payload must NOT fire using previous approval");

    // Finding 3B: Cross-user approval theft MUST BE REJECTED!
    await fail("automation.datanode.write", {
      connectionId: westPersonalHttp.id,
      http: { method: "POST", path: "/orders", bodyTemplate: { item: "Widget", qty: 5 } },
      approvalRequestId: reqInfo.id,
    }, 403, westUser);
    assert.equal(mockApi.posts.length, 0, "another user cannot steal eastUser's approvalRequestId");

    // Retry EXACT approved payload -> executes ONCE!
    const approvedWrite = await ok<DataSyncStepSummary>("automation.datanode.write", {
      connectionId: eastPersonalHttp.id,
      http: { method: "POST", path: "/orders", bodyTemplate: { item: "Widget", qty: 5 } },
      approvalRequestId: reqInfo.id,
    }, eastUser);
    assert.equal(approvedWrite.rowCount, 1);
    assert.equal(mockApi.posts.length, 1);

    // Finding 3C: Replaying the exact same write after approval was spent MUST BE REJECTED and require a fresh confirmation!
    const replayBlocked = await fail("automation.datanode.write", {
      connectionId: eastPersonalHttp.id,
      http: { method: "POST", path: "/orders", bodyTemplate: { item: "Widget", qty: 5 } },
    }, 403, eastUser);
    assert.equal(replayBlocked.detail?.resolution, "approve_yourself");
    assert.equal(mockApi.posts.length, 1, "spent approval must NEVER replay");

    // Org admin sees personal connection metadata (NEVER secrets!) via dedicated administrative capability and uses kill switch!
    const adminPersonal = await ok<{ connections: DataConnectionView[] }>("automation.dataconnection.personal.list", {}, ada);
    const observed = adminPersonal.connections.find((c) => c.id === eastPersonalHttp.id);
    assert.ok(observed);
    assert.equal(observed.ownerUserId, "eastuser");
    assert.ok(observed.runCount >= 2);
    assert.equal(JSON.stringify(adminPersonal).includes("super-secret-personal-token"), false);

    // Non-admin cannot access personal.list or personal.disable; non-admin delete rejects cross-user delete even for org admin!
    await fail("automation.dataconnection.personal.list", {}, 403, eastUser);
    await fail("automation.dataconnection.personal.disable", { id: eastPersonalHttp.id }, 403, eastUser);
    await fail("automation.dataconnection.delete", { id: eastPersonalHttp.id }, 403, ada);

    await ok("automation.dataconnection.personal.disable", {
      id: eastPersonalHttp.id,
      enabled: false,
      reason: "Kill switch activated by security admin",
    }, ada);
    await fail("automation.dataconnection.update", { id: eastPersonalHttp.id, enabled: true }, 403, eastUser);
    await fail("automation.datanode.read", {
      connectionId: eastPersonalHttp.id,
      http: { method: "GET", path: "/items", rowsPath: "data.rows" },
    }, 403, eastUser);

    // Member offboarding / suspension immediately disables their personal connection!
    await ok("organization.member.update", { userId: "westuser", state: "suspended" }, ada);
    await new Promise((r) => setTimeout(r, 150));
    const afterSuspend = await ok<{ connections: DataConnectionView[] }>("automation.dataconnection.personal.list", {}, ada);
    const westAfter = afterSuspend.connections.find((c) => c.id === westPersonalHttp.id);
    assert.equal(westAfter?.enabled, false, "suspended member's personal connection must be immediately disabled");
    // Re-activate westUser so other assertions can reference them if needed (connection stays disabled!)
    await ok("organization.member.update", { userId: "westuser", state: "active" }, ada);
    await fail("automation.datanode.read", {
      connectionId: westPersonalHttp.id,
      http: { method: "GET", path: "/items", rowsPath: "data.rows" },
    }, 403, westUser);

    // =========================================================================
    // SCENARIO 3 & ALL 7 SAFEGUARDS
    // =========================================================================

    // 1. Create BP30 sensitivity label with enforcement rules: noExternalSharing + noDownload
    const confLabel = await ok<{ id: string; name: string }>("drive.label.definition.create", {
      name: "Confidential Sales Data",
      description: "Blocks external sharing and downloads/exports",
      color: "red",
      fields: [],
      rules: { noExternalSharing: true, noDownload: true },
    }, ada);

    // Publish a labelled node returning 55 rows from big_sales
    const bigSalesNode = await ok<DataNodeAdminView>("automation.datanode.create", {
      connectionId: orgConn.id,
      name: "Big Sales Export",
      description: "Full 55-row confidential sales table",
      kind: "database_query",
      accessMode: "read",
      spec: { queryTemplate: "SELECT id, region, total FROM big_sales ORDER BY id" },
      parameterSchema: [],
      callerBindings: {},
      allowedTables: ["big_sales"],
      allowedColumns: ["id", "region", "total"],
      rowLimit: 1000,
      sensitivityLabelId: confLabel.id,
      adminContact: "sec-ops@company.example",
    }, ada);
    await ok("automation.datanode.grant.create", {
      nodeId: bigSalesNode.id,
      subjectKind: "department",
      subjectId: sales.id,
      includeDescendants: true,
    }, ada);

    // Create target Spreadsheet owned by eastUser and a sync Flow
    const targetSheet = await ok<{ id: string; name: string }>("office.document.create", {
      kind: "sheet",
      name: "Quarterly Sales Sync",
    }, eastUser);
    const syncDef: FlowDocument = {
      document: { dsl: flowDslVersion, namespace: "default", name: "sales-sync", version: "1.0.0", title: "Sales Sync Flow" },
      do: [{
        syncBigSales: {
          call: "automation.datasync.sync:1@default",
          with: {
            nodeId: bigSalesNode.id,
            targetFileId: targetSheet.id,
          },
          export: { as: "${ . }" },
        },
      }],
    };
    const syncFlow = await ok<FlowView>("automation.flow.create", { definition: syncDef, name: "Sales Sync Flow" }, eastUser);
    // Verify nodeVersion was auto-pinned to 1 on save!
    const pinnedTask = (syncFlow.definition.do[0] as Record<string, { with: Record<string, unknown> }>).syncBigSales;
    assert.equal(pinnedTask.with.nodeVersion, 1);

    await ok("automation.flow.turnon", { id: syncFlow.id, revision: syncFlow.draftRevision }, eastUser);
    const startedSync = await ok<{ run: string }>("automation.flow.run", { id: syncFlow.id, mode: "live" }, eastUser);
    const finishedSync = await waitForRun(ok, startedSync.run, eastUser);
    assert.equal(finishedSync.state, "done", `sync run failed: ${JSON.stringify(finishedSync.error)}`);

    // Safeguard 2: Run history stores rowCount=55 and AT MOST 20 sampleRows (NEVER bulk data!)
    const stepSummary = finishedSync.steps[0].outputValue as DataSyncStepSummary;
    assert.equal(stepSummary.rowCount, 55);
    assert.equal(stepSummary.sampleRows.length, 20, "run history MUST cap sampleRows at 20");
    assert.equal(stepSummary.appliedLabelId, confLabel.id);

    // Verify all 55 rows (+ header = 56 rows) were actually written to the target Spreadsheet!
    const sheetData = await ok<{ values: unknown[][] }>("office.sheet.read", { id: targetSheet.id, range: "A1:C56" }, eastUser);
    assert.equal(sheetData.values.length, 56);
    assert.deepEqual(sheetData.values[0], ["id", "region", "total"]);
    assert.equal(sheetData.values[55][0], 55);

    // Safeguard 1: BP30 sensitivity label followed the data onto the Spreadsheet!
    const fileLabels = await ok<{ labelId: string; labelName: string }[]>("drive.file.label.list", { id: targetSheet.id }, eastUser);
    assert.ok(fileLabels.some((l) => l.labelId === confLabel.id));
    // External sharing with guest is BLOCKED by label rule!
    await fail("drive.access.grant", { id: targetSheet.id, subject: { kind: "user", id: "outsider" }, role: "viewer" }, 403, eastUser);

    // Finding 9A: Granting a group that contains a guest on a noExternalSharing-labelled file is BLOCKED!
    const mixedGroup = await ok<{ id: string }>("organization.group.create", { name: "Mixed Partners Group" }, ada);
    await ok("organization.group.member.add", { id: mixedGroup.id, kind: "user", member: "outsider" }, ada);
    await fail("drive.access.grant", { id: targetSheet.id, subject: { kind: "group", id: mixedGroup.id }, role: "viewer" }, 403, eastUser);

    // Finding 9B: Existing guest access is cut off IMMEDIATELY once a noExternalSharing label is attached by sync!
    const preSharedSheet = await ok<{ id: string }>("office.document.create", { kind: "sheet", name: "Pre-Shared Sheet" }, eastUser);
    await ok("drive.access.grant", { id: preSharedSheet.id, subject: { kind: "user", id: "outsider" }, role: "viewer" }, eastUser);
    await ok("office.sheet.read", { id: preSharedSheet.id, range: "A1:A1" }, guest);
    await ok("automation.datasync.sync", { nodeId: bigSalesNode.id, nodeVersion: 1, targetFileId: preSharedSheet.id }, eastUser);
    await fail("office.sheet.read", { id: preSharedSheet.id, range: "A1:C5" }, 404, guest);
    const guestFiles = await ok<{ id: string }[]>("drive.file.list", {}, guest);
    assert.equal(guestFiles.some((f) => f.id === preSharedSheet.id), false, "noExternalSharing label must hide file from existing guest");
    // Download/export/print are BLOCKED by label rule (both explain & live export)!
    const explained = await ok<{ actions: Record<string, { allowed: boolean }> }>("drive.access.explain", { id: targetSheet.id }, eastUser);
    assert.equal(explained.actions.download.allowed, false);
    assert.equal(explained.actions.export.allowed, false);
    assert.equal(explained.actions.print.allowed, false);
    const exportTask = await ok<{ id: string; state: string }>("office.document.export", { id: targetSheet.id, format: "xlsx" }, eastUser);
    let settledExport!: { state: string; error?: { code: string; message: string } };
    const expDeadline = Date.now() + 10_000;
    while (Date.now() < expDeadline) {
      settledExport = await ok("workspace.task.get", { id: exportTask.id }, eastUser);
      if (["done", "failed", "cancelled"].includes(settledExport.state)) break;
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.equal(settledExport.state, "failed");
    assert.equal(settledExport.error?.code, "forbidden");

    // Safeguard 6: Freshness metadata on the synced Spreadsheet + Sync now!
    const freshness = await ok<{ synced: boolean; freshness?: FileSyncFreshness }>("automation.sync.freshness.get", { fileId: targetSheet.id }, eastUser);
    assert.equal(freshness.synced, true);
    assert.equal(freshness.freshness?.flowId, syncFlow.id);
    assert.equal(freshness.freshness?.flowName, "Sales Sync Flow");
    assert.equal(freshness.freshness?.rowCount, 55);
    assert.equal(freshness.freshness?.status, "ok");
    assert.equal(freshness.freshness?.canSyncNow, true);

    const syncNowRes = await ok<{ fileId: string; flowId: string; runId: string; state: string }>("automation.sync.now", { fileId: targetSheet.id }, eastUser);
    assert.equal(syncNowRes.fileId, targetSheet.id);
    assert.equal(syncNowRes.flowId, syncFlow.id);
    const syncNowRun = await waitForRun(ok, syncNowRes.runId, eastUser);
    assert.equal(syncNowRun.state, "done");
    assert.equal(syncNowRun.at, world.nowMs(), "run history and retention use the same clock");

    // Finding 8A: Person-owned flow CANNOT be triggered via sync.now by another file editor (westUser) or even org admin!
    await ok("drive.access.grant", { id: targetSheet.id, subject: { kind: "user", id: "westuser" }, role: "editor" }, eastUser);
    const westFreshness = await ok<{ synced: boolean; freshness?: FileSyncFreshness }>("automation.sync.freshness.get", { fileId: targetSheet.id }, westUser);
    assert.equal(westFreshness.freshness?.canSyncNow, false);
    await fail("automation.sync.now", { fileId: targetSheet.id }, 403, westUser);
    await fail("automation.sync.now", { fileId: targetSheet.id }, 403, ada);

    // Also verify Smart Table (base) target receives synced rows, BP30 label, and freshness metadata!
    const targetBase = await ok<{ id: string }>("office.document.create", { kind: "base", name: "Confidential Deals Table" }, eastUser);
    const baseSyncRes = await ok<DataSyncStepSummary>("automation.datasync.sync", {
      nodeId: bigSalesNode.id,
      nodeVersion: 1,
      targetFileId: targetBase.id,
    }, eastUser);
    assert.equal(baseSyncRes.rowCount, 55);
    assert.equal(baseSyncRes.sampleRows.length, 20);
    assert.equal(baseSyncRes.appliedLabelId, confLabel.id);
    const baseLabels = await ok<{ labelId: string }[]>("drive.file.label.list", { id: targetBase.id }, eastUser);
    assert.ok(baseLabels.some((l) => l.labelId === confLabel.id));
    await fail("drive.access.grant", { id: targetBase.id, subject: { kind: "user", id: "outsider" }, role: "viewer" }, 403, eastUser);

    // Immutable Node Versioning & Upgrade Notice + Disabled Node Immediate Stop:
    const v2Node = await ok<DataNodeAdminView>("automation.datanode.update", {
      id: bigSalesNode.id,
      spec: { queryTemplate: "SELECT id, region FROM big_sales ORDER BY id" },
      allowedColumns: ["id", "region"],
    }, ada);
    assert.equal(v2Node.currentVersion, 2);

    const flowWithNotice = await ok<FlowView>("automation.flow.get", { id: syncFlow.id }, eastUser);
    assert.equal(flowWithNotice.newerVersionAvailable, true);
    assert.equal(flowWithNotice.nodeUpgrades?.[0]?.pinnedVersion, 1);
    assert.equal(flowWithNotice.nodeUpgrades?.[0]?.latestVersion, 2);

    // Running pinned flow STILL runs v1 (3 columns: id, region, total) until owner explicitly upgrades!
    const pinnedRunRes = await ok<{ run: string }>("automation.flow.run", { id: syncFlow.id, mode: "live" }, eastUser);
    const pinnedRun = await waitForRun(ok, pinnedRunRes.run, eastUser);
    assert.equal(pinnedRun.state, "done");
    assert.deepEqual((pinnedRun.steps[0].outputValue as DataSyncStepSummary).columnNames, ["id", "region", "total"]);

    // Disabling node stops flow immediately naming the disabled node & adminContact!
    await ok("automation.datanode.update", {
      id: bigSalesNode.id,
      enabled: false,
      disabledReason: "Emergency schema freeze",
      adminContact: "sec-ops@company.example",
    }, ada);
    const disabledErr = await fail("automation.datanode.read", { nodeId: bigSalesNode.id, nodeVersion: 1 }, 403, eastUser);
    assert.match(disabledErr.message ?? "", /Big Sales Export/);
    assert.match(disabledErr.message ?? "", /sec-ops@company\.example/);
    await ok("automation.datanode.update", { id: bigSalesNode.id, enabled: true }, ada);

    // Ad-hoc SQL is OFF by default!
    await fail("automation.datasync.adhoc", {
      connectionId: orgConn.id,
      query: "SELECT id FROM orders WHERE region = :region",
      parameters: { region: "East" },
    }, 403, eastUser);
    // Enable allowAdhocSql on connection AND grant -> now works (read-only + parameterized + row-limited)!
    await ok("automation.dataconnection.admin.update", { id: orgConn.id, allowAdhocSql: true }, ada);
    await fail("automation.dataconnection.test", { id: orgConn.id }, 403, eastUser);
    await ok("automation.datanode.grant.create", {
      nodeId: ordersNode.id,
      subjectKind: "user",
      subjectId: "eastuser",
      allowAdhocSql: true,
    }, ada);
    const sharedProbe = await ok<{ ok: boolean }>("automation.dataconnection.test", { id: orgConn.id }, eastUser);
    assert.equal(sharedProbe.ok, true);
    assert.equal("sampleRows" in sharedProbe, false);
    const sqlNodes = await tool<{ nodes: UsableDataNode[] }>("automation_datanode_list", {}, eastUser);
    assert.equal(sqlNodes.value.nodes.find(node => node.id === ordersNode.id)?.adhocConnectionId, orgConn.id);
    const adhocRes = await ok<DataSyncStepSummary>("automation.datasync.adhoc", {
      connectionId: orgConn.id,
      query: "SELECT id, region FROM orders WHERE region = :region",
      parameters: { region: "East" },
    }, eastUser);
    assert.equal(adhocRes.rowCount, 2);
    // Write SQL in ad-hoc is STILL rejected!
    await fail("automation.datasync.adhoc", {
      connectionId: orgConn.id,
      query: "DELETE FROM orders WHERE id = 1",
    }, 403, eastUser);

    // Safeguard 3: Protect the source (`maxConcurrentQueries` + `allowedRunWindow`)
    const slowHttpConn = await ok<DataConnectionView>("automation.dataconnection.admin.create", {
      layer: "organization",
      name: "Throttled Warehouse API",
      kind: "http",
      address: mockApi.url,
      config: { authKind: "none" },
      maxConcurrentQueries: 2,
    }, ada);
    const slowNode = await ok<DataNodeAdminView>("automation.datanode.create", {
      connectionId: slowHttpConn.id,
      name: "Slow Report API",
      description: "Throttled API endpoint",
      kind: "http_operation",
      accessMode: "read",
      spec: { method: "GET", path: "/slow", rowsPath: "rows" },
      parameterSchema: [],
      callerBindings: {},
      rowLimit: 100,
    }, ada);
    mockApi.slowDelayMs = 400;
    const [r1, r2, r3] = await Promise.all([
      world.server.capability("automation.datanode.read", { nodeId: slowNode.id }, ada),
      world.server.capability("automation.datanode.read", { nodeId: slowNode.id }, ada),
      world.server.capability("automation.datanode.read", { nodeId: slowNode.id }, ada),
    ]);
    const statuses = [r1.status, r2.status, r3.status].sort((a, b) => a - b);
    assert.deepEqual(statuses, [200, 200, 429], `expected 2x200 + 1x429 for maxConcurrentQueries=2, got ${statuses}`);
    mockApi.slowDelayMs = 0;

    // Allowed run window (clock is 10:00 UTC -> night window 22:00-06:00 rejects; 08:00-18:00 allows!)
    await ok("automation.dataconnection.admin.update", {
      id: slowHttpConn.id,
      allowedRunWindow: { startHour: 22, endHour: 6, timezone: "UTC" },
    }, ada);
    const outsideWin = await fail("automation.datanode.read", { nodeId: slowNode.id }, 412, ada);
    assert.equal(outsideWin.detail?.reason, "outside_run_window");
    await ok("automation.dataconnection.admin.update", {
      id: slowHttpConn.id,
      allowedRunWindow: { startHour: 8, endHour: 18, timezone: "UTC" },
    }, ada);
    await ok("automation.datanode.read", { nodeId: slowNode.id }, ada);

    // Safeguard 5: Schema drift detection pauses flow, notifies owner, refuses corrupt write, resumes on acknowledge!
    srcDb.mutate("ALTER TABLE big_sales RENAME COLUMN total TO revenue_usd;");
    // Update v1 query? Wait: big_sales still has id, region, revenue_usd; publish v3 selecting * or create drift node!
    const driftNode = await ok<DataNodeAdminView>("automation.datanode.create", {
      connectionId: orgConn.id,
      name: "Dynamic Inventory",
      description: "Reads inventory table",
      kind: "database_query",
      accessMode: "read",
      spec: { queryTemplate: "SELECT * FROM inventory" },
      parameterSchema: [],
      callerBindings: {},
      allowedTables: ["inventory"],
      allowedColumns: [],
      rowLimit: 500,
    }, ada);
    srcDb.mutate("CREATE TABLE inventory (sku TEXT, qty INTEGER); INSERT INTO inventory VALUES ('X1', 10), ('X2', 20);");
    const driftSheet = await ok<{ id: string }>("office.document.create", { kind: "sheet", name: "Inventory Sync" }, ada);
    const driftFlow = await ok<FlowView>("automation.flow.create", {
      name: "Inventory Sync Flow",
      definition: {
        document: { dsl: flowDslVersion, namespace: "default", name: "inv-sync", version: "1.0.0", title: "Inventory Sync Flow" },
        do: [{
          syncInv: {
            call: "automation.datasync.sync:1@default",
            with: { nodeId: driftNode.id, targetFileId: driftSheet.id },
            export: { as: "${ . }" },
          },
        }],
      },
    }, ada);
    await ok("automation.flow.turnon", { id: driftFlow.id, revision: driftFlow.draftRevision }, ada);
    const initialInvRun = await ok<{ run: string }>("automation.flow.run", { id: driftFlow.id, mode: "live" }, ada);
    assert.equal((await waitForRun(ok, initialInvRun.run, ada)).state, "done");

    // Mutate source table schema (drop/rename qty -> stock_count)!
    srcDb.mutate("ALTER TABLE inventory RENAME COLUMN qty TO stock_count;");
    const driftRunStart = await ok<{ run: string }>("automation.flow.run", { id: driftFlow.id, mode: "live" }, ada);
    const driftRun = await waitForRun(ok, driftRunStart.run, ada);
    assert.equal(driftRun.state, "failed");
    assert.equal(driftRun.reason, "paused_schema_drift");

    const pausedFlow = await ok<FlowView>("automation.flow.get", { id: driftFlow.id }, ada);
    assert.equal(pausedFlow.enabled, false);
    assert.match(pausedFlow.paused?.reason ?? "", /paused_schema_drift/);

    const schemas = await ok<{ schemas: { stepKey: string; drift?: { missing: string[]; added: string[] } }[] }>("automation.datasync.schema.list", { flowId: driftFlow.id }, ada);
    assert.deepEqual(schemas.schemas[0]?.drift?.missing, ["qty"]);
    assert.deepEqual(schemas.schemas[0]?.drift?.added, ["stock_count"]);

    // Freshness reports paused_schema_drift
    const driftFreshness = await ok<{ synced: boolean; freshness?: FileSyncFreshness }>("automation.sync.freshness.get", { fileId: driftSheet.id }, ada);
    assert.equal(driftFreshness.freshness?.status, "paused_schema_drift");

    // Acknowledge schema drift & resume -> flow re-enables and next sync succeeds!
    const acked = await ok<{ resumed: boolean }>("automation.datasync.schema.acknowledge", {
      flowId: driftFlow.id,
      stepKey: schemas.schemas[0].stepKey,
      resume: true,
    }, ada);
    assert.equal(acked.resumed, true);
    const resumedFlow = await ok<FlowView>("automation.flow.get", { id: driftFlow.id }, ada);
    assert.equal(resumedFlow.enabled, true);
    const afterAckStart = await ok<{ run: string }>("automation.flow.run", { id: driftFlow.id, mode: "live" }, ada);
    assert.equal((await waitForRun(ok, afterAckStart.run, ada)).state, "done");

    // Safeguard 4: Organization Data Sync Template runs as org service account (survives member leaving!)
    const sa = await ok<{ account: { id: string; name: string } }>("identity.serviceaccount.create", {
      name: "Nightly Data Sync Bot",
      purpose: "Runs organization data sync flows independently of employee accounts",
      responsible: "ada",
    }, ada);
    const orgTemplateSheet = await ok<{ id: string }>("office.document.create", { kind: "sheet", name: "Org Template Target" }, ada);
    const orgSyncRes = await ok<{ flowId: string; serviceAccountId: string; enabled: boolean }>("automation.template.datasync.create", {
      templateId: "org-database-sync",
      name: "Nightly Org Orders Sync",
      nodeId: ordersNode.id,
      targetFileId: orgTemplateSheet.id,
      serviceAccountId: sa.account.id,
      cron: "0 2 * * *",
      timeZone: "UTC",
      turnOn: false,
    }, ada);
    assert.equal(orgSyncRes.serviceAccountId, sa.account.id);
    assert.ok(orgSyncRes.flowId);

    // Finding 8B: Service-account flow containing a non-sync side-effect step CANNOT be triggered via sync.now by a file editor!
    const mixedSaSheet = await ok<{ id: string }>("office.document.create", { kind: "sheet", name: "SA Mixed Target" }, ada);
    await ok("drive.access.grant", { id: mixedSaSheet.id, subject: { kind: "user", id: sa.account.id }, role: "editor" }, ada);
    await ok("drive.access.grant", { id: mixedSaSheet.id, subject: { kind: "user", id: "eastuser" }, role: "editor" }, ada);
    await ok("automation.datanode.grant.create", { nodeId: driftNode.id, subjectKind: "user", subjectId: sa.account.id }, ada);
    const mixedSaFlow = await ok<FlowView>("automation.flow.create", {
      name: "SA Mixed Side Effect Flow",
      definition: {
        document: { dsl: flowDslVersion, namespace: "default", name: "sa-mixed", version: "1.0.0", title: "SA Mixed Side Effect Flow" },
        do: [
          {
            syncStep: {
              call: "automation.datasync.sync:1@default",
              with: { nodeId: driftNode.id, targetFileId: mixedSaSheet.id },
              export: { as: "${ . }" },
            },
          },
          {
            sideEffect: {
              call: "office.document.create:1@default",
              with: { kind: "doc", name: "Escalated Doc" },
              export: { as: "${ . }" },
            },
          },
        ],
      },
    }, ada);
    await ok("automation.flow.turnon", { id: mixedSaFlow.id, revision: mixedSaFlow.draftRevision, serviceAccount: sa.account.id }, ada);
    const saInitRun = await ok<{ run: string }>("automation.flow.run", { id: mixedSaFlow.id, mode: "live" }, ada);
    assert.equal((await waitForRun(ok, saInitRun.run, ada)).state, "done");
    // eastUser has edit access on mixedSaSheet, but sync.now MUST refuse because flow has an extra sideEffect step!
    const mixedFresh = await ok<{ synced: boolean; freshness?: FileSyncFreshness }>("automation.sync.freshness.get", { fileId: mixedSaSheet.id }, eastUser);
    assert.equal(mixedFresh.freshness?.canSyncNow, false);
    await fail("automation.sync.now", { fileId: mixedSaSheet.id }, 403, eastUser);

    // Safeguard 7: Copilot uses published nodes too via DATA_NODES_PORT (caller-bound, never leaks SQL!)
    const modelConn = await ok<{ id: string }>("models.connection.create", {
      preset: "openai-compatible", name: "BP52 Stub", address: modelStub.url, key: KEY,
    }, ada);
    await ok("models.connection.test", { id: modelConn.id }, ada);
    await ok("models.default.set", { kind: "chat", model: { connection: modelConn.id, model: "gpt-4.1" } }, ada);
    await turnOnWithDefaults((id, input) => world.server.capability(id, input, ada), ["copilot.assistant"]);

    await scriptModel([
      { toolCalls: [{ name: "datanode__monthly_orders", arguments: {} }] },
      { text: "East department has 2 orders: Acme East (1200) and Beacon East (2400)." },
    ]);
    const copilotStart = await ok<{ id: string }>("copilot.run.start", {
      prompt: "Check our Monthly Orders node for my department.",
    }, eastUser);
    let copilotRun!: { state: string; answer?: string; steps?: { capability: string; outcome?: string }[] };
    const copilotDeadline = Date.now() + 15_000;
    while (Date.now() < copilotDeadline) {
      const readRes = await ok<{ run: typeof copilotRun }>("copilot.run.read", { id: copilotStart.id }, eastUser);
      copilotRun = readRes.run;
      if (["done", "failed", "cancelled"].includes(copilotRun.state)) break;
      await new Promise((r) => setTimeout(r, 60));
    }
    assert.equal(copilotRun.state, "done", `copilot run failed: ${JSON.stringify(copilotRun)}`);
    assert.match(copilotRun.answer ?? "", /Acme East/);
    assert.ok(copilotRun.steps?.some((s) => s.capability === "automation.datanode.read"), "Copilot must have invoked automation.datanode.read via DATA_NODES_PORT");

    // Polish Note 3: Copilot DATA_NODES_PORT also surfaces caller's own enabled personal connections (read-only by default)!
    const personalForCopilot = await ok<DataConnectionView>("automation.dataconnection.create", {
      layer: "personal",
      name: "My Personal Feed",
      kind: "http",
      address: mockApi.url,
      config: { authKind: "none" },
    }, eastUser);
    await scriptModel([
      { toolCalls: [{ name: "datanode__my_personal_feed", arguments: { path: "/items" } }] },
      { text: "Personal feed returned Alpha and Beta." },
    ]);
    const personalCopilotStart = await ok<{ id: string }>("copilot.run.start", {
      prompt: "Read /items from My Personal Feed.",
    }, eastUser);
    let personalCopilotRun!: { state: string; answer?: string; steps?: { capability: string; outcome?: string }[] };
    const personalDeadline = Date.now() + 15_000;
    while (Date.now() < personalDeadline) {
      const readRes = await ok<{ run: typeof personalCopilotRun }>("copilot.run.read", { id: personalCopilotStart.id }, eastUser);
      personalCopilotRun = readRes.run;
      if (["done", "failed", "cancelled"].includes(personalCopilotRun.state)) break;
      await new Promise((r) => setTimeout(r, 60));
    }
    assert.equal(personalCopilotRun.state, "done", `personal copilot run failed: ${JSON.stringify(personalCopilotRun)}`);
    assert.match(personalCopilotRun.answer ?? "", /Alpha/);
    assert.ok(personalCopilotRun.steps?.some((s) => s.capability === "automation.datanode.read"));

    // BP52 regression: Layer 3 personal connections MUST STILL surface to Copilot even when ZERO enabled org/dept nodes exist!
    const allAdminNodes = await ok<{ nodes: DataNodeAdminView[] }>("automation.datanode.admin.list", {}, ada);
    const previouslyEnabled = allAdminNodes.nodes.filter((n) => n.enabled);
    for (const node of previouslyEnabled) {
      await ok("automation.datanode.update", { id: node.id, enabled: false }, ada);
    }
    const zeroOrgList = await ok<{ nodes: UsableDataNode[] }>("automation.datanode.list", {}, eastUser);
    assert.equal(zeroOrgList.nodes.length, 0, "expected zero enabled org/dept nodes before personal-only Copilot test");
    await scriptModel([
      { toolCalls: [{ name: "datanode__my_personal_feed", arguments: { path: "/items" } }] },
      { text: "Zero org nodes, yet personal feed still returned Alpha and Beta." },
    ]);
    const personalOnlyStart = await ok<{ id: string }>("copilot.run.start", {
      prompt: "Read /items from My Personal Feed even with no org nodes.",
    }, eastUser);
    let personalOnlyRun!: { state: string; answer?: string; steps?: { capability: string; outcome?: string }[] };
    const personalOnlyDeadline = Date.now() + 15_000;
    while (Date.now() < personalOnlyDeadline) {
      const readRes = await ok<{ run: typeof personalOnlyRun }>("copilot.run.read", { id: personalOnlyStart.id }, eastUser);
      personalOnlyRun = readRes.run;
      if (["done", "failed", "cancelled"].includes(personalOnlyRun.state)) break;
      await new Promise((r) => setTimeout(r, 60));
    }
    assert.equal(personalOnlyRun.state, "done", `personal-only copilot run failed: ${JSON.stringify(personalOnlyRun)}`);
    assert.match(personalOnlyRun.answer ?? "", /Alpha/);
    assert.ok(personalOnlyRun.steps?.some((s) => s.capability === "automation.datanode.read"));

    // Round 1 Finding #6: Org policy `automation.personalConnections.policy = "nobody"` MUST hide personal connections
    // from Copilot AND refuse direct execution (403); `outboundWrite = "forbidden"` MUST omit & refuse `:write`!
    await world.setOrgSetting("automation.personalConnections.policy", "nobody");
    await fail("automation.datanode.read", {
      connectionId: personalForCopilot.id,
      http: { method: "GET", path: "/items" },
    }, 403, eastUser);
    await scriptModel([
      { toolCalls: [{ name: "datanode__my_personal_feed", arguments: { path: "/items" } }] },
      { text: "Personal feed was unavailable under org policy." },
    ]);
    const policyBlockedStart = await ok<{ id: string }>("copilot.run.start", {
      prompt: "Try reading My Personal Feed while personal connections are forbidden.",
    }, eastUser);
    let policyBlockedRun!: { state: string; answer?: string; steps?: { capability: string; outcome?: string }[] };
    const policyBlockedDeadline = Date.now() + 15_000;
    while (Date.now() < policyBlockedDeadline) {
      const readRes = await ok<{ run: typeof policyBlockedRun }>("copilot.run.read", { id: policyBlockedStart.id }, eastUser);
      policyBlockedRun = readRes.run;
      if (["done", "failed", "cancelled"].includes(policyBlockedRun.state)) break;
      await new Promise((r) => setTimeout(r, 60));
    }
    assert.ok(
      !policyBlockedRun.steps?.some((s) => s.capability === "automation.datanode.read" && s.outcome === "done"),
      `Copilot must NOT execute personal connection when automation.personalConnections.policy=nobody: ${JSON.stringify(policyBlockedRun)}`,
    );

    // Restore policy to "everyone", test `outboundWrite = "forbidden"` blocks personal outbound writes!
    await world.setOrgSetting("automation.personalConnections.policy", "everyone");
    await world.setOrgSetting("automation.personalConnections.outboundWrite", "forbidden");
    await fail("automation.datanode.write", {
      connectionId: personalForCopilot.id,
      http: { method: "POST", path: "/items", bodyTemplate: { x: 1 } },
    }, 403, eastUser);
    await world.setOrgSetting("automation.personalConnections.outboundWrite", "ask_first");

    for (const node of previouslyEnabled) {
      await ok("automation.datanode.update", { id: node.id, enabled: true }, ada);
    }
    await ok("automation.dataconnection.delete", { id: personalForCopilot.id }, eastUser);

    // Safeguard 2 (Part B): Run details retention pruning (30-day default citing Power Automate & Zapier)
    const beforePruneRun = await ok<FlowRunView>("automation.run.get", { id: syncNowRun.id }, eastUser);
    assert.ok(beforePruneRun.steps.some((step) => step.outputValue !== undefined), "expected run step details before retention expiry");
    world.advanceDays(35);
    const pruned = await ok<{ prunedSteps: number; retentionDays: number }>("automation.runs.prune", {}, ada);
    assert.equal(pruned.retentionDays, 30);
    // Either the periodic background worker sweep or explicit automation.runs.prune cleared expired step details.
    const afterPruneRun = await ok<FlowRunView>("automation.run.get", { id: syncNowRun.id }, eastUser);
    assert.ok(afterPruneRun.steps.every((step) => step.outputValue === undefined), "expected expired run step details older than 30 days to be pruned");

    // PostgreSQL live database connection test (on postgres engine run!)
    if (engine === "postgres" && world.pgUrl) {
      const pgClient = new pg.Client({ connectionString: world.pgUrl });
      await pgClient.connect();
      try {
        await pgClient.query(`
          CREATE TABLE IF NOT EXISTS bp52_pg_orders (id INT PRIMARY KEY, region TEXT NOT NULL, amount NUMERIC NOT NULL);
          TRUNCATE TABLE bp52_pg_orders;
          INSERT INTO bp52_pg_orders (id, region, amount) VALUES (10, 'East', 5500), (20, 'West', 9900);
        `);
      } finally {
        await pgClient.end();
      }
      const parsed = new URL(world.pgUrl);
      const pgConn = await ok<DataConnectionView>("automation.dataconnection.admin.create", {
        layer: "organization",
        name: "Live Postgres Analytics",
        kind: "postgres",
        address: `${parsed.hostname}:${parsed.port || 5432}/${parsed.pathname.replace(/^\//, "")}`,
        config: {
          host: parsed.hostname,
          port: Number(parsed.port) || 5432,
          database: parsed.pathname.replace(/^\//, ""),
          user: decodeURIComponent(parsed.username),
        },
        secret: world.pgUrl,
        accessMode: "read_only",
      }, ada);
      const pgTest = await ok<{ ok: boolean }>("automation.dataconnection.test", { id: pgConn.id }, ada);
      assert.equal(pgTest.ok, true);
      const pgNode = await ok<DataNodeAdminView>("automation.datanode.create", {
        connectionId: pgConn.id,
        name: "Postgres Regional Orders",
        description: "Queries live Postgres table with caller.department binding",
        kind: "database_query",
        accessMode: "read",
        spec: { queryTemplate: "SELECT id, region, amount FROM bp52_pg_orders WHERE region = :dept" },
        parameterSchema: [],
        callerBindings: { dept: "caller.department" },
        allowedTables: ["bp52_pg_orders"],
        allowedColumns: ["id", "region", "amount"],
        rowLimit: 100,
      }, ada);
      await ok("automation.datanode.grant.create", {
        nodeId: pgNode.id, subjectKind: "department", subjectId: sales.id, includeDescendants: true,
      }, ada);
      const pgEast = await ok<DataSyncStepSummary>("automation.datanode.read", { nodeId: pgNode.id }, eastUser);
      assert.equal(pgEast.rowCount, 1);
      assert.equal(pgEast.sampleRows[0].region, "East");
    }
  });
}
