import { createHash, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { monitorEventLoopDelay } from "node:perf_hooks";
import type { MetricsSettings } from "@open-workspace/server-core/config";
import type { GatewayAnswer, GatewayStats } from "@open-workspace/server-core/cluster/gateway";

/*
 * Metrics for Prometheus (N7; docs/guides/operations.md, "Metrics"), in its text exposition format 0.0.4, written with
 * the platform's own code: counters, gauges and histograms with labels, read when Prometheus scrapes, on a listener of
 * their own that WORKSPACE_METRICS turns on. A process of each role has one, the worker alone among them, which takes
 * no requests: the way in never reaches it, and with WORKSPACE_METRICS_TOKEN it asks for that token as a bearer.
 *
 * A label is a route's pattern, a capability's id, a queue, a kind, a state or a code: never an address asked for, a
 * person, an organization or a file. Their number is bounded by what the server has, and a metric that is given more
 * than `MAX_SERIES` sets of labels folds the rest into one whose labels say `other`.
 */

export const CONTENT_TYPE = "text/plain; version=0.0.4; charset=utf-8";
/** Prometheus' own default buckets, in seconds. */
export const SECONDS = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10];
const MAX_SERIES = 2_000;

type Labels = Record<string, string>;

const escapeLabel = (value: string) => value.replace(/\\/g, "\\\\").replace(/"/g, "\\\"").replace(/\n/g, "\\n");
const escapeHelp = (value: string) => value.replace(/\\/g, "\\\\").replace(/\n/g, "\\n");
const number = (value: number) => Number.isNaN(value) ? "NaN" : value === Infinity ? "+Inf" : value === -Infinity ? "-Inf" : String(value);
const NAME = /^[a-zA-Z_:][a-zA-Z0-9_:]*$/;
const LABEL = /^[a-zA-Z_][a-zA-Z0-9_]*$/;

function labelText(names: readonly string[], values: readonly string[], extra?: [string, string]) {
  const pairs = names.map((name, at) => `${name}="${escapeLabel(values[at])}"`);
  if (extra) pairs.push(`${extra[0]}="${escapeLabel(extra[1])}"`);
  return pairs.length ? `{${pairs.join(",")}}` : "";
}

interface Family {
  name: string;
  help: string;
  type: "counter" | "gauge" | "histogram";
  lines(): string[];
}

export interface Counter { inc(labels?: Labels, by?: number): void }
export interface Gauge { set(labels: Labels | undefined, value: number): void; inc(labels?: Labels, by?: number): void; dec(labels?: Labels, by?: number): void; reset(): void }
export interface Histogram { observe(labels: Labels | undefined, value: number): void }

export type Metrics = ReturnType<typeof createMetrics>;

