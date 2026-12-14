// RT1 load probe only. A peer on a prepared host uses its own installation
// and loopback listeners. The temporary database and bus stay on the driver.
// Credentials only travel inside the authenticated stream, never in argv.
import { fork, spawn } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";

import { forwardConnections, receiveConnections } from "./chat-company-pipe.mts";

const prefix = "OWS-RT1 ";
const source = fileURLToPath(import.meta.url);

if (process.argv[2] === "serve") {
  process.chdir(resolve(dirname(source), "../.."));
  const close = await receiveConnections(Number(process.argv[3]));
  const lines = createInterface({ input: process.stdin });
  const child = fork(new URL("./chat-company-peer.mts", import.meta.url), [], {
    windowsHide: true, execArgv: ["--experimental-strip-types"], stdio: ["ignore", "ignore", "ignore", "ipc"],
    env: {
      ...process.env, NODE_TEST_CONTEXT: undefined, NODE_OPTIONS: undefined,
      CHAT_COMPANY_PORT: process.argv[3], WORKSPACE_TEST_PG_LANES: process.argv[4],
      WORKSPACE_TEST_PG_PROJECTION: process.argv[5], WORKSPACE_TEST_PG_READS: process.argv[6],
      CHAT_PG_PREPARED: process.argv[7], WORKSPACE_TEST_PG_NATIVE: process.argv[8],
    },
  });
  child.on("message", value => process.stdout.write(prefix + JSON.stringify(value) + "\n"));
  lines.on("line", line => { if (child.connected) child.send(JSON.parse(line)); });
  lines.on("close", () => { if (child.connected) child.disconnect(); });
  const [status] = await once(child, "exit");
  close();
  lines.close();
  process.stdin.pause();
  if (status !== 0) process.exitCode = 1;
} else {
  const index = Number(process.argv[2]);
  const config = JSON.parse(process.env.CHAT_COMPANY_PEERS!)[index];
  const { host, root, port, native } = config;
  // Use SSH configuration aliases and paths without shell metacharacters.
  // A remote launch may never inherit the driver's local library path.
  const path = /^(?:[A-Za-z]:)?[a-zA-Z0-9_./-]+$/;
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_@.-]*$/.test(host) || !path.test(root) || !Number.isInteger(port)
    || port < 1024 || port > 65531 || Boolean(native) !== Boolean(process.env.WORKSPACE_TEST_PG_NATIVE)
    || (native && !path.test(native))) throw new Error("Invalid test peer configuration");
  const lanes = process.env.WORKSPACE_TEST_PG_LANES ?? "0";
  if (!/^[0124]$/.test(lanes)) throw new Error("Invalid test writer count");
  const flag = (name: string) => process.env[name] === "1" ? "1" : "0";
  const args = ["serve", String(port), lanes, flag("WORKSPACE_TEST_PG_PROJECTION"),
    flag("WORKSPACE_TEST_PG_READS"), flag("CHAT_PG_PREPARED")];
  if (native) args.push(native);
  const local = host === "loopback";
  const listener = local ? port + 4 : port;
  const stopped = once(process, "disconnect");
  const setup = once(process, "message");
  process.send?.("ready");
  const request = await Promise.race([setup, stopped.then(() => undefined)]);
  if (!request) process.exit(0);
  const [settings] = request;
  const db = new URL(settings.WORKSPACE_DATABASE_URL);
  const bus = new URL(settings.WORKSPACE_BUS);
  if (!/^\/workspace_test_[0-9a-f]{12}$/.test(db.pathname) || !["postgres:", "postgresql:"].includes(db.protocol)
    || bus.protocol !== "redis:" || [db, bus].some(value => value.hostname !== "127.0.0.1" || !value.port)) {
    throw new Error("Expected disposable loopback stores with explicit ports");
  }
  const ssh = ["-T", "-o", "BatchMode=yes", "-o", "StrictHostKeyChecking=yes", "-o", "ExitOnForwardFailure=yes",
    "-o", "ServerAliveInterval=10", "-o", "ServerAliveCountMax=3",
    "-L", `127.0.0.1:${port + 3}:127.0.0.1:${port + 3}`,
    "-R", `127.0.0.1:${port + 1}:127.0.0.1:${db.port}`,
    "-R", `127.0.0.1:${port + 2}:127.0.0.1:${bus.port}`,
    host, "node", "--experimental-strip-types", root + "/tests/perf/chat-company-link.mts", ...args];
  if (!local) {
    db.port = String(port + 1);
    bus.port = String(port + 2);
    settings.WORKSPACE_DATABASE_URL = db.href;
    settings.WORKSPACE_BUS = bus.href;
  }
  const link = spawn(local ? process.execPath : "ssh", local ? ["--experimental-strip-types", source, ...args] : ssh,
    { windowsHide: true, env: { ...process.env, NODE_OPTIONS: undefined, NODE_TEST_CONTEXT: undefined } });
  link.stderr.resume();
  const send = (value: unknown) => link.stdin.write(JSON.stringify(value) + "\n");
  let ready = false;
  let close: (() => void) | undefined;
  createInterface({ input: link.stdout }).on("line", async line => {
    if (!line.startsWith(prefix) || !process.connected) return;
    const value = JSON.parse(line.slice(prefix.length));
    if (!ready) {
      if (value !== "ready") throw new Error("Unexpected peer greeting");
      ready = true;
      close = await forwardConnections(port, listener);
      if (process.connected) send(settings);
      else close();
    } else {
      if (typeof value === "string" && value !== `http://127.0.0.1:${port}`) throw new Error("Unexpected test peer address");
      process.send?.(typeof value === "string" ? `http://127.0.0.1:${listener}` : value);
    }
  });
  process.on("message", send);
  void stopped.then(() => {
    close?.();
    link.stdin.end();
    setTimeout(() => link.kill(), 20_000).unref();
  });
  const [status] = await once(link, "close");
  if (process.connected) {
    close?.();
    process.disconnect();
  }
  if (status !== 0) process.exitCode = 1;
}
