import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { fork } from "node:child_process";
import { once } from "node:events";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHistogram } from "node:perf_hooks";
import { setImmediate as yieldTurn, setTimeout as wait } from "node:timers/promises";
import { parseArgs } from "node:util";
import { summarizeLatencies } from "../../apps/api/src/benchmark-300-seats.ts";
import { conversationAffinity } from "../../apps/api/src/gateway.ts";
import { startGateway, type Gateway } from "../../platform/server-core/src/cluster/gateway.ts";
import { removeTestDirectory } from "../../platform/database/src/testing/directory.ts";
import { seedEnterprise } from "../../platform/database/src/testing/enterprise.ts";
import { seedWorkday, workdayQueues, workdayWal } from "../../platform/database/src/testing/enterprise-workday.ts";
import { startTestPostgres } from "../../platform/database/src/testing/postgres.ts";
import { checkAgent, configureAgent, type TestAgent } from "./enterprise-agent.mts";
import { suiteOwner } from "./enterprise-suite.mts";
import { AdmissionRefused, runWorkday, suiteSchedule, workdayApi, workdayPlacement, type WorkdayOptions } from "./enterprise-workday.mts";

const { values } = parseArgs({ options: {
  large: { type: "boolean", default: false },
  pool: { type: "string", default: "12" },
  metrics: { type: "boolean", default: false },
  pgCalls: { type: "boolean", default: false },
  workflowsOnly: { type: "boolean", default: false },
  suiteRate: { type: "string", default: "0" },
  splitForms: { type: "boolean", default: false },
  agentEvery: { type: "string", default: "0" },
  workday: { type: "boolean", default: false },
  profile: { type: "string", default: "office" },
  baseRate: { type: "string", default: "60" },
  searchRate: { type: "string", default: "10" },
  searchMode: { type: "string", default: "on" },
  sendLimit: { type: "string", default: "32" },
  visibilitySeconds: { type: "string", default: "0" },
  probeEvery: { type: "string", default: "0" },
  warmSearchSeconds: { type: "string", default: "0" },
  liveApi: { type: "string" },
  searchEngine: { type: "string", default: "database" },
  apiCount: { type: "string" },
  writers: { type: "string" },
  primaryWriter: { type: "boolean", default: false },
  workerPool: { type: "string", default: "0" },
  soakSeconds: { type: "string", default: "0" },
  httpGateway: { type: "boolean", default: false },
  compare: { type: "boolean", default: false },
  rates: { type: "string" },
  rateSeconds: { type: "string" },
  seconds: { type: "string", default: "30" },
  active: { type: "string" },
  drainRate: { type: "string" },
  seats: { type: "string", default: "100000" },
  concurrency: { type: "string", default: "16" },
  rounds: { type: "string", default: "10" },
} });
const seats = Number(values.seats), concurrency = Number(values.concurrency), rounds = Number(values.rounds);
const active = Number(values.active ?? (values.workday ? 10000 : concurrency)), seconds = Number(values.seconds);
const rates = values.rates?.split(",").map(Number) ?? [];
const drainRate = values.drainRate === undefined ? undefined : Number(values.drainRate);
const { large, metrics, pgCalls, compare, workflowsOnly } = values;
const profile = values.profile;
const searchMode = values.searchMode;
const searchEngine = values.searchEngine;
assert(searchEngine === "database" || searchEngine === "tantivy");
assert(searchMode === "on" || searchMode === "idle" || searchMode === "off");
assert(profile === "office" || profile === "challenge");
const pools = values.pool.split(",").map(Number);
assert(pools.every(pool => Number.isSafeInteger(pool) && pool >= 2));
assert([seats, concurrency, rounds, seconds, active, ...rates, drainRate ?? 1].every(n => Number.isSafeInteger(n) && n > 0));
assert(seats > active + 1 && active >= concurrency && concurrency <= 128);
const schedule = suiteSchedule({ suiteRate: Number(values.suiteRate), agentEvery: Number(values.agentEvery) });
assert(values.workday || (!schedule.suiteRate && !values.splitForms), "Run the concurrent suite with --workday.");
assert(!values.splitForms || schedule.suiteRate, "Separate Forms routing needs a positive suite rate.");
if (values.workday) {
  assert(!large && !compare && !workflowsOnly && drainRate === undefined);
  assert(seats >= 40 && seats % 10 === 0 && active >= 10);
  assert([values.baseRate, values.searchRate].every(rate => Number.isSafeInteger(Number(rate)) && Number(rate) > 0));
}