export function createMetrics() {
  const families = new Map<string, Family>();
  const collectors: (() => void | Promise<void>)[] = [];

  function register(family: Family, labels: readonly string[]) {
    if (!NAME.test(family.name)) throw new Error(`${family.name} is not a name Prometheus takes.`);
    for (const label of labels) if (!LABEL.test(label) || label.startsWith("__") || label === "le") throw new Error(`${label} is not a label ${family.name} may have.`);
    if (families.has(family.name)) throw new Error(`There is a metric ${family.name} already.`);
    families.set(family.name, family);
  }
  /** The series of one metric, by its labels' values in order; folded into `other` past MAX_SERIES. */
  function series<T>(names: readonly string[], make: () => T) {
    const all = new Map<string, { values: string[]; value: T }>();
    return {
      all,
      get(labels: Labels = {}) {
        let values = names.map((name) => labels[name] ?? "");
        let key = JSON.stringify(values);
        if (!all.has(key) && all.size >= MAX_SERIES) {
          values = names.map(() => "other");
          key = JSON.stringify(values);
        }
        let found = all.get(key);
        if (!found) all.set(key, found = { values, value: make() });
        return found;
      },
    };
  }

  return {
    counter(name: string, help: string, labels: readonly string[] = []): Counter {
      const kept = series(labels, () => ({ value: 0 }));
      register({ name, help, type: "counter", lines: () => [...kept.all.values()].map(({ values, value }) => `${name}${labelText(labels, values)} ${number(value.value)}`) }, labels);
      return { inc(given, by = 1) { if (by >= 0) kept.get(given).value.value += by; } };
    },
    /** A value that goes up and down; `counter` for a total read from elsewhere, such as the processor time. */
    gauge(name: string, help: string, labels: readonly string[] = [], type: "gauge" | "counter" = "gauge"): Gauge {
      const kept = series(labels, () => ({ value: 0 }));
      register({ name, help, type, lines: () => [...kept.all.values()].map(({ values, value }) => `${name}${labelText(labels, values)} ${number(value.value)}`) }, labels);
      return {
        set(given, value) { kept.get(given).value.value = value; },
        inc(given, by = 1) { kept.get(given).value.value += by; },
        dec(given, by = 1) { kept.get(given).value.value -= by; },
        reset() { kept.all.clear(); },
      };
    },
    histogram(name: string, help: string, labels: readonly string[] = [], buckets: readonly number[] = SECONDS): Histogram {
      const bounds = [...buckets].sort((left, right) => left - right);
      const kept = series(labels, () => ({ counts: bounds.map(() => 0), sum: 0, count: 0 }));
      register({
        name, help, type: "histogram",
        lines: () => [...kept.all.values()].flatMap(({ values, value }) => [
          ...bounds.map((bound, at) => `${name}_bucket${labelText(labels, values, ["le", number(bound)])} ${value.counts[at]}`),
          `${name}_bucket${labelText(labels, values, ["le", "+Inf"])} ${value.count}`,
          `${name}_sum${labelText(labels, values)} ${number(value.sum)}`,
          `${name}_count${labelText(labels, values)} ${value.count}`,
        ]),
      }, labels);
      return {
        observe(given, value) {
          if (!Number.isFinite(value)) return;
          const entry = kept.get(given).value;
          // Buckets are cumulative: an observation counts in every bucket whose bound it does not pass.
          for (let at = 0; at < bounds.length; at++) if (value <= bounds[at]) entry.counts[at] += 1;
          entry.sum += value;
          entry.count += 1;
        },
      };
    },
    /** Something read only when Prometheus scrapes: the queues, the pool, the bus. A collector that fails is skipped. */
    collect(collector: () => void | Promise<void>) { collectors.push(collector); },
    async text() {
      await Promise.all(collectors.map(async (collector) => { try { await collector(); } catch { /* That reading is left as it was. */ } }));
      const out: string[] = [];
      for (const family of families.values()) {
        out.push(`# HELP ${family.name} ${escapeHelp(family.help)}`, `# TYPE ${family.name} ${family.type}`, ...family.lines());
      }
      return `${out.join("\n")}\n`;
    },
  };
}

/** What every Node process reports, by the names Prometheus' own clients give them. */
export function processMetrics(metrics: Metrics) {
  const cpu = metrics.gauge("process_cpu_seconds_total", "Processor time the process used, user and system, in seconds.", [], "counter");
  const resident = metrics.gauge("process_resident_memory_bytes", "Memory the process holds, in bytes.");
  const heap = metrics.gauge("nodejs_heap_used_bytes", "Memory JavaScript's objects use, in bytes.");
  const heapTotal = metrics.gauge("nodejs_heap_total_bytes", "Total V8 heap memory allocated by the process, in bytes.");
  metrics.gauge("process_start_time_seconds", "When the process started, in seconds since 1970.").set(undefined, Math.round((Date.now() - process.uptime() * 1000) / 1000));
  const lag = metrics.gauge("nodejs_eventloop_lag_seconds", "How late the event loop ran what was due, since the last scrape.", ["quantile"]);
  const lastLag = { p50: 0, p90: 0, p99: 0 };
  for (const quantile of [0.5, 0.9, 0.99]) lag.set({ quantile: String(quantile) }, 0);
  const delay = monitorEventLoopDelay({ resolution: 20 });
  delay.enable();
  const sampleLag = () => {
    if (delay.count) {
      lastLag.p50 = delay.percentile(50) / 1e9;
      lastLag.p90 = delay.percentile(90) / 1e9;
      lastLag.p99 = delay.percentile(99) / 1e9;
      lag.set({ quantile: "0.5" }, lastLag.p50);
      lag.set({ quantile: "0.9" }, lastLag.p90);
      lag.set({ quantile: "0.99" }, lastLag.p99);
      delay.reset();
    }
    return { ...lastLag };
  };
  metrics.collect(() => {
    const used = process.cpuUsage();
    cpu.set(undefined, (used.user + used.system) / 1e6);
    const memory = process.memoryUsage();
    resident.set(undefined, memory.rss);
    heap.set(undefined, memory.heapUsed);
    heapTotal.set(undefined, memory.heapTotal);
    sampleLag();
  });
  return {
    lag: sampleLag,
    stop: () => delay.disable(),
  };
}

const digest = (value: string) => createHash("sha256").update(value).digest();

/**
 * The listener Prometheus scrapes: `GET /metrics` and nothing else, at the address WORKSPACE_METRICS gives. With a
 * token, only a request that brings it as a bearer is answered.
 */
