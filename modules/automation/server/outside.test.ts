import assert from "node:assert/strict";
import { test } from "node:test";
import { WorkspaceError } from "@open-workspace/core/errors";
import { verify } from "@open-workspace/server-core/subscriptions/webhooks";
import { RetryLater } from "@open-workspace/server-core/tasks";
import { normalizeSearchItems } from "./outside-connections-port.ts";
import { answerBody, createOutside, operationUrl, refusalOf, send, Unreachable, type OutsideAnswer, type OutsideRequest } from "./outside.ts";
import type { Connection } from "./repository.ts";

const connection = (change: Partial<Connection> = {}): Connection => ({
  id: "c1", workspace: "default", name: "ERP", address: "https://erp.example.com/api", proof: { kind: "signed" }, signingRef: "secret:s", operations: [],
  users: { everyone: true, people: [], groups: [] }, data: { kinds: [], private: false }, approval: { firstUse: false, kinds: [] }, signedCallbacks: true,
  limits: { timeoutMs: 5000 }, enabled: true, version: 1, createdAt: 0, changedAt: 0, changedBy: "hedy", ...change,
});
const create = { name: "orders.create", method: "POST", path: "/orders", writes: true } as const;
const list = { name: "orders.list", method: "GET", path: "/orders", writes: false } as const;
const rules = async () => ({ privateNetworks: false, loopback: false });
const signing = `whsec_${Buffer.alloc(32, 7).toString("base64")}`;

function recording(answer: (request: OutsideRequest) => Partial<OutsideAnswer> = () => ({})) {
  const sent: OutsideRequest[] = [];
  const transport = async (request: OutsideRequest): Promise<OutsideAnswer> => { sent.push(request); return { status: 200, headers: { "content-type": "application/json" }, text: "{}", truncated: false, ...answer(request) }; };
  return { sent, transport };
}

test("a call carries its connection's proof: a key in its header, a signature, or a token asked for once", async () => {
  let time = 1_000_000_000_000;
  const { sent, transport } = recording((request) => request.url.endsWith("/token") ? { text: JSON.stringify({ access_token: `t-${sent.length}`, expires_in: 120 }) } : {});
  const outside = createOutside({ rules, transport, now: () => time });

  await outside.call(connection({ proof: { kind: "key" } }), create, { signing, secret: "k1" }, { id: "run:step", body: { item: "Pens" } });
  assert.deepEqual([sent[0].method, sent[0].url, sent[0].headers.authorization, sent[0].body, sent[0].headers["idempotency-key"]], ["POST", "https://erp.example.com/api/orders", "Bearer k1", "{\"item\":\"Pens\"}", "run:step"]);
  await outside.call(connection({ proof: { kind: "key", header: "X-Api-Key" } }), list, { signing, secret: "k1" }, { id: "run:step", body: { status: "open", page: 2 } });
  assert.deepEqual([sent[1].method, sent[1].url, sent[1].headers["x-api-key"], sent[1].headers.authorization, sent[1].body], ["GET", "https://erp.example.com/api/orders?status=open&page=2", "k1", undefined, undefined]);
  await assert.rejects(outside.call(connection({ proof: { kind: "key" } }), create, { signing }, { id: "x" }), (error: WorkspaceError) => error.code === "not_configured");

  // Signed as the workspace's deliveries are, so a receiver of those checks these the same way.
  await outside.call(connection(), create, { signing }, { id: "run:step", body: { item: "Ink" } });
  assert.equal(verify(signing, sent[2].headers, sent[2].body ?? "", time), true);
  assert.equal(verify(signing, sent[2].headers, "{\"item\":\"Gold\"}", time), false);
  assert.equal(sent[2].headers["webhook-id"], "run:step");

  // OAuth client credentials: the token is asked for with the client's secret, kept until shortly before it ends.
  const oauth = connection({ proof: { kind: "oauth", tokenUrl: "https://id.example.com/token", clientId: "workspace", scope: "orders" } });
  await outside.call(oauth, create, { signing, secret: "client-secret" }, { id: "a" });
  await outside.call(oauth, create, { signing, secret: "client-secret" }, { id: "b" });
  const asked = sent.filter((request) => request.url.endsWith("/token"));
  assert.equal(asked.length, 1);
  assert.equal(asked[0].body, "grant_type=client_credentials&client_id=workspace&client_secret=client-secret&scope=orders");
  const bearer = sent.at(-1)!.headers.authorization;
  assert.match(bearer, /^Bearer t-\d+$/);
  time += 100_000;
  await outside.call(oauth, create, { signing, secret: "client-secret" }, { id: "c" });
  assert.equal(sent.filter((request) => request.url.endsWith("/token")).length, 2, "asked again before the first one ends");
  await outside.call({ ...oauth, version: 2 }, create, { signing, secret: "client-secret" }, { id: "d" });
  assert.equal(sent.filter((request) => request.url.endsWith("/token")).length, 3, "a changed connection does not go on with the old token");
});

test("a sign-in that refuses the client stops the step for an administrator; a service out of reach is tried again", async () => {
  const refusing = createOutside({ rules, transport: async () => ({ status: 401, headers: {}, text: "{\"error\":\"invalid_client\"}", truncated: false }) });
  const oauth = connection({ proof: { kind: "oauth", tokenUrl: "https://id.example.com/token", clientId: "workspace" } });
  await assert.rejects(refusing.call(oauth, create, { signing, secret: "wrong" }, { id: "a" }), (error: WorkspaceError) => error.code === "not_configured" && /refused the client/.test(error.message));
  const away = createOutside({ rules, transport: async () => { throw new Unreachable("ECONNREFUSED"); } });
  await assert.rejects(away.call(connection(), create, { signing }, { id: "a" }), (error: unknown) => error instanceof RetryLater && error.unavailable);
});

