import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createHistogram } from "node:perf_hooks";
import { setTimeout as sleep } from "node:timers/promises";
import { LIVE_IDLE_MS, LIVE_REPLY_MS, LIVE_PROTOCOL, LIVE_ROUTE, type LiveServerMessage } from "../../platform/core/src/live.ts";
import type { KnowledgeSearchPage } from "../../platform/core/src/knowledge.ts";
import { activities, prepareSuite } from "./enterprise-suite.mts";
import { queryDifference, type QueryGroups } from "./postgres-calls.mts";
import { traffic } from "./chat-traffic.mts";

type Profile = "office" | "challenge";
export type SearchMode = "on" | "idle" | "off";
export interface WorkdayOptions {
  seconds: number; baseRate: number; searchRate: number; rates: number[];
  rateSeconds?: number[];
  workerPool?: number; soakSeconds?: number; suiteRate?: number; agentEvery?: number; splitForms?: boolean;
  sendLimit?: number; searchEngine?: "database" | "tantivy"; visibilitySeconds?: number; probeEvery?: number; warmSearchSeconds?: number;
  profile?: Profile; searchMode?: SearchMode; apiCount?: number; liveApi?: number; writers?: number; primaryWriter?: boolean; httpGateway?: boolean;
}

/** Preserve the legacy bounds for comparisons. Larger windows must leave room for reads and other traffic. */
export function workdayLimits(sendLimit = 32) {
  assert(Number.isSafeInteger(sendLimit) && sendLimit >= 1 && sendLimit <= 512, "Use a bounded send window of 1 to 512.");
  return { senders: sendLimit, broadcasts: Math.max(96, 3 * sendLimit), requests: Math.max(128, 4 * sendLimit) };
}

/** Only an explicit before-work refusal can remove a delivery expectation. */
export class AdmissionRefused extends Error {}

/** Run a short overload between sustained stages without reconnecting or resetting the worker queues. */
export function postStages({ rates, seconds, soakSeconds, rateSeconds }: Pick<WorkdayOptions, "rates" | "seconds" | "soakSeconds" | "rateSeconds">) {
  if (rateSeconds) {
    assert(!soakSeconds && rateSeconds.length === rates.length, "Supply one duration per rate or one soak duration.");
  }
  return rates.map((rate, i) => {
    const duration = rateSeconds ? rateSeconds[i]! : soakSeconds || seconds;
    assert(Number.isSafeInteger(duration) && duration > 0, "Use positive whole seconds per stage.");
    return { rate, duration };
  });
}

export function suiteSchedule({ suiteRate = 0, agentEvery = 0 }: Pick<WorkdayOptions, "suiteRate" | "agentEvery">) {
  assert([suiteRate, agentEvery].every(n => Number.isSafeInteger(n) && n >= 0) && (!agentEvery || suiteRate),
    "Suite rate and agent interval must be nonnegative integers. The agent requires a positive suite rate.");
  return { suiteRate, agentEvery };
}

export function workdayPlacement(options: Pick<WorkdayOptions, "apiCount" | "writers" | "primaryWriter" | "httpGateway" | "splitForms" | "liveApi">, shared: boolean) {
  const apis = options.apiCount ?? (shared ? 2 : 1);
  assert(Number.isSafeInteger(apis) && apis >= 1 && apis <= 4 && (shared || apis === 1),
    "Use one to four APIs. More than one requires a shared bus.");
  if (options.writers !== undefined) {
    assert(options.httpGateway && !options.primaryWriter && Number.isSafeInteger(options.writers)
      && options.writers > 0 && options.writers <= apis, "Choose one write policy and no more writers than gateway APIs.");
  }
  assert(options.liveApi === undefined || Number.isSafeInteger(options.liveApi) && options.liveApi >= 0 && options.liveApi < apis,
    "Choose an existing API for Live connections.");
  assert(!options.splitForms || apis >= 2, "A separate Forms host needs at least two APIs.");
  return apis;
}