export function serveMetrics(settings: MetricsSettings, metrics: Metrics) {
  const expected = settings.token ? digest(settings.token) : undefined;
  const server = createServer(async (request: IncomingMessage, response: ServerResponse) => {
    const path = (request.url ?? "/").split("?")[0];
    if (path !== "/metrics") return response.writeHead(404, { "content-type": "text/plain; charset=utf-8" }).end("Only /metrics is served here.\n");
    if (request.method !== "GET" && request.method !== "HEAD") return response.writeHead(405, { allow: "GET, HEAD" }).end();
    if (expected) {
      const given = /^Bearer\s+(.+)$/i.exec(request.headers.authorization ?? "")?.[1]?.trim();
      if (!given || !timingSafeEqual(digest(given), expected)) {
        return response.writeHead(401, { "www-authenticate": "Bearer", "content-type": "text/plain; charset=utf-8" }).end("Bring the metrics token as a bearer.\n");
      }
    }
    const text = await metrics.text();
    response.writeHead(200, { "content-type": CONTENT_TYPE, "cache-control": "no-store" }).end(request.method === "HEAD" ? undefined : text);
  });
  return new Promise<{ port: number; close(): Promise<void> }>((resolve, reject) => {
    server.once("error", reject).listen(settings.port, settings.host, () => {
      server.off("error", reject);
      const { port } = server.address() as { port: number };
      resolve({ port, close: () => new Promise<void>((done) => { server.closeAllConnections(); server.close(() => done()); }) });
    });
  });
}

/**
 * The workspace's own metrics (docs/guides/operations.md lists each): what this process answers and runs, read as it
 * happens, and what the queues, the pool and the bus are, read when Prometheus scrapes.
 */
export function workspaceMetrics(metrics: Metrics, about: { version: string; roles: readonly string[]; node?: string }) {
  metrics.gauge("workspace_info", "The release this process runs, its roles and its machine's id in the cluster.", ["version", "roles", "node"])
    .set({ version: about.version, roles: [...about.roles].join(","), node: about.node ?? "" }, 1);
  return {
    ready: metrics.gauge("workspace_ready", "1 while this process takes new work, 0 once it is stopping or its machine drains."),
    requests: metrics.counter("workspace_http_requests_total", "Requests answered, by method, route pattern and status; 0 when the client went away first.", ["method", "route", "status"]),
    duration: metrics.histogram("workspace_http_request_duration_seconds", "How long requests took to answer, by method and route pattern.", ["method", "route"]),
    inFlight: metrics.gauge("workspace_http_requests_in_flight", "Requests being answered now."),
    sockets: metrics.gauge("workspace_websocket_connections", "WebSocket connections open now: the live channel, collaboration, and any other.", ["kind"]),
    measures: metrics.gauge("workspace_module_measure", "What each module counts of itself in this process, such as office's collaboration rooms, by module and measure.", ["module", "measure"]),
    capabilities: metrics.counter("workspace_capability_calls_total", "Capabilities called, by id, channel and outcome: done, or the error's code.", ["capability", "channel", "outcome"]),
    tasks: metrics.gauge("workspace_tasks", "Tasks of the cluster by queue and state, read from the database when scraped: queued and retrying ones are the queues' length.", ["queue", "state"]),
    ended: metrics.counter("workspace_tasks_ended_total", "Tasks this process ended, by queue, kind and state: done, failed or cancelled.", ["queue", "kind", "state"]),
    taskSeconds: metrics.histogram("workspace_task_run_seconds", "How long tasks this process ended ran, from their last start to their end, by queue.", ["queue"], [0.05, 0.1, 0.5, 1, 5, 15, 60, 300, 900, 3600]),
    pool: metrics.gauge("workspace_database_pool_connections", "PostgreSQL connections of this process: open, idle, the calls waiting for one, and the most it keeps.", ["state"]),
    databaseUp: metrics.gauge("workspace_database_up", "1 while the database answers ping, 0 otherwise."),
    databasePingSeconds: metrics.gauge("workspace_database_ping_seconds", "Duration in seconds of the latest database connectivity ping."),
    storageUp: metrics.gauge("workspace_storage_up", "1 while file storage answers ping, 0 otherwise."),
    storageDiskTotalBytes: metrics.gauge("workspace_storage_disk_total_bytes", "Total capacity in bytes of the filesystem holding WORKSPACE_DATA."),
    storageDiskUsedBytes: metrics.gauge("workspace_storage_disk_used_bytes", "Used bytes on the filesystem holding WORKSPACE_DATA."),
    storageDiskAvailableBytes: metrics.gauge("workspace_storage_disk_available_bytes", "Available bytes on the filesystem holding WORKSPACE_DATA."),
    storageDiskUsageRatio: metrics.gauge("workspace_storage_disk_usage_ratio", "Fraction of capacity used on the filesystem holding WORKSPACE_DATA, from 0 to 1."),
    outboxUndispatched: metrics.gauge("workspace_outbox_undispatched", "Number of undispatched events currently waiting in the outbox."),
    outboxLagSeconds: metrics.gauge("workspace_outbox_lag_seconds", "Age in seconds of the oldest undispatched event in the outbox; 0 when caught up."),
    tlsCertificateExpirySeconds: metrics.gauge("workspace_tls_certificate_expiry_seconds", "Seconds remaining until an active TLS certificate expires, by source: public, lan or gateway.", ["source"]),
    tlsCertificatesActive: metrics.gauge("workspace_tls_certificates_active", "Number of active TLS certificates monitored on this process."),
    bus: metrics.gauge("workspace_bus_up", "1 while the bus between machines answers; always 1 for the bus of one machine."),
    callAgentStage: metrics.histogram("workspace_call_agent_stage_seconds", "How long each stage of a call agent's turn took, in seconds, by stage.", ["stage"], [0.005, 0.01, 0.025, 0.05, 0.1, 0.2, 0.3, 0.5, 1, 2.5, 5]),
  };
}

