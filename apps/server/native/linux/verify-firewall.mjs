import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { createSocket } from "node:dgram";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { promisify } from "node:util";

if (process.env.WORKSPACE_TEST_FIREWALL_GUEST !== "1" || process.platform !== "linux" || process.getuid() !== 0) {
  throw new Error("Run explicitly as root in a disposable Linux guest with active firewalld.");
}
if (process.argv.length !== 5) throw new Error("Supply the installed CLI, offline media package and matching verified native worker.");
const [cli, media, worker] = process.argv.slice(2).map(path => resolve(path));
const exec = promisify(execFile);
const run = async (cmd, args) => (await exec(cmd, args, { timeout: 60_000 })).stdout.trim();
const suffix = process.pid.toString(36), namespace = "ows-peer-" + suffix, nic = "ows" + suffix, peer = "owp" + suffix;
const ip = "192.168.253.1", guest = "192.168.253.2", port = "18443", udp = 24020;
const data = await mkdtemp(join(tmpdir(), "ows-private-firewall-"));
const root = join(data, "lan-https", "root.pem");
const fw = (...args) => run("firewall-cmd", ["--zone=drop", ...args]);
const listed = () => fw("--list-rich-rules");
const sentinel = 'rule family="ipv4" source address="192.168.253.2" port port="25444" protocol="tcp" accept';
let ownsNamespace = false, ownsLink = false, ownsSentinel = false;
const processes = [];
const second = "owx" + suffix;
let ownsSecond = false, assigned = false, secondAssigned = false;
function start(args, env = {}) {
  const child = spawn(cli, args, { stdio: "ignore", env: { ...process.env, ...env } });
  const stopped = once(child, "close");
  const terminate = async (signal = "SIGTERM") => {
    if (child.exitCode === null && child.signalCode === null) child.kill(signal);
    await stopped;
  };
  processes.push(terminate);
  return terminate;
}
async function until(description, check, timeout = 30_000) {
  const end = Date.now() + timeout;
  do {
    if (await check()) return;
    await wait(300);
  } while (Date.now() < end);
  throw new Error("Timed out waiting for " + description);
}
const selected = ["--data", data, "--port", port];
const curl = (source = guest) => run("ip", ["netns", "exec", namespace, "curl", "--silent", "--fail", "--noproxy", "*",
  "--max-time", "2", "--interface", source, "--cacert", root, "https://" + ip + ":" + port + "/workspace-api/health/ready"]);
const reply = () => run("ip", ["netns", "exec", namespace, "python3", "-c",
  "import socket; s=socket.socket(socket.AF_INET,socket.SOCK_DGRAM); s.settimeout(1); s.sendto(b'ows-lan-proof',('" + ip + "'," + udp + ")); assert s.recv(30)==b'ows-lan-proof'"]);
