import assert from "node:assert/strict";
import { createServer, request, type Server } from "node:http";
import { connect } from "node:net";
import { Duplex } from "node:stream";
import { test, type TestContext } from "node:test";
import { balancerConfig, haproxyConfig, nginxConfig } from "./balancers.ts";
import { gatewayAdmission } from "./gateway-admission.ts";
import { liveEgress } from "./live-egress.ts";
import { collaborationOf, hashRing, startGateway, stickyKey, type GatewayAnswer } from "./gateway.ts";
import type { Endpoint, Routes } from "./service.ts";

/*
 * The gateway on its own (N5; design, sections 9 and 10), in front of small HTTP servers standing in for the processes
 * of `api` and `collab`: round robin for the API, consistent hashing on the unit for collaboration, a new process sent
 * requests after a reload, one that stops passed over with no request failing (CL-12), WebSockets joined through, and
 * the configurations printed for nginx and HAProxy. With the composed server: apps/api/src/roles.test.ts.
 */

/** A process standing in for api or collab: answers who it is, echoes a body, and upgrades to an echo. */
async function backend(t: TestContext, name: string, window?: number) {
  const seen: string[] = [];
  const connections = new Set<number>();
  const server: Server = createServer(async (incoming, response) => {
    seen.push(incoming.url ?? "");
    connections.add(incoming.socket.remotePort!);
    if (window) response.setHeader("x-workspace-window", String(window));
    const chunks: Buffer[] = [];
    for await (const chunk of incoming) chunks.push(chunk as Buffer);
    response.writeHead(200, { "content-type": "application/json", "x-backend": name }).end(JSON.stringify({ name, url: incoming.url, body: Buffer.concat(chunks).toString(), forwarded: incoming.headers["x-forwarded-for"] }));
  });
  server.on("upgrade", (incoming, socket) => {
    seen.push(`upgrade ${incoming.url}`);
    socket.write("HTTP/1.1 101 Switching Protocols\r\nUpgrade: echo\r\nConnection: Upgrade\r\n\r\n");
    socket.write(`${name}:`);
    socket.pipe(socket);
  });
  const port = await new Promise<number>((resolve) => server.listen(0, "127.0.0.1", () => resolve((server.address() as { port: number }).port)));
  let open = true;
  const stop = () => new Promise<void>((resolve) => { if (!open) return resolve(); open = false; server.closeAllConnections(); server.close(() => resolve()); });
  t.after(stop);
  return { name, seen, connections, endpoint: { node: name, name, address: `127.0.0.1:${port}` } satisfies Endpoint, stop };
}

function call(port: number, path: string, options: { method?: string; body?: string } = {}) {
  return new Promise<{ status: number; body: any; headers: Record<string, unknown> }>((resolve, reject) => {
    const sent = request({ host: "127.0.0.1", port, path, method: options.method ?? "GET", headers: options.body ? { "content-type": "text/plain", "content-length": Buffer.byteLength(options.body) } : {} }, (answer) => {
      const chunks: Buffer[] = [];
      answer.on("data", (chunk: Buffer) => chunks.push(chunk)).on("end", () => {
        const text = Buffer.concat(chunks).toString();
        resolve({ status: answer.statusCode ?? 0, headers: answer.headers, body: text.startsWith("{") ? JSON.parse(text) : text });
      });
    });
    sent.on("error", reject);
    sent.end(options.body);
  });
}

async function gatewayFor(t: TestContext, routes: () => Routes | Promise<Routes>, liveDedicated = false) {
  const gateway = await startGateway({ liveDedicated, routes: async () => routes(), reloadMs: 60_000, passOverMs: 60_000 });
  const port = await gateway.listen(0);
  t.after(() => gateway.close(1000));
  return { gateway, port };
}

