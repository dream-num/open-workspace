import assert from "node:assert/strict";
import { test } from "node:test";
import { CONTENT_TYPE, createMetrics, processMetrics, serveMetrics } from "./metrics.ts";

/*
 * Metrics in Prometheus' text exposition format 0.0.4 (N7): counters, gauges and histograms with their HELP and TYPE
 * lines, labels escaped, series bounded, what is read when scraped, and the listener with its token. The metrics of
 * the composed server are in observability.test.ts.
 */

test("counters, gauges and histograms are written as Prometheus reads them", async () => {
  const metrics = createMetrics();
  const requests = metrics.counter("workspace_http_requests_total", "Requests answered.", ["method", "route", "status"]);
  requests.inc({ method: "GET", route: "/workspace-api/session", status: "200" });
  requests.inc({ method: "GET", route: "/workspace-api/session", status: "200" }, 2);
  requests.inc({ method: "GET", route: "/workspace-api/session", status: "200" }, -5);
  const ready = metrics.gauge("workspace_ready", "1 while it takes work.");
  ready.set(undefined, 1);
  const duration = metrics.histogram("workspace_http_request_duration_seconds", "How long.", ["route"], [0.1, 1]);
  duration.observe({ route: "/a" }, 0.0625);
  duration.observe({ route: "/a" }, 0.5);
  duration.observe({ route: "/a" }, 3);
  duration.observe({ route: "/a" }, Number.NaN);
  assert.equal(await metrics.text(), [
    "# HELP workspace_http_requests_total Requests answered.",
    "# TYPE workspace_http_requests_total counter",
    'workspace_http_requests_total{method="GET",route="/workspace-api/session",status="200"} 3',
    "# HELP workspace_ready 1 while it takes work.",
    "# TYPE workspace_ready gauge",
    "workspace_ready 1",
    "# HELP workspace_http_request_duration_seconds How long.",
    "# TYPE workspace_http_request_duration_seconds histogram",
    'workspace_http_request_duration_seconds_bucket{route="/a",le="0.1"} 1',
    'workspace_http_request_duration_seconds_bucket{route="/a",le="1"} 2',
    'workspace_http_request_duration_seconds_bucket{route="/a",le="+Inf"} 3',
    'workspace_http_request_duration_seconds_sum{route="/a"} 3.5625',
    'workspace_http_request_duration_seconds_count{route="/a"} 3',
    "",
  ].join("\n"));
});

test("labels and help are escaped, names are checked, and a metric past its series folds the rest into other", async () => {
  const metrics = createMetrics();
  metrics.gauge("odd", "A help with a \\ and a\nnew line.", ["value"]).set({ value: 'say "hi"\\\n' }, 1);
  const text = (await metrics.text()).split("\n");
  assert.equal(text[0], "# HELP odd A help with a \\\\ and a\\nnew line.");
  assert.equal(text[2], 'odd{value="say \\"hi\\"\\\\\\n"} 1');
  assert.throws(() => metrics.counter("bad-name", "x"), /not a name Prometheus takes/);
  assert.throws(() => metrics.histogram("h", "x", ["le"]), /not a label/);
  assert.throws(() => metrics.gauge("odd", "again"), /already/);
  const many = metrics.counter("many_total", "Many.", ["id"]);
  for (let at = 0; at < 2_100; at++) many.inc({ id: String(at) });
  const lines = (await metrics.text()).split("\n").filter((line) => line.startsWith("many_total{"));
  assert.equal(lines.length, 2_001);
  assert.ok(lines.includes('many_total{id="other"} 100'));
});

test("what is read when scraped is read then, and a reading that fails leaves the rest", async () => {
  const metrics = createMetrics();
  const queue = metrics.gauge("workspace_tasks", "Tasks.", ["queue", "state"]);
  let length = 3;
  metrics.collect(() => { queue.reset(); queue.set({ queue: "covers", state: "queued" }, length); });
  metrics.collect(() => { throw new Error("the database does not answer"); });
  const process = processMetrics(metrics);
  try {
    assert.match(await metrics.text(), /workspace_tasks\{queue="covers",state="queued"\} 3/);
    length = 5;
    const text = await metrics.text();
    assert.match(text, /workspace_tasks\{queue="covers",state="queued"\} 5/);
    assert.match(text, /# TYPE process_cpu_seconds_total counter\nprocess_cpu_seconds_total \d/);
    assert.match(text, /process_resident_memory_bytes \d+/);
  } finally { process.stop(); }
});

test("the listener answers /metrics alone, and with a token only to a bearer of it", async (t) => {
  const metrics = createMetrics();
  metrics.gauge("workspace_ready", "Ready.").set(undefined, 1);
  const listener = await serveMetrics({ host: "127.0.0.1", port: 0, token: "scrape-me" }, metrics);
  t.after(() => listener.close());
  const at = `http://127.0.0.1:${listener.port}`;
  assert.equal((await fetch(`${at}/metrics`)).status, 401);
  assert.equal((await fetch(`${at}/metrics`, { headers: { authorization: "Bearer wrong" } })).status, 401);
  const answer = await fetch(`${at}/metrics`, { headers: { authorization: "Bearer scrape-me" } });
  assert.equal(answer.status, 200);
  assert.equal(answer.headers.get("content-type"), CONTENT_TYPE);
  assert.match(await answer.text(), /^workspace_ready 1$/m);
  assert.equal((await fetch(`${at}/workspace-api/session`, { headers: { authorization: "Bearer scrape-me" } })).status, 404);
  assert.equal((await fetch(`${at}/metrics`, { method: "POST", headers: { authorization: "Bearer scrape-me" } })).status, 405);
  const open = await serveMetrics({ host: "127.0.0.1", port: 0 }, metrics);
  t.after(() => open.close());
  assert.equal((await fetch(`http://127.0.0.1:${open.port}/metrics`)).status, 200, "without a token, whoever reaches it reads");
});
