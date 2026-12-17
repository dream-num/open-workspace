import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomInt } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { request } from "node:http";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { after, before, test, type TestContext } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import type { CapabilityDefinition } from "@open-workspace/core/capability";
import type { ClusterView, NodeView } from "@open-workspace/core/cluster";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { readConfig } from "@open-workspace/server-core/config";
import { memoryCluster } from "@open-workspace/server-core/cluster/repository";
import { nodeRecord } from "@open-workspace/server-core/cluster/testing";
import { PLATFORM_API, type ServerModule } from "@open-workspace/server-core/module";
import { TASKS, type Tasks } from "@open-workspace/server-core/tasks";
import { joinCluster, runCluster, upgradeMember } from "./cluster-cli.ts";
import { startGatewayProcess } from "./gateway.ts";
import { installed, version } from "./server.ts";
import { accountsServer, clusterBus, PAGE, type Headers } from "./testing.ts";
import { holdUpgradeTurn, UPGRADE_LEASE, upgradeTurn, waitUntilBack } from "./upgrade.ts";

/*
 * Operations on a cluster (N7; docs/design/cluster.md, sections 10 and 11; docs/guides/operations.md):
 *
 * - whose turn it is to be upgraded, and when a machine is back, read from the roster, with the stores in memory;
 * - CL-05: on PostgreSQL with an object store, behind a gateway, every machine upgraded one at a time while people
 *   keep sending commands and tasks run: each machine waits its turn, drains, comes back with the next release and
 *   says so; the cluster follows the last; no request fails that a retry does not fix, and nothing is lost or done twice;
 * - CL-09: `api` machines go from two to four under load: throughput rises, and people stay signed in.
 *
 * People's commands and tasks stand for editing here: editing a document on several collab machines is N4's.
 */

const NEXT = "99.0.0";
const MODULES = "organization,authorization,admin,upgradefixture";

/** What each task of the fixture did, across every machine of the test, which all run in this process. */
const runs = new Map<number, number>();

/**
 * A module for these tests alone: a command that queues a task, whose run is counted, and a command that holds the
 * process for a while, one call at a time, as a machine at its capacity would.
 */
const definition = (id: string, description: string): CapabilityDefinition => ({
  acts: [{ act: "edit", resource: "test.fixture" }], id, version: 1, module: "upgradefixture", kind: "command", effect: "write", idempotent: true, execution: "inline", channels: ["http", "mcp", "cli"],
  leftOut: { automation: "A fixture of the tests of upgrades." }, openWorld: false, requires: { scopes: ["write"] }, description,
  input: { type: "object", properties: { n: { type: "integer" } }, required: ["n"], additionalProperties: false },
  output: { type: "object", properties: { task: { type: "string" }, n: { type: "integer" } } },
});
const fixture: ServerModule = {
  manifest: { id: "upgradefixture", version: "0.0.0", platform: PLATFORM_API, testing: true, requires: [TASKS] },
  start(_context, services) {
    const tasks = services.get(TASKS);
    tasks.defineQueue({ name: "upgradefixture", concurrency: 4, timeoutMs: 60_000, maxWaiting: 10_000, maxWaitingPerOrganization: 10_000, organizationShare: 1 });
    tasks.define({
      kind: "upgradefixture.work.run", queue: "upgradefixture", description: "Counts that it ran, for the tests of upgrades.",
      async run(input: { n: number }) {
        await wait(60);
        runs.set(input.n, (runs.get(input.n) ?? 0) + 1);
        return { n: input.n };
      },
    });
    let busy = Promise.resolve();
    return {
      capabilities: [{
        definition: definition("upgradefixture.work.start", "Queues a task that counts that it ran, for the tests of upgrades. Answers the task's id."),
        run: async (input, context) => ({ task: (await tasks.enqueue("upgradefixture.work.run", input, context, { idempotencyKey: `work-${(input as { n: number }).n}` })).id }),
      }, {
        definition: definition("upgradefixture.work.hold", "Holds this process for one call at a time, as a machine at its capacity would, for the tests of scale."),
        run: (input) => {
          // Keep the simulated API work slower than the shared test database even on a busy runner.
          const turn = busy.then(() => wait(300));
          busy = turn;
          return turn.then(() => ({ n: (input as { n: number }).n }));
        },
      }],
    };
  },
};
const available = [...installed, fixture];

