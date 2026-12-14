import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test } from "node:test";
import { parseJoinToken, type ClusterRole, type JoinRequest } from "@open-workspace/core/cluster";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import { memoryAudit } from "../audit.ts";
import { createBusNetwork } from "../bus/bus.ts";
import { createNotices } from "../bus/notices.ts";
import { sealer } from "../config/secrets.ts";
import { makeJoinRequest, openJoinAnswer, JoinAnswerRefused } from "./join.ts";
import { memoryCluster } from "./repository.ts";
import { createClusterService, JoinRefused } from "./service.ts";
import { makeAuthority, fingerprintOf, verifyIssued } from "./x509.ts";

/*
 * Joining and the roster with the stores in memory (N2): each refusal of CL-02 and CL-08 said and audited, what a
 * media machine and an api machine are each given (CL-03), and a removed machine's tasks given back (CL-04). The same
 * through HTTP on both databases is apps/api/src/cluster.test.ts; machines speaking over TLS is control.test.ts.
 */

const olga: ExecutionContext = { workspace: "default", actor: { id: "olga", name: "Olga", kind: "person" }, scopes: ["read", "write", "admin"], channel: "http", requestId: "r1" };
const FEATURES = ["drive", "office", "admin"];
const STORES = { WORKSPACE_DATABASE: "postgres", WORKSPACE_DATABASE_URL: "postgres://workspace:pw@db:5432/workspace", WORKSPACE_STORAGE: "s3", WORKSPACE_S3_BUCKET: "b", WORKSPACE_SECRET_KEY: "key" };

function setup(options: { database?: string; objects?: string; bus?: "memory" | "redis" } = {}) {
  let clock = Date.now();
  const repository = memoryCluster(() => clock);
  const audit = memoryAudit();
  const released: string[] = [];
  const cluster = createClusterService({
    repository, audit, sealer: sealer(randomBytes(32)), version: "1.2.0", features: FEATURES,
    stores: { database: options.database ?? "postgres", objects: options.objects ?? "s3", bus: options.bus ?? "redis" },
    handOver: () => ({ ...STORES }),
    release: async (node) => { released.push(node); return 1; },
  });
  const claims = (roles: ClusterRole[], change: Partial<{ name: string; version: string; features: string[] }> = {}) =>
    ({ name: change.name ?? `machine-${roles.join("-")}`, roles, address: "127.0.0.1:4100", version: change.version ?? "1.2.0", features: change.features ?? FEATURES });
  const refusals = async () => (await audit.list({ workspace: "default", capability: "workspace.cluster.join", limit: 50 })).map((record) => [record.outcome, record.operation?.cluster?.refusal]);
  return { repository, audit, cluster, claims, refusals, released, tick: (ms: number) => { clock += ms; } };
}

const refused = async (work: Promise<unknown>, refusal: string) => {
  await assert.rejects(work, (error: unknown) => error instanceof JoinRefused && error.refusal === refusal && error.message.length > 20);
};

test("CL-02: admission rechecks the clock after waiting for the roster and init cannot reuse a live name", async () => {
  const { cluster, repository, claims, tick } = setup();
  const token = parseJoinToken((await cluster.createToken(olga, { roles: ["api"], expiresInMinutes: 5 })).token)!;
  const { request } = makeJoinRequest(token, claims(["api"]));
  const nodes = repository.nodes;
  repository.nodes = async () => { tick(5 * 60_000); return nodes.call(repository); };
  await assert.rejects(cluster.join(request), (error: unknown) => error instanceof JoinRefused && error.refusal === "token_expired");
  repository.nodes = nodes;
  assert.equal((await repository.nodes()).length, 0);
  await assert.rejects(cluster.registerFirst(request.claims, undefined, () => { throw new Error("node file unavailable"); }), /node file unavailable/);
  const [abandoned] = await repository.nodes();
  assert.equal(abandoned.state, "left");
  assert.equal(await cluster.authenticate(abandoned.serial), undefined);
  await cluster.registerFirst(request.claims);
  await assert.rejects(cluster.registerFirst(request.claims), (error: unknown) => error instanceof JoinRefused && error.refusal === "name_taken");
  assert.equal((await repository.nodes()).filter(node => node.state === "active").length, 1);
});