test("RT1: gateway credit follows the roster, shares waiting space and frees an aborted request", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const gate = gatewayAdmission();
  const socket = createServer();
  assert.equal(await gate.acquire("a", "send", 1, socket), undefined);
  gate.observe("a", 1);
  gate.observe("b", 1);
  const first = await gate.acquire("a", "send", 1, socket);
  const second = await gate.acquire("b", "send", 1, socket);
  assert.ok(first && second);
  assert.equal(gate.pressure("a", "send"), 1);
  assert.equal(gate.pressure("a", "read"), 0.25);
  const ahead = gate.acquire("a", "send", 1, socket);
  const ready = gate.acquire("b", "send", 1, socket);
  assert.equal(await gate.acquire("a", "send", 1, socket), false);
  const reader = await gate.acquire("a", "read", 1, socket);
  assert.ok(reader);
  const marking = await gate.acquire("a", "mark", 1, socket);
  const searching = await gate.acquire("a", "search", 1, socket);
  assert.ok(marking && searching);
  const nextRead = gate.acquire("a", "read", 1, socket);
  const mark = gate.acquire("a", "mark", 1, socket);
  assert.equal(await gate.acquire("a", "search", 1, socket), false);
  reader();
  const readTurn = await nextRead;
  assert.ok(readTurn);
  readTurn();
  marking();
  const markTurn = await mark;
  assert.ok(markTurn);
  markTurn();
  searching();
  second();
  second();
  const resumed = await ready;
  assert.ok(resumed);
  socket.emit("close");
  assert.equal(await ahead, false);
  assert.equal(await gate.acquire("a", "send", 9 * 1024 * 1024, socket), false);
  const expires = gate.acquire("b", "send", 1, socket);
  t.mock.timers.tick(1000);
  assert.equal(await expires, false);
  const removed = gate.acquire("b", "send", 1, socket);
  gate.retain(new Set(["a"]));
  assert.equal(await removed, false);
  assert.equal(gate.pressure("b", "send"), 0);
  const more = gate.acquire("a", "send", 1, socket);
  gate.observe("a", 2);
  assert.equal(gate.pressure("a", "send"), 1);
  const turn = await more;
  assert.ok(turn);
  turn();
  resumed();
  first();
});

test("RT1: a queued write keeps its original body and cannot block a read", async t => {
  const seen: string[] = [];
  let resume!: () => void;
  const hold = new Promise<void>(resolve => { resume = resolve; });
  const server = createServer(async (incoming, response) => {
    let body = "";
    for await (const chunk of incoming) body += chunk;
    seen.push(body);
    if (body === "first") await hold;
    response.writeHead(200, { "x-workspace-window": "1" }).end(body);
  });
  const port = await new Promise<number>(resolve => server.listen(0, "127.0.0.1", () => resolve((server.address() as { port: number }).port)));
  t.after(() => { resume(); server.closeAllConnections(); server.close(); });
  const api = [{ node: "api", name: "api", address: "127.0.0.1:" + port }];
  const { gateway, port: entry } = await gatewayFor(t, () => ({ api, collab: [] }));
  const post = (op: string, body: string) => call(entry, "/workspace-api/capabilities/" + op, { method: "POST", body });
  await post("write", "probe");
  const first = post("write", "first");
  await t.waitFor(() => assert.ok(seen.includes("first")));
  const next = post("write?nonce=1", "second");
  await t.waitFor(() => assert.equal(gateway.stats().inFlight, 2));
  assert.equal((await post("read", "lookup")).body, "lookup");
  assert.deepEqual(seen, ["probe", "first", "lookup"]);
  resume();
  assert.equal((await first).body, "first");
  assert.equal((await next).body, "second");
  assert.deepEqual(seen, ["probe", "first", "lookup", "second"]);
});

test("RT1: an unpinned read can use an idle peer without changing a write owner", async t => {
  let resume!: () => void;
  const hold = new Promise<void>(resolve => { resume = resolve; });
  let started = false;
  const first = createServer(async (incoming, response) => {
    incoming.resume();
    if (incoming.url?.endsWith("/write")) { started = true; await hold; }
    response.writeHead(200, { "x-workspace-window": "1" }).end("primary");
  });
  const port = await new Promise<number>(resolve => first.listen(0, "127.0.0.1", () => resolve((first.address() as { port: number }).port)));
  t.after(() => { resume(); first.closeAllConnections(); first.close(); });
  const peer = await backend(t, "other", 1);
  const primary = { node: "primary", name: "api", address: "127.0.0.1:" + port };
  const gateway = await startGateway({
    routes: async () => ({ api: [primary, peer.endpoint], collab: [] }),
    apiAffinity: request => request.url?.endsWith("/read") ? undefined : "room",
    affinityNode: primary.node, affinityLimit: 1,
  });
  t.after(() => gateway.close(1000));
  const entry = await gateway.listen(0);
  const post = (name: string) => call(entry, "/workspace-api/capabilities/" + name, { method: "POST", body: "{}" });
  await post("probe");
  await post("read");
  const write = post("write");
  await t.waitFor(() => assert.ok(started));
  assert.equal((await post("read")).body.name, "other");
  assert.equal((await post("read")).body.name, "other");
  assert.equal((await post("probe")).body, "primary");
  resume();
  assert.equal((await write).body, "primary");
});

