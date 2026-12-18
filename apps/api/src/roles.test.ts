import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { request } from "node:http";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { after, before, test, type TestContext } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import type { ClusterView, NodeView } from "@open-workspace/core/cluster";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { createBusNetwork } from "@open-workspace/server-core/bus";
import { readConfig } from "@open-workspace/server-core/config";
import { joinCluster, runCluster } from "./cluster-cli.ts";
import { startGatewayProcess } from "./gateway.ts";
import { accountsServer, clusterBus, PAGE, type Headers } from "./testing.ts";

/*
 * Roles as processes (N5; docs/design/cluster.md, sections 3, 9 and 10), through the composed server:
 *
 * - a process that runs `api` or `collab` apart answers only what its role is sent, on both databases;
 * - on PostgreSQL with an object store, machines of one cluster behind a `gateway` machine that reads the roster
 *   through a control listener: an api machine that joins while people work is sent requests within ten seconds, one
 *   that is removed is sent nothing more, and no request fails on the way (CL-12), the roster read again as soon as the
 *   bus the machines share says it changed (N3); a person signed in is signed in on
 *   every machine (CL-09's share); a machine asked to stop is not ready and leaves the roster's routes before it ends,
 *   and the machine that is left goes on answering (CL-01's share).
 *
 * The gateway's own rules, without the server, are in platform/server-core/src/cluster/gateway.test.ts.
 */

const MODULES = "organization,authorization,admin";
const standInPath = fileURLToPath(new URL("../../../tests/support/s3-server.mjs", import.meta.url));
let standIn: { url: string; stop(): void } | undefined;
before(async () => {
  const child = spawn(process.execPath, [standInPath], { stdio: ["ignore", "pipe", "inherit"] });
  const lines = createInterface({ input: child.stdout! });
  const line = await new Promise<string>((resolve, reject) => { lines.once("line", resolve); child.once("error", reject); });
  lines.close();
  standIn = { url: `http://127.0.0.1:${(JSON.parse(line) as { port: number }).port}`, stop: () => child.kill() };
});
after(() => standIn?.stop());

// The API and worker cleanup hooks must drain their pools before PostgreSQL
// stops. Each scenario still gets a separate database.
let postgres: Awaited<ReturnType<typeof startTestPostgres>> | undefined;
async function testPostgres() {
  return postgres ??= await startTestPostgres();
}
after(() => postgres?.stop());

for (const engine of ["sqlite", "postgres"] as const) {
  test(`${engine}: a process that runs api apart refuses collaboration, and one that runs collab apart answers only it`, async (t) => {
    const pg = engine === "postgres" ? await testPostgres() : undefined;
    const stores: Record<string, string> = pg ? { WORKSPACE_DATABASE: "postgres", WORKSPACE_DATABASE_URL: await pg.database() } : {};
    const api = await accountsServer(t, { WORKSPACE_MODULES: MODULES, WORKSPACE_WORKER: "", WORKSPACE_ROLES: "api", ...stores });
    assert.deepEqual([api.config.roles, api.config.worker], [["api"], "off"]);
    const refused = await api.call("GET", "/universer-api/user/list");
    assert.deepEqual([refused.status, refused.body.code], [421, "unavailable"]);
    assert.match(refused.body.message, /runs api without collab/);
    assert.equal((await api.call("GET", "/workspace-api/session")).status, 200);

    const isolated = await accountsServer(t, { WORKSPACE_DATA: api.data, WORKSPACE_MODULES: MODULES, WORKSPACE_WORKER: "",
      WORKSPACE_ROLES: "api", WORKSPACE_LIVE_DEDICATED: "1", ...stores });
    assert.equal((await isolated.call("GET", "/workspace-api/live?resume=1")).status, 421);
    assert.equal((await isolated.call("GET", "/workspace-api/session")).status, 200);

    const collab = await accountsServer(t, { WORKSPACE_DATA: api.data, WORKSPACE_MODULES: MODULES, WORKSPACE_WORKER: "", WORKSPACE_ROLES: "collab", ...stores });
    const session = await collab.call("GET", "/workspace-api/session");
    assert.deepEqual([session.status, /runs collab without api/.test(session.body.message)], [421, true]);
    assert.equal((await collab.call("GET", "/workspace-api/health/ready")).status, 200, "health is every process's");
    assert.equal((await collab.call("GET", "/universer-api/user/list")).status, 404, "collaboration's own, which this host has no module for");

    const live = await accountsServer(t, { WORKSPACE_DATA: api.data, WORKSPACE_MODULES: MODULES, WORKSPACE_WORKER: "", WORKSPACE_ROLES: "live", ...stores });
    assert.deepEqual([live.config.roles, live.config.worker], [["live"], "off"]);
    assert.equal((await live.call("GET", "/workspace-api/live?check=1")).status, 426);
    assert.equal((await live.call("GET", "/workspace-api/health/ready")).status, 200);
    for (const path of ["/workspace-api/session", "/workspace-api/live/other", "/universer-api/user/list"]) {
      assert.equal((await live.call("GET", path)).status, 421);
    }

    // A worker apart answers nothing: it does not listen, and it says what it runs.
    const worker = await accountsServer(t, { WORKSPACE_DATA: api.data, WORKSPACE_MODULES: MODULES, WORKSPACE_WORKER: "", WORKSPACE_ROLES: "worker", ...stores });
    assert.deepEqual([worker.config.roles, worker.config.worker], [["worker"], "only"]);
  });
}