test("CL-02: a token used twice, expired, for a role it does not name, or presented to another cluster is refused with the reason, and audited", async () => {
  const { cluster, claims, refusals, tick } = setup();
  const { token } = await cluster.createToken(olga, { roles: ["media"] });
  const parsed = parseJoinToken(token)!;
  const first = makeJoinRequest(parsed, claims(["media"]));
  const answer = await cluster.join(first.request);
  assert.ok(openJoinAnswer(answer, parsed, first.request.claims, first.exchangeKey));

  await refused(cluster.join(makeJoinRequest(parsed, claims(["media"], { name: "second" })).request), "token_used");

  const late = parseJoinToken((await cluster.createToken(olga, { roles: ["media"], expiresInMinutes: 1 })).token)!;
  tick(61_000);
  await refused(cluster.join(makeJoinRequest(late, claims(["media"], { name: "late" })).request), "token_expired");

  const narrow = parseJoinToken((await cluster.createToken(olga, { roles: ["media"] })).token)!;
  await refused(cluster.join(makeJoinRequest(narrow, claims(["media", "recorder"], { name: "wider" })).request), "role_not_allowed");

  // A token of another cluster: this one has never seen it and says so.
  const elsewhere = { cluster: "another-cluster-id-000", secret: "s".repeat(43), fingerprint: fingerprintOf(makeAuthority("x").certificate) };
  await refused(cluster.join(makeJoinRequest(elsewhere, claims(["media"], { name: "lost" })).request), "cluster_mismatch");

  // The secret itself is never sent: a request that only knows which token, not its secret, is refused.
  const revoked = await cluster.createToken(olga, { roles: ["media"] });
  const forged: JoinRequest = makeJoinRequest({ ...parseJoinToken(revoked.token)!, secret: "x".repeat(43) }, claims(["media"], { name: "forger" })).request;
  forged.lookup = makeJoinRequest(parseJoinToken(revoked.token)!, claims(["media"])).request.lookup;
  await refused(cluster.join(forged), "proof_invalid");
  await cluster.revokeToken(olga, revoked.view.id);
  await refused(cluster.join(makeJoinRequest(parseJoinToken(revoked.token)!, claims(["media"], { name: "after" })).request), "token_revoked");

  assert.deepEqual(await refusals(), [
    ["forbidden", "token_revoked"], ["forbidden", "proof_invalid"], ["forbidden", "cluster_mismatch"], ["forbidden", "role_not_allowed"],
    ["forbidden", "token_expired"], ["forbidden", "token_used"], ["done", undefined],
  ]);
  assert.deepEqual((await cluster.listTokens()).map((entry) => entry.state).sort(), ["expired", "revoked", "usable", "used"]);
});

test("CL-02: the joining machine refuses an answer from a cluster whose authority is not the token's", async () => {
  const { cluster, claims } = setup();
  const parsed = parseJoinToken((await cluster.createToken(olga, { roles: ["media"] })).token)!;
  const made = makeJoinRequest(parsed, claims(["media"]));
  const answer = await cluster.join(made.request);
  const impostor = { ...parsed, fingerprint: fingerprintOf(makeAuthority("impostor").certificate) };
  assert.throws(() => openJoinAnswer(answer, impostor, made.request.claims, made.exchangeKey), JoinAnswerRefused);
  // A configuration changed on the way is refused too: the authority signed it.
  const tampered = { ...answer, sealed: { ...answer.sealed, data: Buffer.from("{}").toString("base64url") } };
  assert.throws(() => openJoinAnswer(tampered, parsed, made.request.claims, made.exchangeKey), /not signed/);
});

test("CL-08: a machine of another version, or with other features, is refused with the reason", async () => {
  const { cluster, claims, refusals } = setup();
  const parsed = parseJoinToken((await cluster.createToken(olga, { roles: ["media"], uses: 3 })).token)!;
  await assert.rejects(cluster.join(makeJoinRequest(parsed, claims(["media"], { version: "1.3.0" })).request), (error: JoinRefused) =>
    error.refusal === "version_mismatch" && error.code === "conflict" && error.message.includes("1.2.0") && error.message.includes("1.3.0"));
  await assert.rejects(cluster.join(makeJoinRequest(parsed, claims(["media"], { features: ["drive", "office", "chat"] })).request), (error: JoinRefused) =>
    error.refusal === "features_mismatch" && /lacks admin/.test(error.message) && /has chat/.test(error.message));
  assert.deepEqual(await refusals(), [["conflict", "features_mismatch"], ["conflict", "version_mismatch"]]);
  assert.equal((await cluster.listTokens())[0].usesLeft, 3, "a refused machine does not use the token");
});

