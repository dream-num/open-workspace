/*
 * Many signed-in people submit independent live Flows. See flows-load.md for the
 * worker matrix and the distinction between admission and durable completion.
 */
import assert from "node:assert/strict";
import { fork, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { monitorEventLoopDelay } from "node:perf_hooks";
import { test, type TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { accountsServer, PAGE, type Headers } from "../../apps/api/src/testing.ts";
import { flowDslVersion, type FlowDocument, type FlowView } from "../../modules/automation/server/flows.ts";
import { startTestPostgres } from "../../platform/database/src/testing/postgres.ts";
import { freePort } from "../support/first-run.ts";

function size(name: string, fallback: number, max: number, min = 1) {
  const value = Number(process.env[name] ?? fallback);
  assert.ok(Number.isInteger(value) && value >= min && value <= max, `${name} must be between ${min} and ${max}`);
  return value;
}

const people = size("FLOW_PEOPLE", 32, 1000);
const organizations = size("FLOW_ORGS", 1, people);
const hotPeople = size("FLOW_HOT_PEOPLE", 0, organizations > 1 ? people - organizations + 1 : 0, 0);
const rounds = size("FLOW_ROUNDS", 4, 100);
const trials = size("FLOW_TRIALS", 1, 5);
const concurrency = size("FLOW_CONCURRENCY", Math.min(people, 32), 256);
const steps = size("FLOW_STEPS", 4, 50);
const workers = size("FLOW_WORKERS", 0, 8, 0);
const interval = size("FLOW_INTERVAL_MS", 100, 10_000, 20);
const options = { people, organizations, hotPeople, rounds, concurrency, steps, workers, interval };
const modules = "organization,authorization,admin,localization,files,drive,automation";

async function batch<T>(count: number, parallel: number, work: (index: number) => Promise<T>) {
  const values: T[] = [];
  let next = 0;
  const settled = await Promise.allSettled(Array.from({ length: Math.min(count, parallel) }, async () => {
    while (next < count) {
      const index = next++;
      try { values[index] = await work(index); }
      catch (error) {
        // Stop feeding the burst, but let outstanding calls finish before tearing down their database.
        next = count;
        throw error;
      }
    }
  }));
  for (const result of settled) if (result.status === "rejected") throw result.reason;
  return values;
}

function percentiles(values: number[]) {
  const sorted = values.toSorted((a, b) => a - b);
  const at = (p: number) => sorted[Math.ceil(sorted.length * p) - 1];
  return { p50: at(0.5), p95: at(0.95), p99: at(0.99), max: sorted.at(-1) };
}

// A task's lease starts at startedAt and ends at endedAt. At equal timestamps a release goes first.
function peakRunning(rows: { workspace: string; start: number; end: number }[]) {
  const changes = rows.flatMap(({ workspace, start, end }) => [
    { workspace, at: start, delta: 1 }, { workspace, at: end, delta: -1 },
  ]).sort((a, b) => a.at - b.at || a.delta - b.delta);
  const running = new Map<string, number>();
  let total = 0, peak = 0, perOrganization = 0;
  for (const { workspace, delta } of changes) {
    const active = (running.get(workspace) ?? 0) + delta;
    running.set(workspace, active);
    total += delta;
    peak = Math.max(peak, total);
    perOrganization = Math.max(perOrganization, active);
  }
  return { peak, perOrganization };
}

async function completed(port: string) {
  const response = await fetch(`http://127.0.0.1:${port}/metrics`, { signal: AbortSignal.timeout(5000) });
  assert.ok(response.ok);
  const metric = (await response.text()).split("\n").find(line => line.startsWith("workspace_tasks_ended_total{")
    && line.includes('kind="automation.run.execute"') && line.includes('state="done"'));
  return metric ? Number(metric.split(" ").at(-1)) : 0;
}

async function benchmark(context: TestContext, url: string) {
  const settings = {
    WORKSPACE_DATABASE: "postgres", WORKSPACE_DATABASE_URL: url, WORKSPACE_MODULES: modules,
    WORKSPACE_WORKER_INTERVAL: String(interval), WORKSPACE_WORKER: "", WORKSPACE_AUTH: "oidc", WORKSPACE_URL: PAGE,
    WORKSPACE_OIDC_ISSUER: "http://127.0.0.1:9", WORKSPACE_OIDC_CLIENT_ID: "workspace", WORKSPACE_EXCHANGE_UNIT_RUNTIME: "in-process",
  };
  const ports: string[] = [];
  if (!workers) ports.push(await freePort());
  const api = await accountsServer(context, {
    ...settings, WORKSPACE_ROLES: workers ? "api" : "api,worker", WORKSPACE_METRICS: ports[0] ?? "off",
  });
  const { database, capability } = api;
  const children: ChildProcess[] = [];
  try {
    for (let i = 0; i < workers; i++) {
      const port = await freePort();
      const child = fork(fileURLToPath(import.meta.resolve("../../apps/api/src/main.ts")), [], {
        env: { PATH: process.env.PATH, ...settings, WORKSPACE_DATA: api.data, WORKSPACE_ROLES: "worker", WORKSPACE_METRICS: port },
      });
      children.push(child);
      const ready = once(child, "message", { signal: AbortSignal.timeout(60_000) });
      const [message] = await Promise.race([ready, once(child, "exit")]);
      assert.equal(message, "ready", "worker failed to start");
      ports.push(port);
    }
    const call = async <T,>(headers: Headers, id: string, input: object): Promise<T> => {
      const answer = await capability(id, input, headers);
      assert.equal(answer.status, 200, `${id} HTTP ${answer.status}: ${answer.body?.message}`);
      return answer.body;
    };
    const workspaces = await batch(organizations, 4, async i => {
      const id = i ? `org-${i}` : "default";
      if (i) await api.organization(id, id);
      return id;
    });
    // Mix short and long runs within each organization, including the one with a disproportionate backlog.
    const assigned = workspaces.map(() => 0);
    const users = await batch(people, 4, async i => {
      let org = i % organizations;
      if (hotPeople) org = i < hotPeople ? 0 : 1 + (i - hotPeople) % (organizations - 1);
      const workspace = workspaces[org];
      const length = assigned[org]++ % 2 === 0 ? 1 : steps;
      const actor = `person-${i}`;
      const headers = await api.person(actor, "member", workspace, 3_600_000);
      const definition: FlowDocument = {
        document: { dsl: flowDslVersion, namespace: "default", name: actor, version: "1.0.0" },
        input: { schema: { format: "json", document: { type: "object", required: ["marker"], properties: { marker: { type: "integer" } } } } },
        do: Array.from({ length }, (_, j) => ({ [`copy${j}`]: { set: { marker: "${ $workflow.input.marker }" } } })),
      };
      const flow = await call<FlowView>(headers, "automation.flow.create", { definition });
      await call(headers, "automation.flow.turnon", { id: flow.id, revision: flow.draftRevision });
      return { headers, actor, workspace, flow: flow.id, length };
    });
    async function submitAndDrain(count: number) {
      const started = Date.now();
      const submissions = await batch(count, concurrency, async marker => {
        const user = users[marker % people];
        const sent = Date.now();
        const answer = await capability("automation.flow.run", {
          id: user.flow, mode: "live", input: { marker },
        }, user.headers);
        if (answer.status !== 200) return { rejected: `${answer.status}/${answer.body?.code}` } as const;
        const { run, task } = answer.body as { run: string; task: string };
        return { run, task, user, marker, sent, received: Date.now() };
      });
      const submitted = submissions.filter(row => row.rejected === undefined);
      const errors: Record<string, number> = {};
      for (const { rejected } of submissions) if (rejected) errors[rejected] = (errors[rejected] ?? 0) + 1;
      if (submitted.length !== count) console.error(JSON.stringify({ ...options, count, admitted: submitted.length, errors }));
      assert.equal(submitted.length, count, "all requests must be admitted before comparing throughput");
      assert.equal(new Set(submitted.map(row => row.task)).size, count);
      assert.equal(new Set(submitted.map(row => row.run)).size, count);
      for (;;) {
        const states = (await database.work.tasks.counts()).filter(row => row.queue === "automation");
        if (!states.some(row => ["queued", "running", "retrying", "waiting"].includes(row.state))) break;
        assert.ok(Date.now() - started < 300_000, `Flow backlog did not drain: ${JSON.stringify(states)}`);
        await sleep(100);
      }
      return { started, submitted };
    }
    async function burst(count: number) {
      const delay = monitorEventLoopDelay({ resolution: 5 });
      delay.enable();
      const { started, submitted } = await submitAndDrain(count).finally(() => delay.disable());
      const apiLoopMs = { p95: Number((delay.percentile(95) / 1e6).toFixed(2)), max: Number((delay.max / 1e6).toFixed(2)) };
      const results = await batch(count, 8, async i => {
        const { user, run, task, marker, sent, received } = submitted[i];
        const record = await database.work.tasks.get(task);
        const history = await database.automation.documentRun(user.workspace, run);
        assert.ok(record?.state === "done" && record.startedAt && record.endedAt, `task ${i}: ${record?.state} ${record?.error?.code}`);
        assert.ok(history?.state === "done", `run ${i}: ${history?.state} ${history?.error?.code}`);
        assert.deepEqual([record.workspace, record.actor.id], [user.workspace, user.actor]);
        assert.equal(record.attempts, 1, `task ${i} took ${record.attempts} attempts over ${record.endedAt - record.startedAt} ms`);
        assert.deepEqual([history.flow, history.actor.id, history.task], [user.flow, user.actor, task]);
        const saved = await database.automation.steps(run);
        assert.equal(saved.length, user.length);
        saved.forEach((step, j) => assert.deepEqual([step.name, step.state, step.attempt, step.output], [`copy${j}`, "done", 1, { marker }]));
        return { admission: received - sent, queue: record.startedAt - record.createdAt, service: record.endedAt - record.startedAt,
          total: record.endedAt - sent, workspace: record.workspace, start: record.startedAt, end: record.endedAt };
      });
      const elapsedMs = results.reduce((end, row) => Math.max(end, row.end), started) - started;
      const hot = results.filter(row => row.workspace === "default");
      const others = results.filter(row => row.workspace !== "default");
      return { count, elapsedMs, runsPerSecond: Number((count * 1000 / elapsedMs).toFixed(2)), running: peakRunning(results), apiLoopMs,
        ...(hotPeople && { hotQueueMs: percentiles(hot.map(row => row.queue)), otherQueueMs: percentiles(others.map(row => row.queue)) }),
        admissionMs: percentiles(results.map(row => row.admission)), queueMs: percentiles(results.map(row => row.queue)),
        serviceMs: percentiles(results.map(row => row.service)), completionMs: percentiles(results.map(row => row.total)) };
    }
    await burst(Math.min(people, 16));
    for (let trial = 1; trial <= trials; trial++) {
      const before = await Promise.all(ports.map(completed));
      const result = await burst(people * rounds);
      const perWorker = await Promise.all(ports.map(async (port, i) => await completed(port) - before[i]));
      assert.ok(result.running.perOrganization <= 2, "the automation queue share applies across workers (FLW-053)");
      assert.equal(perWorker.reduce((a, b) => a + b), result.count);
      console.log(JSON.stringify({ ...options, trial, ...result, perWorker }));
    }
  } finally {
    await Promise.all(children.map(async child => {
      if (child.exitCode !== null || child.signalCode) return;
      const exit = once(child, "exit", { signal: AbortSignal.timeout(15_000) });
      if (child.connected) child.disconnect();
      try { await exit; } finally { if (child.exitCode === null) child.kill("SIGKILL"); }
    }));
  }
}

test("live Flows finish once for the right person under concurrent load", async context => {
  const pg = await startTestPostgres();
  context.after(() => pg.stop());
  const url = await pg.database();
  await context.test(JSON.stringify(options), t => benchmark(t, url));
});
