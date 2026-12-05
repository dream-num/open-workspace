import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { readConfig } from "@open-workspace/server-core/config";
import { initializeLanHttps } from "@open-workspace/server-core/tls/lan";
import { createMonitoring } from "./monitoring.ts";
import { CONTENT_TYPE } from "./metrics.ts";
import { accountsServer } from "./testing.ts";

/*
 * BP48 Administrator documentation and monitoring (MON-001 to MON-003, MON-AT-01):
 * - Single-machine liveness (`/healthz`, `/workspace-api/health/live`) and readiness (`/readyz`, `/workspace-api/health/ready`)
 *   including database, storage, bus, worker, and optional service reachability without leaking secrets or tenant data.
 * - Prometheus `/metrics` endpoint guarded by `WORKSPACE_METRICS_TOKEN`, emitting valid 0.0.4 exposition text with HTTP,
 *   WebSocket/collaboration, database, task queue, outbox lag, storage/disk usage, TLS expiry, and process/event-loop metrics.
 * - `admin.monitoring.health.get` capability for deployment administrators (403 for org admins without deployment scope and members).
 * - Cross-check confirming every metric queried in `deploy/monitoring/alerts.yml` and `deploy/monitoring/grafana-dashboard.json`
 *   matches real metrics emitted by the server.
 */

const REPO_ROOT = resolve(fileURLToPath(new URL("../../..", import.meta.url)));
const MODULES = "organization,authorization,admin,files,drive,office,exchange";

const PROMQL_KEYWORDS = new Set([
  "and", "or", "unless", "by", "without", "on", "ignoring", "group_left", "group_right", "bool", "offset",
  "sum", "min", "max", "avg", "group", "stddev", "stdvar", "count", "count_values", "bottomk", "topk", "quantile", "limitk", "limit_ratio",
  "rate", "irate", "increase", "delta", "idelta", "deriv", "predict_linear", "resets", "changes",
  "histogram_quantile", "histogram_count", "histogram_sum", "histogram_fraction",
  "clamp", "clamp_min", "clamp_max", "abs", "ceil", "floor", "round", "sqrt", "exp", "ln", "log2", "log10",
  "absent", "absent_over_time", "present_over_time", "avg_over_time", "min_over_time", "max_over_time", "sum_over_time", "count_over_time",
  "scalar", "vector", "time", "timestamp", "label_replace", "label_join", "sort", "sort_desc", "inf", "nan",
]);

/** Extracts every PromQL metric name referenced in an expression. */
function extractPromqlMetrics(expression: string): string[] {
  // Strip quoted strings, duration brackets (`[5m]`), label matchers (`{...}`), and `by (...)` / `without (...)` clauses.
  const stripped = expression
    .replace(/"(?:\\.|[^"\\])*"/g, " ")
    .replace(/'(?:\\.|[^'\\])*'/g, " ")
    .replace(/\{[^}]*\}/g, " ")
    .replace(/\[[^\]]*\]/g, " ")
    .replace(/\b(?:by|without|on|ignoring|group_left|group_right)\s*\([^)]*\)/gi, " ");
  const found = new Set<string>();
  for (const match of stripped.matchAll(/\b([a-zA-Z_:][a-zA-Z0-9_:]*)\b/g)) {
    const token = match[1];
    if (PROMQL_KEYWORDS.has(token.toLowerCase())) continue;
    // Skip function names followed immediately by `(` in the stripped text.
    const after = stripped.slice((match.index ?? 0) + token.length).trimStart();
    if (after.startsWith("(")) continue;
    // Skip numeric scientific notation fragments like `1e-9` -> `e`.
    const before = (match.index ?? 0) > 0 ? stripped[(match.index ?? 0) - 1] : "";
    if (/^[eE]$/.test(token) && /\d/.test(before)) continue;
    found.add(token);
  }
  return [...found];
}