test("RT1: one refused capability does not send another write or displace its owner", async t => {
  let refused = true;
  const server = createServer((incoming, response) => {
    incoming.resume();
    response.setHeader("x-workspace-window", "1");
    if (refused) response.writeHead(503, { "x-workspace-admission": "refused", "retry-after": "1" }).end('{"admitted":false}');
    else response.end('{"admitted":true}');
  });
  const port = await new Promise<number>(resolve => server.listen(0, "127.0.0.1", () => resolve((server.address() as { port: number }).port)));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const other = await backend(t, "backup");
  const preferred = { node: "api", name: "api", address: "127.0.0.1:" + port };
  const gateway = await startGateway({
    routes: async () => ({ api: [preferred, other.endpoint], collab: [] }),
    apiAffinity: () => "room", affinityNode: preferred.node, affinityLimit: 1,
  });
  t.after(() => gateway.close(1000));
  const entry = await gateway.listen(0);
  const write = () => call(entry, "/workspace-api/capabilities/test.write", { method: "POST", body: "{}" });
  const answer = await write();
  assert.equal(answer.status, 503);
  assert.equal(answer.body.admitted, false);
  assert.equal(answer.headers["retry-after"], "1");
  assert.equal(answer.headers["x-workspace-window"], undefined);
  assert.equal(gateway.stats().routes.api.passedOver, 0);
  refused = false;
  assert.equal((await write()).body.admitted, true);
  assert.deepEqual(other.seen, []);
});

test("RT1: independent gateways agree on write owners and preserve the body across failover", async t => {
  const a = await backend(t, "a"), b = await backend(t, "b"), c = await backend(t, "c");
  const backends = [a, b, c];
  const ports: number[] = [];
  for (const order of [backends, [...backends].reverse()]) {
    const gateway = await startGateway({
      routes: async () => ({ api: order.map(item => item.endpoint), collab: [] }),
      apiAffinity: (request, body) => request.url === "/write" ? body.toString() : undefined,
      affinityLimit: 2, reloadMs: 60_000, passOverMs: 60_000,
    });
    t.after(() => gateway.close(1000));
    ports.push(await gateway.listen(0));
  }
  const write = async (port: number, body: string) => {
    const reply = await call(port, "/write", { method: "POST", body });
    assert.equal(reply.body.body, body);
    return reply.body.name as string;
  };
  const owners = new Set<string>();
  for (let i = 0; i < 24; i++) {
    const room = "room-" + i;
    const owner = await write(ports[0], room);
    assert.equal(await write(ports[1], room), owner);
    owners.add(owner);
  }
  assert.equal(owners.size, 2);
  const general = new Set<string>();
  for (let i = 0; i < 3; i++) general.add((await call(ports[0], "/read")).body.name);
  assert.equal(general.size, 3);
  for (const server of backends) if (owners.has(server.name)) await server.stop();
  assert.ok(!owners.has(await write(ports[0], "room-1")));
});

test("RT1: buffered writes follow the preferred node only while ready and retry on connection failure", async t => {
  const near = await backend(t, "near"), other = await backend(t, "other");
  let api = [other.endpoint, near.endpoint];
  const gateway = await startGateway({
    routes: async () => ({ api, collab: [] }),
    apiAffinity: (request, body) => request.url === "/write" ? body.toString() : undefined,
    affinityLimit: 1, affinityNode: near.endpoint.node, reloadMs: 60_000, passOverMs: 60_000,
  });
  t.after(() => gateway.close(1000));
  const port = await gateway.listen(0);
  const write = async (body: string) => {
    const reply = await call(port, "/write", { method: "POST", body });
    assert.equal(reply.body.body, body);
    return reply.body.name;
  };
  assert.equal(await write("first"), near.name);
  assert.equal(await write("same upstream"), near.name);
  assert.equal(near.connections.size, 1);
  assert.notEqual((await call(port, "/read")).body.name, (await call(port, "/read")).body.name);
  api = [other.endpoint];
  await gateway.reload();
  assert.equal(await write("draining"), other.name);
  api = [near.endpoint, other.endpoint];
  await gateway.reload();
  assert.equal(await write("ready"), near.name);
  await near.stop();
  assert.equal(await write("unreachable"), other.name);
});