test("N5: the live pool follows a dedicated machine from join through withdrawal", async () => {
  const { cluster, claims, repository } = setup();
  const token = parseJoinToken((await cluster.createToken(olga, { roles: ["live", "api"] })).token)!;
  await assert.rejects(cluster.join(makeJoinRequest(token, claims(["api", "live"])).request), /machine joins/);
  const request = makeJoinRequest(token, claims(["live"]));
  const joined = await cluster.join(request.request);
  const given = openJoinAnswer(joined, token, request.request.claims, request.exchangeKey)!;
  assert.equal(given.environment.WORKSPACE_DATABASE, "postgres");
  const address = "127.0.0.1:4110";
  await cluster.serve(joined.node, "p1", [{ role: "live", address }]);
  assert.deepEqual(await cluster.routes(), { api: [], collab: [], live: [{ node: joined.node, name: "machine-live", address }] });
  const list = repository.nodes.bind(repository);
  let reads = 0;
  repository.nodes = async () => { reads++; return list(); };
  const roster = await cluster.roster();
  assert.equal(reads, 1, "the roster and routing pools share a single read");
  assert.deepEqual(roster.nodes.live.map(node => node.id), [joined.node]);
  assert.deepEqual(Object.keys(roster.nodes.live[0]).sort(), ["address", "id", "load", "name"]);
  assert.equal(roster.routes.live?.[0].address, address);
  assert.equal((await cluster.controlPeers()).callers.length, 1);
  assert.equal(reads, 2, "one more read supplies both control addresses and permitted callers");
  await cluster.withdraw(joined.node, "p1");
  assert.deepEqual(await cluster.routes(), { api: [], collab: [] });
});

test("CL-03: local inference receives only its llm identity and cannot acquire store credentials", async () => {
  const { cluster, claims } = setup({ database: "sqlite", objects: "local" });
  const token = parseJoinToken((await cluster.createToken(olga, { roles: ["llm"] })).token)!;
  await refused(cluster.join(makeJoinRequest(token, claims(["llm", "api"])).request), "role_not_allowed");
  const request = makeJoinRequest(token, claims(["llm"]));
  const answer = await cluster.join(request.request);
  const given = openJoinAnswer(answer, token, request.request.claims, request.exchangeKey)!;
  assert.deepEqual(given.environment, {});
  assert.deepEqual((await cluster.view()).nodes.find(node => node.id === answer.node)?.roles, ["llm"]);
});

test("CL-03: a media machine receives no database, object store or secret key; an api machine receives them", async () => {
  const { cluster, claims } = setup();
  const first = await cluster.registerFirst({ name: "first", roles: ["api", "collab", "worker"], address: "10.0.0.1:3011", publicKey: makeJoinRequest({ cluster: "c", secret: "s".repeat(20), fingerprint: "f".repeat(20) }, claims(["api"])).request.claims.publicKey });
  assert.equal(first.node.state, "active");
  const media = parseJoinToken((await cluster.createToken(olga, { roles: ["media"] })).token)!;
  const made = makeJoinRequest(media, claims(["media"]));
  const answer = await cluster.join(made.request);
  const given = openJoinAnswer(answer, media, made.request.claims, made.exchangeKey);
  assert.deepEqual(given.environment, {});
  assert.deepEqual(given.control, ["10.0.0.1:3011"], "it is told where to keep its row alive");
  assert.ok(!JSON.stringify(answer).includes("postgres://"), "nothing of the stores travels, sealed or not");
  assert.equal(verifyIssued(answer.authority, answer.certificate)?.node, answer.node);

  const api = parseJoinToken((await cluster.createToken(olga, { roles: ["api"] })).token)!;
  const second = makeJoinRequest(api, claims(["api"]));
  assert.deepEqual(openJoinAnswer(await cluster.join(second.request), api, second.request.claims, second.exchangeKey).environment, STORES);
});

test("CL-03: an in-process bus cannot admit a second store role, even with PostgreSQL and S3", async () => {
  const { cluster, claims } = setup({ bus: "memory" });
  assert.equal((await cluster.view()).stores.shared, false);
  await assert.rejects(cluster.createToken(olga, { roles: ["live"] }), /Redis/);
  const media = parseJoinToken((await cluster.createToken(olga, { roles: ["media"] })).token)!;
  assert.ok(await cluster.join(makeJoinRequest(media, claims(["media"])).request));
});