/** Counts the WebSocket connections a process holds, by kind, as each opens and closes. */
export function socketCounter(sockets: Gauge) {
  const open = { live: 0, collaboration: 0, other: 0 };
  for (const kind of ["live", "collaboration", "other"] as const) sockets.set({ kind }, 0);
  return {
    opened(kind: "live" | "collaboration" | "other", socket: NodeJS.EventEmitter) {
      open[kind] += 1;
      sockets.inc({ kind });
      socket.once("close", () => {
        open[kind] = Math.max(0, open[kind] - 1);
        sockets.dec({ kind });
      });
    },
    counts: () => ({ ...open }),
  };
}

/**
 * The collaboration rooms of this process (N7): a room is a document with at least one editor's WebSocket open here,
 * named by the unit its connection names (`?unitID=`, which the gateway hashes on); a participant is one such
 * connection, as the Univer Server SDK counts one member per editor. Counts only, never which document or who.
 */
export function collaborationRooms(metrics: Metrics) {
  const rooms = metrics.gauge("workspace_collaboration_rooms", "Documents with at least one editor connected to this process now: its collaboration rooms.");
  const participants = metrics.gauge("workspace_collaboration_participants", "Editors connected to a document on this process now; over the rooms, the people per room.");
  const largest = metrics.gauge("workspace_collaboration_room_participants_max", "The most editors connected to one document on this process now.");
  const sizes = metrics.gauge("workspace_collaboration_rooms_by_participants", "Rooms of this process by how many editors each has now: 1, 2 to 5, 6 to 20, 21 to 50, more.", ["participants"]);
  const bands = [[1, "1"], [5, "2-5"], [20, "6-20"], [50, "21-50"], [Infinity, "51+"]] as const;
  const open = new Map<string, number>();
  const read = () => {
    let total = 0;
    let most = 0;
    const counted = new Map<string, number>(bands.map(([, band]) => [band, 0]));
    for (const count of open.values()) {
      total += count;
      most = Math.max(most, count);
      const band = bands.find(([upTo]) => count <= upTo)![1];
      counted.set(band, counted.get(band)! + 1);
    }
    rooms.set(undefined, open.size);
    participants.set(undefined, total);
    largest.set(undefined, most);
    for (const [band, count] of counted) sizes.set({ participants: band }, count);
  };
  read();
  metrics.collect(read);
  return {
    /** A WebSocket of collaboration opened for `unit`; one that names none is in no room. */
    opened(unit: string | undefined, socket: NodeJS.EventEmitter) {
      if (!unit) return;
      open.set(unit, (open.get(unit) ?? 0) + 1);
      socket.once("close", () => {
        const left = (open.get(unit) ?? 1) - 1;
        if (left > 0) open.set(unit, left); else open.delete(unit);
      });
    },
    /** For the tests: the rooms by their counts. */
    rooms: () => new Map(open),
  };
}

/** What the Univer Server SDK's store is asked to keep of a change, as `commitChangeset` answers it. */
type Committed = { status: string };
interface ChangesetStore { commitChangeset(...input: never[]): Promise<Committed> }