test("a connection's pace holds its calls to so many a minute", async () => {
  let time = 0;
  const { sent, transport } = recording();
  const outside = createOutside({ rules, transport, now: () => time });
  const paced = connection({ limits: { timeoutMs: 5000, callsPerMinute: 2 } });
  await outside.call(paced, create, { signing }, { id: "1" });
  time = 10_000;
  await outside.call(paced, create, { signing }, { id: "2" });
  time = 20_000;
  await assert.rejects(outside.call(paced, create, { signing }, { id: "3" }), (error: unknown) => error instanceof RetryLater && error.afterMs === 40_000 && !error.unavailable);
  time = 60_001;
  await outside.call(paced, create, { signing }, { id: "3" });
  assert.equal(sent.length, 3);
});

test("an answer that is not a success stops the step with what to do, or waits to be tried again", () => {
  const answer = (status: number, headers: OutsideAnswer["headers"] = {}): OutsideAnswer => ({ status, headers, text: "", truncated: false });
  const erp = connection();
  assert.equal(refusalOf(erp, create, answer(204)), undefined);
  for (const status of [401, 403]) {
    const refusal = refusalOf(erp, create, answer(status)) as WorkspaceError;
    assert.deepEqual([refusal.code, refusal.message], ["not_configured", `ERP refused the workspace's proof (${status}).`]);
    assert.match(refusal.toBody().hint ?? "", /Admin › Apps › Connections for flows/);
  }
  assert.equal((refusalOf(erp, create, answer(422)) as WorkspaceError).code, "invalid_input");
  assert.equal((refusalOf(erp, create, answer(302)) as WorkspaceError).code, "precondition_failed");
  const busy = refusalOf(erp, create, answer(429, { "retry-after": "7" })) as RetryLater;
  assert.deepEqual([busy instanceof RetryLater, busy.afterMs, busy.unavailable], [true, 7000, false]);
  const down = refusalOf(erp, create, answer(503)) as RetryLater;
  assert.deepEqual([down instanceof RetryLater, down.afterMs, down.unavailable], [true, 30_000, true]);
});

test("a changed source grant stops a private query before dispatch after OAuth", async () => {
  let allowed = true;
  const urls: string[] = [];
  const outside = createOutside({ rules, transport: async request => {
    urls.push(request.url);
    await Promise.resolve();
    allowed = false;
    return { status: 200, headers: {}, truncated: false, text: JSON.stringify({ access_token: "fixture" }) };
  } });
  const config = connection({ proof: { kind: "oauth", clientId: "test", tokenUrl: "https://erp.example.com/token" } });
  const answer = outside.call(config, list, { signing, secret: "fixture" }, { id: "selected-question", body: { id: 7 },
    authorize: async () => { assert.ok(allowed, "Source grant changed"); } });
  await assert.rejects(answer, /Source grant changed/);
  assert.deepEqual(urls, ["https://erp.example.com/token"]);
});

test("an answer's body is JSON as it is, other text as a string, nothing as null", () => {
  const answer = (text: string, type = "application/json", truncated = false): OutsideAnswer => ({ status: 200, headers: { "content-type": type }, text, truncated });
  assert.deepEqual(answerBody(answer("{\"order\":7}")), { order: 7 });
  assert.deepEqual(answerBody(answer("[1,2]", "text/plain")), [1, 2]);
  assert.equal(answerBody(answer("Accepted", "text/plain")), "Accepted");
  assert.equal(answerBody(answer("")), null);
  assert.equal(answerBody(answer("{\"order\":", "application/json", true)), "{\"order\":", "an answer cut at the limit is text");
  assert.equal(operationUrl({ address: "https://erp.example.com/api/" }, list, { q: "a b", skip: null, tags: ["x"] }), "https://erp.example.com/api/orders?q=a+b&tags=%5B%22x%22%5D");
});

test("a request goes only where deliveries may go: not over plain HTTP, not to this machine or a link-local address", async () => {
  const request = (url: string, allowed = { privateNetworks: false, loopback: false }): OutsideRequest => ({ method: "GET", url, headers: {}, timeoutMs: 2000, rules: allowed });
  await assert.rejects(send(request("http://erp.example.com/api")), (error: unknown) => error instanceof Unreachable && /https/.test(error.message));
  await assert.rejects(send(request("https://127.0.0.1/api")), (error: unknown) => error instanceof Unreachable && /own machine/.test(error.message));
  await assert.rejects(send(request("https://169.254.169.254/latest/meta-data")), (error: unknown) => error instanceof Unreachable && /link-local/.test(error.message));
  await assert.rejects(send(request("https://10.0.0.8/api")), (error: unknown) => error instanceof Unreachable && /private network/.test(error.message));
  await assert.rejects(send(request("https://[::ffff:169.254.169.254]/x", { privateNetworks: true, loopback: true })), (error: unknown) => error instanceof Unreachable);
});

test("a missing title stays missing when a provider supplies only a snippet or a URL", () => {
  for (const payload of ["Summary", ["Summary"], { results: [{ hostname: "test.example", url: "https://test.example" }] }]) {
    assert.equal(normalizeSearchItems(payload, 1)[0].title, "");
  }
  assert.equal(normalizeSearchItems({ results: [{ title: "Forecast" }] }, 1)[0].title, "Forecast");
});