const echo = createSocket("udp4");
let echoListening = false;
try {
  assert.equal(await run("firewall-cmd", ["--state"]), "running");
  assert.equal(await run("ip", ["-4", "route", "show", "192.168.253.0/24"]), "", "A dedicated unused subnet is required");
  await run("ip", ["netns", "add", namespace]);
  ownsNamespace = true;
  await run("ip", ["link", "add", nic, "type", "veth", "peer", "name", peer]);
  ownsLink = true;
  await run("ip", ["link", "set", peer, "netns", namespace]);
  await run("ip", ["addr", "add", ip + "/24", "dev", nic]);
  await run("ip", ["link", "set", nic, "up"]);
  await run("ip", ["-n", namespace, "addr", "add", guest + "/24", "dev", peer]);
  await run("ip", ["-n", namespace, "link", "set", peer, "up"]);
  await fw("--change-interface=" + nic);
  assigned = true;
  assert.equal(await run("firewall-cmd", ["--get-zone-of-interface=" + nic]), "drop");
  const initial = await listed();
  assert.ok(!initial.includes(sentinel));
  await fw("--add-rich-rule=" + sentinel);
  ownsSentinel = true;
  const unrelated = await listed();
  const permanent = await fw("--permanent", "--list-rich-rules");
  await run(cli, ["https", "init", "--ip", ip, "--data", data]);
  await run(cli, ["add", "media", "--data", data, "--package", media, "--worker", worker]);
  start(["start", "--yes", "--lan-https", ...selected], { WORKSPACE_RTC_LISTEN_IP: ip, WORKSPACE_RTC_ANNOUNCED_ADDRESS: ip,
    WORKSPACE_RTC_PORTS: "24018-24020", WORKSPACE_RTC_WORKERS: "1" });
  let endpoints = [];
  await until("the real HTTPS and signed media listeners", async () => {
    endpoints = JSON.parse(await run(cli, ["firewall", "show", ...selected]));
    return endpoints.length === 2;
  }, 60_000);
  assert.deepEqual(endpoints, [
    { name: nic, ip, subnet: "192.168.253.0/24", protocol: "tcp", ports: port },
    { name: nic, ip, subnet: "192.168.253.0/24", protocol: "udp", ports: "24018-24020" },
  ]);
  // A pre-existing diagnostic socket in the configured range lets the same probe survive media revocation.
  echo.on("message", (bytes, source) => echo.send(bytes, source.port, source.address));
  echo.bind(udp, ip);
  await once(echo, "listening");
  echoListening = true;
  await assert.rejects(curl());
  await assert.rejects(reply());
  const stop = start(["firewall", "watch", ...selected]);
  await until("two scoped runtime rules", async () => (await listed()).includes('port="24018-24020"'));
  assert.deepEqual(JSON.parse(await curl()), { ready: true });
  await reply();
  const live = await listed();
  assert.ok(live.includes('source address="192.168.253.0/24" destination address="' + ip + '/32"') ||
    live.includes('source address="192.168.253.0/24" destination address="' + ip + '"'));
  assert.ok(live.includes(sentinel));
  assert.equal(await fw("--permanent", "--list-rich-rules"), permanent);
  // A rule in a shared zone would also admit packets arriving on a different interface.
  await run("ip", ["link", "add", second, "type", "dummy"]);
  ownsSecond = true;
  await fw("--change-interface=" + second);
  secondAssigned = true;
  await until("withdrawal on another interface sharing the zone", async () => (await listed()) === unrelated);
  await assert.rejects(curl());
  await assert.rejects(reply());
  await fw("--remove-interface=" + second);
  secondAssigned = false;
  await run("ip", ["link", "del", second]);
  ownsSecond = false;
  await until("restoration in the exclusive zone", async () => (await listed()).includes('port="24018-24020"'));
  assert.deepEqual(JSON.parse(await curl()), { ready: true });
  await reply();
  // Revoke the enrolled media process through its ordinary installer command, with HTTPS kept serving.
  const { node } = JSON.parse(await readFile(join(data, "services", "media", "cluster", "node.json"), "utf8"));
  await run(cli, ["node", "remove", node, "--data", data]);
  await until("media withdrawal while HTTPS stays ready", async () => !(await listed()).includes('port="24018-24020"'), 60_000);
  await assert.rejects(reply());
  assert.deepEqual(JSON.parse(await curl()), { ready: true });
  await stop();
  assert.equal(await listed(), unrelated);
  await assert.rejects(curl());
  const kill = start(["firewall", "watch", ...selected]);
  await until("new HTTPS lease", async () => (await listed()).includes('port="' + port + '"'));
  await kill("SIGKILL");
  await until("firewalld's own lease expiration", async () => (await listed()) === unrelated, 70_000);
  await assert.rejects(curl());
  assert.equal(await fw("--permanent", "--list-rich-rules"), permanent);
  console.log("Verified installed HTTPS, native media enrollment and revocation, guest TCP/UDP reachability, unrelated rules and native lease expiration.");
} finally {
  if (echoListening) echo.close();
  for (const stop of processes.reverse()) await stop();
  if (ownsSentinel) await fw("--remove-rich-rule=" + sentinel);
  if (secondAssigned) await fw("--remove-interface=" + second);
  if (ownsSecond) await run("ip", ["link", "del", second]);
  if (assigned) await fw("--remove-interface=" + nic);
  if (ownsLink) await run("ip", ["link", "del", nic]);
  if (ownsNamespace) await run("ip", ["netns", "del", namespace]);
  await rm(data, { recursive: true, force: true });
}
