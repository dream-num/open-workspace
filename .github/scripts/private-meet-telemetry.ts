import { execFile, spawn } from "node:child_process";
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";

const exec = promisify(execFile);
const hosts = ["win-univer", "win1"];
const metrics = ["memoryBytes", "memoryLimitBytes", "memoryPeakBytes", "memoryMaxEvents", "oomEvents", "oomKills",
  "tasks", "taskLimit", "taskMaxEvents", "shmUsedKiB", "shmSizeKiB", "availableKiB"] as const;
type Metric = typeof metrics[number];
type Counters = Partial<Record<Metric, number>>;

const cgroup = `
  read_counter() { if test -r "/sys/fs/cgroup/$2"; then printf '%s ' "$1"; cat "/sys/fs/cgroup/$2"; fi; }
  read_event() { if test -r "/sys/fs/cgroup/$2"; then awk -v k="$1" -v v="$3" '$1==v {print k, $2}' "/sys/fs/cgroup/$2"; fi; }
  read_counter memoryBytes memory.current
  read_counter memoryLimitBytes memory.max
  read_counter memoryPeakBytes memory.peak
  read_event memoryMaxEvents memory.events max
  read_event oomEvents memory.events oom
  read_event oomKills memory.events oom_kill
  read_counter tasks pids.current
  read_counter taskLimit pids.max
  read_event taskMaxEvents pids.events max
  df -Pk /dev/shm | awk 'NR==2 {print "shmUsedKiB", $3; print "shmSizeKiB", $2}'
`;
const inspect = '{{index .Config.Labels "ows-meet-window"}} {{.State.Status}} {{.State.OOMKilled}} {{.State.ExitCode}}';
const numeric = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

export function counters(raw: string): Counters {
  const result: Counters = {};
  for (const line of raw.split("\n")) {
    const [key, value] = line.trim().split(/\s+/);
    if (metrics.includes(key as Metric) && /^\d+$/.test(value) && numeric(Number(value))) result[key as Metric] = Number(value);
  }
  return result;
}

function port(raw: string) {
  if (!/^\d+$/.test(raw) || Number(raw) < 1024 || Number(raw) > 65535) throw Error("Invalid loopback port");
  return Number(raw);
}

type State = { status: "running" | "exited" | "unavailable", dockerOom: boolean | null, exitCode: number | null };
type DockerEvents = { listening: boolean, lastOomAt: number | null, lastDieAt: number | null, exitCode: number | null };
export function applyDockerEvent(data: DockerEvents, message: string) {
  const fields = message.trim().split(/\s+/);
  if (!/^\d+$/.test(fields[1]) || !numeric(Number(fields[1]))) return;
  if (fields[0] === "oom") data.lastOomAt = Number(fields[1]);
  if (fields[0] === "die") {
    data.lastDieAt = Number(fields[1]);
    data.exitCode = /^\d+$/.test(fields[2]) && numeric(Number(fields[2])) ? Number(fields[2]) : null;
  }
}
function watchDocker(run: string) {
  const events: DockerEvents = { listening: false, lastOomAt: null, lastDieAt: null, exitCode: null };
  const records = spawn("docker", ["events", "--filter", "type=container", "--filter", "label=ows-meet-window=" + run,
    "--filter", "container=meet-receiver-" + run, "--filter", "event=oom", "--filter", "event=die",
    "--format", '{{.Action}} {{.Time}} {{index .Actor.Attributes "exitCode"}}'], { stdio: ["ignore", "pipe", "ignore"] });
  records.on("spawn", () => { events.listening = true; });
  records.on("error", () => { events.listening = false; });
  records.on("close", () => { events.listening = false; });
  createInterface({ input: records.stdout }).on("line", line => applyDockerEvent(events, line));
  process.once("SIGTERM", () => { records.kill(); process.exit(0); });
  return events;
}

type Sample = { run: string, host: string, sampledAt: number, state: State, counters: Counters,
  events: DockerEvents, browser: boolean, rendererCrashes: number, browserDisconnects: number, endpointCount: number | null };

