import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { access, mkdir, mkdtemp, readFile, readlink, realpath, rm, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const [mode, archive] = process.argv.slice(2);
if (mode !== "--disposable" || !archive || process.platform !== "linux" || process.getuid() !== 0) {
  throw new Error("Run as root in a disposable Debian systemd machine: verify.mjs --disposable FILE.deb");
}
const pkg = "open-workspace-server", unit = "open-workspace.service";
const data = "/var/lib/open-workspace", envFile = "/etc/open-workspace/server.env", current = "/opt/open-workspace-debian/current";
for (const path of [data, "/opt/open-workspace-debian", "/etc/open-workspace", "/etc/systemd/system/" + unit]) {
  await assert.rejects(access(path), { code: "ENOENT" }, "Requires a clean machine: " + path);
}
const work = await mkdtemp(join(tmpdir(), "ows-deb-verify-"));
const client = join(work, "client");
function run(program, args, options = {}) {
  const result = spawnSync(program, args, { encoding: "utf8", maxBuffer: 8 * 1024 * 1024, ...options });
  // A failed setup command can contain a one-time link. Keep command arguments out of the error.
  if (result.error || result.status !== 0) throw new Error(program + " failed: " + (result.error?.code ?? result.status) + " " + result.stderr.replace(/#\/setup\/[\w-]+/gu, "#/setup/[redacted]"));
  return result.stdout.trim();
}
const control = (command, ...args) => run("systemctl", [command, ...args]);
const probe = createServer();
await new Promise(resolve => probe.listen(0, "127.0.0.1", resolve));
const port = probe.address().port;
await new Promise(resolve => probe.close(resolve));
const origin = "http://localhost:" + port;
const env = { ...process.env, DEBIAN_FRONTEND: "noninteractive", XDG_CONFIG_HOME: client, WORKSPACE_SERVER: origin };
const install = file => run("dpkg", ["--force-confold", "--install", file], { env });
const cli = (args, input) => run("/usr/bin/open-workspace", args, { env, input });
const release = () => readlink(current);
const running = async (enabled = "enabled") => {
  assert.equal(control("is-active", unit), "active");
  assert.equal(control("show", "-p", "UnitFileState", "--value", unit), enabled);
  assert.equal(control("show", "-p", "User", "--value", unit), "open-workspace");
  const pid = control("show", "-p", "MainPID", "--value", unit);
  assert.equal(await realpath("/proc/" + pid + "/exe"), join(await release(), "bin/node"));
  assert.equal((await fetch(origin + "/workspace-api/health/ready")).status, 200);
};
try {
  const prior = resolve(archive);
  const baseVersion = run("dpkg-deb", ["-f", prior, "Version"]);
  assert.match(baseVersion, /-1$/u, "Pass a package built with Debian revision 1");
  assert.equal(run("dpkg-deb", ["-f", prior, "Package"]), pkg);
  assert.equal(control("show", "-p", "LoadState", "--value", unit), "not-found");
  await mkdir("/etc/open-workspace");
  const config = "PORT=" + port + "\n";
  await writeFile(envFile, config);
  install(prior);
  await running();
  const first = await release();
  const invocation = control("show", "-p", "InvocationID", "--value", unit);
  const journal = run("journalctl", ["_SYSTEMD_INVOCATION_ID=" + invocation, "--no-pager", "--output=cat"]);
  const link = journal.match(/Set up the workspace: (http:\/\/[^\s]+)/u)?.[1];
  assert.ok(link && new URL(link).origin === origin, "The first service start provides its local setup link");
  cli(["setup", link, "--name", "Debian Tester", "--email", "debian@example.com", "--organization", "Debian acceptance", "--password-stdin"], "installed lantern orchard river\n");
  const doc = JSON.parse(cli(["office", "document", "create", "--input", "-"], JSON.stringify({ kind: "smartdoc", name: "Native installation", text: "Kept through upgrade" })));
  const key = await readFile(join(data, "secret.key"));
  const retained = async (enabled = "enabled") => {
    await running(enabled);
    assert.match(cli(["office", "doc", "read", "--input", "-"], JSON.stringify({ id: doc.id })), /Kept through upgrade/u);
    assert.deepEqual(await readFile(join(data, "secret.key")), key);
    assert.equal(await readFile(envFile, "utf8"), config);
    assert.equal((await stat(data)).mode & 0o077, 0);
    assert.equal((await stat("/etc/open-workspace")).mode & 0o777, 0o750);
  };
  const unpacked = join(work, "unpacked");
  run("dpkg-deb", ["--raw-extract", prior, unpacked]);
  const manifest = join(unpacked, "DEBIAN/control");
  const original = await readFile(manifest, "utf8");
  const candidate = async revision => {
    await writeFile(manifest, original.replace("Version: " + baseVersion, "Version: " + baseVersion.replace(/-1$/u, "-" + revision)));
    const path = join(work, "candidate-" + revision + ".deb");
    run("dpkg-deb", ["--root-owner-group", "-Zgzip", "-z1", "--build", unpacked, path]);
    return path;
  };
  const good = await candidate(2);
  const unitFile = "/etc/systemd/system/" + unit;
  const ownedUnit = await readFile(unitFile, "utf8");
  const changedUnit = ownedUnit + "\n# Locally replaced unit\n";
  await writeFile(unitFile, changedUnit);
  control("daemon-reload");
  assert.throws(() => install(good), /service definition has changed/u);
  assert.equal(await readFile(unitFile, "utf8"), changedUnit);
  assert.equal(await release(), first);
  await writeFile(unitFile, ownedUnit);
  control("daemon-reload");
  control("disable", unit);
  install(good);
  const upgraded = await release();
  assert.notEqual(upgraded, first);
  await retained("disabled");
  control("enable", unit);
  await writeFile(join(unpacked, "usr/lib/open-workspace-server/payload/node_modules/@open-workspace/server/bin/open-workspace.mjs"), "#!/usr/bin/env node\nprocess.exit(19);\n");
  const bad = await candidate(3);
  assert.throws(() => install(bad), /dpkg failed/u);
  assert.equal(await release(), upgraded, "the failed service activation restored the previous release");
  await retained();
  install(good);
  run("dpkg", ["--remove", pkg], { env });
  assert.equal(control("show", "-p", "LoadState", "--value", unit), "not-found");
  assert.deepEqual(await readFile(join(data, "secret.key")), key);
  install(good);
  await retained();
  run("dpkg", ["--purge", pkg], { env });
  assert.deepEqual(await readFile(join(data, "secret.key")), key);
  console.log("Native Debian install, bundled Node, unprivileged systemd service, setup, upgrade, rollback, remove and reinstall passed.");
} finally {
  await rm(work, { recursive: true, force: true });
}