const standInPath = fileURLToPath(new URL("../../../tests/support/s3-server.mjs", import.meta.url));
let standIn: { url: string; stop(): void } | undefined;
let postgres: Awaited<ReturnType<typeof startTestPostgres>> | undefined;
before(async () => {
  const child = spawn(process.execPath, [standInPath], { stdio: ["ignore", "pipe", "inherit"] });
  const lines = createInterface({ input: child.stdout! });
  const line = await new Promise<string>((resolve, reject) => { lines.once("line", resolve); child.once("error", reject); });
  lines.close();
  standIn = { url: `http://127.0.0.1:${(JSON.parse(line) as { port: number }).port}`, stop: () => child.kill() };
});
after(() => standIn?.stop());
after(() => postgres?.stop());

test("a machine's turn to be upgraded waits until every other is heard from, serving and not leaving; it is back once its row says the release", async () => {
  let clock = 1_000_000;
  const repository = memoryCluster(() => clock);
  await repository.addNode(nodeRecord("a", { name: "alpha", heartbeatAt: clock }));
  await repository.addNode(nodeRecord("b", { name: "beta", heartbeatAt: clock, joinedAt: 2 }));
  await repository.addNode(nodeRecord("w", { name: "worker", roles: ["worker"], heartbeatAt: clock, joinedAt: 3 }));
  await repository.serve("a", "pa", [{ role: "api", address: "10.0.0.1:3010" }], "ready", clock, 0);
  await repository.serve("b", "pb", [{ role: "api", address: "10.0.0.2:3010" }], "ready", clock, 0);
  assert.deepEqual(await upgradeTurn(repository, "a"), { ok: true, away: [] });

  // beta stops: its process drains, then leaves no route at all; a worker machine is judged by its heartbeat.
  await repository.serve("b", "pb", [{ role: "api", address: "10.0.0.2:3010" }], "draining", clock, 0);
  assert.match((await upgradeTurn(repository, "a")).away.map((away) => away.reason).join(" "), /A process of beta is stopping/);
  await repository.withdraw("b", "pb");
  assert.match((await upgradeTurn(repository, "a")).away.map((away) => away.reason).join(" "), /beta serves nothing now/);
  clock += 31_000;
  await repository.heartbeat("a", clock, {});
  await repository.heartbeat("b", clock, {});
  await repository.serve("b", "pb2", [{ role: "api", address: "10.0.0.2:3010" }], "ready", clock, 0);
  await repository.serve("a", "pa", [{ role: "api", address: "10.0.0.1:3010" }], "ready", clock, 0);
  const silent = await upgradeTurn(repository, "a");
  assert.deepEqual([silent.ok, silent.away.map((away) => away.name)], [false, ["worker"]]);
  assert.match(silent.away[0].reason, /not been heard from for 31 s.*ows node remove w/);
  await repository.setNodeState("w", "removed", clock);
  assert.equal((await upgradeTurn(repository, "a")).ok, true, "a removed machine waits for nothing");
  await repository.setNodeState("b", "draining", clock);
  assert.match((await upgradeTurn(repository, "a")).away[0].reason, /beta is leaving the cluster/);
  await assert.rejects(upgradeTurn(repository, "nobody"), /not in its cluster's roster/);

  // Back: the row says the release, a heartbeat after the restart, and every process ready.
  const since = clock;
  await assert.rejects(waitUntilBack(repository, "a", NEXT, { since, timeoutMs: 30, everyMs: 5 }), /still says 1\.0\.0, not 99\.0\.0/);
  await repository.setNodeRelease("a", { version: NEXT, features: [] });
  await assert.rejects(waitUntilBack(repository, "a", NEXT, { since: since + 1, timeoutMs: 30, everyMs: 5 }), /not been heard from since it restarted/);
  clock += 1_000;
  await repository.heartbeat("a", clock, {});
  await repository.serve("a", "pa", [{ role: "api", address: "10.0.0.1:3010" }], "draining", clock, 0);
  await assert.rejects(waitUntilBack(repository, "a", NEXT, { since: since + 1, timeoutMs: 30, everyMs: 5 }), /a process of it is not ready yet/);
  await repository.serve("a", "pa", [{ role: "api", address: "10.0.0.1:3010" }], "ready", clock, 0);
  assert.deepEqual((await waitUntilBack(repository, "a", NEXT, { since: since + 1, timeoutMs: 30, everyMs: 5 })).ready, 1);
});

test("the upgrade's turn is held by one machine at a time: another waits for it, and takes it over once a holder that stopped let it lapse (N7)", async () => {
  const repository = memoryCluster();
  await repository.addNode(nodeRecord("a", { name: "alpha" }));
  await repository.addNode(nodeRecord("b", { name: "beta", joinedAt: 2 }));
  const quick = { leaseMs: 300, renewMs: 50, everyMs: 20 };
  const settled = async (promise: Promise<unknown>, ms: number) => {
    const marker = Symbol("waiting");
    return await Promise.race([promise.then(() => true, () => true), wait(ms, marker)]) !== marker;
  };

  // alpha holds the turn and renews it: beta waits, past twice the lease's length, and is told who it waits for.
  const alpha = await holdUpgradeTurn(repository, "a", quick);
  const told: string[] = [];
  const betaTurn = holdUpgradeTurn(repository, "b", { ...quick, waiting: (holder) => told.push(holder.name) });
  assert.equal(await settled(betaTurn, 700), false, "beta waits while alpha's upgrade goes on");
  assert.deepEqual(told, ["alpha"]);
  assert.equal(alpha.held(), true);
  // alpha is back and lets it go: beta takes it at once.
  await alpha.release();
  const beta = await betaTurn;
  assert.equal((await repository.lease(UPGRADE_LEASE))?.holder, "b");
  await beta.release();
  assert.equal(await repository.lease(UPGRADE_LEASE), undefined, "let go");

  // alpha's upgrade stopped half way: it took the turn and nothing renews it. beta takes it over once it lapsed.
  const at = await repository.now();
  await repository.takeLease(UPGRADE_LEASE, "a", at, at + 300);
  const started = Date.now();
  const takenOver = await holdUpgradeTurn(repository, "b", quick);
  assert.ok(Date.now() - started >= 250, `taken over after the lease lapsed, not before: ${Date.now() - started} ms`);
  assert.equal((await repository.lease(UPGRADE_LEASE))?.holder, "b");

  // Held and renewed, beta gives alpha no turn; alpha gives up after the time it was given, saying why.
  await assert.rejects(holdUpgradeTurn(repository, "a", { ...quick, waitMs: 150 }),
    (error: unknown) => error instanceof Error && /beta is being upgraded and holds the upgrade's turn: machines of a cluster are upgraded one at a time/.test(error.message));

  // A holder whose renewals stopped for longer than the lease, and whose turn another took, knows it lost it.
  const lost: string[] = [];
  const renewing = await holdUpgradeTurn(repository, "b", { ...quick, lost: (holder) => lost.push(holder.name) });
  await repository.releaseLease(UPGRADE_LEASE, "b");
  const now = await repository.now();
  await repository.takeLease(UPGRADE_LEASE, "a", now, now + 10_000);
  for (let tries = 0; tries < 50 && renewing.held(); tries += 1) await wait(10);
  assert.deepEqual([renewing.held(), lost], [false, ["alpha"]]);
  await renewing.release();
  await takenOver.release();
  assert.equal((await repository.lease(UPGRADE_LEASE))?.holder, "a", "letting go of a turn it no longer holds leaves the holder's");
});

/** Asks as a browser at the workspace's address would, through the gateway. */
function ask(port: number, method: string, path: string, headers: Headers = {}, body?: object) {
  const text = body === undefined ? undefined : JSON.stringify(body);
  return new Promise<{ status: number; body: any }>((resolve) => {
    const sent = request({
      host: "127.0.0.1", port, path, method,
      headers: { host: new URL(PAGE).host, ...headers, ...(text ? { "content-type": "application/json", "content-length": Buffer.byteLength(text) } : {}) },
    }, (answer) => {
      const chunks: Buffer[] = [];
      answer.on("data", (chunk: Buffer) => chunks.push(chunk)).on("end", () => {
        const raw = Buffer.concat(chunks).toString();
        resolve({ status: answer.statusCode ?? 0, body: raw.startsWith("{") ? JSON.parse(raw) : raw });
      }).on("error", () => resolve({ status: 0, body: {} }));
    });
    sent.on("error", () => resolve({ status: 0, body: {} }));
    sent.end(text);
  });
}

// The node must publish its address before opening it. An ephemeral port released here can be
// taken by the database and control clients connecting during that join.
const listenerPorts = { first: 16_384, last: 32_767 };
let nextListenerPort = randomInt(listenerPorts.first, listenerPorts.last + 1);
async function freePort() {
  for (let tries = 0; tries <= listenerPorts.last - listenerPorts.first; tries++) {
    const port = nextListenerPort;
    nextListenerPort = port === listenerPorts.last ? listenerPorts.first : port + 1;
    try {
      await new Promise<void>((resolve, reject) => {
        const probe = createServer().once("error", reject).listen(port, "127.0.0.1", () => probe.close(() => resolve()));
      });
      return port;
    } catch (error) {
      if (!["EADDRINUSE", "EACCES"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
    }
  }
  throw new Error("No free cluster test listener port is available.");
}

/**
 * A cluster on PostgreSQL and an object store: its first machine made by `init` and started as a member, an operator
 * signed in, machines that join by token and start, and a gateway machine in front.
 */
async function cluster(t: TestContext, modules = MODULES) {
  // Each cluster gets an empty database. PostgreSQL stays up until every member has closed.
  postgres ??= await startTestPostgres();
  const stores = {
    WORKSPACE_DATABASE: "postgres", WORKSPACE_DATABASE_URL: await postgres.database(),
    WORKSPACE_BUS: await clusterBus(t), WORKSPACE_STORAGE: "s3", WORKSPACE_S3_FORCE_PATH_STYLE: "true", WORKSPACE_S3_ENDPOINT: standIn!.url, WORKSPACE_S3_BUCKET: "workspace", WORKSPACE_S3_PREFIX: `n7-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    WORKSPACE_S3_ACCESS_KEY_ID: "stand-in-key", WORKSPACE_S3_SECRET_ACCESS_KEY: "stand-in-secret",
  };
  const directory = (name: string) => {
    const made = mkdtempSync(join(tmpdir(), `workspace-${name}-`));
    t.after(() => rmSync(made, { recursive: true, force: true }));
    return made;
  };
  const common = { WORKSPACE_MODULES: modules, WORKSPACE_TESTING: "1", WORKSPACE_WORKER: "", WORKSPACE_DRAIN_SECONDS: "5", WORKSPACE_WORKER_INTERVAL: "100" };
  const setup = await accountsServer(t, { ...common, ...stores }, available);
  const firstData = setup.data;
  const terminal = { out: () => {}, err: () => {}, fetch: (async () => { throw new Error("not used"); }) as typeof fetch };
  assert.equal(await runCluster(["init", "--address", `127.0.0.1:${await freePort()}`, "--name", "first"], { WORKSPACE_DATA: firstData, WORKSPACE_URL: PAGE, WORKSPACE_AUTH: "oidc", ...stores }, terminal), 0);

  /** A machine: its row's id, its data directory with its node file, its port, the release it runs and its own settings. */
  type Machine = { name: string; node: string; data: string; port: number; release: string; variables: Record<string, string>; server: Awaited<ReturnType<typeof accountsServer>> };
  const start = async (machine: Omit<Machine, "server">) => {
    const server = await accountsServer(t, { ...common, ...machine.variables, WORKSPACE_DATA: machine.data, PORT: String(machine.port) }, available, { version: machine.release });
    await server.server.app.listen({ port: machine.port, host: "127.0.0.1" });
    return { ...machine, server };
  };
  const firstNode = (await setup.database.cluster.nodes()).find((node) => node.name === "first")!.id;
  // The first machine's stores are in its environment; the others' came with their node file when they joined.
  const first = await start({ name: "first", node: firstNode, data: firstData, port: await freePort(), release: version, variables: { ...stores, WORKSPACE_ROLES: "api,collab,worker" } });
  await first.server.database.accounts.addAdministrator("olga@example.com", Date.now());
  const olga = await first.server.person("olga", "admin");
  await first.server.database.accounts.claimAdministrator("olga@example.com", "olga");
  const capability = async <T,>(id: string, input: object): Promise<T> => {
    const answer = await first.server.capability(id, input, olga);
    assert.equal(answer.status, 200, `${id}: ${JSON.stringify(answer.body)}`);
    return answer.body as T;
  };
  const view = await capability<ClusterView>("workspace.cluster.get", {});
  const fetchOf: typeof fetch = (async (url: string | URL, init?: RequestInit) => {
    const answer = await first.server.server.app.inject({ method: "POST", url: new URL(url).pathname, payload: init?.body as string, headers: { "content-type": "application/json", host: new URL(PAGE).host } });
    return new Response(answer.body, { status: answer.statusCode });
  }) as typeof fetch;
  const joinAs = async (roles: NodeView["roles"], name: string) => {
    const token = (await capability<{ token: string }>("workspace.cluster.token.create", { roles })).token;
    const data = directory(name);
    const joined = await joinCluster({ url: PAGE, token, roles, name, address: `127.0.0.1:${await freePort()}`, data, version: view.version, features: view.features }, { fetch: fetchOf });
    return { name, node: joined.node, data };
  };
  const machine = async (roles: NodeView["roles"], name: string) => start({ ...await joinAs(roles, name), port: await freePort(), release: version, variables: {} });

  const gatewayMachine = await joinAs(["gateway"], "gateway");
  const gateway = await startGatewayProcess(readConfig({ WORKSPACE_DATA: gatewayMachine.data, PORT: "0", WORKSPACE_DRAIN_SECONDS: "1" }), { error: () => {}, warn: () => {} });
  t.after(() => gateway.close());
  return { first, olga, machine, start, gateway, repository: first.server.database.cluster, database: first.server.database };
}

/** Sends a command until it is answered, as a client that retries does; answers how many tries it took and the last answer. */
async function untilAnswered(send: () => Promise<{ status: number; body: any }>, tries = 100) {
  let last = { status: 0, body: {} as any };
  for (let attempt = 1; attempt <= tries; attempt++) {
    last = await send();
    if (last.status === 200) return { attempts: attempt, last };
    // Only what a retry can fix is tried again: the way in or a machine that is going away.
    if (![0, 421, 502, 503, 504].includes(last.status)) return { attempts: attempt, last };
    await wait(50);
  }
  return { attempts: tries, last };
}

test("a worker leaves tasks queued by a finishing request for the next worker while HTTP drains", async (t) => {
  let tasks!: Tasks;
  const observed: ServerModule = {
    ...fixture,
    start(context, services) {
      tasks = services.get(TASKS);
      return fixture.start(context, services);
    },
  };
  const { server, person, database } = await accountsServer(t, {
    WORKSPACE_MODULES: MODULES, WORKSPACE_TESTING: "1", WORKSPACE_WORKER: "", WORKSPACE_DRAIN_SECONDS: "0",
  }, [...installed, observed]);
  await person("olga", "admin");
  let taskId = "";
  server.app.addHook("preClose", async () => {
    // The last request commits its work while HTTP is still closing. Force a poll before the next process starts.
    taskId = (await tasks.enqueue("upgradefixture.work.run", { n: -1 }, {
      workspace: "default", actor: { kind: "person", id: "olga", name: "olga" }, scopes: ["write"], channel: "http", requestId: "last",
    })).id;
    await tasks.tick();
  });
  await server.app.ready();
  await server.close();
  const task = await database.work.tasks.get(taskId);
  assert.equal(task?.state, "queued");
  assert.equal(task.attempts, 0);
});

test("postgres: CL-05: every machine upgraded one at a time while people send commands and tasks run: no request fails that a retry does not fix, nothing is lost or done twice", async (t) => {
  runs.clear();
  let working = true;
  let work: Promise<void> | undefined;
  t.after(async () => { working = false; await work; });
  const { first, olga, machine, start, gateway, repository, database } = await cluster(t);
  const second = await machine(["api", "worker"], "second");
  await gateway.gateway.reload();
  assert.deepEqual(gateway.gateway.current().api.map((entry) => entry.name).sort(), ["first", "second"]);

  // A bounded number of distinct commands can await their worker. Keep sending through the gateway even when it is full.
  const sent: { n: number; attempts: number; status: number; task: unknown; reason?: string }[] = [];
  const principals = new Set<string | undefined>();
  let next = 0;
  const send = async (n: number) => {
    const answered = await untilAnswered(() => ask(gateway.port, "POST", "/workspace-api/capabilities/upgradefixture.work.start", { ...olga, "idempotency-key": `n7-${n}` }, { n }));
    const { status, body } = answered.last;
    sent.push({ n, attempts: answered.attempts, status, task: body?.task, ...(status !== 200 && { reason: body?.message }) });
    return status === 200;
  };
  work = (async () => {
    let lastAnswered: number | undefined;
    while (working) {
      // The offline-peer probe also allocates keys. Only replay a command this client has already heard back from.
      const n: number = lastAnswered === undefined || next - runs.size < 4 ? next++ : lastAnswered;
      if (await send(n)) lastAnswered = n;
      const session = await untilAnswered(() => ask(gateway.port, "GET", "/workspace-api/session", olga));
      principals.add(session.last.body?.principal?.user?.id);
      await wait(20);
    }
  })();
  await wait(500);

  // One machine at a time, as `ows upgrade` does on each: its turn, its drain, the next release, back in the
  // roster. While one is away, the other is refused its turn and nothing is installed on it.
  let machines = { first, second };
  const said: string[] = [];
  const terminal = { out: (line: string) => said.push(line), err: (line: string) => said.push(line), fetch };
  for (const name of ["first", "second"] as const) {
    const current = machines[name];
    const other = machines[name === "first" ? "second" : "first"];
    const upgraded = await upgradeMember(async () => {
      await current.server.server.close();
      // The surviving machine must accept new work and answer its replay while its peer is actually offline.
      const whileAway = next++;
      await send(whileAway);
      await send(whileAway);
      let installed = false;
      await assert.rejects(upgradeMember(async () => { installed = true; return NEXT; }, { env: { ...other.variables, WORKSPACE_DATA: other.data }, terminal }),
        (error: unknown) => error instanceof Error && new RegExp(`one at a time, and ${name} is away`).test(error.message));
      assert.equal(installed, false, `while ${name} is away, ${other.name} is not upgraded`);
      machines = { ...machines, [name]: await start({ ...current, release: NEXT }) };
      return NEXT;
    }, { env: { ...current.variables, WORKSPACE_DATA: current.data }, terminal, timeoutMs: 20_000, everyMs: 100 });
    assert.deepEqual(upgraded, { release: NEXT, member: true });
    assert.equal((await repository.node(current.node))?.version, NEXT);
    const cluster = await database.cluster.cluster();
    assert.equal(cluster?.version, name === "first" ? version : NEXT, name === "first" ? "the cluster stays while another runs the release before" : "the last machine carries the cluster");
    await gateway.gateway.reload();
    const target = next + 10;
    const until = Date.now() + 20_000;
    while (next < target && Date.now() < until) await wait(20);
    assert.ok(next >= target, `work continued after ${name} returned`);
  }
  assert.ok(said.some((line) => /first is back in the cluster with 99\.0\.0, serving from 1 process/.test(line)), said.join("\n"));
  assert.deepEqual((await repository.nodes()).filter((node) => node.state === "active" && node.roles.includes("api")).map((node) => node.version), [NEXT, NEXT]);

  working = false;
  await work;
  // Nothing lost: every command answered; nothing done twice: each task ran once, however often its command was sent.
  assert.ok(next > 20, `people kept working: ${next} distinct commands`);
  assert.deepEqual(sent.filter((entry) => entry.status !== 200), [], "every command was answered, retried where it had to be");
  const deadline = Date.now() + 20_000;
  const records = () => database.work.tasks.list({ workspace: "default", queue: "upgradefixture", limit: next + 1 });
  let tasks = await records();
  while (tasks.some(task => task.state !== "done") && Date.now() < deadline) {
    await wait(100);
    tasks = await records();
  }
  assert.equal(tasks.length, next, "one stored task per distinct command, however often it was sent");
  assert.equal(runs.size, next, "only the submitted commands ran");
  const byId = new Map(tasks.map(task => [task.id, task]));
  for (const { n, task: id } of sent) {
    assert.equal(runs.get(n), 1, `command ${n} ran exactly once`);
    assert.ok(typeof id === "string", `command ${n} returned a task id`);
    const task = byId.get(id);
    assert.equal(task?.state, "done", `command ${n}'s task completed`);
    assert.deepEqual(task.output, { n }, `every receipt for command ${n} resolves to its result`);
  }
  assert.deepEqual([...principals], ["olga"], "signed in all along");
  t.diagnostic(`${next} distinct commands in ${sent.length} submissions; ${sent.filter((entry) => entry.attempts > 1).length} needed more than one try`);
});

test("postgres: the responsible person approves pending mail through the gateway after its first API node stops", async (t) => {
  const { firstDayInbox } = await import(new URL("../../../tests/support/first-day-inbox.ts", import.meta.url).href);
  const inbox = await firstDayInbox();
  t.after(() => inbox.stop());
  const { first, olga, machine, gateway } = await cluster(t, "organization,authorization,admin,files,drive,automation,mail,notifications");
  const reviewer = await first.server.person("bob", "member");
  const call = (id: string, input: object, who: Headers) => ask(gateway.port, "POST", "/workspace-api/capabilities/" + id, who, input);
  async function ok(id: string, input: object, who = olga) {
    const answer = await call(id, input, who);
    assert.equal(answer.status, 200, id + ": " + JSON.stringify(answer.body));
    return answer.body;
  }
  for (const [name, value] of [["mode", "test"], ["url", inbox.url], ["secret", inbox.secret]]) {
    await ok("admin.setting.change", { key: "mail.native." + name, value, expectedVersion: 0 });
  }
  const { account } = await ok("identity.serviceaccount.create", { name: "Operations", responsible: "bob", purpose: "Send reviewed reports" });
  const message = { mailbox: "alice@openworkspace.test", to: ["bob@openworkspace.test"], subject: "Weekly report", text: "The approved report." };
  await ok("mail.admin.binding.set", { serviceAccount: account.id, address: message.mailbox, bound: true });
  await ok("mail.admin.binding.set", { user: "bob", address: message.to[0], bound: true });
  const flow = await ok("automation.flow.create", { definition: {
    document: { dsl: "1.0.0", namespace: "default", name: "weekly-report", version: "1.0.0" },
    do: [{ send: { call: "mail.message.send:1@default", with: message } }],
  } });
  await ok("automation.flow.turnon", { id: flow.id, revision: flow.draftRevision, serviceAccount: account.id, taskOwner: "bob" });
  const { run } = await ok("automation.flow.run", { id: flow.id, mode: "live" });
  const view = () => ok("automation.run.get", { id: run });
  const received = async () => (await ok("mail.message.search", { mailbox: message.to[0], folder: "inbox", subject: message.subject }, reviewer)).messages;
  await t.waitFor(async () => assert.equal((await view()).state, "waiting"), { timeout: 20_000 });
  const request = (await view()).steps[0].awaiting.request;
  assert.deepEqual((await ok("workspace.request.get", { id: request }, reviewer)).shown.recipients, message.to);
  assert.deepEqual(await received(), []);

  await machine(["api", "worker"], "second");
  await gateway.gateway.reload();
  assert.deepEqual(gateway.gateway.current().api.map(entry => entry.name).sort(), ["first", "second"]);
  await first.server.server.close();

  assert.equal((await ask(gateway.port, "GET", "/workspace-api/session", reviewer)).body.principal.user.id, "bob");
  const approve = { id: request, decision: "approve" };
  assert.equal((await call("workspace.request.decide", approve, olga)).status, 404);
  assert.equal((await ok("workspace.request.get", { id: request }, reviewer)).state, "waiting");
  await ok("workspace.request.decide", approve, reviewer);
  await ok("workspace.request.decide", approve, reviewer);
  await t.waitFor(async () => assert.equal((await view()).state, "done"), { timeout: 20_000 });
  await t.waitFor(async () => assert.equal((await received()).length, 1), { timeout: 10_000 });
  const [delivered] = await received();
  const thread = await ok("mail.thread.get", { mailbox: message.to[0], message: delivered.id }, reviewer);
  assert.deepEqual([delivered.from, thread.messages[0].to, thread.messages[0].text.trim()], [message.mailbox, message.to, message.text]);
  assert.equal((await ok("workspace.request.get", { id: request }, reviewer)).decidedBy.id, "bob");
});

test("postgres: CL-09: api machines go from two to four under load: throughput rises, and people stay signed in", async (t) => {
  const { olga, machine, gateway } = await cluster(t);
  // The first machine and one more are the two api machines; two more join under load.
  const machines = [await machine(["api"], "api-2")];
  await gateway.gateway.reload();
  assert.deepEqual(gateway.gateway.current().api.map((entry) => entry.name).sort(), ["api-2", "first"]);

  /** Twelve people sending at once for `ms`: how many calls were answered, and by whom, as each is signed in. */
  const load = async (ms: number) => {
    const until = Date.now() + ms;
    const statuses: number[] = [];
    let n = 0;
    let answered = 0;
    await Promise.all(Array.from({ length: 12 }, async () => {
      while (Date.now() < until) {
        const answer = await ask(gateway.port, "POST", "/workspace-api/capabilities/upgradefixture.work.hold", olga, { n: n++ });
        statuses.push(answer.status);
        if (Date.now() <= until && answer.status === 200) answered++;
      }
    }));
    return { answered, statuses };
  };
  const two = await load(4_500);
  machines.push(await machine(["api"], "api-3"), await machine(["api"], "api-4"));
  assert.equal(machines.length, 3);
  await gateway.gateway.reload();
  assert.equal(gateway.gateway.current().api.length, 4);
  const four = await load(4_500);
  t.diagnostic(`answered in 4.5 s: ${two.answered} with two api machines, ${four.answered} with four`);
  assert.deepEqual([...new Set([...two.statuses, ...four.statuses])], [200], "every call was answered, as someone signed in");
  assert.ok(two.answered > 0, "two machines answered requests during the measurement");
  assert.ok(four.answered >= two.answered * 1.5, `throughput rises: ${two.answered} with two, ${four.answered} with four`);
  const session = await ask(gateway.port, "GET", "/workspace-api/session", olga);
  assert.equal(session.body.principal?.user?.id, "olga", "still signed in");
});

test("upgradeMember upgrades a machine that runs alone at once", async (t) => {
  const data = mkdtempSync(join(tmpdir(), "workspace-alone-"));
  t.after(() => rmSync(data, { recursive: true, force: true }));
  const said: string[] = [];
  const terminal = { out: (line: string) => said.push(line), err: (line: string) => said.push(line), fetch };
  const alone = await upgradeMember(async () => NEXT, { env: { WORKSPACE_DATA: data }, terminal });
  assert.deepEqual(alone, { release: NEXT, member: false });
});