export interface SuiteNode { key: string; agent: boolean }
async function startNode(url: string, directory: string, pool: number, workday?: { worker: boolean; workerOnly?: boolean; bus: string; searchMode?: WorkdayOptions["searchMode"]; searchEngine?: WorkdayOptions["searchEngine"]; suite?: SuiteNode }) {
  const child = fork(new URL("./enterprise-node.mts", import.meta.url), [], { silent: false });
  const exited = once(child, "exit");
  child.send({ url, directory, pool, metrics, pgCalls: pgCalls || !!workday, workday });
  const [ready] = await Promise.race([once(child, "message"), exited]);
  if (workday?.workerOnly ? !ready?.workerReady : !ready?.address || (metrics && !ready.scrape)) {
    if (child.connected) child.disconnect();
    await exited;
    throw new Error("API process failed to start its listeners.");
  }
  async function calls(): Promise<number> {
    const response = once(child, "message");
    child.send("pgCalls");
    const [count] = await Promise.race([response, exited.then(() => [])]);
    assert(Number.isSafeInteger(count), "API process failed to return a query count.");
    return count;
  }
  async function resources(): Promise<{ calls: number; micros: number; rss: number; peakKiB: number }> {
    const response = once(child, "message");
    child.send("resources");
    const [sample] = await Promise.race([response, exited.then(() => [])]);
    assert(sample && Number.isSafeInteger(sample.calls));
    return sample;
  }
  return { address: String(ready.address), ...(typeof ready.live === "string" && { live: ready.live, nativePid: Number(ready.nativePid) }),
    scrape: ready.scrape as string | undefined, calls, resources, async close() {
    if (child.connected) child.disconnect();
    await exited;
  } };
}

type Session = Awaited<ReturnType<typeof seedEnterprise>>["sessions"][number];
type Node = Awaited<ReturnType<typeof startNode>>;
async function request(node: Pick<Node, "address">, session: Pick<Session, "cookie">, operation: string, input: object) {
  const response = await fetch(node.address + "/workspace-api/capabilities/" + operation, {
    method: "POST", headers: { origin: "http://127.0.0.1:4999", cookie: session.cookie, "content-type": "application/json" },
    body: JSON.stringify(input), signal: AbortSignal.timeout(60_000),
  });
  return { status: response.status, body: await response.json() };
}

async function call<T>(node: Pick<Node, "address">, session: Session, operation: string, input: object) {
  const response = await request(node, session, operation, input);
  const { body } = response;
  if (response.status === 503 && body?.admitted === false) throw new AdmissionRefused(operation);
  if (response.status !== 200) throw new Error(operation + " " + response.status + " " + (body as { message?: string }).message);
  return body as T;
}

const reads = [
  "calendar.event.list", "todos.item.list", "forms.response.mine", "sites.project.get", "contacts.contact.list", "automation.decision.list",
  ...(workflowsOnly ? [] : ["decisions.decision.list"]),
];
async function exercise(node: Pick<Node, "address">, session: Session, operation: string) {
  const { person } = session;
  if (operation === "contacts.contact.update") {
    const result = await call<{ version: number }>(node, session, operation, {
      id: person + "-1", expectedVersion: session.version, contact: { name: { full: "Revision " + session.version } },
    });
    assert.equal(result.version, session.version + 1);
    session.version = result.version;
    return;
  }
  if (operation === "sites.project.get") {
    const result = await call<{ id: string; version: number; access: { canEdit: boolean } }>(node, session, operation, { site: person });
    assert.equal(result.id, person);
    assert(result.access.canEdit);
    assert.equal(result.version, session.expected);
  } else if (operation === "decisions.decision.list") {
    const result = await call<{ decisions: { id: string; ownerId: string }[] }>(node, session, operation, { role: "owner" });
    assert.equal(result.decisions.length, session.expected);
    assert(result.decisions.every(row => row.ownerId === person && row.id.startsWith(person + "-")));
  } else if (operation === "automation.decision.list") {
    const result = await call<{ id: string }[]>(node, session, operation, {});
    assert.equal(result.length, large ? Math.min(50, session.expected * 5) : 1);
    assert(result.every(row => row.id.startsWith(person + "-")));
  } else {
    const input = operation === "calendar.event.list" ? { from: "2026-11-16T00:00:00Z", to: "2026-11-23T00:00:00Z" }
      : operation === "forms.response.mine" ? { formId: "survey" } : {};
    const result = await call<Record<string, { id: string; event?: string }[]>>(node, session, operation, input);
    const rows = result.occurrences ?? result.items ?? result.responses ?? result.contacts;
    const factor = operation === "todos.item.list" || operation === "contacts.contact.list" ? 5 : 10;
    const count = session.expected * (large ? factor : 1);
    assert.equal(rows.length, operation === "contacts.contact.list" ? Math.min(50, count) : count, operation);
    assert(rows.every(row => (row.event ?? row.id).startsWith(person + "-")), operation);
  }
}