/**
 * The changes of collaboration this process keeps (N7): each change a document's editors or the programs make is kept
 * by the Univer Server SDK in the database before it is confirmed to anyone. Counted by outcome (its rate is the
 * changes per second), timed from the SDK's asking to the database's answer (the persistence lag), and those being
 * kept now. Wraps the SDK's database adapter and changes nothing it does.
 */
export function collaborationChanges<T extends object>(metrics: Metrics, adapter: T): T {
  const changes = metrics.counter("workspace_collaboration_changes_total", "Changes of documents this process kept, by outcome: committed, conflict (another change came first, the editor sends it again) or failed. Its rate is the changes per second.", ["outcome"]);
  const lag = metrics.histogram("workspace_collaboration_persist_seconds", "How long the database took to keep a change of a document before it was confirmed: the persistence lag.", [], [0.001, 0.0025, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5]);
  const pending = metrics.gauge("workspace_collaboration_changes_in_flight", "Changes of documents being written to the database now.");
  for (const outcome of ["committed", "conflict", "failed"]) changes.inc({ outcome }, 0);
  pending.set(undefined, 0);
  const target = adapter as unknown as ChangesetStore;
  if (typeof target.commitChangeset !== "function") return adapter;
  return new Proxy(adapter, {
    get(object, property) {
      const value = Reflect.get(object, property, object) as unknown;
      if (property !== "commitChangeset") return typeof value === "function" ? (value as (...input: unknown[]) => unknown).bind(object) : value;
      return async (...input: never[]) => {
        const started = performance.now();
        pending.inc();
        try {
          const result = await target.commitChangeset.apply(object, input);
          changes.inc({ outcome: result?.status === "committed" ? "committed" : "conflict" });
          lag.observe(undefined, (performance.now() - started) / 1000);
          return result;
        } catch (error) {
          changes.inc({ outcome: "failed" });
          throw error;
        } finally { pending.dec(); }
      };
    },
  });
}

/**
 * The gateway's metrics (N7): what it sent on and how it was answered, by the role it went to, and what it holds when
 * Prometheus scrapes: the processes it sends to, those passed over after a refusal, the WebSockets it joined, how old
 * its roster is. The gateway is a process of its own with its own listener, as every role's.
 */
export function gatewayMetrics(metrics: Metrics, about: { version: string; node?: string }, stats: () => GatewayStats) {
  metrics.gauge("workspace_info", "The release this process runs, its roles and its machine's id in the cluster.", ["version", "roles", "node"])
    .set({ version: about.version, roles: "gateway", node: about.node ?? "" }, 1);
  const ready = metrics.gauge("workspace_ready", "1 while this process takes new work, 0 once it is stopping or has nowhere to send the API's requests.");
  const requests = metrics.counter("workspace_gateway_requests_total", "Requests the gateway answered, by the role they went to (gateway for its own health) and status; 0 when the client went away first.", ["role", "status"]);
  const duration = metrics.histogram("workspace_gateway_request_duration_seconds", "How long requests took through the gateway, from their arrival to the end of their answer, by role.", ["role"]);
  const retries = metrics.counter("workspace_gateway_retries_total", "Requests sent again to another process after one could not take them, by role.", ["role"]);
  const inFlight = metrics.gauge("workspace_gateway_requests_in_flight", "Requests being answered through the gateway now.");
  const sockets = metrics.gauge("workspace_gateway_websocket_connections", "WebSocket connections the gateway joined to a process, open now, by role.", ["role"]);
  const upstreams = metrics.gauge("workspace_gateway_upstreams", "The processes the gateway sends to, by role, and whether each is routable or passed over for now after a refusal.", ["role", "state"]);
  const age = metrics.gauge("workspace_gateway_roster_age_seconds", "Seconds since the gateway last read the cluster's roster; it reads it every 2 s.");
  metrics.collect(() => {
    const now = stats();
    ready.set(undefined, !now.closing && now.routes.api.routable + now.routes.api.passedOver > 0 ? 1 : 0);
    inFlight.set(undefined, now.inFlight);
    for (const role of ["api", "collab", "live"] as const) {
      sockets.set({ role }, now.sockets[role]);
      upstreams.set({ role, state: "routable" }, now.routes[role].routable);
      upstreams.set({ role, state: "passed_over" }, now.routes[role].passedOver);
    }
    age.set(undefined, now.rosterReadAt ? Math.max(0, (Date.now() - now.rosterReadAt) / 1000) : -1);
  });
  return {
    answered(answer: GatewayAnswer) {
      requests.inc({ role: answer.role, status: String(answer.status) });
      duration.observe({ role: answer.role }, answer.seconds);
      if (answer.attempts > 1) retries.inc({ role: answer.role }, answer.attempts - 1);
    },
  };
}