test("a unit's requests of collaboration are found in the path or the query; others are not collaboration's", () => {
  assert.deepEqual(collaborationOf("/universer-api/snapshot/2/unit/sheet-1/rev/4"), { unit: "sheet-1" });
  assert.deepEqual(collaborationOf("/universer-api/authz/sheet/object/doc_9/allowed"), { unit: "doc_9" });
  assert.deepEqual(collaborationOf("/universer-api/history/u_7/list"), { unit: "u_7" });
  assert.deepEqual(collaborationOf("/universer-api/snapshot/-/units/recover"), {});
  assert.deepEqual(collaborationOf("/universer-api/exchange/task/t1?unitID=abc"), { unit: "abc" });
  assert.deepEqual(collaborationOf("/universer-api/comb/connect"), {});
  // The editors name their unit in a session's ticket and WebSocket (N4), so the session reaches the unit's process.
  assert.deepEqual(collaborationOf("/universer-api/user/session-ticket?unitID=doc_9"), { unit: "doc_9" });
  assert.deepEqual(collaborationOf("/universer-api/comb/connect?unitID=doc_9&sessionTicket=t1"), { unit: "doc_9" });
  assert.deepEqual(collaborationOf("/universer-api/user/list"), {});
  assert.equal(collaborationOf("/workspace-api/files"), undefined);
  assert.equal(collaborationOf("/"), undefined);
});

test("what names no unit is kept together by who asks: the session, else the token, else the address", () => {
  assert.equal(stickyKey({ cookie: "theme=dark; ow_session=abc123; x=1" }, "10.0.0.9"), "abc123");
  assert.equal(stickyKey({ cookie: "__Host-ow_session=s2" }, "10.0.0.9"), "s2");
  assert.equal(stickyKey({ authorization: "Bearer t" }, "10.0.0.9"), "Bearer t");
  assert.equal(stickyKey({}, "10.0.0.9"), "10.0.0.9");
});

test("consistent hashing keeps a unit on one process, and a process that joins or leaves moves only its share", () => {
  const endpoints = ["a", "b", "c", "d"].map((name) => ({ node: name, name, address: `10.0.0.${name.charCodeAt(0)}:3010` }));
  const before = hashRing(endpoints);
  const units = Array.from({ length: 2000 }, (_, index) => `unit-${index}`);
  const owner = (ring: ReturnType<typeof hashRing>, unit: string) => ring.order(unit)[0].node;
  assert.equal(owner(before, "unit-7"), owner(hashRing([...endpoints].reverse()), "unit-7"), "the order the roster lists them in does not matter");
  const shares = new Map<string, number>();
  for (const unit of units) shares.set(owner(before, unit), (shares.get(owner(before, unit)) ?? 0) + 1);
  for (const share of shares.values()) assert.ok(share > 300 && share < 700, `each holds about a quarter: ${[...shares.values()]}`);
  const grown = hashRing([...endpoints, { node: "e", name: "e", address: "10.0.0.101:3010" }]);
  const moved = units.filter((unit) => owner(before, unit) !== owner(grown, unit));
  assert.ok(moved.every((unit) => owner(grown, unit) === "e"), "only to the new one");
  assert.ok(moved.length > 250 && moved.length < 600, `about a fifth moves: ${moved.length}`);
  const shrunk = hashRing(endpoints.filter((endpoint) => endpoint.node !== "b"));
  assert.ok(units.filter((unit) => owner(before, unit) !== "b").every((unit) => owner(before, unit) === owner(shrunk, unit)), "only b's units move");
  assert.deepEqual(new Set(before.order("unit-1").map((endpoint) => endpoint.node)), new Set(["a", "b", "c", "d"]), "the others follow, each once");
});

test("the API round robin, collaboration by its unit, and the gateway's own health", async (t) => {
  const [a, b, c] = await Promise.all([backend(t, "a"), backend(t, "b"), backend(t, "c")]);
  const { port } = await gatewayFor(t, () => ({ api: [a.endpoint, b.endpoint], collab: [b.endpoint, c.endpoint] }));
  const names = [];
  for (let index = 0; index < 6; index += 1) names.push((await call(port, "/workspace-api/files")).body.name);
  assert.deepEqual(new Set(names), new Set(["a", "b"]));
  assert.equal(names.filter((name) => name === "a").length, 3, "taken in turn");
  const unit = new Set<string>();
  for (let index = 0; index < 5; index += 1) unit.add((await call(port, `/universer-api/snapshot/2/unit/sheet-42/rev/${index}`)).body.name);
  assert.equal(unit.size, 1, "every request of one unit reaches one process");
  assert.ok(["b", "c"].includes([...unit][0]));
  const echoed = await call(port, "/workspace-api/capabilities/x", { method: "POST", body: "hello" });
  assert.deepEqual([echoed.status, echoed.body.body, echoed.body.forwarded], [200, "hello", "127.0.0.1"]);
  assert.deepEqual((await call(port, "/workspace-api/health/ready")).body, { ready: true });
  assert.ok(!a.seen.includes("/workspace-api/health/ready"), "answered by the gateway itself");
});

