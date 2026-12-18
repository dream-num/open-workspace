import assert from "node:assert/strict";
import { request } from "node:http";
import { test } from "node:test";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { createLogger } from "./logs.ts";
import { accountsServer, PAGE, type Headers } from "./testing.ts";

/*
 * What the people who run a workspace watch (N7; docs/guides/operations.md, "Metrics" and "Logs"), through the server
 * as it is put together, on SQLite and PostgreSQL:
 *
 * - Prometheus reads each process at the listener WORKSPACE_METRICS gives, with its token: requests by route and status,
 *   capabilities by outcome, the queues, the pool, the bus, readiness and what modules count of themselves;
 * - the log has one line per request and per capability call, each with the request id a proxy gave or one of its own,
 *   the id the answer and the audit record carry too; no line carries a session, a token, an address asked for beyond
 *   its route, or a person's address.
 */

const MODULES = "organization,authorization,admin";

function ask(port: number, method: string, path: string, headers: Headers = {}, body?: object) {
  const text = body === undefined ? undefined : JSON.stringify(body);
  return new Promise<{ status: number; headers: Record<string, unknown>; body: any }>((resolve, reject) => {
    const sent = request({
      host: "127.0.0.1", port, path, method,
      headers: { host: new URL(PAGE).host, ...headers, ...(text ? { "content-type": "application/json", "content-length": Buffer.byteLength(text) } : {}) },
    }, (answer) => {
      const chunks: Buffer[] = [];
      answer.on("data", (chunk: Buffer) => chunks.push(chunk)).on("end", () => {
        const raw = Buffer.concat(chunks).toString();
        resolve({ status: answer.statusCode ?? 0, headers: answer.headers, body: raw.startsWith("{") || raw.startsWith("[") ? JSON.parse(raw) : raw });
      });
    });
    sent.on("error", reject);
    sent.end(text);
  });
}