async function measure(nodes: Node[], sessions: Session[], cycles: number, mixed: boolean, phase?: string) {
  const operations = mixed ? [...reads, "contacts.contact.update"] : reads;
  const samples = operations.map(() => [] as number[]);
  const errors = operations.map(() => 0);
  const before = pgCalls ? await Promise.all(nodes.map(node => node.calls())) : undefined;
  const started = performance.now();
  await Promise.all(sessions.map(async (session, worker) => {
    for (let step = 0; step < cycles * operations.length; step++) {
      const index = (worker + step) % operations.length;
      const node = nodes[(worker + Math.floor(step / operations.length)) % nodes.length];
      const start = performance.now();
      try {
        await exercise(node, session, operations[index]);
        samples[index].push(performance.now() - start);
      } catch (error) {
        if (!errors[index]++) console.error(operations[index], error);
      }
    }
  }));
  const seconds = (performance.now() - started) / 1000;
  let postgresCalls: number | undefined;
  if (before) {
    const after = await Promise.all(nodes.map(node => node.calls()));
    postgresCalls = after.reduce((total, calls, i) => total + calls - before[i], 0);
  }
  const overall = summarizeLatencies(samples.flat(), errors.reduce((a, b) => a + b, 0));
  const result = { nodes: nodes.length, concurrency: sessions.length, cycles, mixed, phase, seconds, rps: (overall.count - overall.errors) / seconds, postgresCalls, overall,
    operations: Object.fromEntries(operations.map((id, i) => [id, summarizeLatencies(samples[i], errors[i])])) };
  console.log(JSON.stringify(result));
  assert.equal(overall.errors, 0);
}

// Sample the existing gauges at most once per second. Do not queue scrapes on a saturated node.
function monitor(nodes: Node[]) {
  if (!metrics) return undefined;
  const samples = nodes.map(() => ({ count: 0, errors: 0, peakWaiting: 0, peakBusy: 0, maxLoopP99Ms: 0 }));
  let pending: Promise<void[]> | undefined;
  const timer = setInterval(() => {
    if (pending) return;
    pending = Promise.all(nodes.map(async (node, index) => {
      const sample = samples[index];
      try {
        const response = await fetch(node.scrape!, { signal: AbortSignal.timeout(3000) });
        const body = await response.text();
        const gauge = (label: string) => {
          const value = Number(body.split(label + " ")[1]?.split("\n")[0]);
          assert(Number.isFinite(value));
          return value;
        };
        const state = (name: string) => gauge(`workspace_database_pool_connections{state="${name}"}`);
        sample.peakWaiting = Math.max(sample.peakWaiting, state("waiting"));
        sample.peakBusy = Math.max(sample.peakBusy, state("open") - state("idle"));
        sample.maxLoopP99Ms = Math.max(sample.maxLoopP99Ms, 1000 * gauge('nodejs_eventloop_lag_seconds{quantile="0.99"}'));
        sample.count++;
      } catch { sample.errors++; }
    })).finally(() => { pending = undefined; });
  }, 1000);
  return async () => {
    clearInterval(timer);
    await pending;
    return samples;
  };
}