/** Model the gateway's one-writer placement. A reader's Live socket never moves. */
export function workdayApi(index: number, nodes: number, operation: string, primaryWriter = false) {
  if (primaryWriter && (operation === "chat.message.send" || operation === "chat.read.mark")) return 0;
  return index % nodes;
}
interface Node {
  address: string;
  /** A remote host can forward its long-lived sockets separately from HTTP. */
  live?: string;
  resources(): Promise<{ groups?: QueryGroups; calls: number; micros: number; rss: number; peakKiB: number; nativeSelections?: number }>;
}
interface Reader { person: string; cookie: string }
interface Work {
  worker?: Node;
  call<T>(i: number, operation: string, input: object): Promise<T>;
  exercise(i: number, operation: string): Promise<void>;
  wal?(): Promise<WalSnapshot>;
  monitor(): (() => Promise<unknown>) | undefined;
  queues(): Promise<{ queue: string; state: string; count: number }[]>;
}

interface WalSnapshot { bytes: number; images: number; syncs: number | null; reset: string }
export function walDifference(start: WalSnapshot, end: WalSnapshot) {
  if (start.reset !== end.reset) return null;
  const bytes = end.bytes - start.bytes, images = end.images - start.images;
  const syncs = start.syncs === null || end.syncs === null ? null : end.syncs - start.syncs;
  if (bytes < 0 || images < 0 || (syncs !== null && syncs < 0)) return null;
  return { bytes, images, syncs };
}

const operations = ["calendar.event.list", "todos.item.list", "forms.response.mine", "sites.project.get",
  "contacts.contact.list", "automation.decision.list", "projects.decision.list", "contacts.contact.update"];

function distribution() {
  const samples = createHistogram({ figures: 3 });
  return {
    add(ms: number) { samples.record(Math.max(1, Math.round(ms * 1000))); },
    summary() {
      const percentile = (p: number) => samples.count ? samples.percentile(p) / 1000 : null;
      return { count: samples.count, p50: percentile(50), p95: percentile(95), p99: percentile(99) };
    },
  };
}

// Keep cardinality bounded and never copy an arbitrary peer reason into the evidence.
export function resetCategory(reason: string) {
  if (reason.startsWith("Access could not be confirmed")) return "authorizationTimeout";
  if (reason.startsWith("This connection fell too far behind")) return "backpressure";
  if (reason.startsWith("This session") || reason.startsWith("The session changed")) return "sessionChanged";
  if (reason.startsWith("Too much happened") || reason.startsWith("The workspace no longer keeps")
    || reason.startsWith("What this client missed")) return "replay";
  return "other";
}

export function workdayRoom(index: number, rate: number, online: number, profile: Profile = "office") {
  const { kind, number } = traffic(profile, rate, index);
  if (kind === "company") return { id: "company", first: 0, size: online };
  if (kind === "pair") {
    const first = number % (online - 1);
    return { id: "pair-" + first, first, size: 2 };
  }
  const size = kind === "dept" && online >= 500 ? 500 : 10;
  const group = number % Math.floor(online / size);
  return { id: (size === 500 ? "dept-" : "team-") + group, first: group * size, size };
}

export function checkResults(page: KnowledgeSearchPage, person: string, word: string, positive: boolean) {
  const types = page.passages.map(row => row.resource.type).sort();
  assert.deepEqual(types, positive ? ["calendar.event", "todos.item"] : []);
  assert.ok(!page.nextCursor && !page.unavailableModules?.length);
  for (const row of page.passages) {
    assert.equal(row.resource.workspace, "default");
    assert.equal(row.resource.id, person + "-1");
    assert.equal(row.text, word);
  }
}

async function office(work: Work, i: number, operation: string, person: string) {
  if (operation === "drive.file.search") {
    const page = await work.call<{ files: { id: string }[] }>(i, operation, { q: "Site", limit: 10 });
    assert.deepEqual(page.files.map(row => row.id), [person]);
  } else if (operation === "chat.conversation.list") {
    const rooms = await work.call<{ id: string }[]>(i, operation, { limit: 50 });
    assert(rooms.some(row => row.id === "company"));
  } else if (operation === "organization.department.members") {
    const id = "d" + (1 + Math.floor(i / 100));
    const page = await work.call<{ members: unknown[]; departmentId: string }>(i, operation, { id });
    assert.equal(page.departmentId, id);
    assert(page.members.length);
  } else await work.exercise(i, operation);
}