for (const engine of ["sqlite", "postgres"] as const) {
  test(`${engine}: Prometheus reads each process with its token, and every request and capability call is a line of the log with its request id`, async (t) => {
    const pg = engine === "postgres" ? await startTestPostgres() : undefined;
    if (pg) t.after(() => pg.stop());
    const stores: Record<string, string> = pg ? { WORKSPACE_DATABASE: "postgres", WORKSPACE_DATABASE_URL: await pg.database() } : {};
    const lines: string[] = [];
    const log = createLogger({ format: "json", level: "debug", write: (line) => lines.push(line) }).with({ roles: "api,collab" });
    const workspace = await accountsServer(t, { WORKSPACE_MODULES: MODULES, WORKSPACE_METRICS: "127.0.0.1:0", WORKSPACE_METRICS_TOKEN: "scrape-token", ...stores }, undefined, { log });
    await workspace.server.app.listen({ port: 0, host: "127.0.0.1" });
    const { port } = workspace.server.app.server.address() as { port: number };
    const olga = await workspace.person("olga", "admin");

    // A request a proxy named keeps its id, in the answer, in the log and in the audit record of what it called.
    const session = await ask(port, "GET", "/workspace-api/session?token=very-secret-value", { ...olga, "x-request-id": "proxy-trace-1" });
    assert.deepEqual([session.status, session.headers["x-request-id"], session.body.principal?.user?.id], [200, "proxy-trace-1", "olga"]);
    const turned = await ask(port, "POST", "/workspace-api/capabilities/workspace.module.turn", { ...olga, "x-request-id": "proxy-trace-2" }, { module: "admin", on: true });
    assert.equal(turned.status, 200, JSON.stringify(turned.body));
    const refused = await ask(port, "POST", "/workspace-api/capabilities/workspace.module.turn", { ...olga, "x-request-id": "proxy-trace-3" }, { module: "nothing-here", on: true });
    assert.equal(refused.status, 404);
    const audited = await workspace.database.work.audit.list({ workspace: "default", capability: "workspace.module.turn", limit: 10 });
    assert.deepEqual(audited.map((record) => record.requestId).sort(), ["proxy-trace-2", "proxy-trace-3"]);
    const own = await ask(port, "GET", "/workspace-api/health/ready");
    assert.match(String(own.headers["x-request-id"]), /^[0-9a-f-]{36}$/, "a request no proxy named is given an id");

    // Prometheus: only with the token, and at the listener the notes name, never through the server's own port.
    const where = (await workspace.server.notes()).map((note) => /Metrics for Prometheus at (http:\S+\/metrics)\./.exec(note)?.[1]).find(Boolean);
    assert.ok(where, "the notes say where Prometheus reads");
    assert.equal((await fetch(where!)).status, 401);
    assert.equal((await ask(port, "GET", "/metrics", olga)).status, 404, "the way in has no metrics");
    const scraped = await fetch(where!, { headers: { authorization: "Bearer scrape-token" } });
    assert.equal(scraped.status, 200);
    const text = await scraped.text();
    const has = (pattern: RegExp) => assert.match(text, pattern);
    has(/^workspace_info\{version="[^"]+",roles="api,collab",node=""\} 1$/m);
    has(/^workspace_ready 1$/m);
    has(/^workspace_bus_up 1$/m);
    has(/^workspace_http_requests_total\{method="GET",route="\/workspace-api\/session",status="200"\} 1$/m);
    has(/^workspace_http_requests_total\{method="POST",route="\/workspace-api\/capabilities\/workspace.module.turn",status="404"\} 1$/m);
    has(/^workspace_http_request_duration_seconds_count\{method="GET",route="\/workspace-api\/session"\} 1$/m);
    has(/^workspace_capability_calls_total\{capability="workspace.module.turn",channel="http",outcome="done"\} 1$/m);
    has(/^workspace_capability_calls_total\{capability="workspace.module.turn",channel="http",outcome="not_found"\} 1$/m);
    has(/^workspace_websocket_connections\{kind="live"\} 0$/m);
    has(/^workspace_collaboration_rooms 0$/m);
    has(/^workspace_collaboration_participants 0$/m);
    has(/^workspace_module_measure\{module="workspace",measure="live"\} 0$/m);
    has(/^# TYPE workspace_tasks gauge$/m);
    has(/^nodejs_heap_used_bytes \d+$/m);
    if (engine === "postgres") has(/^workspace_database_pool_connections\{state="max"\} 10$/m);
    else assert.doesNotMatch(text, /workspace_database_pool_connections\{/);
    assert.doesNotMatch(text, /olga|very-secret/, "no person or address asked for is a label");

    // The log: one line per request and per call, each with its request id, and nothing it must not carry.
    const written = lines.map((line) => JSON.parse(line) as Record<string, unknown>);
    const sessionLines = written.filter((line) => line.requestId === "proxy-trace-1");
    assert.deepEqual(sessionLines.filter(line => line.msg === "request").map(line => line.status), [200]);
    assert.ok(!written.some(line => line.msg === "incoming request" || line.msg === "request completed"), "Fastify must not duplicate request logs");
    const request1 = sessionLines.find((line) => line.msg === "request");
    assert.deepEqual(request1 && { ...request1, time: undefined, ms: undefined }, {
      time: undefined, level: "info", msg: "request", roles: "api,collab", requestId: "proxy-trace-1", method: "GET", route: "/workspace-api/session", status: 200, ms: undefined,
    });
    const call = written.find((line) => line.msg === "capability" && line.requestId === "proxy-trace-2");
    assert.deepEqual(call && [call.capability, call.channel, call.outcome, call.workspace, call.actor], ["workspace.module.turn", "http", "done", "default", "olga"]);
    assert.equal(written.find((line) => line.msg === "capability" && line.requestId === "proxy-trace-3")?.outcome, "not_found");
    assert.equal(written.find((line) => line.msg === "request" && line.route === "/workspace-api/health/ready")?.level, "debug", "health checks are written at debug");
    const all = lines.join("\n");
    for (const kept of [olga.cookie.split("=")[1], "very-secret-value", "olga@example.com", "scrape-token"]) assert.ok(!all.includes(kept), `the log does not carry ${kept.slice(0, 6)}…`);
  });
}
