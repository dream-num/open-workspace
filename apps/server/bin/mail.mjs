import { execFile, spawn } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { access, mkdir, open, readdir, readFile, readlink, rename, stat, writeFile } from "node:fs/promises";
import { constants as fsConstants } from "node:fs";
import { request as httpRequest } from "node:http";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { delimiter, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { setTimeout as delay } from "node:timers/promises";

/*
 * `ows add mail --test` (E1, MAIL-011; decision 0105):
 * Provisions and runs Open Workspace's native Apache-2.0 Rust mail engine (`open-workspace-mail --mode standalone --test`)
 * backed by the workspace's SQLite database and local blob store, provisions `openworkspace.test`,
 * `alice@openworkspace.test`, and `bob@openworkspace.test`, and verifies local mail exchange and outside-domain refusal.
 */

export const TEST_DOMAIN = "openworkspace.test";
const PEOPLE = ["alice", "bob"];
const OUTSIDE = "check@outside.invalid";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "../../..");
const directory = (data) => resolve(data, "mail");
const connectionFile = (data) => join(directory(data), "connection.json");
const secret = () => randomBytes(24).toString("base64url");

async function exists(path) {
  try { await stat(path); return true; } catch { return false; }
}

async function isExecutable(path) {
  try {
    await access(path, process.platform === "win32" ? fsConstants.F_OK : fsConstants.X_OK);
    return (await stat(path)).isFile();
  } catch {
    return false;
  }
}

function hostPlatformId() {
  const abi = process.platform === "linux"
    ? (process.report.getReport().header.glibcVersionRuntime ? "-gnu" : "-musl")
    : process.platform === "win32" ? "-msvc" : "";
  return `${process.platform}-${process.arch}${abi}`;
}

function resolveInstalledEngineMailBinary(exe) {
  const pkgName = `@universpace/engine-mail-${hostPlatformId()}/package.json`;
  for (const base of [join(here, "..", "package.json"), join(repoRoot, "services", "mail", "package.json")]) {
    try {
      const req = createRequire(base);
      const pkgPath = req.resolve(pkgName);
      return join(dirname(pkgPath), exe);
    } catch { /* Not installed under this root. */ }
  }
  return undefined;
}

async function resolveCachedEngineMailBinary() {
  const lockPath = join(repoRoot, "services", "mail", "Cargo.lock");
  try {
    const lock = (await readFile(lockPath, "utf8")).replaceAll("\r\n", "\n");
    const hash = createHash("sha256").update(lock).digest("hex").slice(0, 16);
    const ext = process.platform === "win32" ? ".exe" : "";
    return join(repoRoot, ".data", "engines-cache", `open-workspace-mail-${hostPlatformId()}-${hash}${ext}`);
  } catch {
    return undefined;
  }
}

/**
 * Discovers the native `open-workspace-mail` binary in deterministic priority order:
 * 1. Explicit path or `WORKSPACE_MAIL_BIN`
 * 2. Bundled binary adjacent to `@universpace/ows` (`bin/` or `native/`)
 * 3. Platform npm optionalDependency (`@universpace/engine-mail-<platform>`)
 * 4. Repo build (`services/mail/open-workspace-mail[.exe]` or `services/mail/target/{release,debug}/...`)
 * 5. Downloaded verified release cache (`.data/engines-cache/open-workspace-mail-<platform>-<hash>[.exe]`)
 * 6. `PATH`
 */
