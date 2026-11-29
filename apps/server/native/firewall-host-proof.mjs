import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:https";
import { networkInterfaces, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { nativeFirewallProbe } from "./firewall-os-proof.mjs";

if (process.argv[2] !== "--disposable-hosted" || process.env.WORKSPACE_TEST_FIREWALL_HOST !== "github-hosted" ||
    !process.argv[3] || !process.argv[4]) throw new Error("Requires the explicitly disposable hosted native installer job.");
const bundle = resolve(process.argv[3]), mediaBundle = resolve(process.argv[4]);
const dir = await mkdtemp(join(tmpdir(), "ows-native-firewall-"));
const run = async (cmd, args, options = {}) => (await promisify(execFile)(cmd, args, { timeout: 60_000, ...options })).stdout.trim();
const bin = join(dir, "package", "bin");
const cli = (...args) => run(process.execPath, [join(bin, "open-workspace.mjs"), ...args]);
const data = join(dir, "instance"), mediaDir = join(dir, "media");
const digest = {
  "darwin-arm64": "ac644f8addfbc740bb55681cad6cdb948496e1c94fcf4a9e88a98e44820d3c98",
  "linux-x64-kernel6": "5b5044ad4515e1979078549b482f70030a702d3876d1fc1eea5d2f0c1f4f3881",
  "win32-x64": "8d6b76cf1f46a46358c7d5731905fa574d1fa2ed96a038aa53a3e78cfb920793",
};
const services = [];
let probe, secure, leases;
async function until(label, predicate, budget = 45_000) {
  const deadline = Date.now() + budget;
  do {
    if (await predicate()) return;
    await wait(750);
  } while (Date.now() < deadline);
  throw new Error("Timed out waiting for " + label);
}
try {
  await run("tar", ["-xzf", bundle, "-C", dir]);
  await mkdir(mediaDir);
  await run("tar", ["-xzf", mediaBundle, "-C", mediaDir, "--strip-components=1"]);
  const runtime = name => import(pathToFileURL(join(dir, "package", name)).href);
  const { lanInterface } = await runtime("bin/lan-firewall.mjs");
  const { localServiceSecret } = await runtime("bin/local-service.mjs");
  const { writeNodeFile } = await runtime("runtime/platform/server-core/src/cluster/node-file.js");
  const { selectFirewall } = await runtime("bin/firewall-host.mjs");
  const { nativeCommand } = await runtime("bin/firewall-leases.mjs");
  const interfaces = networkInterfaces();
  const lans = Object.values(interfaces).flat().map(link => lanInterface(link.address, interfaces)).filter(Boolean);
  assert.ok(lans.length, "The hosted machine must have a private IPv4 interface");
  probe = await nativeFirewallProbe(lans, run);
  const { lan } = probe;
  const target = process.platform + "-" + process.arch + (process.platform === "linux" ? "-kernel6" : "");
  assert.ok(digest[target], "Pinned native worker for " + target);
  const archiveName = "mediasoup-worker-3.32.2-" + target + ".tgz";
  const response = await fetch("https://github.com/versatica/mediasoup/releases/download/3.32.2/" + archiveName, { signal: AbortSignal.timeout(45_000) });
  assert.equal(response.status, 200);
  const bytes = Buffer.from(await response.arrayBuffer());
  assert.equal(createHash("sha256").update(bytes).digest("hex"), digest[target]);
  const archive = join(dir, archiveName);
  await writeFile(archive, bytes);
  await run("tar", ["-xzf", archive, "-C", dir]);
  const workerName = process.platform === "win32" ? "mediasoup-worker.exe" : "mediasoup-worker";
  assert.ok((await readdir(dir)).includes(workerName), "The pinned worker must be present");
  const worker = join(dir, workerName);
  if (process.platform !== "win32") await chmod(worker, 0o700);
  await cli("https", "init", "--ip", lan.ip, "--data", data);
  const pem = await readFile(join(data, "lan-https", "server.pem"));
  secure = createServer({ key: pem, cert: pem }, (req, res) => {
    assert.equal(req.url, "/workspace-api/health/ready");
    res.end('{"ready":true}');
  });
  secure.listen(0, lan.ip);
  await once(secure, "listening");
  const tcp = String(secure.address().port);
  const node = { node: randomUUID(), roles: ["media"], address: "", privateKey: randomBytes(32).toString("hex") };
  const media = spawn(process.execPath, [join(mediaDir, "media.mjs")], {
    env: { PATH: process.env.PATH, ...(process.platform === "win32" ? { SystemRoot: process.env.SystemRoot, TEMP: process.env.TEMP } : {}),
      HOST: "127.0.0.1", PORT: "0", WORKSPACE_RTC_MEDIA_SECRET: localServiceSecret(node, "media"), WORKSPACE_RTC_NODE: node.node,
      WORKSPACE_RTC_WORKERS: "1", WORKSPACE_RTC_LISTEN_IP: lan.ip, WORKSPACE_RTC_ANNOUNCED_ADDRESS: lan.ip,
      WORKSPACE_RTC_PORTS: "24018-24020", MEDIASOUP_WORKER_BIN: worker }, stdio: ["ignore", "pipe", "inherit"],
  });
  const closed = once(media, "close");
  services.push(async () => { if (media.exitCode === null && media.signalCode === null) media.kill(); await closed; });
  let startup = "";
  media.stdout.on("data", b => { startup += b; });
  await until("the enrolled native media service", () => {
    if (media.exitCode !== null || media.signalCode !== null) throw new Error("The native media service exited");
    return /listens on port (\d+)/.test(startup);
  });
  node.address = "127.0.0.1:" + /listens on port (\d+)/.exec(startup)[1];
  writeNodeFile(join(data, "services", "media"), node);
  const show = () => cli("firewall", "show", "--data", data, "--port", tcp).then(JSON.parse);
  const selected = await show();
  assert.deepEqual(selected, [{ ...lan, protocol: "tcp", ports: tcp }, { ...lan, protocol: "udp", ports: "24018-24020" }]);
  // Each adapter runs inside the installed monitor. A separate process exits abruptly for the final OS expiry check.
  let proveConcurrentWithdrawal = false;
  leases = await selectFirewall(probe.backend, { pfHook: probe.hook, async run(cmd, args, options) {
    let result;
    if (proveConcurrentWithdrawal && process.platform === "win32") {
      proveConcurrentWithdrawal = false;
      const verifier = fileURLToPath(new URL("./windows/verify-firewall-withdrawal.ps1", import.meta.url));
      const proof = spawn(cmd, [...args.slice(0, -1), verifier, args.at(-1)], { stdio: ["pipe", "inherit", "inherit"] });
      const exit = once(proof, "close");
      const timer = setTimeout(() => proof.kill("SIGKILL"), 100_000);
      try {
        proof.stdin.end(options.input);
        const [status] = await exit;
        result = { status, stderr: "", stdout: "" };
      } finally { clearTimeout(timer); }
    } else result = await nativeCommand(cmd, args, options);
    // Native tools may decline membership queries normally. Record their diagnostic on this disposable host.
    if (result.status !== 0 && result.stderr) console.error(result.stderr.slice(0, 1600));
    return result;
  } });
  await leases.sync(selected);
  assert.deepEqual(await probe.ports(tcp), ["tcp", "udp"]);
  await services[0]();
  const remaining = await show();
  assert.deepEqual(remaining, [selected[0]]);
  await leases.sync(remaining);
  assert.deepEqual(await probe.ports(tcp), ["tcp"]);
  proveConcurrentWithdrawal = true;
  await leases.clear();
  assert.deepEqual(await probe.ports(tcp), []);
  if (process.platform === "win32") {
    const verifier = fileURLToPath(new URL("./windows/verify-firewall-expiry.ps1", import.meta.url));
    const ps = join(process.env.SystemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
    const delayed = spawn(ps, ["-NoProfile", "-NonInteractive", "-File", verifier, join(bin, "firewall-windows.ps1")], { stdio: ["pipe", "inherit", "inherit"] });
    const finished = once(delayed, "close");
    delayed.stdin.end(JSON.stringify({ op: "add", id: randomUUID(), expires: Date.now() + 60_000, endpoints: remaining }));
    assert.equal((await finished)[0], 0, "A paused publisher cannot recreate rules after native expiration");
  }
  const watch = spawn(process.execPath, [join(bin, "open-workspace.mjs"), "firewall", "watch", "--data", data,
    "--port", tcp, "--backend", probe.backend, ...(probe.hook ? ["--pf-hook", probe.hook] : [])], { stdio: ["ignore", "ignore", "inherit"] });
  const done = once(watch, "close");
  const kill = async () => { if (watch.exitCode === null && watch.signalCode === null) watch.kill("SIGKILL"); await done; };
  services.push(kill);
  await until("the installed firewall watch command's single HTTPS lease", async () => (await probe.ports(tcp)).join() === "tcp");
  await kill();
  await until("OS expiration after the monitor died", async () => (await probe.ports(tcp)).length === 0, 125_000);
  await probe.preserved();
  console.log("Verified " + probe.backend + " on " + process.platform + ": real TLS and native media, scoped TCP/UDP, media withdrawal, controlled removal, abrupt watch exit, unrelated policy.");
} finally {
  try { for (const stop of services.reverse()) await stop(); }
  finally {
    try { await leases?.clear(); }
    finally {
      if (secure?.listening) await new Promise(resolveClose => secure.close(resolveClose));
      try { await probe?.close(); }
      finally { await rm(dir, { recursive: true, force: true }); }
    }
  }
}