test("CL-12: a process that joins is sent requests after a reload, and one that stops or leaves costs no request", async (t) => {
  const [a, b, c] = await Promise.all([backend(t, "a"), backend(t, "b"), backend(t, "c")]);
  let routes: Routes = { api: [a.endpoint, b.endpoint], collab: [a.endpoint, b.endpoint] };
  const { gateway, port } = await gatewayFor(t, () => routes);
  // c joins: in the roster, it is sent requests once the gateway read it, with no configuration.
  routes = { api: [a.endpoint, b.endpoint, c.endpoint], collab: [a.endpoint, b.endpoint, c.endpoint] };
  await gateway.reload();
  const reached = new Set<string>();
  for (let index = 0; index < 6; index += 1) reached.add((await call(port, "/workspace-api/session")).body.name);
  assert.ok(reached.has("c"));
  // a stops before the roster says so: its requests, with a body or without, go to the next process.
  await a.stop();
  for (let index = 0; index < 12; index += 1) {
    const answer = await call(port, index % 2 ? "/workspace-api/session" : "/universer-api/changeset/unit/sheet-a", index % 3 ? {} : { method: "POST", body: `change ${index}` });
    assert.equal(answer.status, 200, JSON.stringify(answer.body));
    assert.notEqual(answer.body.name, "a");
  }
  // b leaves the roster (drained or removed): nothing more is sent to it.
  routes = { api: [c.endpoint], collab: [c.endpoint] };
  await gateway.reload();
  const before = b.seen.length;
  for (let index = 0; index < 4; index += 1) assert.equal((await call(port, "/workspace-api/session")).body.name, "c");
  assert.equal(b.seen.length, before);
  // Nobody to send to: refused with a reason and when to try again.
  routes = { api: [], collab: [] };
  await gateway.reload();
  const none = await call(port, "/workspace-api/session");
  assert.deepEqual([none.status, none.body.code, none.headers["retry-after"]], [503, "unavailable", "1"]);
  assert.equal((await call(port, "/workspace-api/health/ready")).status, 503);
});

test("CL-12 with the bus: the gateway reads the roster again as soon as it is told it changed, not at its next reload", async (t) => {
  const [a, b] = await Promise.all([backend(t, "a"), backend(t, "b")]);
  let routes: Routes = { api: [a.endpoint], collab: [a.endpoint] };
  let tell: (() => void) | undefined;
  let stopped = false;
  // The roster is read every minute here, so that only a change it is told of can make it read again in time.
  const gateway = await startGateway({
    routes: async () => routes, reloadMs: 60_000, passOverMs: 60_000,
    watch(changed) { tell = changed; return () => { stopped = true; }; },
  });
  const port = await gateway.listen(0);
  t.after(() => gateway.close(1000));
  const names = async (count: number) => {
    const seen = new Set<string>();
    for (let index = 0; index < count; index += 1) seen.add((await call(port, "/workspace-api/session")).body.name);
    return [...seen].sort();
  };
  routes = { api: [a.endpoint, b.endpoint], collab: [a.endpoint, b.endpoint] };
  assert.deepEqual(await names(4), ["a"], "not read again yet");
  tell!();
  for (const deadline = Date.now() + 2_000; gateway.current().api.length < 2 && Date.now() < deadline;) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.deepEqual(await names(4), ["a", "b"], "b joined and is sent requests at once");
  routes = { api: [b.endpoint], collab: [b.endpoint] };
  tell!();
  for (const deadline = Date.now() + 2_000; gateway.current().api.length > 1 && Date.now() < deadline;) await new Promise((resolve) => setTimeout(resolve, 10));
  const before = a.seen.length;
  assert.deepEqual(await names(4), ["b"], "a was removed and is sent nothing more");
  assert.equal(a.seen.length, before);
  await gateway.close(0);
  assert.equal(stopped, true, "a gateway that closes stops following the roster");
});

test("a reload requested during a roster read waits for the newly joined API", async (t) => {
  const member = await backend(t, "joining");
  const empty: Routes = { api: [], collab: [] };
  let read = async () => empty;
  const { gateway, port } = await gatewayFor(t, () => read());

  let release!: () => void;
  read = () => new Promise(resolve => { release = () => resolve(empty); });
  const previous = gateway.reload();
  read = async () => {
    await new Promise(resolve => setImmediate(resolve));
    return { api: [member.endpoint], collab: [] };
  };
  const joined = gateway.reload().then(() => gateway.current().api);
  release();
  await previous;
  assert.deepEqual(await joined, [member.endpoint]);
  assert.equal((await call(port, "/workspace-api/session")).body.name, "joining");
});