// Keep offering requests on schedule even when a node slows down. Never queue an unbounded backlog.
async function arrivals(nodes: Node[], sessions: Session[], rate: number, drain = false) {
  const operations = [...reads, "contacts.contact.update"];
  const histogram = () => createHistogram({ figures: 3 });
  const latency = histogram();
  const lag = histogram();
  const stats = operations.map(() => ({ latency: histogram(), errors: 0, dropped: 0 }));
  const busy = new Map<Session, { node: Node; pending: Promise<void> }>();
  const initialNodes = nodes.length;
  const offered = rate * seconds;
  const finishMonitoring = monitor(nodes);
  const missed = { capacity: 0, session: 0, deadline: 0 };
  const start = performance.now();
  let stopping: Promise<void> | undefined;
  let drainedMs: number | undefined;
  let peak = 0;
  for (let i = 0; i < offered; i++) {
    if (i > 0 && i % (60 * rate) === 0) {
      // Point-in-time totals include completions through this tick. In-flight calls finish in the final summary.
      console.log(JSON.stringify({
        progressSeconds: i / rate, rate, offered: i, successful: latency.count, inFlight: busy.size,
        errors: stats.reduce((sum, stat) => sum + stat.errors, 0), dropped: stats.reduce((sum, stat) => sum + stat.dropped, 0),
        p95Ms: latency.percentile(95) / 1000, p99Ms: latency.percentile(99) / 1000,
      }));
    }
    const scheduled = start + i * 1000 / rate;
    while (scheduled > performance.now()) {
      // A 1 ms timer would overshoot the last arrival at rates above 1,000/s.
      if (scheduled - performance.now() < 2 && i >= offered - Math.ceil(rate / 500)) await yieldTurn();
      else await wait(Math.max(1, scheduled - performance.now()));
    }
    if (drain && !stopping && i >= offered / 2) {
      const retiring = nodes.pop()!;
      const pending = [...busy.values()].filter(item => item.node === retiring).map(item => item.pending);
      const began = performance.now();
      stopping = Promise.all(pending).then(() => retiring.close()).then(() => { drainedMs = performance.now() - began; });
    }
    const session = sessions[i % sessions.length];
    const round = Math.floor(i / sessions.length);
    const index = (i % sessions.length + round) % operations.length;
    const operation = operations[index];
    const stat = stats[index];
    const now = performance.now();
    lag.record(Math.max(1, Math.round((now - scheduled) * 1000)));
    if (busy.size >= 128 || busy.has(session) || now >= start + seconds * 1000) {
      if (busy.size >= 128) missed.capacity++;
      else if (busy.has(session)) missed.session++;
      else missed.deadline++;
      stat.dropped++;
      continue;
    }
    // Alternate the starting node each cycle too, so even-sized mixes exercise every operation on both nodes.
    const cycle = Math.floor((i % sessions.length) / operations.length);
    const node = nodes[(i % sessions.length + round + (operations.length % 2 ? 0 : cycle)) % nodes.length];
    const pending = exercise(node, session, operation).then(() => {
      const us = Math.max(1, Math.round((performance.now() - scheduled) * 1000));
      latency.record(us);
      stat.latency.record(us);
    }, error => {
      if (!stat.errors++) console.error(operation, error);
    }).finally(() => { busy.delete(session); });
    busy.set(session, { node, pending });
    peak = Math.max(peak, busy.size);
  }
  await Promise.all([...busy.values()].map(item => item.pending));
  const elapsed = Math.max(seconds, (performance.now() - start) / 1000);
  await stopping;
  const resources = await finishMonitoring?.();
  const summarize = (h: ReturnType<typeof histogram>) => ({
    successful: h.count, p50Ms: h.percentile(50) / 1000, p95Ms: h.percentile(95) / 1000, p99Ms: h.percentile(99) / 1000,
  });
  const errors = stats.reduce((sum, stat) => sum + stat.errors, 0);
  const dropped = stats.reduce((sum, stat) => sum + stat.dropped, 0);
  assert.equal(latency.count + errors + dropped, offered);
  console.log(JSON.stringify({
    initialNodes, finalNodes: nodes.length, drainedMs, rate, seconds, offered, errors, dropped, missed, peak, resources, rps: latency.count / elapsed,
    dispatch: summarize(lag), overall: summarize(latency),
    operations: Object.fromEntries(operations.map((op, i) => [op, {
      ...summarize(stats[i].latency), dropped: stats[i].dropped, errors: stats[i].errors,
    }])),
  }));
  if (dropped || errors) process.exitCode = 1;
}