/** Parses every `expr:` value (single-line or YAML block scalar `|`) from alerts.yml. */
function extractAlertExpressions(yamlText: string): { alerts: string[]; expressions: string[] } {
  const lines = yamlText.split(/\r?\n/);
  const alerts: string[] = [];
  const expressions: string[] = [];
  for (let i = 0; i < lines.length; i += 1) {
    const alertMatch = /^\s*-\s*alert:\s*(\S+)\s*$/.exec(lines[i]);
    if (alertMatch) alerts.push(alertMatch[1]);
    const exprMatch = /^(\s*)expr:\s*(.*)$/.exec(lines[i]);
    if (!exprMatch) continue;
    const indent = exprMatch[1].length;
    const rest = exprMatch[2].trim();
    if (rest === "|" || rest === ">") {
      const block: string[] = [];
      for (let j = i + 1; j < lines.length; j += 1) {
        const line = lines[j];
        if (line.trim() === "") { block.push(""); continue; }
        const lineIndent = /^(\s*)/.exec(line)![1].length;
        if (lineIndent <= indent) break;
        block.push(line.trim());
        i = j;
      }
      expressions.push(block.join("\n"));
    } else if (rest) {
      expressions.push(rest);
    }
  }
  return { alerts, expressions };
}

/** Validates Prometheus 0.0.4 text exposition format and returns all declared metric names (including histogram suffixes). */
function parsePrometheusExposition(text: string): {
  families: Map<string, string>;
  emittedMetricNames: Set<string>;
} {
  const families = new Map<string, string>();
  const emittedMetricNames = new Set<string>();
  const sampleLine = /^([a-zA-Z_:][a-zA-Z0-9_:]*)(?:\{((?:[a-zA-Z_][a-zA-Z0-9_]*="(?:\\.|[^"\\])*"(?:,[a-zA-Z_][a-zA-Z0-9_]*="(?:\\.|[^"\\])*")*)?)\})?\s+(?:[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?|[+-]Inf|NaN)$/;
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    if (line.startsWith("# HELP ")) continue;
    const typeMatch = /^# TYPE ([a-zA-Z_:][a-zA-Z0-9_:]*) (counter|gauge|histogram|summary|untyped)$/.exec(line);
    if (typeMatch) {
      const [, name, type] = typeMatch;
      families.set(name, type);
      emittedMetricNames.add(name);
      if (type === "histogram") {
        emittedMetricNames.add(`${name}_bucket`);
        emittedMetricNames.add(`${name}_sum`);
        emittedMetricNames.add(`${name}_count`);
      }
      continue;
    }
    const matched = sampleLine.exec(line);
    assert.ok(matched, `Invalid Prometheus exposition line: ${line}`);
    emittedMetricNames.add(matched[1]);
  }
  return { families, emittedMetricNames };
}