export async function discoverMailBinary(explicitPath, env = process.env) {
  const exe = process.platform === "win32" ? "open-workspace-mail.exe" : "open-workspace-mail";
  const candidates = [];
  if (explicitPath) candidates.push(resolve(explicitPath));
  if (env.WORKSPACE_MAIL_BIN?.trim()) candidates.push(resolve(env.WORKSPACE_MAIL_BIN.trim()));
  candidates.push(join(here, exe));
  candidates.push(join(here, "..", "native", exe));
  const pkgBinary = resolveInstalledEngineMailBinary(exe);
  if (pkgBinary) candidates.push(pkgBinary);
  candidates.push(join(repoRoot, "services", "mail", exe));
  candidates.push(join(repoRoot, "services", "mail", "target", "release", exe));
  candidates.push(join(repoRoot, "services", "mail", "target", "debug", exe));
  const cachedBinary = await resolveCachedEngineMailBinary();
  if (cachedBinary) candidates.push(cachedBinary);
  for (const dir of (env.PATH ?? "").split(delimiter).filter(Boolean)) {
    candidates.push(join(dir, exe));
  }
  for (const candidate of candidates) {
    if (await isExecutable(candidate)) return candidate;
  }
  return undefined;
}

/** A port on the loopback address nothing listens on now, kept for the instance from then on. */
async function freePort(port = 0) {
  const server = createServer();
  server.listen(port, "127.0.0.1");
  try { await once(server, "listening"); }
  catch (error) {
    if (error.code === "EADDRINUSE") throw new Error("The managed mail port is in use. Stop its original listener before starting the restored installation on this host.");
    throw error;
  }
  const address = server.address();
  server.close();
  await once(server, "close");
  return address.port;
}

async function writePrivate(path, text) {
  const temporary = `${path}.${process.pid}.tmp`;
  await writeFile(temporary, text, { mode: 0o600 });
  await rename(temporary, path);
}

async function ensureWorkspaceSqliteMigrated(data) {
  let openDatabase;
  let workspaceMigrations;
  try {
    ({ openDatabase } = await import("../runtime/platform/database/src/sqlite/database.js"));
    ({ workspaceMigrations } = await import("../runtime/platform/database/src/schema/index.js"));
  } catch {
    ({ openDatabase } = await import("../../../platform/database/src/sqlite/database.ts"));
    ({ workspaceMigrations } = await import("../../../platform/database/src/schema/index.ts"));
  }
  const db = openDatabase(data, workspaceMigrations);
  try {
    db.prepare(
      "INSERT OR IGNORE INTO workspaces (id, name, join_policy, created_at, created_by) VALUES ('default', 'My organization', 'anyone', ?, 'system')",
    ).run(Date.now());
  } finally {
    db.close();
  }
}

function runNative(binary, data, connection, childEnv, stdio = ["ignore", "ignore", "pipe"], launch = spawn) {
  const env = {
    ...process.env,
    ...childEnv,
    WORKSPACE_DATA: data,
    WORKSPACE_DATABASE: "sqlite",
    WORKSPACE_DATABASE_URL: join(data, "workspace.sqlite"),
    WORKSPACE_STORAGE: "local",
    WORKSPACE_MAIL_ENDPOINT: connection.endpoint,
    WORKSPACE_MAIL_INTERNAL_SECRET: connection.secret,
    WORKSPACE_TESTING: "1",
  };
  return launch(binary, ["--mode", "standalone", "--test"], { cwd: directory(data), env, stdio });
}

async function stop(child) {
  if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null) return;
  const exited = once(child, "exit");
  child.kill("SIGTERM");
  await exited;
}

async function nativeRequest(connection, path, { method = "GET", json, signal, fetcher = globalThis.fetch } = {}) {
  const headers = {
    accept: "application/json",
    authorization: `Bearer ${connection.secret}`,
    "x-workspace-id": "default",
    ...(json !== undefined ? { "content-type": "application/json" } : {}),
  };
  const body = json !== undefined ? JSON.stringify(json) : undefined;
  if (connection.endpoint.startsWith("unix://")) {
    const socketPath = connection.endpoint.slice("unix://".length);
    return new Promise((resolvePromise, reject) => {
      const req = httpRequest({ socketPath, path, method, headers }, (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("error", reject);
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          const data = text ? JSON.parse(text) : undefined;
          if ((res.statusCode ?? 500) >= 400) {
            reject(new Error(`Native mail server answered ${res.statusCode}: ${data?.message ?? text}`, { cause: { status: res.statusCode } }));
            return;
          }
          resolvePromise(data);
        });
      });
      if (signal) {
        if (signal.aborted) { req.destroy(signal.reason); reject(signal.reason); return; }
        signal.addEventListener("abort", () => req.destroy(signal.reason), { once: true });
      }
      req.on("error", reject);
      if (body !== undefined) req.write(body);
      req.end();
    });
  }
  const response = await fetcher(`${connection.endpoint}${path}`, { method, headers, body, signal });
  const text = await response.text();
  const data = text ? JSON.parse(text) : undefined;
  if (!response.ok) {
    throw new Error(`Native mail server answered ${response.status}: ${data?.message ?? text}`, { cause: { status: response.status } });
  }
  return data;
}

