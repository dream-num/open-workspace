import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { createServer } from "node:net";
import { test } from "node:test";
import { parseJoinToken, type ClusterRole } from "@open-workspace/core/cluster";
import type { ExecutionContext } from "@open-workspace/core/context";
import { searchReplicas } from "../search-replicas.ts";
import { memoryAudit } from "../audit.ts";
import { createMemoryBus } from "../bus/bus.ts";
import { createNotices, type Notices } from "../bus/notices.ts";
import { sealer } from "../config/secrets.ts";
import { callNode, startAgent, startMember, type NodeIdentity } from "./control.ts";
import { makeJoinRequest, openJoinAnswer } from "./join.ts";
import { memoryCluster } from "./repository.ts";
import { createClusterService } from "./service.ts";
import { makeNodeKeys } from "./x509.ts";

/*
 * Machines speaking over TLS with certificates on both sides (N2): an `api` machine's control listener keeps a
 * `media` machine's row alive, the `api` calls the `media` machine at its own address through the roster (CL-03), and
 * a machine removed while it runs is refused at once by the listener and stops at its next heartbeat (CL-04); with the
 * roster's changes told on the bus, the removed machine stops at once and an optional service refuses it at once too.
 */

const olga: ExecutionContext = { workspace: "default", actor: { id: "olga", name: "Olga", kind: "person" }, scopes: ["read", "write", "admin"], channel: "http", requestId: "r1" };
const FEATURES = ["drive"];

const freePort = () => new Promise<number>((resolve, reject) => {
  const server = createServer().once("error", reject).listen(0, "127.0.0.1", () => {
    const { port } = server.address() as { port: number };
    server.close(() => resolve(port));
  });
});

async function cluster(t: test.TestContext, options: { notices?: Notices } = {}) {
  const repository = memoryCluster();
  const service = createClusterService({
    repository, audit: memoryAudit(), sealer: sealer(randomBytes(32)), version: "1.0.0", features: FEATURES,
    stores: { database: "postgres", objects: "s3", bus: "redis" }, handOver: () => ({ WORKSPACE_DATABASE: "postgres" }), ...options,
  });
  // The first machine, as `init` makes it: it holds the stores and runs the control listener.
  const keys = makeNodeKeys();
  const port = await freePort();
  const control = `127.0.0.1:${port}`;
  const first = await service.registerFirst({ name: "api-1", roles: ["api", "collab", "worker"], address: control, publicKey: keys.publicKey });
  const api: NodeIdentity = {
    cluster: first.cluster.id, node: first.node.id, name: "api-1", roles: first.node.roles, address: control,
    certificate: first.node.certificate, privateKey: keys.privateKey, authority: first.authority, control: [],
  };
  const member = await startMember({ cluster: service, identity: api, listen: { host: "127.0.0.1", port } });
  t.after(() => member.close());
  const join = async (roles: ClusterRole[], name: string, address = "127.0.0.1:4999") => {
    const token = parseJoinToken((await service.createToken(olga, { roles })).token)!;
    const made = makeJoinRequest(token, { name, roles, address, version: "1.0.0", features: FEATURES });
    const answer = await service.join(made.request);
    const given = openJoinAnswer(answer, token, made.request.claims, made.exchangeKey);
    const identity: NodeIdentity = {
      cluster: answer.cluster, node: answer.node, name, roles, address: made.request.claims.address, certificate: answer.certificate,
      privateKey: made.privateKey, authority: answer.authority, control: given.control,
    };
    return { identity, given };
  };
  return { service, api, control, join, repository };
}

