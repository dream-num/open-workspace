import assert from "node:assert/strict";
import { enrollServiceHttps } from "../verify-https.mjs";
import { spawnSync } from "node:child_process";
import { access, mkdir, mkdtemp, readFile, readlink, rm, stat, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { identifier, packMac, support } from "./build.mjs";

const [mode, input] = process.argv.slice(2);
if (mode !== "--disposable" || !input || process.platform !== "darwin" || process.getuid() !== 0) {
  throw new Error("Run as root on a disposable Mac: verify.mjs --disposable FILE.pkg");
}
const archive = resolve(input), domain = "system/org.open-workspace.server", command = "/usr/local/bin/open-workspace";
const unit = "/Library/LaunchDaemons/org.open-workspace.server.plist", settings = join(support, "server.env"), data = join(support, "Data");
for (const path of [support, unit, command]) await assert.rejects(access(path), { code: "ENOENT" });
const work = await mkdtemp(join(tmpdir(), "ow-verify-macos-"));
function run(program, args, options = {}) {
  const result = spawnSync(program, args, { encoding: "utf8", maxBuffer: 8 * 1024 * 1024, ...options });
  if (result.error || result.status !== 0) throw new Error(program + " failed: " + (result.error?.code ?? result.status) + " " +
    result.stderr.replace(/#\/setup\/[\w-]+/gu, "#/setup/[redacted]"));
  return result.stdout.trim();
}
assert.throws(() => run("/usr/bin/id", ["-u", "_openworkspace"]), /failed/u);
const probe = createServer();
await new Promise(resolve => probe.listen(0, "127.0.0.1", resolve));
const port = probe.address().port;
await new Promise(resolve => probe.close(resolve));
const origin = "http://localhost:" + port;
const plainConfig = "PORT=" + port + "\n";
const config = plainConfig + "WORKSPACE_SERVICE_LAN_HTTPS=true\n";
const env = { ...process.env, WORKSPACE_SERVER: origin, XDG_CONFIG_HOME: join(work, "client") };
const cli = (args, input) => run(command, args, { env, input });
const install = file => run("/usr/sbin/installer", ["-pkg", file, "-target", "/"]);
const release = () => readlink(join(support, "Service/current"));
const running = async () => {
  const job = run("/bin/launchctl", ["print", domain]);
  const pid = Number(/^\s*pid = (\d+)$/mu.exec(job)?.[1]);
  assert.ok(pid > 0);
  assert.equal(run("/bin/ps", ["-p", String(pid), "-o", "uid="]), run("/usr/bin/id", ["-u", "_openworkspace"]));
  const ready = JSON.parse(await readFile(join(data, ".service-ready.json"), "utf8"));
  assert.equal(ready.pid, pid);
  assert.equal(ready.release, await release());
  const executables = run("/usr/sbin/lsof", ["-a", "-p", String(pid), "-d", "txt", "-Fn"]).split("\n")
    .filter(line => line.startsWith("n") && line.endsWith("/bin/node"));
  const expected = await stat(join(ready.release, "bin/node"));
  const mapped = await Promise.all(executables.map(line => stat(line.slice(1))));
  assert.ok(mapped.some(file => file.dev === expected.dev && file.ino === expected.ino));
  assert.equal((await fetch(origin + "/workspace-api/health/ready")).status, 200);
};
try {
  console.log(run("/usr/bin/sw_vers", ["-productVersion"]), process.arch, "SHA-256", run("/usr/bin/shasum", ["-a", "256", archive]));
  await writeFile(unit, "A local definition", { flag: "wx" });
  assert.throws(() => install(archive));
  assert.equal(await readFile(unit, "utf8"), "A local definition");
  await assert.rejects(access(join(support, "Package")), { code: "ENOENT" });
  await rm(unit);
  await mkdir(support);
  await writeFile(settings, plainConfig, { mode: 0o600 });
  install(archive);
  await running();
  const installed = run("/usr/sbin/pkgutil", ["--pkg-info", identifier]);
  const version = /^version: (\d+\.\d+\.\d+)\.1$/mu.exec(installed)?.[1];
  assert.ok(version);
  const uid = run("/usr/bin/id", ["-u", "_openworkspace"]);
  const log = join(support, "service.log");
  assert.equal((await stat(log)).mode & 0o777, 0o600);
  const link = (await readFile(log, "utf8")).match(/Set up the workspace: (http:\/\/[^\s]+)/u)?.[1];
  assert.ok(link && new URL(link).origin === origin);
  cli(["setup", link, "--name", "Native Tester", "--email", "native@example.com", "--organization", "Native acceptance", "--password-stdin"], "native lantern orchard river\n");
  const doc = JSON.parse(cli(["office", "document", "create", "--input", "-"], JSON.stringify({ kind: "smartdoc", name: "Native package", text: "Kept through upgrade" })));
  const key = await readFile(join(data, "secret.key"));
  assert.match(cli(["office", "doc", "read", "--input", "-"], JSON.stringify({ id: doc.id })), /Kept through upgrade/u);
  const credentials = { email: "native@example.com", password: "native lantern orchard river" };
  const readDocument = await enrollServiceHttps({
    data, port, credentials, cli: args => run("/usr/bin/sudo", ["-u", "_openworkspace", command, ...args]),
  });
  await writeFile(settings, config);
  const retained = async () => {
    await running();
    assert.match(JSON.stringify(await readDocument(doc.id)), /Kept through upgrade/u);
    assert.deepEqual(await readFile(join(data, "secret.key")), key);
    assert.equal(await readFile(settings, "utf8"), config);
    assert.equal(run("/usr/bin/id", ["-u", "_openworkspace"]), uid);
  };
  const unpacked = join(work, "unpacked");
  run("/usr/sbin/pkgutil", ["--expand-full", archive, unpacked]);
  const root = join(unpacked, "Payload");
  const first = await release();
  const good = await packMac(root, work, version, "2");
  const original = await readlink(command);
  await rm(command);
  await writeFile(command, "local command", { mode: 0o755 });
  assert.throws(() => install(good));
  assert.equal(await readFile(command, "utf8"), "local command");
  assert.equal(await release(), first);
  await rm(command);
  assert.throws(() => install(good));
  await symlink(original, command);
  install(good);
  const upgraded = await release();
  assert.notEqual(upgraded, first);
  await retained();
  const bin = join(root, support, "Package/payload/node_modules/@open-workspace/server/bin/open-workspace.mjs");
  await writeFile(bin, "#!/usr/bin/env node\nprocess.exit(19);\n");
  const bad = await packMac(root, work, version, "3");
  assert.throws(() => install(bad));
  assert.equal(await release(), upgraded);
  await retained();
  install(good);
  cli(["service", "remove"]);
  await assert.rejects(access(unit), { code: "ENOENT" });
  await assert.rejects(access(command), { code: "ENOENT" });
  assert.deepEqual(await readFile(join(data, "secret.key")), key);
  install(good);
  await retained();
  run("/bin/launchctl", ["bootout", domain]);
  cli(["service", "remove"]);
  console.log("Native macOS installation, launchd identity, private setup, upgrade, rollback, removal and reinstall passed.");
} finally { await rm(work, { recursive: true, force: true }); }