const runTool = promisify(execFile);

/** A backup and its source have the same port and credentials. Only this newly started process may answer. */
async function ownsListener(pid, port) {
  if (!pid) return false;
  if (process.platform === "win32") {
    const { stdout } = await runTool(join(process.env.SystemRoot, "System32", "netstat.exe"), ["-ano", "-p", "tcp"],
      { timeout: 2000, encoding: "utf8", windowsHide: true });
    return stdout.split(/\r?\n/).some(line => {
      const [protocol, local, peer, , owner] = line.trim().split(/\s+/);
      return protocol === "TCP" && local === `127.0.0.1:${port}` && peer === "0.0.0.0:0" && owner === String(pid);
    });
  }
  if (process.platform === "darwin") {
    try {
      const { stdout } = await runTool("/usr/sbin/lsof", ["-nP", "-a", "-p", String(pid), "-iTCP@127.0.0.1:" + port, "-sTCP:LISTEN", "-Fp"],
        { timeout: 2000, encoding: "utf8" });
      const fields = stdout.trim().split("\n");
      return fields[0] === "p" + pid && fields.some(field => /^f\d+$/.test(field));
    } catch (error) {
      if (error.code === 1) return false;
      throw error;
    }
  }
  if (process.platform !== "linux") throw new Error("The managed mail listener can be verified only on supported Linux, macOS, and Windows platforms.");
  const root = "/proc/" + pid;
  const address = "0100007F:" + port.toString(16).toUpperCase().padStart(4, "0");
  try {
    const sockets = (await readFile(root + "/net/tcp", "utf8")).trim().split("\n").slice(1).map(line => line.trim().split(/\s+/));
    const listening = sockets.find(row => row[1] === address && row[3] === "0A");
    if (!listening) return false;
    for (const file of await readdir(root + "/fd")) {
      try { if (await readlink(root + "/fd/" + file) === "socket:[" + listening[9] + "]") return true; }
      catch (error) { if (error.code !== "ENOENT") throw error; }
    }
    return false;
  } catch (error) {
    if (error.code === "ENOENT") return false;
    throw error;
  }
}

const pendingListener = new Error("The managed mail process does not own its listener yet.");