async function trial(url: string, data: Awaited<ReturnType<typeof seedEnterprise>>, pool: number) {
  const directory = await mkdtemp(join(tmpdir(), "enterprise-load-"));
  const nodes: Node[] = [];
  try {
    const { counts } = data;
    const all = data.sessions.slice(0, active);
    const probe = data.sessions[active];
    const sessions = Array.from({ length: concurrency }, (_, i) => all[Math.floor(i * active / concurrency)]);
    console.log(JSON.stringify({ counts, concurrency, rounds, active, large, pool, metrics, pgCalls, compare, workflowsOnly }));
    for (let i = 0; i < 2; i++) {
      const node = await startNode(url, join(directory, String(i)), pool);
      nodes.push(node);
      for (const operation of reads) {
        const start = performance.now();
        await exercise(node, sessions[0], operation);
        console.error("warmup", i, operation, Math.round(performance.now() - start));
      }
    }
    await measure(nodes, sessions.slice(0, 2), 1, false);
    if (compare) {
      // Compare the same members on both topologies in both orders before the rate sweep.
      const single = nodes.slice(0, 1);
      await measure(nodes, sessions, Math.min(5, rounds), true, "warmup");
      await measure(single, sessions, rounds, true, "forward");
      await measure(nodes, sessions, rounds, true, "forward");
      await measure(nodes, sessions, rounds, true, "reverse");
      await measure(single, sessions, rounds, true, "reverse");
    }
    await measure(nodes, sessions, rounds, true);
    for (const rate of rates) await arrivals(nodes, all, rate);
    const contact = await call<{ id: string }>(nodes[1], probe, "contacts.contact.create", { contact: { name: { full: "Cross-node check" } } });
    // Both API processes race the same saved revision. Exactly one write can commit.
    const edits = await Promise.all(nodes.map((node, index) => request(node, probe, "contacts.contact.update", {
      id: contact.id, expectedVersion: 1, contact: { name: { full: "Node " + index } },
    })));
    assert.deepEqual(edits.map(edit => edit.status).sort(), [200, 409]);
    const winner = edits.findIndex(edit => edit.status === 200);
    if (drainRate) await arrivals(nodes, all, drainRate, true);
    else await nodes.pop()!.close();
    const saved = await call<{ name: { full: string } }>(nodes[0], probe, "contacts.contact.get", { id: contact.id });
    assert.equal(saved.name.full, "Node " + winner);
    console.log(JSON.stringify({ concurrentEdits: [200, 409], afterDrain: "winning edit visible" }));
    await measure(nodes, sessions, rounds, true);
    const edited = all.filter(session => session.version > 1);
    for (let start = 0; start < edited.length; start += 8) {
      await Promise.all(edited.slice(start, start + 8).map(async session => {
        const current = await call<{ version: number }>(nodes[0], session, "contacts.contact.get", { id: session.person + "-1" });
        assert.equal(current.version, session.version);
      }));
    }
    console.log(JSON.stringify({ verifiedContactVersions: edited.length }));
  } finally {
    for (const node of nodes) await node.close();
    removeTestDirectory(directory);
  }
}

