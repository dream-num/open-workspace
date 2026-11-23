import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, readlink } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { promisify } from "node:util";

const run = promisify(execFile);
const [bin, serviceModule] = process.argv.slice(2);
const { hostService, checkService } = await import(serviceModule);
const service = hostService();
const account = userInfo().username;
const data = await mkdtemp(join(tmpdir(), "workspace native "));
const probe = createServer();
await new Promise(resolve => probe.listen(0, "127.0.0.1", resolve));
const port = String(probe.address().port);
await new Promise(resolve => probe.close(resolve));
const address = "http://127.0.0.1:" + port;
const child = spawn(process.execPath, [bin, "start", "--data", data, "--port", port], { stdio: ["ignore", "pipe", "pipe"] });
const exited = once(child, "exit");
let output = "";
for (const stream of [child.stdout, child.stderr]) stream.on("data", chunk => { output = (output + chunk).slice(-24000); });
let cookie, firstOwner, folder;
async function call(endpoint, body) {
  const response = await fetch(address + "/workspace-api/" + endpoint, {
    ...(body && { method: "POST", body: JSON.stringify(body) }), headers: { origin: address, cookie, "content-type": "application/json" },
  });
  assert.equal(response.status, 200);
  return response.json();
}
try {
  const end = Date.now() + 90000;
  let token;
  while (Date.now() < end && child.exitCode === null && !child.signalCode) {
    token = /Set up the first administrator: (http:\/\/[^\s]+)/u.exec(output)?.[1];
    if (token && (await fetch(address + "/workspace-api/health/ready").catch(() => null))?.ok) break;
    await wait(125);
  }
  assert.ok(token, "Foreground bootstrap did not provide its first administrator link.");
  const url = new URL(token);
  assert.equal(url.origin, address);
  async function redeem() {
    return fetch(address + url.pathname, { method: "POST", headers: { origin: address, "content-type": "application/json" }, body: JSON.stringify({ token: url.hash.slice(1) }) });
  }
  const login = await redeem();
  assert.equal(login.status, 204);
  cookie = login.headers.get("set-cookie").split(";")[0];
  assert.equal((await redeem()).status, 410);
  firstOwner = (await call("session")).principal.user.id;
  folder = await call("capabilities/drive.folder.create", { name: "Native service restart" });
} finally {
  child.kill("SIGTERM");
  await exited;
}
const key = await readFile(join(data, "secret.key"));
const runner = { ...service, run: (command, args) => run("sudo", ["-n", command, ...args]) };
await run("sudo", ["-n", "env", "PATH=" + process.env.PATH, process.execPath, bin, "service", "install", "--user", account, "--data", data, "--port", port], { timeout: 360000 });
const release = await readlink(join(service.directory, "current"));
async function observe() {
  await checkService(runner, data, release);
  const state = JSON.parse(await readFile(join(data, ".service-ready.json"), "utf8"));
  assert.equal((await call("session")).principal.user.id, firstOwner);
  assert.ok((await call("capabilities/drive.file.list", {})).some(entry => entry.id === folder.id && entry.name === folder.name));
  assert.deepEqual(await readFile(join(data, "secret.key")), key);
  return state.pid;
}
const firstPid = await observe();
if (process.platform === "linux") {
  assert.equal((await run("systemctl", ["is-enabled", "open-workspace.service"])).stdout.trim(), "enabled");
  await runner.run("systemctl", ["restart", "open-workspace.service"]);
} else {
  await runner.run("launchctl", ["kickstart", "-k", "system/org.open-workspace.server"]);
}
const end = Date.now() + 60000;
while (Date.now() < end && JSON.parse(await readFile(join(data, ".service-ready.json"), "utf8")).pid === firstPid) await wait(100);
const secondPid = await observe();
assert.notEqual(secondPid, firstPid);
console.log("Native " + process.platform + " service install and restart retained the administrator session, folder, and secret key across PIDs " + firstPid + " and " + secondPid + ".");