test("CL-03: on a cluster that keeps its data on one machine, only the optional services may join", async () => {
  const { cluster, claims } = setup({ database: "sqlite", objects: "local" });
  await assert.rejects(cluster.createToken(olga, { roles: ["worker"] }), /PostgreSQL/);
  const media = parseJoinToken((await cluster.createToken(olga, { roles: ["media", "worker"].slice(0, 1) as ClusterRole[] })).token)!;
  const made = makeJoinRequest(media, claims(["media"]));
  assert.ok(await cluster.join(made.request));
  assert.equal((await cluster.view()).stores.shared, false);
});

test("CL-04 and CL-12: the roster gives work to machines heard from; one removed is refused at once and its tasks go back", async () => {
  const { cluster, claims, released, tick, audit } = setup();
  const parsed = parseJoinToken((await cluster.createToken(olga, { roles: ["api"], uses: 2 })).token)!;
  const one = await cluster.join(makeJoinRequest(parsed, claims(["api"], { name: "one" })).request);
  const two = await cluster.join(makeJoinRequest(parsed, claims(["api"], { name: "two" })).request);
  assert.deepEqual((await cluster.routable("api")).map((node) => node.name).sort(), ["one", "two"], "a machine that joined is given work at once");
  const serialOf = async (id: string) => (await cluster.view()).nodes.find((node) => node.id === id)!.certificate.serial;
  assert.equal((await cluster.authenticate(await serialOf(one.node)))?.id, one.node);

  tick(20_000);
  await cluster.heartbeat(two.node, { cpu: 0.5 });
  tick(15_000);
  assert.deepEqual((await cluster.routable("api")).map((node) => node.name), ["two"], "silent for thirty seconds, one is given no new work");
  assert.equal((await cluster.view()).nodes.find((node) => node.name === "one")?.reachable, false);

  const removed = await cluster.remove(olga, two.node);
  assert.equal(removed.state, "removed");
  assert.equal(await cluster.authenticate(await serialOf(two.node)), undefined, "refused at once");
  assert.deepEqual(released, [two.node], "what it held goes back to the queues");
  await assert.rejects(cluster.heartbeat(two.node), /removed/);
  assert.deepEqual((await cluster.routable("api")).map((node) => node.name), []);
  // Its name is free again, for a machine that joins anew.
  const again = await cluster.createToken(olga, { roles: ["api"] });
  assert.ok(await cluster.join(makeJoinRequest(parseJoinToken(again.token)!, claims(["api"], { name: "two" })).request));
  assert.ok((await audit.list({ workspace: "default", limit: 50 })).every((record) => !JSON.stringify(record).includes("postgres://")));
});

test("the cluster keeps the version and features of the machine that runs alone, and keeps its own while others run", async () => {
  const repository = memoryCluster();
  const make = (version: string) => createClusterService({
    repository, audit: memoryAudit(), sealer: sealer(Buffer.alloc(32, 1)), version, features: FEATURES, stores: { database: "postgres", objects: "s3", bus: "redis" }, handOver: () => ({}),
  });
  const older = make("1.0.0");
  const made = await older.ensure();
  assert.equal(made.version, "1.0.0");
  assert.equal((await make("1.1.0").adopt()).version, "1.1.0", "one machine upgraded carries its cluster");
  const keys = makeJoinRequest({ cluster: "c", secret: "s".repeat(20), fingerprint: "f".repeat(20) }, { name: "x", roles: ["api"], address: "a:1", version: "", features: [] }).request.claims.publicKey;
  const first = await make("1.1.0").registerFirst({ name: "first", roles: ["api"], address: "10.0.0.1:3011", publicKey: keys });
  assert.equal((await make("1.2.0").adopt("someone-else")).version, "1.1.0", "with another machine running, the cluster stays");
  assert.equal((await make("1.2.0").adopt(first.node.id)).version, "1.2.0", "the running machine is this one");
});