export async function workdayTrial(url: string, sessions: Session[], options: WorkdayOptions, pool: number, bus = "memory",
  placement: {
    primary?: (role: "api" | "worker" | "embedded", connections: number, suite?: SuiteNode) => Promise<Node>;
    secondary?: (connections: number, suite?: SuiteNode) => Promise<Node>;
    worker?: (connections: number, suite?: SuiteNode) => Promise<Node>;
    secondWorker?: boolean;
    agent?: TestAgent;
  } = {}) {
  const { suiteRate, agentEvery } = suiteSchedule(options);
  const apis = workdayPlacement(options, bus !== "memory");
  assert(!options.splitForms || (suiteRate && bus !== "memory"), "The separate Forms host requires a suite and two APIs.");
  if (agentEvery) {
    assert(!options.workerPool, "Interactive agent runs require an API with a local worker. Omit --workerPool.");
    assert(placement.agent, "Agent work requires a test relay.");
    checkAgent(placement.agent);
  }
  const suite = suiteRate ? { key: randomBytes(32).toString("base64"), agent: !!agentEvery } : undefined;
  const directory = await mkdtemp(join(tmpdir(), "enterprise-workday-"));
  const nodes: Node[] = [];
  let gateway: Gateway | undefined;
  let primaryGateway: Gateway | undefined;
  let formsGateway: Gateway | undefined;
  const writes = new Map<string, number>();
  const workerPool = options.workerPool ?? 0;
  let separate: Node | undefined;
  try {
    const started = performance.now();
    if (workerPool) {
      assert(bus !== "memory" && Number.isSafeInteger(workerPool) && workerPool >= 2 && pool - workerPool >= 2 && !placement.secondWorker);
      separate = placement.worker ? await placement.worker(workerPool, suite)
        : placement.primary ? await placement.primary("worker", workerPool, suite)
        : await startNode(url, join(directory, "worker"), workerPool, { worker: true, workerOnly: true, bus, suite, searchMode: options.searchMode, searchEngine: options.searchEngine });
    }
    for (let i = 0; i < apis; i++) {
      const worker = i === 0 ? !separate : !!placement.secondWorker;
      const connections = i === 0 ? pool - workerPool : pool;
      if (i === 1 && placement.secondary) {
        assert(!worker, "The remote secondary serves the API only.");
        nodes.push(await placement.secondary(connections, suite));
        continue;
      }
      nodes.push(i === 0 && placement.primary
        ? await placement.primary(worker ? "embedded" : "api", connections, suite)
        : await startNode(url, join(directory, String(i)), connections, { worker, bus, suite, searchMode: options.searchMode, searchEngine: options.searchEngine }));
    }
    const warm = options.warmSearchSeconds ?? 0;
    assert(Number.isSafeInteger(warm) && warm >= 0 && warm <= 3600);
    if (warm) {
      assert(options.searchMode !== "off" && options.searchEngine === "tantivy");
      const began = performance.now();
      const until = began + warm * 1000;
      for (;;) {
        const status = await Promise.all(nodes.map(async node => {
          const response = await fetch(node.address + "/workspace-api/health/ready", { signal: AbortSignal.timeout(10_000) });
          assert(response.ok);
          const { search } = await response.json() as { search?: { state: string; docs: number; lag: number } };
          assert(search, "Missing native search status");
          return { state: search.state, docs: search.docs, lag: search.lag };
        }));
        const current = status.every(item => item.state === "active" && item.docs > 0 && item.lag === 0);
        console.log(JSON.stringify({ searchWarmMs: Math.round(performance.now() - began), current, status }));
        if (current || performance.now() >= until) break;
        await wait(Math.min(10_000, Math.max(0, until - performance.now())));
      }
    }
    if (options.agentEvery) {
      await configureAgent(url, placement.agent!, (cookie, op, input) => request(nodes[0], { cookie }, op, input));
    }
    let entry: Pick<Node, "address"> | undefined;
    let primaryEntry: Pick<Node, "address"> | undefined;
    let formsEntry: Pick<Node, "address"> | undefined;
    if (options.httpGateway) {
      const api = nodes.map(({ address }, i) => ({ node: String(i), name: "api-" + i, address: new URL(address).host }));
      gateway = await startGateway({
        routes: async () => ({ api, collab: [] }),
        ...(options.writers ? { apiAffinity: conversationAffinity, affinityLimit: options.writers } : (options.primaryWriter || suite) && {
          apiAffinity(request, body) {
            const operation = request.url?.split("?", 1)[0].split("/").at(-1);
            if (suite && operation && suiteOwner(operation, options.splitForms) === 0) return operation;
            return options.primaryWriter ? conversationAffinity(request, body) : undefined;
          },
          affinityLimit: 1, affinityNode: api[0].node,
        }),
        onForward(endpoint, request) {
          if (request.url?.endsWith("/chat.message.send") || request.url?.endsWith("/chat.read.mark")) {
            writes.set(endpoint.name, (writes.get(endpoint.name) ?? 0) + 1);
          }
        },
      });
      entry = { address: "http://127.0.0.1:" + await gateway.listen(0) };
      // Keep the edit host stable without restricting the chat hash ring to that host.
      if (options.writers && suite) {
        primaryGateway = await startGateway({ routes: async () => ({ api: [api[0]], collab: [] }) });
        primaryEntry = { address: "http://127.0.0.1:" + await primaryGateway.listen(0) };
      }
      // Keep one HTTP gateway hop on both paths when testing separate editor hosts.
      if (options.splitForms) {
        formsGateway = await startGateway({ routes: async () => ({ api: [api[1]], collab: [] }) });
        formsEntry = { address: "http://127.0.0.1:" + await formsGateway.listen(0) };
      }
    }
    if (process.env.CHAT_LOAD_NATIVE) {
      assert(nodes.every(node => node.live && node.nativePid), "Every API must use the selected Live transport");
      console.log(JSON.stringify({ nativeLivePids: nodes.map(node => node.nativePid) }));
    }
    console.log(JSON.stringify({ nodes: nodes.length, pool, readyMs: Math.round(performance.now() - started) }));
    await runWorkday(options, nodes, sessions, {
      exercise: (i, operation) => exercise(entry ?? nodes[i % nodes.length], sessions[i], operation),
      call: (i, operation, input) => {
        const owner = suite && suiteOwner(operation, options.splitForms);
        const target = owner === 1 ? formsEntry : owner === 0 ? primaryEntry ?? entry : entry;
        const api = owner ?? workdayApi(i, nodes.length, operation, options.primaryWriter);
        return call(target ?? nodes[api], sessions[i], operation, input);
      },
      worker: separate,
      monitor: () => monitor(nodes),
      queues: () => workdayQueues(url),
      ...(suite && { wal: () => workdayWal(url) }),
    });
    if (gateway && options.primaryWriter) {
      assert.deepEqual([...writes.keys()], ["api-0"], "Gateway write placement differed from the requested primary");
    }
  } finally {
    await primaryGateway?.close(1000);
    await formsGateway?.close(1000);
    if (gateway) {
      console.log(JSON.stringify({ gatewayWrites: Object.fromEntries(writes) }));
      await gateway.close(1000);
    }
    for (const node of nodes.reverse()) await node.close();
    await separate?.close();
    removeTestDirectory(directory);
  }
}

