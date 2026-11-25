import assert from "node:assert/strict";
import { createServer, request } from "node:http";
import { test } from "node:test";
import { createLogger, currentRequestId, errorFields, fastifyLogger, logConsole, mask, observeRequests, type LogLevel, type RequestEnd } from "./logs.ts";

/*
 * The server's log (N7): its lines as JSON and as text, their levels, the request id every line written while a
 * request is handled carries, and what a line never carries. The log through the composed server is in
 * observability.test.ts.
 */

function capture(format: "json" | "text", level: LogLevel = "info") {
  const lines: { line: string; level: LogLevel }[] = [];
  const log = createLogger({ format, level, write: (line, at) => lines.push({ line, level: at }), now: () => Date.UTC(2026, 10, 25, 9, 30) });
  return { log, lines, json: () => lines.map(({ line }) => JSON.parse(line) as Record<string, unknown>) };
}

test("a JSON line has the time, the level, the message and the fields, and lines under the level are not written", () => {
  const { log, json } = capture("json");
  log.with({ node: "n1", roles: "api,collab" }).info("request", { requestId: "r1", route: "/workspace-api/session", status: 200, ms: 4 });
  log.debug("not written");
  assert.deepEqual(json(), [{ time: "2026-11-25T09:30:00.000Z", level: "info", msg: "request", node: "n1", roles: "api,collab", requestId: "r1", route: "/workspace-api/session", status: 200, ms: 4 }]);
  assert.equal(log.enabled("debug"), false);
  assert.equal(log.enabled("warn"), true);
});

test("a text line is for a person: time, level, message, fields, and an error's stack under it", () => {
  const { log, lines } = capture("text", "debug");
  log.warn("The worker failed at a task.", { queue: "covers", ...errorFields(Object.assign(new Error("boom"), { code: "ECONNRESET" })) });
  const [first] = lines;
  assert.equal(first.level, "warn");
  assert.match(first.line, /^2026-11-25T09:30:00\.000Z WARN  The worker failed at a task\. queue=covers\nError: boom\n\s+at /);
});

test("what looks like a secret is masked, and an error never carries a driver's detail", () => {
  assert.equal(mask("postgres://workspace:hunter2@db:5432/workspace"), "postgres://workspace:***@db:5432/workspace");
  assert.equal(mask("redis://:pw@valkey:6379"), "redis://:***@valkey:6379");
  assert.equal(mask("Authorization: Bearer abc.def-ghi"), "Authorization: Bearer ***");
  assert.equal(mask("token owj_c1.s3cret.fp"), "token owj_***");
  assert.equal(mask("cookie ow_session=0123abcd; path=/"), "cookie ow_session=***; path=/");
  const { log, json } = capture("json");
  const failure = Object.assign(new Error("duplicate key value violates unique constraint \"users_email\""), { code: "23505", detail: "Key (email)=(grace@example.com) already exists." });
  log.error("A write failed connecting to postgres://u:p@db/x", errorFields(failure));
  const [line] = json();
  assert.equal(line.msg, "A write failed connecting to postgres://u:***@db/x");
  assert.deepEqual(Object.keys(line.error as object).sort(), ["code", "message", "stack", "type"]);
  assert.doesNotMatch(JSON.stringify(line), /grace@example\.com/);
});

test("Fastify's calls are written without the request or the reply, with its request id as the line's", () => {
  const { log, json } = capture("json");
  const fastifyLog = fastifyLogger(log).child({ reqId: "r9" });
  fastifyLog.error({ req: { headers: { cookie: "ow_session=secret" } }, res: { statusCode: 500 }, err: new Error("broken") }, "request errored");
  fastifyLog.info("Server listening at %s", "http://127.0.0.1:3010");
  fastifyLog.info("Server listening at http://127.0.0.1:3011", undefined);
  fastifyLog.warn(new Error("plain"));
  const lines = json();
  assert.deepEqual(lines.map((line) => [line.level, line.msg, line.requestId]), [
    ["error", "request errored", "r9"], ["info", "Server listening at http://127.0.0.1:3010", "r9"], ["info", "Server listening at http://127.0.0.1:3011", "r9"], ["warn", "plain", "r9"],
  ]);
  assert.doesNotMatch(JSON.stringify(lines), /secret|headers|statusCode/);
});

test("each request is given an id, a proxy's kept, every line written while it is handled carries it, and its end is told once", async (t) => {
  const { log, json } = capture("json");
  const ended: RequestEnd[] = [];
  const server = createServer((incoming, answer) => {
    log.info("handled", { seen: currentRequestId() === incoming.headers["x-request-id"] });
    setTimeout(() => answer.writeHead(incoming.url === "/missing" ? 404 : 200).end("ok"), 5);
  });
  observeRequests(server, { routeOf: (incoming) => incoming.url === "/missing" ? "unmatched" : "/things/:id", ended: (end) => ended.push(end) });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const { port } = server.address() as { port: number };
  const ask = (path: string, headers: Record<string, string> = {}) => new Promise<string | undefined>((resolve, reject) => {
    request({ host: "127.0.0.1", port, path, headers }, (answer) => { answer.resume().on("end", () => resolve(undefined)); }).on("error", reject).end();
  });
  await ask("/things/42?token=abc", { "x-request-id": "proxy-7" });
  await ask("/missing", { "x-request-id": "not ok at all" });
  assert.deepEqual(ended.map((end) => [end.method, end.route, end.status]), [["GET", "/things/:id", 200], ["GET", "unmatched", 404]]);
  assert.equal(ended[0].requestId, "proxy-7");
  assert.match(ended[1].requestId, /^[0-9a-f-]{36}$/, "an id that could break a line is replaced");
  assert.ok(ended[0].seconds > 0);
  assert.deepEqual(json().map((line) => [line.requestId, line.seen]), [["proxy-7", true], [ended[1].requestId, true]]);
  assert.equal(currentRequestId(), undefined, "outside a request there is none");
});

test("with a JSON log, what is written to the console becomes a line of it", () => {
  const { log, json } = capture("json");
  const restore = logConsole(log);
  try {
    console.info("Workspace server is running at %s", "http://127.0.0.1:3010");
    console.error("The journal could not be written:", new Error("disk full"));
  } finally { restore(); }
  const lines = json();
  assert.deepEqual(lines.map((line) => [line.level, line.msg]), [["info", "Workspace server is running at http://127.0.0.1:3010"], ["error", "The journal could not be written:"]]);
  assert.equal((lines[1].error as { message: string }).message, "disk full");
});