// A negative control must use another person's real search term, not a word absent from the index.
async function search(work: Work, sessions: Reader[], i: number, positive: boolean) {
  const person = sessions[i].person;
  const cohort = Math.floor((Number(person.slice(1)) - 1) / 32);
  const word = "project" + (positive ? cohort : cohort === 0 ? 1 : 0);
  const page = await work.call<KnowledgeSearchPage>(i, "knowledge.search", { query: word, ranking: "keyword", limit: 20 });
  checkResults(page, person, word, positive);
}

// A closed socket can never drain another broadcast. It still counts in the
// offered and expected audience and its loss still fails the stage.
export function reachableAudience(room: { first: number; size: number }, offline: ReadonlySet<number>) {
  if (!offline.size) return room.size;
  let count = room.size;
  if (offline.size < room.size) {
    for (const i of offline) if (i >= room.first && i < room.first + room.size) count--;
  } else {
    for (let i = room.first; i < room.first + room.size; i++) if (offline.has(i)) count--;
  }
  return count;
}

// A resolved handshake cannot report a later error. Detect a silent peer even
// when the local socket still says OPEN. Keep the strict drill fail-closed.
export function liveProbe(index: number, opened: number) {
  const idle = LIVE_IDLE_MS + (index * 157) % 2000;
  let due = opened + idle;
  let sequence = 0;
  let waiting = false;
  return {
    frame(message: LiveServerMessage, now: number) {
      if (message.type === "pong" && (!waiting || message.sequence !== sequence)) return;
      waiting = false;
      due = now + idle;
    },
    check(now: number) {
      if (now < due) return;
      if (waiting) return "timeout";
      waiting = true;
      due = now + LIVE_REPLY_MS;
      return ++sequence;
    },
  };
}

interface Broadcast {
  reachable: number;
  room: ReturnType<typeof workdayRoom>;
  received: Set<number>;
  accept(i: number): void;
}