/** Waits for native `open-workspace-mail` to pass `/internal/v1/healthz`. */
export async function waitForNativeMailTest(child, connection, timeoutMs = 30_000, fetcher = globalThis.fetch, requireOwned = true) {
  const stopped = new AbortController();
  const onStop = () => stopped.abort();
  child.once("exit", onStop);
  child.once("error", onStop);
  child.stderr?.resume();
  const signal = AbortSignal.any([stopped.signal, AbortSignal.timeout(timeoutMs)]);
  let probes = 0;
  let last = "not ready";
  try {
    while (!signal.aborted && child.exitCode === null && child.signalCode === null) {
      const attempt = AbortSignal.timeout(5_000);
      const probe = AbortSignal.any([signal, attempt]);
      probes++;
      try {
        if (requireOwned && connection.port && !connection.endpoint.startsWith("unix://")) {
          if (!await ownsListener(child.pid, connection.port)) throw pendingListener;
        }
        const health = await nativeRequest(connection, "/internal/v1/healthz", { signal: probe, fetcher });
        if (!probe.aborted && health?.ok === true) return health;
        last = "healthz returned ok=false";
      } catch (error) {
        if (signal.aborted) break;
        if (attempt.aborted) last = "probe timed out";
        else if (error === pendingListener) last = "waiting for the process to own its loopback listener";
        else if (Number.isInteger(error?.cause?.status)) last = `HTTP ${error.cause.status}`;
        else if (error?.cause?.code === "ECONNREFUSED" || error?.code === "ENOENT") last = "connection refused";
        else last = error?.message || "request failed";
      }
      await delay(150, undefined, { signal }).catch(() => {});
    }
    if (stopped.signal.aborted || child.exitCode !== null || child.signalCode !== null) {
      throw new Error(`open-workspace-mail stopped before healthz was ready (${child.signalCode ?? child.exitCode ?? "spawn failed"}).`);
    }
    throw new Error(`open-workspace-mail did not answer healthz within ${timeoutMs / 1000} seconds (${probes} probes, ${last}).`);
  } finally {
    child.removeListener("exit", onStop);
    child.removeListener("error", onStop);
  }
}

async function provisionNative(connection, log) {
  const { domains } = await nativeRequest(connection, "/internal/v1/domains?workspaceId=default");
  if (!domains.some((d) => d.domain.toLowerCase() === TEST_DOMAIN)) {
    await nativeRequest(connection, "/internal/v1/domains", {
      method: "POST",
      json: { workspaceId: "default", domain: TEST_DOMAIN },
    });
    log(`Made the domain ${TEST_DOMAIN}`);
  }
  const { mailboxes } = await nativeRequest(connection, "/internal/v1/mailboxes?workspaceId=default");
  const byAddr = new Map(mailboxes.filter((m) => m.status === "active").map((m) => [m.address.toLowerCase(), m]));
  for (const person of PEOPLE) {
    const address = `${person}@${TEST_DOMAIN}`;
    if (byAddr.has(address)) continue;
    const created = await nativeRequest(connection, "/internal/v1/mailboxes", {
      method: "POST",
      json: {
        workspaceId: "default",
        address,
        kind: "personal",
        displayName: person[0].toUpperCase() + person.slice(1),
      },
    });
    byAddr.set(address, created);
    log(`Made ${address}`);
  }
  return byAddr;
}

async function exchangeNative(connection, byAddr) {
  const alice = byAddr.get(`alice@${TEST_DOMAIN}`);
  const bob = byAddr.get(`bob@${TEST_DOMAIN}`);
  const messageId = `${randomBytes(12).toString("hex")}@${TEST_DOMAIN}`;
  const sendId = randomUUID();
  const sent = await nativeRequest(connection, `/internal/v1/mailboxes/${encodeURIComponent(alice.id)}/send`, {
    method: "POST",
    json: {
      send: sendId,
      messageId,
      from: alice.address,
      to: [bob.address],
      subject: "Welcome to Open Workspace mail",
      text: "Alice wrote this to Bob when the local mail test was set up.",
    },
  });
  if (sent.state !== "submitted") {
    throw new Error(`open-workspace-mail refused Alice's message to Bob: ${JSON.stringify(sent)}`);
  }
  const until = Date.now() + 5000;
  for (;;) {
    const page = await nativeRequest(connection, `/internal/v1/mailboxes/${encodeURIComponent(bob.id)}/search?folder=inbox&limit=20`);
    if ((page.messages ?? []).some((m) => m.messageId === messageId)) break;
    if (Date.now() > until) throw new Error("Alice's message did not reach Bob within 5 seconds.");
    await delay(100);
  }
  const outside = await nativeRequest(connection, `/internal/v1/mailboxes/${encodeURIComponent(alice.id)}/send`, {
    method: "POST",
    json: {
      send: randomUUID(),
      messageId: `outside.${messageId}`,
      from: alice.address,
      to: [OUTSIDE],
      subject: "This must not leave",
      text: "A test instance refuses mail outside its domain.",
    },
  });
  if (outside.state !== "refused") {
    throw new Error(`open-workspace-mail accepted mail to ${OUTSIDE}: the test instance must refuse every domain but ${TEST_DOMAIN}.`);
  }
}