for (const engine of ["sqlite", "postgres"] as const) {
  test(`${engine}: MON-AT-01 healthz, readyz, Prometheus metrics, admin.monitoring.health.get, and alert/dashboard PromQL validation`, async (t) => {
    const pg = engine === "postgres" ? await startTestPostgres() : undefined;
    if (pg) t.after(() => pg.stop());
    const dbUrl = pg ? await pg.database() : undefined;
    const stores: Record<string, string> = dbUrl ? { WORKSPACE_DATABASE: "postgres", WORKSPACE_DATABASE_URL: dbUrl } : {};

    // Start a tiny stand-in optional media service answering GET /health/ready.
    const mediaStub = createServer((req, res) => {
      if (req.url === "/health/ready") res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ready: true }));
      else res.writeHead(404).end();
    });
    await new Promise<void>((resolveReady) => mediaStub.listen(0, "127.0.0.1", () => resolveReady()));
    t.after(() => new Promise<void>((done) => mediaStub.close(() => done())));
    const mediaPort = (mediaStub.address() as { port: number }).port;

    const metricsToken = "bp48-super-secret-scrape-token";
    const secretKey = Buffer.alloc(32, 7).toString("base64");
    const ws = await accountsServer(t, {
      WORKSPACE_MODULES: MODULES,
      WORKSPACE_METRICS: "127.0.0.1:0",
      WORKSPACE_METRICS_TOKEN: metricsToken,
      WORKSPACE_SECRET_KEY: secretKey,
      WORKSPACE_RTC_MEDIA_URL: `http://127.0.0.1:${mediaPort}`,
      ...stores,
    });

    // Initialize a LAN HTTPS certificate inside the server's data dir so TLS expiry monitoring is exercised live.
    await initializeLanHttps(ws.data, "192.168.1.48");

    // Insert one undispatched outbox event aged 5 seconds to verify live outbox lag reporting.
    const fiveSecondsAgo = Date.now() - 5_000;
    await ws.database.work.outbox.add({
      specversion: "1.0",
      id: randomUUID(),
      source: "/workspaces/default/modules/workspace",
      type: "workspace.task.ended",
      typeversion: 1,
      workspace: "default",
      module: "workspace",
      datacontenttype: "application/json",
      actorid: "ada",
      actorkind: "person",
      time: new Date(fiveSecondsAgo).toISOString(),
      requestid: "bp48-req",
      correlationid: "bp48-corr",
      data: { id: "t-1", queue: "capabilities", state: "done" },
    }, fiveSecondsAgo);

    // Create three callers: deployment admin, organization admin (non-deployment), and regular member.
    await ws.database.accounts.addAdministrator("ada@example.com", Date.now());
    const deployAdmin = await ws.person("ada", "admin");
    await ws.database.accounts.claimAdministrator("ada@example.com", "ada");
    const orgAdmin = await ws.person("grace", "admin");
    const member = await ws.person("lin", "member");

    // 1. /healthz and /workspace-api/health/live (unauthenticated).
    const healthz = await ws.call("GET", "/healthz");
    assert.equal(healthz.status, 200);
    assert.equal(healthz.headers["cache-control"], "no-store");
    assert.deepEqual(healthz.body, { status: "ok", live: true });

    const legacyLive = await ws.call("GET", "/workspace-api/health/live");
    assert.equal(legacyLive.status, 200);
    assert.deepEqual(legacyLive.body, { live: true });

    // 2. /readyz (unauthenticated) checks DB, storage, bus, worker, and optional services with no secret/PII leakage.
    const readyz = await ws.call("GET", "/readyz");
    assert.equal(readyz.status, 200);
    assert.equal(readyz.headers["cache-control"], "no-store");
    assert.deepEqual(readyz.body, {
      status: "ok",
      ready: true,
      checks: { database: "up", storage: "up", bus: "up", worker: "disabled" },
      services: { covers: "not_configured", recording: "not_configured", media: "ready" },
    });
    const readyzRaw = JSON.stringify(readyz.body);
    for (const leaked of [metricsToken, secretKey, dbUrl ?? "postgres://", `127.0.0.1:${mediaPort}`, "ada@example.com", "grace@example.com"]) {
      assert.ok(!readyzRaw.includes(leaked), `/readyz must not leak ${leaked}`);
    }

    const legacyReady = await ws.call("GET", "/workspace-api/health/ready");
    assert.equal(legacyReady.status, 200);
    assert.deepEqual(legacyReady.body, { ready: true });

    // 3. admin.monitoring.health.get authorization & structured payload.
    assert.equal((await ws.call("POST", "/workspace-api/capabilities/admin.monitoring.health.get", {})).status, 401);
    assert.equal((await ws.capability("admin.monitoring.health.get", {}, member)).status, 403);
    assert.equal((await ws.capability("admin.monitoring.health.get", {}, orgAdmin)).status, 403);

    const healthCap = await ws.capability("admin.monitoring.health.get", {}, deployAdmin);
    assert.equal(healthCap.status, 200, JSON.stringify(healthCap.body));
    const snap = healthCap.body;
    assert.equal(snap.status, "ok");
    assert.equal(snap.ready, true);
    assert.equal(snap.database.engine, engine);
    assert.equal(snap.database.state, "up");
    assert.ok(typeof snap.database.pingSeconds === "number" && snap.database.pingSeconds >= 0);
    if (engine === "postgres") {
      assert.ok(snap.database.pool && snap.database.pool.max === 10);
    }
    assert.equal(snap.storage.kind, "local");
    assert.equal(snap.storage.state, "up");
    assert.ok(snap.storage.disk && snap.storage.disk.totalBytes > 0 && snap.storage.disk.usageRatio >= 0 && snap.storage.disk.usageRatio <= 1);
    assert.equal(snap.bus.kind, "memory");
    assert.equal(snap.bus.state, "up");
    assert.equal(snap.worker.state, "disabled");
    assert.equal(snap.services.media, "ready");
    assert.ok(snap.outbox.undispatched >= 1);
    assert.ok(snap.outbox.lagSeconds >= 4, `expected outbox lag >= 4s, got ${snap.outbox.lagSeconds}`);
    assert.equal(snap.tls.certificates.length, 1);
    assert.equal(snap.tls.certificates[0].source, "lan");
    assert.ok(snap.tls.certificates[0].expiresInSeconds > 80 * 86400);
    assert.ok(snap.process.residentMemoryBytes > 0 && snap.process.heapUsedBytes > 0 && snap.process.heapTotalBytes > 0);
    assert.equal(snap.metricsEndpointEnabled, true);
    const snapRaw = JSON.stringify(snap);
    for (const leaked of [metricsToken, secretKey, dbUrl ?? "postgres://", `127.0.0.1:${mediaPort}`, "ada@example.com"]) {
      assert.ok(!snapRaw.includes(leaked), `admin.monitoring.health.get must not leak ${leaked}`);
    }

    // Also verify admin.monitoring.health.get over MCP once administration over MCP is enabled.
    assert.equal((await ws.capability("admin.setting.change", { key: "workspace.mcpAdministration", value: true, expectedVersion: 0 }, deployAdmin)).status, 200);
    const adminApp = await ws.app("Monitoring CLI", deployAdmin, "read write administer");
    const mcpAnswer = await ws.mcp("tools/call", { name: "admin_monitoring_health_get", arguments: {} }, adminApp.headers);
    assert.equal(mcpAnswer.status, 200);
    assert.equal(mcpAnswer.body.result.isError, undefined, JSON.stringify(mcpAnswer.body));
    const mcpSnap = JSON.parse(mcpAnswer.body.result.content[0].text);
    assert.equal(mcpSnap.status, "ok");
    assert.equal(mcpSnap.database.engine, engine);

    // 4. Prometheus /metrics endpoint: auth enforcement, valid 0.0.4 syntax, required metrics, zero secrets/PII.
    const metricsUrl = (await ws.server.notes()).map((note) => /Metrics for Prometheus at (http:\S+\/metrics)\./.exec(note)?.[1]).find(Boolean);
    assert.ok(metricsUrl, "server notes advertise the Prometheus listener URL");
    assert.equal((await ws.call("GET", "/metrics", undefined, deployAdmin)).status, 404, "main API port does not expose /metrics");
    assert.equal((await fetch(metricsUrl!)).status, 401);
    assert.equal((await fetch(metricsUrl!, { headers: { authorization: "Bearer wrong-token" } })).status, 401);

    const scrape = await fetch(metricsUrl!, { headers: { authorization: `Bearer ${metricsToken}` } });
    assert.equal(scrape.status, 200);
    assert.equal(scrape.headers.get("content-type"), CONTENT_TYPE);
    const metricsText = await scrape.text();

    const { emittedMetricNames } = parsePrometheusExposition(metricsText);

    // Core single-machine metrics must have live samples.
    assert.match(metricsText, /^workspace_ready 1$/m);
    assert.match(metricsText, /^workspace_database_up 1$/m);
    assert.match(metricsText, /^workspace_database_ping_seconds \d/m);
    assert.match(metricsText, /^workspace_storage_up 1$/m);
    assert.match(metricsText, /^workspace_storage_disk_total_bytes \d+/m);
    assert.match(metricsText, /^workspace_storage_disk_used_bytes \d+/m);
    assert.match(metricsText, /^workspace_storage_disk_available_bytes \d+/m);
    assert.match(metricsText, /^workspace_storage_disk_usage_ratio 0(?:\.\d+)?$|^workspace_storage_disk_usage_ratio 1$/m);
    assert.match(metricsText, /^workspace_outbox_undispatched [1-9]\d*$/m);
    assert.match(metricsText, /^workspace_outbox_lag_seconds [4-9]|^workspace_outbox_lag_seconds [1-9]\d+/m);
    assert.match(metricsText, /^workspace_tls_certificates_active 1$/m);
    assert.match(metricsText, /^workspace_tls_certificate_expiry_seconds\{source="lan"\} \d+$/m);
    assert.match(metricsText, /^nodejs_heap_used_bytes \d+$/m);
    assert.match(metricsText, /^nodejs_heap_total_bytes \d+$/m);
    assert.match(metricsText, /^nodejs_eventloop_lag_seconds\{quantile="0\.99"\} \d/m);
    assert.match(metricsText, /^process_resident_memory_bytes \d+$/m);

    // No secrets, tokens, DB passwords, or user identifiers in Prometheus output.
    for (const sensitive of [metricsToken, secretKey, dbUrl ?? "postgres://", "ada@example.com", "grace@example.com", "lin@example.com", deployAdmin.cookie.split("=")[1]]) {
      assert.ok(!metricsText.includes(sensitive), `/metrics must not expose ${sensitive.slice(0, 10)}…`);
    }

    // 5. Cross-check EVERY metric referenced in deploy/monitoring/alerts.yml and deploy/monitoring/grafana-dashboard.json.
    const alertsYaml = readFileSync(resolve(REPO_ROOT, "deploy/monitoring/alerts.yml"), "utf8");
    const { alerts, expressions: alertExprs } = extractAlertExpressions(alertsYaml);
    assert.ok(alerts.length >= 10, `expected comprehensive alert rules, found ${alerts.length}`);
    for (const requiredAlert of [
      "OpenWorkspaceNotReady",
      "OpenWorkspaceHighHttp5xxRate",
      "OpenWorkspaceOutboxLagHigh",
      "OpenWorkspaceTaskQueueBacklog",
      "OpenWorkspaceTaskDeadLetters",
      "OpenWorkspaceHighResidentMemory",
      "OpenWorkspaceHighEventLoopLag",
      "OpenWorkspaceDiskUsageWarning",
      "OpenWorkspaceTlsCertificateExpiringSoon",
    ]) {
      assert.ok(alerts.includes(requiredAlert), `alerts.yml missing required alert ${requiredAlert}`);
    }
    const alertMetrics = new Set(alertExprs.flatMap(extractPromqlMetrics));
    assert.ok(alertMetrics.size >= 10, "expected alerts.yml to reference >= 10 distinct metrics");
    for (const metric of alertMetrics) {
      assert.ok(emittedMetricNames.has(metric), `alerts.yml references metric "${metric}" which is not emitted by /metrics`);
    }

    const dashboardJson = JSON.parse(readFileSync(resolve(REPO_ROOT, "deploy/monitoring/grafana-dashboard.json"), "utf8")) as {
      title: string;
      panels: { type: string; targets?: { expr?: string }[] }[];
    };
    assert.ok(dashboardJson.title.includes("Open Workspace"));
    const dashboardExprs = dashboardJson.panels.flatMap((panel) => (panel.targets ?? []).map((target) => target.expr).filter((expr): expr is string => Boolean(expr)));
    assert.ok(dashboardExprs.length >= 15, `expected Grafana dashboard to have >= 15 queries, found ${dashboardExprs.length}`);
    const dashboardMetrics = new Set(dashboardExprs.flatMap(extractPromqlMetrics));
    for (const metric of dashboardMetrics) {
      assert.ok(emittedMetricNames.has(metric), `grafana-dashboard.json references metric "${metric}" which is not emitted by /metrics`);
    }
  });
}