export async function runWorkday(options: WorkdayOptions, nodes: Node[], sessions: Reader[], work: Work) {
  const online = sessions.length - 1;
  const { seconds, baseRate, rates, profile = "office", searchMode = "on" } = options;
  const stages = postStages(options);
  const limits = workdayLimits(options.sendLimit);
  const visibilitySeconds = options.visibilitySeconds ?? 0;
  assert(Number.isSafeInteger(visibilitySeconds) && visibilitySeconds >= 0 && visibilitySeconds <= 300);
  const probeEvery = options.probeEvery ?? 0;
  assert(Number.isSafeInteger(probeEvery) && probeEvery >= 0 && (!probeEvery || searchMode === "on"),
    "Periodic index probes require search queries and a nonnegative interval.");
  const searchRate = searchMode === "on" ? options.searchRate : 0;
  assert(online >= 10 && [seconds, baseRate, options.searchRate, ...rates].every(v => Number.isSafeInteger(v) && v > 0));
  const { suiteRate, agentEvery } = suiteSchedule(options);
  const setup = performance.now();
  const requests = new Map<string, ReturnType<typeof distribution>>();
  async function timed<T>(i: number, operation: string, input: object) {
    const began = performance.now();
    try {
      return await work.call<T>(i, operation, input);
    } finally {
      const sample = requests.get(operation) ?? distribution();
      sample.add(performance.now() - began);
      requests.set(operation, sample);
    }
  }
  const suite = suiteRate ? await prepareSuite(timed, sessions.slice(0, online).map(session => session.person)) : undefined;
  if (suite) {
    await suite("office.edit", 0);
    console.log(JSON.stringify({ suiteSetupMs: Math.round(performance.now() - setup) }));
  }
  const sockets: WebSocket[] = [];
  const probes = new Map<number, ReturnType<typeof liveProbe>>();
  let probeTimeouts = 0, socketErrors = 0;
  const watchdog = setInterval(() => {
    const now = performance.now();
    for (const [i, probe] of probes) {
      const sequence = probe.check(now);
      if (sequence === undefined) continue;
      if (sequence === "timeout") {
        probeTimeouts++;
        failures++;
        probes.delete(i);
        sockets[i].close();
        continue;
      }
      try { sockets[i].send(JSON.stringify({ type: "ping", sequence })); }
      catch { socketErrors++; failures++; probes.delete(i); }
    }
  }, 250);
  const liveByNode = nodes.map(() => 0);
  const pending = new Map<string, Broadcast>();
  let latest: { id: string; text: string; reader: number; due: number } | undefined;
  let closed = 0, wrong = 0, resets = 0, duplicate = 0, failures = 0;
  const offline = new Set<number>();
  const resetReasons: Record<string, number> = {};
  const closeCodes: Record<number, number> = {};
  const connect = async (i: number) => {
    const shard = options.liveApi ?? i % nodes.length;
    const node = nodes[shard];
    const ws = new WebSocket((node.live ?? node.address).replace("http:", "ws:") + LIVE_ROUTE, {
      protocols: [LIVE_PROTOCOL], headers: { cookie: sessions[i].cookie, origin: "http://127.0.0.1:4999" },
    });
    sockets[i] = ws;
    ws.onclose = ({ code }) => {
      probes.delete(i);
      closed++;
      offline.add(i);
      for (const [id, item] of pending) {
        if (i < item.room.first || i >= item.room.first + item.room.size || item.received.has(i)) continue;
        item.reachable--;
        if (item.received.size === item.reachable) pending.delete(id);
      }
      closeCodes[code] = (closeCodes[code] ?? 0) + 1;
    };
    ws.onmessage = ({ data }) => {
      const frame: LiveServerMessage = JSON.parse(String(data));
      probes.get(i)?.frame(frame, performance.now());
      if (frame.type === "reset") {
        resets++;
        const reason = resetCategory(frame.reason);
        resetReasons[reason] = (resetReasons[reason] ?? 0) + 1;
      }
      if (frame.type === "error") failures++;
      if (frame.type !== "event") return;
      const { event } = frame;
      if (event.type === "chat.read.changed" || event.type === "chat.notification.created") {
        if (event.subject !== sessions[i].person) wrong++;
      }
      if (event.type !== "chat.message.created") return;
      const id = (event.data as { message: string }).message;
      const item = pending.get(id);
      if (!item || i < item.room.first || i >= item.room.first + item.room.size) { wrong++; return; }
      if (item.received.has(i)) { duplicate++; return; }
      item.received.add(i);
      item.accept(i);
      if (item.received.size === item.reachable) pending.delete(id);
    };
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(Error("Live handshake timeout")), 30_000);
      ws.onopen = () => {
        clearTimeout(timer);
        ws.onerror = () => { socketErrors++; failures++; probes.delete(i); };
        probes.set(i, liveProbe(i, performance.now()));
        resolve();
      };
      ws.onerror = () => { clearTimeout(timer); reject(Error("Live handshake failed")); };
    });
    liveByNode[shard]++;
    ws.send(JSON.stringify({ type: "subscribe", types: ["chat.*"] }));
  };
  const processes = work.worker ? [...nodes, work.worker] : nodes;
  const resources = () => Promise.all(processes.map(node => node.resources()));
  const verify = () => assert.deepEqual({ wrong, closed, resets, duplicate, failures }, { wrong: 0, closed: 0, resets: 0, duplicate: 0, failures: 0 });
  async function stage(name: string, base: number, searches: number, posts: number, duration: number) {
    requests.clear();
    const stats = new Map<string, { offered: number; errors: number; missed: number; times: ReturnType<typeof distribution> }>();
    const jobs = new Set<Promise<void>>();
    // Only concurrent edits contend for the same expected contact version.
    const editing = new Set<number>();
    const editingOriginal = new Set<string>();
    const push = distribution(), lag = distribution(), ordinary = distribution();
    let planned = 0, expected = 0, received = 0, sent = 0, ack = 0, read = 0, sending = 0;
    let rejected = 0;
    const skipped = { deadline: 0, requests: 0, senders: 0, broadcasts: 0, session: 0 };
    const before = await work.wal?.();
    const first = await resources();
    const monitor = work.monitor();
    const start = performance.now();
    const end = start + duration * 1000;
    // A busy load generator can wake up late. Compare completion times to the
    // scheduled deadline rather than counting work done during that delay.
    const completed = { ack: 0, received: 0, read: 0 };
    const record = (id: string) => {
      let stat = stats.get(id);
      if (!stat) {
        stat = { offered: 0, missed: 0, errors: 0, times: distribution() };
        stats.set(id, stat);
      }
      stat.offered++;
      return stat;
    };
    const run = (id: string, due: number, task: () => Promise<void>) => {
      const stat = record(id);
      const pendingJob = task().then(() => {
        const elapsed = performance.now() - due;
        stat.times.add(elapsed);
        if (!id.startsWith("suite.") && !id.startsWith("chat.message.") && !id.startsWith("knowledge.") && id !== "chat.read.mark") ordinary.add(elapsed);
      }, error => {
        if (!stat.errors++) console.error(name, id, error instanceof Error ? error.message.slice(0, 150) : "failed");
      }).finally(() => jobs.delete(pendingJob));
      jobs.add(pendingJob);
    };
    const visibility = distribution();
    let probing = false, nextProbe = start, skippedProbes = 0, attempts = 0;
    function probe(id: string, text: string, reader: number, due: number) {
      if (!probeEvery || name !== "mixed" || due < nextProbe) return;
      nextProbe = due + probeEvery * 1000;
      if (probing) { skippedProbes++; return; }
      probing = true;
      run("knowledge.visibility", due, async () => {
        try {
          const deadline = due + 15_000;
          const find = (user: number) => work.call<KnowledgeSearchPage>(user, "knowledge.search", { query: text, ranking: "keyword" });
          for (;;) {
            attempts++;
            const result = await find(reader);
            assert(!result.unavailableModules?.length);
            const elapsed = performance.now() - due;
            if (result.passages.some(hit => hit.resource.type === "chat.message" && hit.resource.id === id && hit.text === text)) {
              assert(elapsed <= 15_000, "The first search hit arrived past the observation limit");
              visibility.add(elapsed);
              const outside = await find(online);
              assert(!outside.unavailableModules?.length);
              assert.equal(outside.passages.length, 0);
              break;
            }
            assert(performance.now() < deadline, "Timed out waiting for search visibility");
            await sleep(500);
          }
        } finally {
          probing = false;
        }
      });
    }
    const send = (index: number, due: number, room: Broadcast["room"]) => {
      const id = randomUUID();
      const text = "workday" + id.replaceAll("-", "");
      const sender = room.first + (index % room.size);
      const reader = room.first + ((sender - room.first + 1) % room.size);
      expected += room.size;
      sent++;
      sending++;
      const reachable = reachableAudience(room, offline);
      if (reachable) pending.set(id, { room, reachable, received: new Set(), accept(i) {
        received++;
        const now = performance.now();
        if (now <= end) completed.received++;
        push.add(now - due);
        if (i !== reader) return;
        run("chat.message.list", due, async () => {
          const page = await work.call<{ messages: { id: string; text: string }[] }>(reader, "chat.message.list", { conversation: room.id, limit: 50 });
          assert(page.messages.some(m => m.id === id && m.text === text));
          read++;
          if (performance.now() <= end) completed.read++;
          run("chat.read.mark", due, async () => {
            await work.call(reader, "chat.read.mark", { conversation: room.id, message: id });
          });
        });
      } });
      run("chat.message.send", due, async () => {
        try {
          const result = await work.call<{ id: string }>(sender, "chat.message.send", { conversation: room.id, id, text });
          assert.equal(result.id, id);
          if (!latest || due >= latest.due) latest = { id, text, reader, due };
          ack++;
          if (performance.now() <= end) completed.ack++;
          probe(id, text, reader, due);
        } catch (error) {
          if (error instanceof AdmissionRefused) {
            rejected++;
            expected -= room.size;
            pending.delete(id);
          }
          throw error;
        } finally { sending--; }
      });
    };

    // Take progress samples without pausing arrivals or draining in-flight work.
    let sample = Promise.resolve();
    const interval = duration > 60 ? setInterval(() => {
      const elapsed = Math.round((performance.now() - start) / 1000);
      if (elapsed >= duration) return;
      const progress = { elapsed, sent, ack, read, expected, received, closed, closeCodes, wrong, failures, resets, resetReasons, duplicate,
        pending: pending.size, missed: [...stats.values()].reduce((n, op) => n + op.missed, 0), push: push.summary() };
      sample = sample.then(async () => {
        const current = await resources();
        console.log(JSON.stringify({ progress, rss: current.map(node => node.rss),
          micros: current.map((node, i) => node.micros - first[i].micros), queues: await work.queues() }));
      }).catch(() => { process.exitCode = 1; });
    }, 60_000) : undefined;

    // Each traffic stream keeps its own wall schedule even if the others stall.
    const schedule = async (rate: number, kind: "office" | "search" | "chat" | "suite" | "agent") => {
      const count = kind === "agent" ? Math.ceil(duration / agentEvery) : duration * rate;
      for (let index = 0; index < count; index++) {
        const due = start + (kind === "agent" ? index * agentEvery * 1000 : index * 1000 / rate);
        while (performance.now() < due) await sleep(Math.max(1, due - performance.now()));
        const now = performance.now();
        lag.add(now - due);
        const i = (index * 7919 + (kind === "search" ? 17 : 0)) % online;
        if (kind === "suite" || kind === "agent") {
          const activity = kind === "agent" ? "agent.execute" : activities[index % activities.length];
          const key = "suite." + activity;
          const serial = activity === "office.edit" || activity === "sites.edit";
          const reason = now >= start + duration * 1000 ? "deadline" : jobs.size >= limits.requests ? "requests"
            : serial && editingOriginal.has(key) ? "session" : undefined;
          if (reason) {
            skipped[reason]++;
            record(key).missed++;
          } else {
            if (serial) editingOriginal.add(key);
            run(key, due, async () => {
              try { await suite!(activity, i); }
              finally { if (serial) editingOriginal.delete(key); }
            });
          }
          continue;
        }
        const op = kind === "search" ? "knowledge.search" : kind === "chat" ? "chat.message.send"
          : index % 32 === 0 ? "drive.file.search" : index % 32 === 9 ? "chat.conversation.list"
          : index % 32 === 18 ? "organization.department.members" : operations[index % operations.length];
        const room = kind === "chat" ? workdayRoom(index, posts, online, profile) : undefined;
        if (room) planned += room.size;
        const reason = now >= start + duration * 1000 ? "deadline" : jobs.size >= limits.requests ? "requests"
          : room && sending >= limits.senders ? "senders" : room && pending.size >= limits.broadcasts ? "broadcasts"
          : op === "contacts.contact.update" && editing.has(i) ? "session" : undefined;
        if (reason) {
          skipped[reason]++;
          record(op).missed++;
        } else if (room) send(index, due, room);
        else {
          if (op === "contacts.contact.update") editing.add(i);
          run(op, due, async () => {
            try {
              if (kind === "search") await search(work, sessions, i, index % 5 !== 4);
              else await office(work, i, op, sessions[i].person);
            } finally { if (op === "contacts.contact.update") editing.delete(i); }
          });
        }
      }
    };
    try {
      await Promise.all([schedule(base, "office"), schedule(searches, "search"), schedule(posts, "chat"),
        ...(name === "mixed" && suite ? [schedule(suiteRate, "suite"), ...(agentEvery ? [schedule(agentEvery, "agent")] : [])] : []),
      ]);
    } finally {
      clearInterval(interval);
      await sample;
    }
    await sleep(Math.max(0, start + duration * 1000 - performance.now()));
    const cutoff = { ...completed, sampledLateMs: Math.max(0, Math.round(performance.now() - end)), inFlight: jobs.size, incomplete: pending.size };
    const stop = performance.now();
    const stopWall = Date.now();
    const used = await resources();
    while ((jobs.size || pending.size) && performance.now() - stop < 30_000) await sleep(20);
    const drained = await resources();
    const health = await monitor?.();
    const summary = Object.fromEntries([...stats].map(([key, { times, ...stat }]) => [key, { ...stat, ...times.summary() }]));
    const drainMs = Math.round(performance.now() - stop);
    const queues = await work.queues();
    const after = await work.wal?.();
    const report = { name, profile, limits, searchEngine: options.searchEngine ?? "database", searchMode, suiteRate, agentEvery, liveApi: options.liveApi, splitForms: !!options.splitForms, apis: nodes.length, workerPool: options.workerPool ?? 0, primaryWriter: !!options.primaryWriter, writers: options.writers, httpGateway: !!options.httpGateway, duration, base, searches, posts, online, cutoff, skipped, sent, ack, planned, expected, received, read,
      ...(nodes[0].live && { stopWall, stageMs: stop - start }),
      rejected, unconfirmed: sent - ack - rejected, wrong, duplicate, resets, resetReasons, failures, socketErrors, probeTimeouts, closed, closeCodes, drainMs, health, queues,
      ...(requests.size && { suiteRequests: Object.fromEntries([...requests].map(([key, times]) => [key, times.summary()])) }),
      ...(before && after && { wal: walDifference(before, after) }),
      calls: drained.reduce((total, node, i) => total + node.calls - first[i].calls, 0),
      ...(probeEvery && { visibility: { ...visibility.summary(), skippedProbes, attempts } }),
      ...(first.every(node => node.groups) && drained.every(node => node.groups) && {
        groupsByNode: drained.map((node, i) => queryDifference(first[i].groups!, node.groups!)),
      }),
      callsByNode: drained.map((node, i) => node.calls - first[i].calls),
      ...(first.some(node => node.nativeSelections !== undefined) && {
        nativeSelections: drained.map((node, i) => (node.nativeSelections ?? 0) - (first[i].nativeSelections ?? 0)),
      }),
      cores: used.map((sample, i) => (sample.micros - first[i].micros) / (stop - start) / 1000),
      rssMiB: used.map(sample => Math.round(sample.rss / 1048576)), peakMiB: drained.map(sample => Math.round(sample.peakKiB / 1024)),
      lag: lag.summary(), ordinary: ordinary.summary(), push: push.summary(), operations: summary };
    console.log(JSON.stringify(report));
    verify();
    if (queues.some(row => row.state === "failed" && row.count)) process.exitCode = 1;
    assert.equal(jobs.size + pending.size, 0, "Timed out draining outstanding work");
    assert.equal(received, expected);
    assert.equal(sent - rejected, ack);
    if (rejected || read !== ack) process.exitCode = 1;
    for (const { errors, missed } of stats.values()) if (errors || missed) process.exitCode = 1;
    if (name === "warm") assert.equal(ack, 1);
  }

  try {
    const began = performance.now();
    for (let i = 0; i < sessions.length; i += 32) {
      await Promise.all(sessions.slice(i, i + 32).map((_, j) => connect(i + j)));
    }
    console.log(JSON.stringify({ connected: sockets.length, liveByNode, connectMs: Math.round(performance.now() - began) }));
    if (searchMode !== "off") {
      await search(work, sessions, 0, true);
      await search(work, sessions, 1, false);
    }
    await stage("warm", 0, 0, 1, 1);
    await stage("office", baseRate, 0, 0, seconds);
    await stage("search", baseRate, searchRate, 0, seconds);
    for (const { rate, duration } of stages) await stage("mixed", baseRate, searchRate, rate, duration);
    await stage("recovery", baseRate, 0, 0, seconds);
    if (searchMode === "off") {
      verify();
      return;
    }
    // Drained sockets do not imply a current search index. Check the last admitted
    // message from the recipient and from an employee outside all active rooms.
    assert(latest);
    const { reader, id, text, due } = latest;
    const find = (i: number) => work.call<KnowledgeSearchPage>(i, "knowledge.search", { query: text, ranking: "keyword" });
    const deadline = performance.now() + visibilitySeconds * 1000;
    let attempts = 0;
    for (;;) {
      const result = await find(reader);
      const outside = await find(online);
      assert(!result.unavailableModules?.length && !outside.unavailableModules?.length);
      assert.equal(outside.passages.length, 0);
      const indexed = result.passages.some(hit => hit.resource.type === "chat.message" && hit.resource.id === id && hit.text === text);
      const checkedAfterMs = Math.round(performance.now() - due);
      attempts++;
      if (indexed || performance.now() >= deadline) {
        console.log(JSON.stringify({ indexed, checkedAfterMs, attempts, outside: outside.passages.length }));
        if (!indexed) process.exitCode = 1;
        break;
      }
      if (attempts === 1) console.log(JSON.stringify({ pendingIndexMs: checkedAfterMs, outside: outside.passages.length }));
      await sleep(Math.min(1000, Math.max(0, deadline - performance.now())));
    }
    verify();
  } finally {
    clearInterval(watchdog);
    for (const socket of sockets) socket.close();
  }
}