/** Asks through the gateway as a browser at the workspace's address would. */
function ask(port: number, path: string, headers: Headers = {}) {
  return new Promise<{ status: number; body: any }>((resolve, reject) => {
    const sent = request({ host: "127.0.0.1", port, path, headers: { host: new URL(PAGE).host, ...headers } }, (answer) => {
      const chunks: Buffer[] = [];
      answer.on("data", (chunk: Buffer) => chunks.push(chunk)).on("end", () => {
        const text = Buffer.concat(chunks).toString();
        resolve({ status: answer.statusCode ?? 0, body: text.startsWith("{") ? JSON.parse(text) : text });
      });
    });
    sent.on("error", reject);
    sent.end();
  });
}

test("postgres: CL-12, CL-09 and CL-01: behind the gateway, a machine that joins is sent requests within ten seconds, one removed or stopped is sent none, and no request fails", async (t) => {
  const pg = await testPostgres();
  const stores = {
    WORKSPACE_DATABASE: "postgres", WORKSPACE_DATABASE_URL: await pg.database(),
    WORKSPACE_BUS: await clusterBus(t), WORKSPACE_STORAGE: "s3", WORKSPACE_S3_FORCE_PATH_STYLE: "true", WORKSPACE_S3_ENDPOINT: standIn!.url, WORKSPACE_S3_BUCKET: "workspace", WORKSPACE_S3_PREFIX: `n5-${Date.now()}`,
    WORKSPACE_S3_ACCESS_KEY_ID: "stand-in-key", WORKSPACE_S3_SECRET_ACCESS_KEY: "stand-in-secret",
  };
  const directory = (name: string) => {
    const made = mkdtempSync(join(tmpdir(), `workspace-${name}-`));
    t.after(() => rmSync(made, { recursive: true, force: true }));
    return made;
  };
  const common = { WORKSPACE_MODULES: MODULES, WORKSPACE_TESTING: "1", WORKSPACE_WORKER: "", WORKSPACE_DRAIN_SECONDS: "5" };
  // The bus the machines share, which stands for Valkey: the roster's changes are told on it (N3).
  const network = createBusNetwork();

  // The first machine is made the cluster's first, as an operator does on it, then started again as a member.
  const setup = await accountsServer(t, { ...common, ...stores });
  const firstData = setup.data;
  const firstPort = await freePort();
  const terminal = { out: () => {}, err: () => {}, fetch: (async () => { throw new Error("not used"); }) as typeof fetch };
  const env = { WORKSPACE_DATA: firstData, WORKSPACE_URL: PAGE, WORKSPACE_AUTH: "oidc", ...stores };
  assert.equal(await runCluster(["init", "--address", `127.0.0.1:${await freePort()}`, "--name", "first"], env, terminal), 0);
  const first = await accountsServer(t, { ...common, ...stores, WORKSPACE_DATA: firstData, PORT: String(firstPort), WORKSPACE_ROLES: "api,collab" }, undefined, { bus: network.connect() });
  await first.server.app.listen({ port: firstPort, host: "127.0.0.1" });
  await first.database.accounts.addAdministrator("olga@example.com", Date.now());
  const olga = await first.person("olga", "admin");
  await first.database.accounts.claimAdministrator("olga@example.com", "olga");
  // Admin is asked through the first machine, and through the second once the first is removed.
  let via = first;
  const capability = async <T,>(id: string, input: object): Promise<T> => {
    const answer = await via.capability(id, input, olga);
    assert.equal(answer.status, 200, `${id}: ${JSON.stringify(answer.body)}`);
    return answer.body as T;
  };
  const cluster = await capability<ClusterView>("workspace.cluster.get", {});
  const fetchOf: typeof fetch = (async (url: string | URL, init?: RequestInit) => {
    const answer = await via.server.app.inject({ method: "POST", url: new URL(url).pathname, payload: init?.body as string, headers: { "content-type": "application/json", host: new URL(PAGE).host } });
    return new Response(answer.body, { status: answer.statusCode });
  }) as typeof fetch;
  const join_ = async (roles: NodeView["roles"], name: string) => {
    const token = (await capability<{ token: string }>("workspace.cluster.token.create", { roles })).token;
    const data = directory(name);
    const joined = await joinCluster({ url: PAGE, token, roles, name, address: `127.0.0.1:${await freePort()}`, data, version: cluster.version, features: cluster.features }, { fetch: fetchOf });
    return { data, node: joined.node };
  };

  // The gateway machine joins with a token for its role, and reads the roster through the first's control listener.
  const gatewayMachine = await join_(["gateway"], "gateway");
  const gatewayConfig = readConfig({ WORKSPACE_DATA: gatewayMachine.data, PORT: "0", WORKSPACE_DRAIN_SECONDS: "1" });
  assert.deepEqual(gatewayConfig.roles, ["gateway"]);
  const gateway = await startGatewayProcess(gatewayConfig, { error: () => {}, warn: () => {} });
  t.after(() => gateway.close());
  assert.deepEqual(gateway.gateway.current().api.map((entry) => entry.name), ["first"]);
  assert.equal((await ask(gateway.port, "/workspace-api/health/ready")).status, 200);

  // A live machine joins through the real control listener. Only the live
  // path should move, even though both processes support this protocol.
  const liveMachine = await join_(["live"], "live");
  const livePort = await freePort();
  const live = await accountsServer(t, { ...common, WORKSPACE_DATA: liveMachine.data, PORT: String(livePort) }, undefined, { bus: network.connect() });
  await live.server.app.listen({ port: livePort, host: "127.0.0.1" });
  await gateway.gateway.reload();
  assert.deepEqual(gateway.gateway.current().live?.map(entry => entry.node), [liveMachine.node]);
  const paths: string[] = [];
  live.server.app.server.on("request", (request: { url?: string }) => paths.push(request.url ?? ""));
  assert.equal((await ask(gateway.port, "/workspace-api/live")).status, 426);
  assert.equal((await ask(gateway.port, "/workspace-api/session", olga)).status, 200);
  assert.deepEqual(paths, ["/workspace-api/live"]);
  await live.server.close();
  await gateway.gateway.reload();
  assert.equal(gateway.gateway.current().live?.length ?? 0, 0);
  assert.equal((await ask(gateway.port, "/workspace-api/live")).status, 426);

  // People work through the gateway all along; every answer is counted.
  const statuses: number[] = [];
  const principals = new Set<string>();
  let working = true;
  t.after(() => { working = false; });
  const work = (async () => {
    while (working) {
      const answer = await ask(gateway.port, "/workspace-api/session", olga).catch(() => ({ status: 0, body: {} }));
      statuses.push(answer.status);
      if (answer.body?.principal?.user?.id) principals.add(answer.body.principal.user.id);
      await wait(20);
    }
  })();
  const seen = (server: Awaited<ReturnType<typeof accountsServer>>) => {
    const count = { requests: 0 };
    server.server.app.server.on("request", (incoming: { url?: string }) => { if (incoming.url === "/workspace-api/session") count.requests += 1; });
    return count;
  };
  const atFirst = seen(first);

  // CL-12: an api machine joins while people work, and is sent requests within ten seconds, with no configuration.
  const secondMachine = await join_(["api", "worker"], "second");
  const secondPort = await freePort();
  const second = await accountsServer(t, { ...common, WORKSPACE_DATA: secondMachine.data, PORT: String(secondPort) }, undefined, { bus: network.connect() });
  await second.server.app.listen({ port: secondPort, host: "127.0.0.1" });
  const atSecond = seen(second);
  const joinedAt = Date.now();
  while (!atSecond.requests && Date.now() - joinedAt < 10_000) await wait(50);
  assert.ok(atSecond.requests > 0, "the gateway sent to the new machine within ten seconds");

  // CL-01's share: the first machine is removed while it works; nothing more is sent to it and nothing fails.
  await wait(500);
  via = second;
  await capability<NodeView>("workspace.cluster.node.remove", { id: (await capability<ClusterView>("workspace.cluster.get", {})).nodes.find((node) => node.name === "first")!.id });
  await wait(2_500);
  const afterRemoval = atFirst.requests;
  await wait(1_500);
  assert.equal(atFirst.requests, afterRemoval, "the removed machine is sent nothing");
  assert.deepEqual(gateway.gateway.current().api.map((entry) => entry.name), ["second"]);

  // A machine asked to stop: not ready, out of the routes at once, and the gateway answers from what is left.
  const thirdMachine = await join_(["api"], "third");
  const thirdPort = await freePort();
  const third = await accountsServer(t, { ...common, WORKSPACE_DATA: thirdMachine.data, PORT: String(thirdPort) }, undefined, { bus: network.connect() });
  await third.server.app.listen({ port: thirdPort, host: "127.0.0.1" });
  // Told on the bus, through the control listener the gateway machine follows: read before its next reload is due.
  const startedAt = Date.now();
  while (gateway.gateway.current().api.length < 2 && Date.now() - startedAt < 1_500) await wait(20);
  assert.deepEqual(gateway.gateway.current().api.map((entry) => entry.name).sort(), ["second", "third"]);
  // Observe the roster through a live peer while the departing server drains and closes its own pool.
  await Promise.all([
    second.server.close(),
    t.waitFor(async () => {
      const routes = (await third.database.cluster.endpoints()).filter((entry) => entry.node === secondMachine.node);
      assert.ok(routes.every((entry) => entry.state === "draining"), JSON.stringify(routes));
    }, { timeout: Number(common.WORKSPACE_DRAIN_SECONDS) * 1_000 }),
  ]);
  await gateway.gateway.reload();
  assert.deepEqual(gateway.gateway.current().api.map((entry) => entry.name), ["third"]);
  await wait(500);

  working = false;
  await work;
  assert.ok(statuses.length > 50, `people kept working: ${statuses.length} requests`);
  assert.deepEqual([...new Set(statuses)], [200], "no request failed on the way");
  assert.deepEqual([...principals], ["olga"], "signed in on every machine");
});

async function freePort() {
  return await new Promise<number>((resolve, reject) => {
    const server = createServer().once("error", reject).listen(0, "127.0.0.1", () => {
      const { port } = server.address() as { port: number };
      server.close(() => resolve(port));
    });
  });
}