test("MON-001: readiness reports degraded 503 states cleanly when shutting down, DB fails, or storage fails", async () => {
  let closing = false;
  let dbHealthy = true;
  let storageHealthy = true;
  const monitor = createMonitoring({
    config: readConfig({ WORKSPACE_DATA: REPO_ROOT }),
    version: "0.1.0",
    isClosing: () => closing,
    isDraining: () => false,
    isHeld: () => false,
    pingDatabase: async () => { if (!dbHealthy) throw new Error("postgres://secret@db.internal:5432/ws failed"); },
    databasePool: () => undefined,
    pingStorage: async () => { if (!storageHealthy) throw new Error("s3://secret-bucket unreachable"); },
    busState: () => "up",
    tasks: { counts: async () => [] },
    outbox: { stats: async () => ({ undispatched: 0 }), undispatched: async () => [] },
    configuration: { definition: () => undefined, value: async () => undefined },
    moduleStatus: async () => ({}),
    publicCertificateExpiresAt: () => undefined,
    socketCounts: () => ({ live: 0, collaboration: 0, other: 0 }),
    collaborationRooms: () => new Map(),
    eventLoopLag: () => ({ p50: 0, p90: 0, p99: 0 }),
    metricsEnabled: () => false,
  });

  const healthy = await monitor.readiness();
  assert.equal(healthy.ready, true);
  assert.equal(healthy.status, "ok");

  dbHealthy = false;
  const dbDown = await monitor.readiness();
  assert.equal(dbDown.ready, false);
  assert.equal(dbDown.status, "degraded");
  assert.equal(dbDown.checks.database, "down");
  assert.equal(dbDown.reason, "The database does not answer.");
  assert.ok(!JSON.stringify(dbDown).includes("secret"), "error details never leak internal DB URL");

  dbHealthy = true;
  storageHealthy = false;
  const storageDown = await monitor.readiness();
  assert.equal(storageDown.ready, false);
  assert.equal(storageDown.checks.storage, "down");
  assert.equal(storageDown.reason, "The file storage does not answer.");
  assert.ok(!JSON.stringify(storageDown).includes("secret-bucket"), "error details never leak S3 bucket name");

  storageHealthy = true;
  closing = true;
  const shuttingDown = await monitor.readiness();
  assert.equal(shuttingDown.ready, false);
  assert.equal(shuttingDown.reason, "The server is shutting down.");
});