if (import.meta.main) {
  const postgres = await startTestPostgres();
  try {
    const url = await postgres.database();
    const data = await seedEnterprise(url, seats, active + 1, large);
    if (values.workday) {
      const extra = await seedWorkday(url, seats, data.sessions.slice(0, active).map(row => row.person));
      console.log(JSON.stringify({ counts: { ...data.counts, ...extra } }));
      const options: WorkdayOptions = { profile, seconds, searchMode, searchEngine, ...schedule,
        warmSearchSeconds: Number(values.warmSearchSeconds),
        liveApi: values.liveApi === undefined ? undefined : Number(values.liveApi),
        sendLimit: Number(values.sendLimit), visibilitySeconds: Number(values.visibilitySeconds), probeEvery: Number(values.probeEvery), splitForms: values.splitForms,
        apiCount: values.apiCount === undefined ? undefined : Number(values.apiCount), writers: values.writers === undefined ? undefined : Number(values.writers),
        workerPool: Number(values.workerPool),
        soakSeconds: Number(values.soakSeconds), primaryWriter: values.primaryWriter, httpGateway: values.httpGateway, rates: rates.length ? rates : [30, 200],
        rateSeconds: values.rateSeconds?.split(",").map(Number),
        baseRate: Number(values.baseRate), searchRate: Number(values.searchRate) };
      const agent = options.agentEvery ? {
        endpoint: process.env.ENTERPRISE_TEST_AGENT_URL ?? "", token: process.env.ENTERPRISE_TEST_AGENT_TOKEN ?? "",
        model: process.env.ENTERPRISE_TEST_AGENT_MODEL ?? "",
      } : undefined;
      for (const pool of pools) await workdayTrial(url, data.sessions, options, pool, process.env.ENTERPRISE_TEST_REDIS, { agent });
    } else {
      // Keep versions and sessions in memory across trials. Never run more than two API processes.
      for (const pool of pools) await trial(url, data, pool);
    }
  } finally {
    await postgres.stop();
  }
}