test("CL-05: machines upgraded one at a time each say what they run; the cluster follows the last, and a third release is refused", async () => {
  const repository = memoryCluster();
  const make = (version: string, self?: string, features = FEATURES) => createClusterService({
    repository, audit: memoryAudit(), sealer: sealer(Buffer.alloc(32, 1)), version, features, stores: { database: "postgres", objects: "s3", bus: "redis" }, handOver: () => ({}), self,
  });
  const keys = makeJoinRequest({ cluster: "c", secret: "s".repeat(20), fingerprint: "f".repeat(20) }, { name: "x", roles: ["api"], address: "a:1", version: "", features: [] }).request.claims.publicKey;
  const machines: string[] = [];
  for (const name of ["one", "two", "three"]) machines.push((await make("1.0.0").registerFirst({ name, roles: ["api", "worker"], address: "10.0.0.1:3011", publicKey: keys })).node.id);
  // In the order they were made: machines registered within one millisecond are listed by id, which is random.
  const versions = async () => { const nodes = await repository.nodes(); return machines.map((id) => nodes.find((node) => node.id === id)?.version); };

  // The first machine comes back with the next release and new features: the others still run the one before.
  const upgraded = [...FEATURES, "chat"];
  assert.equal((await make("1.1.0", machines[0], upgraded).arrive()).version, "1.0.0", "the cluster stays while others run 1.0.0");
  assert.deepEqual(await versions(), ["1.1.0", "1.0.0", "1.0.0"]);
  assert.deepEqual((await repository.node(machines[0]))?.features, [...upgraded].sort());
  // A machine of a third release is refused, saying which machines run what.
  await assert.rejects(make("1.2.0", machines[1]).arrive(), (error: unknown) => error instanceof WorkspaceError && error.code === "conflict"
    && /runs 1\.2\.0/.test(error.message) && /1\.1\.0 on one/.test(error.message) && /1\.0\.0 on three/.test(error.message));
  assert.deepEqual(await versions(), ["1.1.0", "1.0.0", "1.0.0"], "the refused machine's row is left as it was");

  assert.equal((await make("1.1.0", machines[1], upgraded).arrive()).version, "1.0.0");
  // The last one carries the cluster, its features with it: a machine that joins from now on runs 1.1.0.
  const cluster = await make("1.1.0", machines[2], upgraded).arrive();
  assert.deepEqual([cluster.version, cluster.features], ["1.1.0", [...upgraded].sort()]);
  assert.deepEqual(await versions(), ["1.1.0", "1.1.0", "1.1.0"]);
  assert.equal((await make("1.0.0", machines[1]).view()).version, "1.1.0", "an older machine asked stays with the cluster");
});

test("each change of the roster is told on the bus to every machine, and a reader that asks is answered at once (N3)", async () => {
  const network = createBusNetwork();
  const machine = (node: string) => createNotices(network.connect(), { node });
  const repository = memoryCluster();
  const make = (notices: ReturnType<typeof machine>) => createClusterService({
    repository, audit: memoryAudit(), sealer: sealer(Buffer.alloc(32, 7)), version: "1.2.0", features: FEATURES,
    stores: { database: "postgres", objects: "s3", bus: "redis" }, handOver: () => ({}), notices,
  });
  const here = make(machine("here"));
  const there = make(machine("there"));
  const heard: (string | undefined)[] = [];
  there.watch((node) => heard.push(node));
  const settle = () => new Promise((resolve) => setImmediate(resolve));

  const { since } = await there.changes(undefined, 0);
  assert.deepEqual(await there.changes(since, 0), { changed: false, since }, "nothing changed yet");
  // A reader that waits is answered as soon as another machine changes the roster.
  const waiting = there.changes(since, 10_000);
  const joined = await here.join(makeJoinRequest(parseJoinToken((await here.createToken(olga, { roles: ["api"] })).token)!,
    { name: "one", roles: ["api"], address: "127.0.0.1:4100", version: "1.2.0", features: FEATURES }).request);
  const answer = await waiting;
  assert.equal(answer.changed, true);
  assert.deepEqual(heard, [joined.node]);

  // A process that begins serving is told once, not at every heartbeat; draining, stopping and removal are told too.
  await here.serve(joined.node, "p1", [{ role: "api", address: "127.0.0.1:3010" }]);
  await here.serve(joined.node, "p1", [{ role: "api", address: "127.0.0.1:3010" }]);
  await here.serve(joined.node, "p1", [{ role: "api", address: "127.0.0.1:3010" }], "draining");
  await here.withdraw(joined.node, "p1");
  await here.drain(joined.node);
  await here.remove(olga, joined.node);
  await settle();
  assert.deepEqual(heard.length, 6);
  assert.ok(heard.every((node) => node === joined.node));
  // A reader whose answer came from another process reads the roster again.
  assert.equal((await here.changes(answer.since, 0)).changed, true);
  // The bus was down: changes may have been missed, which counts as one.
  network.stop();
  network.start();
  assert.equal(heard.at(-1), undefined);
});