for (const retiring of ["drain", "close"] as const) test(`a slow heartbeat cannot undo a member's ${retiring}`, async (t) => {
  const { service, repository, api } = await cluster(t);
  const entries = [{ role: "api" as const, address: api.address }];
  await service.serve(api.node, "other", entries);
  let hold = false, entered!: () => void, release!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; });
  const resume = new Promise<void>(resolve => { release = resolve; });
  const member = await startMember({
    cluster: { ...service, async serve(...args) {
      if (hold) { hold = false; entered(); await resume; }
      await service.serve(...args);
    } },
    identity: api, serves: { process: "retiring", entries },
  });
  t.after(() => { release(); return member.close(); });
  if (retiring === "close") await member.drain();
  hold = true;
  const beat = member.beat();
  await started;
  const retired = member[retiring]();
  await new Promise(resolve => setImmediate(resolve));
  release();
  await Promise.all([beat, retired]);
  const endpoints = (await repository.endpoints()).map(row => [row.process, row.state]).sort();
  assert.deepEqual(endpoints, retiring === "drain" ? [["other", "ready"], ["retiring", "draining"]] : [["other", "ready"]]);
});

test("CL-03: a media machine joins, keeps its row through a control listener, and a call from an api machine through it works", async (t) => {
  const { service, api, join } = await cluster(t);
  const { identity, given } = await join(["media"], "media-1");
  assert.deepEqual(given.environment, {}, "no database, object store or secret key");
  let removed = false;
  const rooms: unknown[] = [];
  const agent = await startAgent({
    identity, listen: { host: "127.0.0.1", port: 0 }, load: () => ({ rooms: rooms.length }), removed: () => { removed = true; },
    handlers: { "/media/rooms": (input) => { rooms.push(input); return { room: `room-${rooms.length}` }; } },
  });
  t.after(() => agent.close());
  // The api picks the media machine from the roster and calls it at its address, pinned to the machine it chose.
  const [media] = await service.routable("media");
  assert.equal(media.id, identity.node);
  const reached = await callNode<{ room: string }>(api, `127.0.0.1:${agent.port}`, "/media/rooms", { call: "c1" }, { node: media.id });
  assert.deepEqual([reached.status, reached.body], [200, { room: "room-1" }]);
  assert.equal((await service.view()).nodes.find((node) => node.id === identity.node)?.load.rooms, 0, "its load came with its heartbeat");
  await agent.beat();
  assert.equal((await service.view()).nodes.find((node) => node.id === identity.node)?.load.rooms, 1);

  // Another machine without the stores cannot call it, nor can anyone whose certificate the authority did not sign.
  const other = await join(["recorder"], "recorder-1");
  const refused = await callNode(other.identity, `127.0.0.1:${agent.port}`, "/media/rooms", {}, { node: media.id });
  assert.equal(refused.status, 403);
  const stranger = { ...api, ...makeNodeKeys() };
  await assert.rejects(callNode({ ...stranger, certificate: api.certificate }, `127.0.0.1:${agent.port}`, "/media/rooms", {}));
  // A machine that answers with another machine's certificate is not the one called.
  await assert.rejects(callNode(api, `127.0.0.1:${agent.port}`, "/media/rooms", {}, { node: other.identity.node }), /is not/);
  assert.equal(removed, false);
});

test("CL-04: a machine removed while it runs is refused at once by the control listener, and stops at its next heartbeat", async (t) => {
  const { service, control, join } = await cluster(t);
  const { identity } = await join(["media"], "media-2");
  let removed = false;
  const agent = await startAgent({ identity, listen: { host: "127.0.0.1", port: 0 }, handlers: {}, removed: () => { removed = true; } });
  t.after(() => agent.close());
  assert.equal((await callNode(identity, control, "/cluster/roster")).status, 200);
  await service.remove(olga, identity.node);
  const refused = await callNode<{ message: string }>(identity, control, "/cluster/roster");
  assert.deepEqual([refused.status, /removed/.test(refused.body.message)], [403, true], "at once: the listener asks the roster on each request");
  assert.equal(await agent.beat(), false);
  assert.equal(removed, true);
  await assert.rejects(callNode(identity, `127.0.0.1:${agent.port}`, "/anything", {}), "its own agent stopped listening");
});

test("a machine leaves by itself through the control listener, and is gone from the roster", async (t) => {
  const { service, control, join } = await cluster(t);
  const { identity } = await join(["speech"], "speech-1");
  assert.equal((await callNode(identity, control, "/cluster/leave", {})).status, 200);
  assert.equal((await service.view()).nodes.find((node) => node.id === identity.node)?.state, "left");
  assert.equal((await callNode(identity, control, "/cluster/heartbeat", {})).status, 403);
});