async function command(args: string[]) {
  try { return (await exec("docker", args, { timeout: 1600, maxBuffer: 4096 })).stdout.trim(); }
  catch { return ""; }
}

async function resources(run: string) {
  const name = "meet-receiver-" + run;
  const [label, status, oom, code] = (await command(["inspect", "--format", inspect, name])).split(" ");
  const state: State = { status: "unavailable", dockerOom: null, exitCode: null };
  let observed: Counters = {};
  if (label === run && (status === "running" || status === "exited")) {
    state.status = status;
    state.dockerOom = oom === "true";
    state.exitCode = /^\d+$/.test(code) ? Number(code) : null;
    if (status === "running") observed = counters(await command(["exec", name, "sh", "-c", cgroup]));
  }
  const available = readFileSync("/proc/meminfo", "utf8").match(/^MemAvailable:\s+(\d+) kB$/m);
  if (available) observed.availableKiB = Number(available[1]);
  return { state, counters: observed };
}

function browserObserver(browserPort: number) {
  let crashes = 0, disconnects = 0, socket: WebSocket | undefined;
  const base = "http://127.0.0.1:" + browserPort;
  return async () => {
    try {
      // Probe only this run's isolated browser. The receipt includes counts, never target URLs or debugging IDs.
      const targets = await (await fetch(base + "/json/list", { signal: AbortSignal.timeout(1000) })).json();
      if (!Array.isArray(targets)) throw Error("Browser target list unavailable");
      if (!socket || socket.readyState === WebSocket.CLOSED) {
        const version = await (await fetch(base + "/json/version", { signal: AbortSignal.timeout(1000) })).json();
        const url = new URL(version.webSocketDebuggerUrl);
        if (url.protocol !== "ws:" || url.hostname !== "127.0.0.1" || Number(url.port) !== browserPort || !url.pathname.startsWith("/devtools/browser/")) throw Error("Unexpected browser endpoint");
        const observer = new WebSocket(url);
        socket = observer;
        observer.onopen = () => observer.send(JSON.stringify({ id: 1, method: "Target.setDiscoverTargets", params: { discover: true } }));
        observer.onmessage = event => { try { if (JSON.parse(String(event.data)).method === "Target.targetCrashed") crashes++; } catch {} };
        observer.onerror = () => {};
        observer.onclose = () => { disconnects++; };
      }
      return { browser: true, rendererCrashes: crashes, browserDisconnects: disconnects, endpointCount: targets.filter(t => t.type === "page").length };
    } catch { return { browser: false, rendererCrashes: crashes, browserDisconnects: disconnects, endpointCount: null }; }
  };
}

export async function receiver(read: () => Promise<Sample>, interval = 2000) {
  let sample: Sample | undefined, active = false;
  async function update() {
    if (active) return;
    active = true;
    try { sample = await read(); } finally { active = false; }
  }
  await update();
  const timer = setInterval(() => void update().catch(() => {}), interval);
  const server = createServer((request, response) => {
    if (request.method !== "GET" || request.url !== "/sample" || !sample) { response.writeHead(404).end(); return; }
    response.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" }).end(JSON.stringify(sample));
  });
  server.on("close", () => clearInterval(timer));
  await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
  return server;
}

function safeSample(row: Sample, run: string, host: string): Sample {
  if (row.run !== run || row.host !== host || !numeric(row.sampledAt) || !["running", "exited", "unavailable"].includes(row.state?.status)
    || (row.state.dockerOom !== null && typeof row.state.dockerOom !== "boolean") || (row.state.exitCode !== null && !numeric(row.state.exitCode))
    || typeof row.events?.listening !== "boolean" || ![row.events.lastOomAt, row.events.lastDieAt, row.events.exitCode].every(v => v === null || numeric(v))
    || typeof row.browser !== "boolean" || !numeric(row.rendererCrashes) || !numeric(row.browserDisconnects)
    || (row.endpointCount !== null && !numeric(row.endpointCount))) throw Error("Unexpected receiver identity or sample");
  const values: Counters = {};
  for (const k of metrics) if (numeric(row.counters?.[k])) values[k] = row.counters[k];
  return { run, host, sampledAt: row.sampledAt, state: { status: row.state.status, dockerOom: row.state.dockerOom, exitCode: row.state.exitCode },
    counters: values, events: { listening: row.events.listening, lastOomAt: row.events.lastOomAt, lastDieAt: row.events.lastDieAt, exitCode: row.events.exitCode },
    browser: row.browser, rendererCrashes: row.rendererCrashes, browserDisconnects: row.browserDisconnects, endpointCount: row.endpointCount };
}