test("a WebSocket is upgraded at the process its path routes to and joined through", async (t) => {
  const [a, b] = await Promise.all([backend(t, "a"), backend(t, "b")]);
  const { port } = await gatewayFor(t, () => ({ api: [a.endpoint], collab: [b.endpoint] }));
  const exchange = (path: string) => new Promise<string>((resolve, reject) => {
    const socket = connect(port, "127.0.0.1", () => socket.write(`GET ${path} HTTP/1.1\r\nHost: work.example.com\r\nConnection: Upgrade\r\nUpgrade: echo\r\n\r\n`));
    let text = "";
    socket.on("data", (chunk) => {
      text += chunk.toString();
      if (text.includes("\r\n\r\n") && !text.includes("ping")) socket.write("ping");
      if (text.endsWith("ping")) { socket.destroy(); resolve(text); }
    }).on("error", reject);
  });
  const live = await exchange("/workspace-api/live");
  assert.match(live, /^HTTP\/1\.1 101/);
  assert.ok(live.endsWith("a:ping"), live);
  assert.ok((await exchange("/universer-api/comb/connect")).endsWith("b:ping"));
});

test("the gateway tells how each request was answered, and what it holds when asked, for its metrics (N7)", async (t) => {
  const [a, b, c] = await Promise.all([backend(t, "a"), backend(t, "b"), backend(t, "c")]);
  const answers: GatewayAnswer[] = [];
  const gateway = await startGateway({ routes: async () => ({ api: [a.endpoint, b.endpoint], collab: [c.endpoint] }), reloadMs: 60_000, passOverMs: 60_000, onAnswered: (answer) => answers.push(answer) });
  const port = await gateway.listen(0);
  t.after(() => gateway.close(1000));
  assert.ok(gateway.stats().rosterReadAt > 0, "the roster was read as it started");
  await a.stop();
  // Two calls: one of them tries the stopped process first and is sent again to the other.
  for (let index = 0; index < 2; index += 1) assert.equal((await call(port, "/workspace-api/session")).status, 200);
  await call(port, "/universer-api/snapshot/2/unit/sheet-1/rev/1");
  await call(port, "/workspace-api/health/live");
  for (let tries = 0; tries < 50 && answers.length < 4; tries += 1) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.deepEqual(answers.map(({ role, status }) => [role, status]), [["api", 200], ["api", 200], ["collab", 200], ["gateway", 200]]);
  assert.deepEqual(answers.map((answer) => answer.attempts).slice(0, 2).sort(), [1, 2], "the one that met the stopped process was sent twice");
  assert.ok(answers.every((answer) => answer.seconds >= 0 && answer.seconds < 5));
  assert.deepEqual(gateway.stats().routes, { api: { routable: 1, passedOver: 1 }, collab: { routable: 1, passedOver: 0 }, live: { routable: 0, passedOver: 0 } });
  // A WebSocket joined through is counted by its role while it is open.
  const socket = connect(port, "127.0.0.1", () => socket.write("GET /universer-api/comb/connect?unitID=sheet-1 HTTP/1.1\r\nHost: work.example.com\r\nConnection: Upgrade\r\nUpgrade: echo\r\n\r\n"));
  await new Promise<void>((resolve) => socket.once("data", () => resolve()));
  assert.deepEqual(gateway.stats().sockets, { api: 0, collab: 1, live: 0 });
  socket.destroy();
  for (let tries = 0; tries < 50 && gateway.stats().sockets.collab; tries += 1) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.deepEqual([gateway.stats().sockets.collab, gateway.stats().inFlight, gateway.stats().closing], [0, 0, false]);
});