test("CL-04 with the bus: a machine removed while it runs stops at once, and an optional service refuses its calls at once", async (t) => {
  const notices = createNotices(createMemoryBus());
  t.after(() => notices.close());
  const { service, api, join } = await cluster(t, { notices });
  // A second machine that holds the stores, as a member, and a media machine that takes calls from such machines.
  const second = await join(["api"], "api-2");
  let stopped = false;
  const member = await startMember({ cluster: service, identity: second.identity, removed: () => { stopped = true; } });
  t.after(() => member.close());
  const { identity } = await join(["media"], "media-3");
  let changes = 0;
  const agent = await startAgent({ identity, listen: { host: "127.0.0.1", port: 0 }, handlers: { "/media/rooms": () => ({ room: "r" }) }, changed: () => { changes += 1; } });
  t.after(() => agent.close());
  const call = (from: NodeIdentity) => callNode(from, `127.0.0.1:${agent.port}`, "/media/rooms", {});
  assert.equal((await call(second.identity)).status, 200);
  assert.equal((await call(api)).status, 200);

  // Removed: well before the next heartbeat, ten seconds away, it has stopped and the media machine refuses it.
  const before = changes;
  await service.remove(olga, second.identity.node);
  for (const deadline = Date.now() + 3_000; (!stopped || changes === before) && Date.now() < deadline;) await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(stopped, true, "the removed machine heard it at once");
  assert.ok(changes > before, "the media machine was told the roster changed");
  assert.equal((await call(second.identity)).status, 403, "and refuses the removed machine at once");
  assert.equal((await call(api)).status, 200, "and still takes the others' calls");
});

test("search replicas balance, skip stale and stopped nodes and refuse other roles over the control listener", async t => {
  const { service, api, join } = await cluster(t);
  const client = searchReplicas(service, api);
  t.after(() => client.close());
  const start = async (name: string) => {
    const port = await freePort();
    const { identity } = await join(["search"], name, "127.0.0.1:" + port);
    const replica = searchReplicas(service, identity);
    replica.register<string, string[]>("sources", input => Promise.resolve(input === name ? undefined : input === "miss" ? [] : [name]));
    const member = await startMember({ cluster: service, identity, listen: { host: "127.0.0.1", port }, search: replica.execute, removed: replica.close });
    t.after(() => member.close());
    return { identity, member, replica };
  };
  const a = await start("alpha"), b = await start("beta");
  const query = (value: string) => client.query<string[]>("sources", value);
  assert.deepEqual(new Set([...(await query("ok"))!, ...(await query("ok"))!]), new Set(["alpha", "beta"]));
  assert.deepEqual(await query("alpha"), ["beta"]);
  assert.deepEqual(await query("miss"), []);
  const { identity } = await join(["media"], "media");
  const refused = await callNode(identity, a.identity.address, "/cluster/search", { key: "sources", input: "ok" });
  assert.equal(refused.status, 403);
  assert.deepEqual(new Set(await client.routes()), new Set([a.identity.node, b.identity.node]));
  assert.deepEqual(await client.query("sources", "ok", b.identity.node), ["beta"]);
  assert.equal(await client.query("sources", "beta", b.identity.node), undefined, "a pinned page cannot move to another ranker");
  await a.member.close();
  assert.deepEqual(await query("ok"), ["beta"]);
  assert.deepEqual(await query("ok"), ["beta"]);
  await service.drain(b.identity.node);
  await b.member.beat();
  const drained = await callNode(api, b.identity.address, "/cluster/search", { key: "sources", input: "ok" });
  assert.equal(drained.status, 503);
  assert.equal(await query("ok"), undefined);
  assert.equal(client.stats().searchFallbacks, 2);
  await service.remove(olga, b.identity.node);
  await b.member.beat();
  assert.equal(b.replica.signal.aborted, true);
  assert.equal(client.stats().searchInFlight, 0);
  assert.ok(client.stats().searchFailures >= 1);
});
