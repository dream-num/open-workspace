import { execFile, spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { chmod, mkdir, open, readdir, readFile, readlink, rename, rm, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { isAbsolute, join, resolve } from "node:path";
import { promisify } from "node:util";
import { setTimeout as delay } from "node:timers/promises";

/*
 * `ows add mail --test` (E1, MAIL-011; decision 0027): a Stalwart instance on this machine for the
 * demonstration domain openworkspace.test, with Alice and Bob. The command fetches upstream's official release,
 * pinned by version and checked by its checksum, keeps it under the data directory with SQLite, sets it to listen on
 * the loopback address only and to refuse every domain but the demonstration one, and makes Alice and Bob unless they
 * exist. Run again, it keeps the accounts, the mail and the secrets it made. `ows start` then runs the
 * instance beside the workspace and gives the workspace its address (startMailTest). The workspace's packages never
 * contain Stalwart: the deployer's own command takes it from upstream (decision 0027, item 2).
 */

/** The pinned release. Each platform's archive is checked against its SHA-256 before anything of it runs. */
export const STALWART = {
  version: "1.2.0",
  assets: {
    // SHA-256 digests of the official v1.2.0 release assets.
    "linux-x64": { file: "stalwart-x86_64-unknown-linux-gnu.tar.gz", sha256: "ee79b1552acc3c89e4354405c7a716874826e4db7537a4b32c7b1677e08688c8" },
    "darwin-arm64": { file: "stalwart-aarch64-apple-darwin.tar.gz", sha256: "7c06bbdff6d3e9ee83d31a2d9ceb21f6dd69173970c57a84870740b326491b26" },
  },
};
export const releaseUrl = (version, file) => `https://github.com/stalwartlabs/stalwart/releases/download/v${version}/${file}`;

export const TEST_DOMAIN = "openworkspace.test";
const PEOPLE = ["alice", "bob"];
const OUTSIDE = "check@outside.invalid";

const directory = (data) => resolve(data, "mail");
const connectionFile = (data) => join(directory(data), "connection.json");
const binaryOf = (data, version) => join(directory(data), `stalwart-${version}`, "stalwart");
const secret = () => randomBytes(24).toString("base64url");

async function exists(path) {
  try { await stat(path); return true; } catch { return false; }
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

/** The local test always owns its store under this data directory, including after a restore elsewhere. */
async function prepareConfiguration(data) {
  const file = join(directory(data), "config.json");
  const path = "data/stalwart.sqlite3";
  if (!await exists(file)) {
    await writePrivate(file, JSON.stringify({ "@type": "Sqlite", path }));
    return;
  }
  const stored = JSON.parse(await readFile(file, "utf8"));
  if (stored["@type"] === "Sqlite" && stored.path === path) return;
  if (stored["@type"] !== "Sqlite" || typeof stored.path !== "string" || !isAbsolute(stored.path) || !stored.path.endsWith("/mail/" + path)) {
    throw new Error("The local mail test requires its managed SQLite store. Connect a custom mail deployment separately.");
  }
  await writePrivate(file, JSON.stringify({ ...stored, path }));
}

/** Fetches the pinned archive, checks it and unpacks the binary, unless this version is there already. */
async function install(data, platform, release, fetcher, log) {
  const binary = binaryOf(data, release.version);
  if (await exists(binary)) return binary;
  const asset = release.assets[platform];
  if (!asset) {
    throw new Error(`The local mail test runs on ${Object.keys(release.assets).join(", ")} for now, and this machine is ${platform}. Connect a Stalwart instance of your own in Admin › Apps › Mail instead.`);
  }
  const url = release.url ?? releaseUrl(release.version, asset.file);
  log(`Fetching Stalwart ${release.version} from ${url}`);
  const response = await fetcher(url);
  if (!response.ok) throw new Error(`Stalwart's release could not be fetched: ${response.status} from ${url}.`);
  const bytes = Buffer.from(await response.arrayBuffer());
  const digest = createHash("sha256").update(bytes).digest("hex");
  if (digest !== asset.sha256) throw new Error(`Stalwart's release does not match its pinned checksum (expected ${asset.sha256}, got ${digest}). Nothing of it was run.`);
  const target = join(directory(data), `stalwart-${release.version}`);
  await rm(target, { recursive: true, force: true });
  await mkdir(target, { recursive: true });
  const archive = join(target, asset.file);
  await writeFile(archive, bytes);
  const [code] = await once(spawn("tar", ["-xzf", archive, "-C", target], { stdio: "inherit" }), "exit");
  await rm(archive, { force: true });
  if (code !== 0 || !await exists(binary)) throw new Error("Stalwart's archive could not be unpacked.");
  await chmod(binary, 0o755);
  return binary;
}

/** The recovery setting is a verifier. Untagged base64url secrets starting with "_" are parsed as BSDi crypt. */
export function recoveryAdmin({ user, secret }) {
  if (typeof secret !== "string" || !secret.length) throw new Error("The managed mail administrator credential is missing.");
  return user + ":{SHA256}" + createHash("sha256").update(secret).digest("base64");
}

/** Runs the instance. In recovery mode it serves only its management on the loopback port; otherwise its listeners. */
function run(binary, data, connection, recovery, childEnv, launch = spawn) {
  const env = {
    ...process.env, ...childEnv, STALWART_RECOVERY_ADMIN: recoveryAdmin(connection), STALWART_HOSTNAME: "localhost", STALWART_PUBLIC_URL: `http://127.0.0.1:${connection.port}`,
    ...(recovery ? { STALWART_RECOVERY_MODE: "true", STALWART_RECOVERY_MODE_BIND: "127.0.0.1", STALWART_RECOVERY_MODE_PORT: String(connection.port) } : {}),
  };
  return launch(binary, ["--config", join(directory(data), "config.json")], { cwd: directory(data), env, stdio: ["ignore", "ignore", "pipe"] });
}

async function stop(child) {
  if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null) return;
  const exited = once(child, "exit");
  child.kill("SIGTERM");
  await exited;
}

/** A JMAP request as the instance's administrator. */
function admin(connection, fetcher) {
  const authorization = `Basic ${Buffer.from(`${connection.user}:${connection.secret}`).toString("base64")}`;
  return async (methodCalls, signal) => {
    const response = await fetcher(`http://127.0.0.1:${connection.port}/jmap/`, {
      method: "POST", signal, headers: { authorization, "content-type": "application/json" },
      body: JSON.stringify({ using: ["urn:ietf:params:jmap:core", "urn:stalwart:jmap"], methodCalls }),
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error(`Stalwart answered ${response.status}.`, { cause: { status: response.status } });
    }
    const { methodResponses } = await response.json();
    const failed = methodResponses.find(([name]) => name === "error");
    if (failed) throw new Error(`Stalwart refused ${failed[2]}: ${failed[1].type}${failed[1].description ? ` (${failed[1].description})` : ""}`);
    return Object.fromEntries(methodCalls.map(([method, , id]) => {
      const matches = methodResponses.filter(([, , tag]) => tag === id);
      if (matches.length !== 1 || matches[0][0] !== method) throw new Error("Stalwart did not return the requested JMAP result.");
      return [id, matches[0][1]];
    }));
  };
}

const runTool = promisify(execFile);

/** A backup and its source have the same port and credentials. Only this newly started process may answer. */
async function ownsListener(pid, port) {
  if (!pid) return false;
  if (process.platform === "win32") {
    const { stdout } = await runTool(join(process.env.SystemRoot, "System32", "netstat.exe"), ["-ano", "-p", "tcp"],
      { timeout: 2000, encoding: "utf8", windowsHide: true });
    // With -a (without -q), a TCP row with no peer is a listener. State names can be localized.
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
      if (error.code === 1) return false; // No matching open descriptor.
      throw error;
    }
  }
  if (process.platform !== "linux") throw new Error("The managed mail listener can be verified only on its supported Linux and macOS platforms.");
  // /proc/<pid>/net lists sockets across the process's network namespace. Its own fd must point to the listening inode.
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

export function waitForOwnedMail(child, connection, fetcher = globalThis.fetch, timeoutMs) {
  return waitForMailTest(child, connection, async (url, init) => {
    if (!await ownsListener(child.pid, connection.port)) throw pendingListener;
    return fetcher(url, init);
  }, timeoutMs);
}

/** A spawn can precede the JMAP listener. Provisioning and callers that need mail immediately use the same check. */
export async function waitForMailTest(child, connection, fetcher = globalThis.fetch, timeoutMs = 30_000) {
  const request = admin(connection, fetcher);
  const stopped = new AbortController();
  const onStop = () => stopped.abort();
  child.once("exit", onStop);
  child.once("error", onStop);
  child.stderr?.resume();
  const signal = AbortSignal.any([stopped.signal, AbortSignal.timeout(timeoutMs)]);
  let probes = 0;
  let last = "no matching domain list";
  try {
    while (!signal.aborted && child.exitCode === null && child.signalCode === null) {
      // A warming listener can accept a socket without answering it. Leave time for a fresh authenticated request.
      const attempt = AbortSignal.timeout(5_000);
      const probe = AbortSignal.any([signal, attempt]);
      probes++;
      try {
        const { ready } = await request([["x:Domain/get", { ids: null, properties: ["name"] }, "ready"]], probe);
        if (!probe.aborted && Array.isArray(ready?.list)) return;
        last = "no matching domain list";
      } catch (error) {
        if (signal.aborted) break;
        if (attempt.aborted) last = "probe timed out";
        else if (error === pendingListener) last = "waiting for the process to own its loopback listener";
        else if (Number.isInteger(error?.cause?.status) && error.cause.status >= 100 && error.cause.status <= 599) last = `HTTP ${error.cause.status}`;
        else if (error?.cause?.code === "ECONNREFUSED") last = "connection refused";
        else last = "request failed";
      }
      await delay(250, undefined, { signal }).catch(() => {});
    }
    if (stopped.signal.aborted || child.exitCode !== null || child.signalCode !== null) {
      throw new Error(`Stalwart stopped before JMAP was ready (${child.signalCode ?? child.exitCode ?? "spawn failed"}).`);
    }
    throw new Error(`Stalwart did not answer the authenticated JMAP readiness check within ${timeoutMs / 1000} seconds (${probes} probes, ${last}).`);
  } finally {
    child.removeListener("exit", onStop);
    child.removeListener("error", onStop);
  }
}

/**
 * What the instance must hold, made where it is missing: one HTTP listener on the loopback address and none beyond
 * the machine, relaying refused so that mail goes nowhere but the demonstration domain, the domain, Alice and Bob.
 */
async function provision(request, connection, log) {
  const bind = `127.0.0.1:${connection.port}`;
  const { listeners } = await request([["x:NetworkListener/get", { ids: null }, "listeners"]]);
  const loopback = (address) => /^(127\.|\[::1\]|::1)/.test(address);
  const outward = listeners.list.filter((listener) => Object.keys(listener.bind ?? {}).some((address) => !loopback(address))).map((listener) => listener.id);
  const http = listeners.list.some((listener) => listener.protocol === "http" && Object.keys(listener.bind ?? {}).includes(bind));
  if (outward.length || !http) {
    await request([["x:NetworkListener/set", {
      ...(outward.length ? { destroy: outward } : {}),
      ...(http ? {} : { create: { http: { name: "http", protocol: "http", bind: { [bind]: true } } } }),
    }, "listen"]]);
  }
  await request([["x:MtaStageRcpt/set", { update: { singleton: { allowRelaying: { match: {}, else: "false" } } } }, "relay"]]);
  let { domains } = await request([["x:Domain/get", { ids: null, properties: ["name"] }, "domains"]]);
  let domain = domains.list.find((entry) => entry.name.toLowerCase() === TEST_DOMAIN);
  if (!domain) {
    const { made } = await request([["x:Domain/set", { create: { domain: { name: TEST_DOMAIN } } }, "made"]]);
    if (!made.created?.domain) throw new Error(`Stalwart would not make ${TEST_DOMAIN}: ${JSON.stringify(made.notCreated)}`);
    domain = { id: made.created.domain.id, name: TEST_DOMAIN };
    log(`Made the domain ${TEST_DOMAIN}`);
  }
  const { accounts } = await request([["x:Account/get", { ids: null, properties: ["name", "domainId", "emailAddress"] }, "accounts"]]);
  for (const person of PEOPLE) {
    const address = `${person}@${TEST_DOMAIN}`;
    if (accounts.list.some((account) => account.emailAddress?.toLowerCase() === address || (account.name === person && account.domainId === domain.id))) continue;
    const { made } = await request([["x:Account/set", { create: { [person]: {
      "@type": "User", name: person, domainId: domain.id, credentials: { 0: { "@type": "Password", secret: connection.passwords[person] } },
    } } }, "made"]]);
    if (!made.created?.[person]) throw new Error(`Stalwart would not make ${address}: ${JSON.stringify(made.notCreated)}`);
    log(`Made ${address}`);
  }
}

/** Loads the workspace's Stalwart client: from the installed package, or as the tests hand it. */
const installedClient = () => import("../runtime/modules/mail/server/providers/stalwart.js");

/** Alice writes to Bob and Bob finds it; mail outside the demonstration domain is refused (MAT-01). */
async function exchange(connection, fetcher, loadClient) {
  const { stalwartClient } = await loadClient();
  const client = stalwartClient({ url: `http://127.0.0.1:${connection.port}`, user: connection.user, secret: connection.secret }, { fetch: fetcher });
  const [alice, bob] = PEOPLE.map((person) => `${person}@${TEST_DOMAIN}`);
  const messageId = `${randomBytes(12).toString("hex")}@${TEST_DOMAIN}`;
  const sent = await client.send(alice, { send: messageId, messageId, from: alice, to: [bob], subject: "Welcome to Open Workspace mail", text: "Alice wrote this to Bob when the local mail test was set up." });
  if (sent.state !== "submitted") throw new Error(`Stalwart refused Alice's message to Bob: ${sent.recipients.map((recipient) => recipient.reply).join("; ")}`);
  const until = Date.now() + 5000;
  while (!(await client.list(bob, 20)).some((email) => email.messageId === messageId)) {
    if (Date.now() > until) throw new Error("Alice's message did not reach Bob within 5 seconds.");
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  const outside = await client.send(alice, { send: `${messageId}.outside`, messageId: `outside.${messageId}`, from: alice, to: [OUTSIDE], subject: "This must not leave", text: "A test instance refuses mail outside its domain." });
  if (outside.state !== "refused") throw new Error(`Stalwart accepted mail to ${OUTSIDE}: the test instance must refuse every domain but ${TEST_DOMAIN}.`);
}

/**
 * Sets the local test up, or repairs it: the release, the secrets, the instance's settings, Alice and Bob, then one
 * message each way that must and must not arrive. A retry keeps what an earlier run made.
 */
export async function addMailTest(options) {
  const { data, log = console.log, generateSecret = secret } = options;
  const platform = options.platform ?? `${process.platform}-${process.arch}`;
  const release = options.release ?? STALWART;
  const fetcher = options.fetch ?? globalThis.fetch;
  await mkdir(join(directory(data), "data"), { recursive: true, mode: 0o700 });
  const binary = await install(data, platform, release, fetcher, log);
  // The secrets are kept before the instance is touched, so that a run that fails half-way is repaired with them.
  let connection;
  if (await exists(connectionFile(data))) connection = JSON.parse(await readFile(connectionFile(data), "utf8"));
  else {
    connection = { version: release.version, port: options.port ?? await freePort(), user: "admin", secret: generateSecret(), passwords: Object.fromEntries(PEOPLE.map((person) => [person, generateSecret()])) };
  }
  await freePort(connection.port);
  connection.version = release.version;
  await writePrivate(connectionFile(data), JSON.stringify(connection, null, 2));
  await prepareConfiguration(data);
  const request = admin(connection, fetcher);

  const recovery = run(binary, data, connection, true, options.childEnv, options.launch);
  try {
    await waitForOwnedMail(recovery, connection, fetcher);
    await provision(request, connection, log);
  } finally {
    await stop(recovery);
  }
  const instance = run(binary, data, connection, false, options.childEnv, options.launch);
  try {
    await waitForOwnedMail(instance, connection, fetcher);
    await exchange(connection, fetcher, options.loadClient ?? installedClient);
  } finally {
    await stop(instance);
  }
  log(`Mail for ${TEST_DOMAIN} is ready on http://127.0.0.1:${connection.port}, on this machine only.`);
  log(`Alice (alice@${TEST_DOMAIN}) and Bob (bob@${TEST_DOMAIN}) exchanged a message; mail to other domains is refused.`);
  log("Start the workspace again (ows start) to run it beside the workspace. Admin › Apps › Mail shows it.");
  return connection;
}

/**
 * Called by `ows start`: where the local test was set up, gives the workspace its address and credential
 * as the deployment's settings and runs the instance beside the server, which stops it when it stops. A deployment
 * that names a mail server of its own keeps it.
 */
export async function startMailTest(data, env = process.env, childEnv = {}, launch = spawn) {
  if (env.WORKSPACE_MAIL_STALWART_URL || !await exists(connectionFile(data))) return undefined;
  const connection = JSON.parse(await readFile(connectionFile(data), "utf8"));
  const binary = binaryOf(data, connection.version);
  if (!await exists(binary)) throw new Error("The installed mail executable is missing. Repair it with ows add mail --test.");
  await prepareConfiguration(data);
  await freePort(connection.port);
  const admin = recoveryAdmin(connection);
  const logFile = await open(join(directory(data), "stalwart.log"), "a", 0o600);
  const child = launch(binary, ["--config", join(directory(data), "config.json")], {
    env: { ...process.env, ...childEnv, STALWART_RECOVERY_ADMIN: admin, STALWART_HOSTNAME: "localhost", STALWART_PUBLIC_URL: `http://127.0.0.1:${connection.port}` },
    cwd: directory(data), stdio: ["ignore", logFile.fd, logFile.fd],
  });
  const onExit = () => child.kill("SIGTERM");
  process.once("exit", onExit);
  child.once("close", () => {
    process.off("exit", onExit);
    void logFile.close();
  });
  try {
    await waitForOwnedMail(child, connection);
  } catch (error) {
    await stop(child);
    throw error;
  }
  env.WORKSPACE_MAIL_STALWART_MODE ??= "test";
  env.WORKSPACE_MAIL_STALWART_URL = `http://127.0.0.1:${connection.port}`;
  env.WORKSPACE_MAIL_STALWART_USER ??= connection.user;
  env.WORKSPACE_MAIL_STALWART_SECRET ??= connection.secret;
  return child;
}