test("RT1: live shards balance concurrent upgrades and replace a disconnected peer after reload", async t => {
  const sockets: ReturnType<typeof connect>[] = [];
  t.after(() => { for (const socket of sockets) socket.destroy(); });
  const api = await backend(t, "api");
  const first = await backend(t, "first");
  const second = await backend(t, "second");
  const routes: Routes = { api: [api.endpoint], collab: [], live: [first.endpoint, second.endpoint] };
  const { gateway, port } = await gatewayFor(t, () => routes);
  async function open() {
    const socket = connect(port, "127.0.0.1", () => socket.write("GET /workspace-api/live HTTP/1.1\r\nHost: work.example.com\r\nConnection: Upgrade\r\nUpgrade: echo\r\n\r\n"));
    sockets.push(socket);
    let data = "";
    const name = await new Promise<string>((resolve, reject) => {
      socket.once("error", reject);
      socket.on("data", chunk => {
        data += chunk.toString();
        const match = /\r\n\r\n(\w+):/.exec(data);
        if (match) resolve(match[1]);
      });
    });
    return { socket, name };
  }
  const peers = await Promise.all(Array.from({ length: 6 }, open));
  assert.equal(peers.filter(peer => peer.name === "first").length, 3);
  assert.equal(peers.filter(peer => peer.name === "second").length, 3);
  for (const peer of peers) if (peer.name === "second") peer.socket.destroy();
  await t.waitFor(() => assert.equal(gateway.stats().sockets.live, 3));
  routes.live = [{ ...second.endpoint }, { ...first.endpoint }];
  await gateway.reload();
  assert.deepEqual((await Promise.all([open(), open(), open()])).map(peer => peer.name), ["second", "second", "second"]);
  assert.match(nginxConfig(routes), /upstream workspace_live \{\s+least_conn;/);
  assert.match(haproxyConfig(routes), /backend workspace_live\s+balance leastconn/);
  // The same accounting applies when Live runs on the APIs themselves.
  routes.live = [];
  routes.api = [first.endpoint, second.endpoint];
  await gateway.reload();
  const fallback = await Promise.all([open(), open(), open(), open()]);
  assert.equal(fallback.filter(peer => peer.name === "first").length, 2);
  for (const peer of fallback) if (peer.name === "first") peer.socket.destroy();
  await t.waitFor(() => assert.equal(gateway.stats().sockets.api, 2));
  await call(port, "/read");
  assert.deepEqual((await Promise.all([open(), open()])).map(peer => peer.name), ["first", "first"]);
});

test("RT1: a dedicated live route never spills over to a ready API", async t => {
  const api = await backend(t, "api");
  const live = await backend(t, "live");
  const routes: Routes = { api: [api.endpoint], collab: [], live: [live.endpoint] };
  const { gateway, port } = await gatewayFor(t, () => routes, true);
  assert.equal((await call(port, "/workspace-api/live")).body.name, "live");
  await live.stop();
  assert.equal((await call(port, "/workspace-api/live?resume=1")).status, 503);
  routes.live = [];
  await gateway.reload();
  assert.equal((await call(port, "/workspace-api/live")).status, 503);
  assert.equal((await call(port, "/workspace-api/live/other")).body.name, "api");
});

test("RT1: only the live channel uses the dedicated pool and falls back to API after a refusal or withdrawal", async t => {
  const api = await backend(t, "api");
  const live = await backend(t, "live");
  const routes: Routes = { api: [api.endpoint], collab: [], live: [live.endpoint] };
  const { gateway, port } = await gatewayFor(t, () => routes);
  assert.equal((await call(port, "/workspace-api/live?resume=1")).body.name, "live");
  assert.equal((await call(port, "/workspace-api/live/other")).body.name, "api");
  const socket = connect(port, "127.0.0.1", () => socket.write("GET /workspace-api/live HTTP/1.1\r\nHost: work.example.com\r\nConnection: Upgrade\r\nUpgrade: echo\r\n\r\n"));
  await new Promise<void>(resolve => socket.once("data", () => resolve()));
  assert.equal(gateway.stats().sockets.live, 1);
  socket.destroy();
  assert.match(nginxConfig(routes), /location = \/workspace-api\/live /);
  assert.match(haproxyConfig(routes), /use_backend workspace_live if/);
  assert.match(nginxConfig(routes), /server \S+ backup;/);
  assert.match(haproxyConfig(routes), /server fallback-\S+ \S+ backup check/);
  await live.stop();
  assert.equal((await call(port, "/workspace-api/live")).body.name, "api");
  routes.live = [];
  await gateway.reload();
  assert.equal(gateway.stats().routes.live.routable, 0);
  assert.equal((await call(port, "/workspace-api/live")).body.name, "api");
});

test("nginx and HAProxy are given the same routes: round robin, the unit hashed consistently, the next process on failure", () => {
  const routes: Routes = {
    api: [{ node: "n1", name: "web 1", address: "10.0.0.1:3010" }, { node: "n2", name: "web-2", address: "10.0.0.2:3010" }],
    collab: [{ node: "n1", name: "web 1", address: "10.0.0.1:3012" }, { node: "n1", name: "web 1", address: "10.0.0.1:3013" }],
  };
  const at = new Date("2026-11-25T00:00:00Z");
  const nginx = nginxConfig(routes, { at });
  assert.match(nginx, /upstream workspace_api \{\n {4}server 10\.0\.0\.1:3010 max_fails=1 fail_timeout=5s;  # web-1\n {4}server 10\.0\.0\.2:3010/);
  assert.match(nginx, /upstream workspace_collab \{\n {4}hash \$workspace_unit consistent;\n {4}server 10\.0\.0\.1:3012 .*# web-1-3012\n {4}server 10\.0\.0\.1:3013/);
  assert.match(nginx, /location \/universer-api\/ \{\n {8}proxy_pass http:\/\/workspace_collab;/);
  assert.match(nginx, /proxy_next_upstream error timeout http_502 http_503;/);
  assert.match(nginx, /2026-11-25T00:00:00\.000Z/);
  const haproxy = haproxyConfig(routes, { at, listen: "8080" });
  assert.match(haproxy, /bind :8080/);
  assert.match(haproxy, /backend workspace_api\n {4}balance roundrobin/);
  assert.match(haproxy, /server web-1 10\.0\.0\.1:3010 check/);
  assert.match(haproxy, /balance hash var\(txn\.unit\)\n {4}hash-type consistent/);
  assert.match(haproxy, /option httpchk GET \/workspace-api\/health\/ready/);
  // Where api and collab share their processes, collaboration goes to the api processes; with none, nothing is up.
  assert.match(balancerConfig("nginx", { api: routes.api, collab: [] }, { at }), /hash \$workspace_unit consistent;\n {4}server 10\.0\.0\.1:3010/);
  assert.match(balancerConfig("nginx", { api: [], collab: [] }, { at }), /server 127\.0\.0\.1:9 down;/);
});

test("RT1: a busy route can queue recent throughput without taking the read reserve", async t => {
  let now = 0;
  const gate = gatewayAdmission(() => now);
  gate.observe("a", 2);
  const socket = createServer();
  t.after(() => { socket.emit("close"); });
  const acquire = () => gate.acquire("a", "send", 1, socket);
  const first = await acquire();
  assert.ok(first);
  for (let i = 0; i < 4; i++) {
    const turn = await acquire();
    assert.ok(turn);
    turn(true);
  }
  const second = await acquire();
  assert.ok(second);
  const waiting = Array.from({ length: 4 }, acquire);
  assert.equal(await acquire(), false);
  const reader = await gate.acquire("a", "read", 1, socket);
  assert.ok(reader);
  reader();
  first(true);
  const oldest = await waiting[0];
  assert.ok(oldest);
  // The next turn moves into the regular window when the head leaves.
  // It must free overflow even though it has not itself run yet.
  waiting.push(acquire());
  second(true);
  const next = await waiting[1];
  assert.ok(next);
  now = 1000;
  assert.equal(await acquire(), false);
  oldest();
  next();
  const third = await waiting[2], fourth = await waiting[3];
  assert.ok(third && fourth);
  third();
  const replacement = await waiting[4];
  assert.ok(replacement);
  fourth();
  replacement();
});

test("RT1: a shared Live destination spreads bursts and releases control and closing streams", t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let now = 0;
  const attach = liveEgress(() => now);
  function stream() {
    return Duplex.from(async function* (chunks) { yield* chunks; });
  }
  function link(ip: string) {
    const upstream = stream(), socket = stream();
    attach(ip, upstream, socket);
    return { upstream, socket };
  }
  const links = Array.from({ length: 512 }, () => link("shared"));
  const other = link("other");
  t.after(() => {
    for (const { upstream, socket } of [...links, other]) {
      upstream.destroy();
      socket.destroy();
    }
  });
  const frame = Buffer.alloc(512);
  for (const { upstream } of links) upstream.emit("data", frame);
  other.upstream.emit("data", frame);
  assert.equal(other.socket.writableCorked, 0);
  assert.equal(links[0].socket.writableCorked, 0);
  const last = links.at(-1)!;
  last.upstream.emit("data", frame);
  assert.equal(last.socket.writableCorked, 1);
  last.upstream.emit("data", Buffer.alloc(32));
  assert.equal(last.socket.writableCorked, 0);
  const probe = links[450];
  probe.socket.emit("data", Buffer.alloc(6));
  assert.equal(probe.socket.writableCorked, 1);
  probe.socket.emit("data", Buffer.alloc(36));
  assert.equal(probe.socket.writableCorked, 0);
  probe.upstream.emit("data", frame);
  assert.equal(probe.socket.writableCorked, 0);
  probe.upstream.emit("data", frame);
  assert.equal(probe.socket.writableCorked, 1);
  links[500].upstream.emit("end");
  assert.equal(links[500].socket.writableCorked, 0);
  now = 2;
  t.mock.timers.tick(2);
  assert.equal(links[33].socket.writableCorked, 0);
  assert.equal(links[400].socket.writableCorked, 1);
  now = 1501;
  t.mock.timers.tick(2);
  assert.ok(links.every(({ socket }) => !socket.writableCorked));
});
