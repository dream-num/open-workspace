import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { test } from "node:test";
import { collaborationChanges, collaborationRooms, CONTENT_TYPE, createMetrics, gatewayMetrics, processMetrics, serveMetrics } from "./metrics.ts";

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

test("the collaboration rooms: documents with an editor connected, the editors in them and how many each has (N7)", async () => {
  const metrics = createMetrics();
  const rooms = collaborationRooms(metrics);
  const sockets = Array.from({ length: 5 }, () => new EventEmitter());
  for (const socket of sockets.slice(0, 3)) rooms.opened("sheet-a", socket);
  rooms.opened("doc-b", sockets[3]);
  rooms.opened(undefined, sockets[4]);
  let text = await metrics.text();
  const value = (name: string) => Number(new RegExp(`^${name} (\\S+)$`, "m").exec(text)?.[1]);
  assert.deepEqual([value("workspace_collaboration_rooms"), value("workspace_collaboration_participants"), value("workspace_collaboration_room_participants_max")], [2, 4, 3]);
  assert.match(text, /^workspace_collaboration_rooms_by_participants\{participants="1"\} 1$/m);
  assert.match(text, /^workspace_collaboration_rooms_by_participants\{participants="2-5"\} 1$/m);
  assert.match(text, /^workspace_collaboration_rooms_by_participants\{participants="51\+"\} 0$/m);
  assert.doesNotMatch(text, /sheet-a|doc-b/, "no document is a label");
  sockets[0].emit("close");
  sockets[3].emit("close");
  text = await metrics.text();
  assert.deepEqual([value("workspace_collaboration_rooms"), value("workspace_collaboration_participants"), value("workspace_collaboration_room_participants_max")], [1, 2, 2]);
  for (const socket of sockets) socket.emit("close");
  text = await metrics.text();
  assert.deepEqual([value("workspace_collaboration_rooms"), value("workspace_collaboration_participants")], [0, 0]);
});

test("the changes of documents kept: counted by outcome, timed to the database's answer, the adapter otherwise untouched (N7)", async () => {
  const metrics = createMetrics();
  class Adapter {
    kept = 0;
    answers: ("committed" | "revision-mismatch" | "fail")[] = ["committed", "committed", "revision-mismatch", "fail"];
    async commitChangeset(_context: object, _input: object) {
      await new Promise((resolve) => setTimeout(resolve, 5));
      const answer = this.answers.shift();
      if (answer === "fail") throw new Error("the database is away");
      if (answer === "committed") this.kept += 1;
      return { status: answer! };
    }
    async getUnit() { return { kept: this.kept }; }
  }
  const adapter = new Adapter();
  const watched = collaborationChanges(metrics, adapter);
  assert.ok(watched instanceof Adapter, "still the SDK's adapter to whoever asks");
  assert.match(await metrics.text(), /^workspace_collaboration_changes_total\{outcome="committed"\} 0$/m);
  for (let index = 0; index < 3; index += 1) await watched.commitChangeset({}, {});
  await assert.rejects(watched.commitChangeset({}, {}), /away/);
  assert.deepEqual(await watched.getUnit(), { kept: 2 }, "its own methods run on itself");
  const text = await metrics.text();
  assert.match(text, /^workspace_collaboration_changes_total\{outcome="committed"\} 2$/m);
  assert.match(text, /^workspace_collaboration_changes_total\{outcome="conflict"\} 1$/m);
  assert.match(text, /^workspace_collaboration_changes_total\{outcome="failed"\} 1$/m);
  assert.match(text, /^workspace_collaboration_persist_seconds_count 3$/m);
  assert.match(text, /^workspace_collaboration_persist_seconds_bucket\{le="0.001"\} 0$/m, "each took at least the 5 ms it waited");
  assert.match(text, /^workspace_collaboration_changes_in_flight 0$/m);
});

test("the gateway's metrics: requests by role and status, retries, the processes it sends to, its WebSockets and its roster (N7)", async () => {
  const metrics = createMetrics();
  let closing = false;
  const measured = gatewayMetrics(metrics, { version: "1.2.3", node: "n-gw" }, () => ({
    routes: { api: { routable: 1, passedOver: 1 }, collab: { routable: 2, passedOver: 0 }, live: { routable: 1, passedOver: 0 } }, inFlight: 3, sockets: { api: 4, collab: 5, live: 6 },
    rosterReadAt: Date.now() - 1500, closing,
  }));
  measured.answered({ role: "api", status: 200, seconds: 0.02, attempts: 2 });
  measured.answered({ role: "collab", status: 200, seconds: 0.01, attempts: 1 });
  measured.answered({ role: "gateway", status: 503, seconds: 0.001, attempts: 0 });
  let text = await metrics.text();
  const has = (pattern: RegExp) => assert.match(text, pattern);
  has(/^workspace_info\{version="1.2.3",roles="gateway",node="n-gw"\} 1$/m);
  has(/^workspace_ready 1$/m);
  has(/^workspace_gateway_requests_total\{role="api",status="200"\} 1$/m);
  has(/^workspace_gateway_requests_total\{role="gateway",status="503"\} 1$/m);
  has(/^workspace_gateway_request_duration_seconds_count\{role="collab"\} 1$/m);
  has(/^workspace_gateway_retries_total\{role="api"\} 1$/m);
  assert.doesNotMatch(text, /workspace_gateway_retries_total\{role="collab"\}/, "sent once: no retry");
  has(/^workspace_gateway_requests_in_flight 3$/m);
  has(/^workspace_gateway_websocket_connections\{role="collab"\} 5$/m);
  has(/^workspace_gateway_upstreams\{role="api",state="passed_over"\} 1$/m);
  has(/^workspace_gateway_upstreams\{role="collab",state="routable"\} 2$/m);
  const age = Number(/^workspace_gateway_roster_age_seconds (\S+)$/m.exec(text)?.[1]);
  assert.ok(age >= 1.4 && age < 10, String(age));
  closing = true;
  text = await metrics.text();
  has(/^workspace_ready 0$/m);
});
