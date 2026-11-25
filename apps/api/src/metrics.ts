import { createHash, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { monitorEventLoopDelay } from "node:perf_hooks";
import type { MetricsSettings } from "@open-workspace/server-core/config";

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
  metrics.gauge("process_start_time_seconds", "When the process started, in seconds since 1970.").set(undefined, Math.round((Date.now() - process.uptime() * 1000) / 1000));
  const lag = metrics.gauge("nodejs_eventloop_lag_seconds", "How late the event loop ran what was due, since the last scrape.", ["quantile"]);
  const delay = monitorEventLoopDelay({ resolution: 20 });
  delay.enable();
  metrics.collect(() => {
    const used = process.cpuUsage();
    cpu.set(undefined, (used.user + used.system) / 1e6);
    const memory = process.memoryUsage();
    resident.set(undefined, memory.rss);
    heap.set(undefined, memory.heapUsed);
    if (delay.count) {
      for (const quantile of [0.5, 0.9, 0.99]) lag.set({ quantile: String(quantile) }, delay.percentile(quantile * 100) / 1e9);
      delay.reset();
    }
  });
  return { stop: () => delay.disable() };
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
    bus: metrics.gauge("workspace_bus_up", "1 while the bus between machines answers; always 1 for the bus of one machine."),
  };
}

/** Counts the WebSocket connections a process holds, by kind, as each opens and closes. */
export function socketCounter(sockets: Gauge) {
  for (const kind of ["live", "collaboration", "other"]) sockets.set({ kind }, 0);
  return {
    opened(kind: "live" | "collaboration" | "other", socket: NodeJS.EventEmitter) {
      sockets.inc({ kind });
      socket.once("close", () => sockets.dec({ kind }));
    },
  };
}