/**
 * Sets the local native mail test up, or repairs it: the internal secret, openworkspace.test, Alice and Bob,
 * then one message each way that must and must not arrive. A retry keeps what an earlier run made.
 */
export async function addMailTest(options) {
  const { data, log = console.log, generateSecret = secret } = options;
  const binary = await discoverMailBinary(options.binary);
  if (!binary) {
    throw new Error("The native open-workspace-mail binary was not found. Build it (`pnpm build:engines`) or set WORKSPACE_MAIL_BIN.");
  }
  await mkdir(directory(data), { recursive: true, mode: 0o700 });
  await ensureWorkspaceSqliteMigrated(data);

  let connection;
  if (await exists(connectionFile(data))) {
    connection = JSON.parse(await readFile(connectionFile(data), "utf8"));
  } else {
    const useUnix = options.transport === "unix" && process.platform !== "win32";
    const port = useUnix ? undefined : (options.port ?? await freePort());
    const endpoint = useUnix ? `unix://${join(directory(data), "mail.sock")}` : `http://127.0.0.1:${port}`;
    connection = { engine: "native", endpoint, ...(port ? { port } : {}), secret: generateSecret() };
  }
  if (connection.port && !connection.endpoint.startsWith("unix://")) {
    await freePort(connection.port);
  }
  await writePrivate(connectionFile(data), JSON.stringify(connection, null, 2));

  const instance = runNative(binary, data, connection, options.childEnv, undefined, options.launch);
  try {
    await waitForNativeMailTest(instance, connection);
    const byAddr = await provisionNative(connection, log);
    await exchangeNative(connection, byAddr);
  } finally {
    await stop(instance);
  }

  log(`Native mail for ${TEST_DOMAIN} is ready on ${connection.endpoint}, on this machine only.`);
  log(`Alice (alice@${TEST_DOMAIN}) and Bob (bob@${TEST_DOMAIN}) exchanged a message; mail to other domains is refused.`);
  log("Start the workspace again (ows start) to run it beside the workspace. Admin › Apps › Mail shows it.");
  return connection;
}

/**
 * Called by `ows start`: where the local test was set up, gives the workspace its address and credential
 * as the deployment's settings and runs `open-workspace-mail` beside the server, stopping it when the server stops.
 */
export async function startMailTest(data, env = process.env, childEnv = {}, launch = spawn) {
  if (env.WORKSPACE_MAIL_ENDPOINT || !await exists(connectionFile(data))) return undefined;
  const connection = JSON.parse(await readFile(connectionFile(data), "utf8"));
  const binary = await discoverMailBinary(undefined, env);
  if (!binary) throw new Error("The native open-workspace-mail executable is missing. Build it (`pnpm build:engines`) or repair with ows add mail --test.");
  if (connection.port && !connection.endpoint.startsWith("unix://")) {
    await freePort(connection.port);
  }
  const logFile = await open(join(directory(data), "native-mail.log"), "a", 0o600);
  const child = runNative(binary, data, connection, childEnv, ["ignore", logFile.fd, logFile.fd], launch);
  const onExit = () => child.kill("SIGTERM");
  process.once("exit", onExit);
  child.once("close", () => {
    process.off("exit", onExit);
    void logFile.close();
  });
  try {
    await waitForNativeMailTest(child, connection);
  } catch (error) {
    await stop(child);
    throw error;
  }
  env.WORKSPACE_MAIL_ENGINE ??= "native";
  env.WORKSPACE_MAIL_ENDPOINT = connection.endpoint;
  env.WORKSPACE_MAIL_INTERNAL_SECRET ??= connection.secret;
  return child;
}