export function recorder(run: string, peers: Map<string, number>, journal: string) {
  const last = new Map<string, { sampleAt: number, changedAt: number }>();
  return async () => Promise.all([...peers].map(async ([host, port]) => {
    const at = Date.now();
    let sample: Sample | undefined;
    try {
      const response = await fetch("http://127.0.0.1:" + port + "/sample", { signal: AbortSignal.timeout(1300), redirect: "error" });
      if (response.status === 200) sample = safeSample(await response.json(), run, host);
    } catch {}
    const previous = last.get(host);
    if (sample && previous?.sampleAt !== sample.sampledAt) last.set(host, { sampleAt: sample.sampledAt, changedAt: at });
    const latest = last.get(host);
    const record = { at, host, run, reachable: Boolean(sample), lastSampleAt: latest?.sampleAt ?? null,
      stale: latest ? at - latest.changedAt > 10_000 : false, sample };
    appendFileSync(journal, JSON.stringify(record) + "\n", { mode: 0o600, flush: true });
    return record;
  }));
}

async function main(args: string[]) {
  const [role, run, ...parameters] = args;
  if (!/^\d+-\d+$/.test(run)) throw Error("Invalid run identity");
  if (role === "receive") {
    const [host, chrome, file] = parameters;
    if (!hosts.includes(host) || parameters.length !== 3) throw Error("Unexpected private receiver");
    const observe = browserObserver(port(chrome));
    const events = watchDocker(run);
    const server = await receiver(async () => {
      const [data, browser] = await Promise.all([resources(run), observe()]);
      return { run, host, sampledAt: Date.now(), ...data, ...browser, events: { ...events } };
    });
    const address = server.address();
    if (!address || typeof address === "string") throw Error("Missing loopback address");
    writeFileSync(file, String(address.port), { mode: 0o600 });
  } else if (role === "record" || role === "record-single") {
    const peers = new Map<string, number>();
    const [journal, ready] = parameters.slice(-2);
    const ports = parameters.slice(0, -2).map(port);
    if (ports.length !== (role === "record-single" ? 1 : 2) || new Set(ports).size !== ports.length) throw Error("Distinct receiver ports are required");
    ports.forEach((value, index) => peers.set(hosts[index], value));
    const tick = recorder(run, peers, journal);
    let started = false, misses = 0;
    while (true) {
      const rows = await tick();
      const healthy = rows.every(r => !r.stale && r.sample?.browser && r.sample.state.status === "running"
        && (r.sample.counters.memoryBytes ?? 0) < 0.95 * (r.sample.counters.memoryLimitBytes ?? Infinity)
        && (r.sample.counters.shmUsedKiB ?? 0) < 0.95 * (r.sample.counters.shmSizeKiB ?? Infinity)
        && (r.sample.counters.oomKills ?? 0) === 0 && (r.sample.counters.taskMaxEvents ?? 0) === 0
        && ["memoryBytes", "oomKills", "taskMaxEvents", "shmUsedKiB"].every(k => numeric(r.sample?.counters[k as Metric])));
      if (healthy && !started) { writeFileSync(ready, "ready\n", { mode: 0o600 }); started = true; }
      misses = healthy ? 0 : misses + 1;
      if (started && misses === 3) writeFileSync(ready + ".lost", "lost\n", { mode: 0o600 });
      await new Promise(resolve => setTimeout(resolve, 2000));
    }
  } else throw Error("Expected receive or record");
}
if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  main(process.argv.slice(2)).catch(error => { console.error(error.message); process.exitCode = 1; });
}
