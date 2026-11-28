import assert from "node:assert/strict";
import { enrollServiceHttps } from "../verify-https.mjs";
import { spawnSync } from "node:child_process";
import { access, mkdir, mkdtemp, readFile, readlink, realpath, rm, rmdir, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { join, resolve } from "node:path";
import { packageScratch } from "./payload.mjs";

export async function verifyLinuxPackage(packages) {
  const [mode, path] = process.argv.slice(2);
  if (mode !== "--disposable" || !path || process.platform !== "linux" || process.getuid() !== 0) {
    throw new Error("Run as root on a disposable Linux machine with systemd: verify.mjs --disposable PACKAGE");
  }
  const archive = resolve(path);
  const unit = "open-workspace.service";
  const data = "/var/lib/open-workspace", envFile = "/etc/open-workspace/server.env", current = "/opt/open-workspace-native/current";
  for (const path of [data, "/opt/open-workspace-native", "/etc/open-workspace", "/etc/systemd/system/" + unit]) {
    await assert.rejects(access(path), { code: "ENOENT" }, "Requires a clean machine: " + path);
  }
  const work = await mkdtemp(join(packageScratch, "ows-native-verify-"));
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
  const overrides = "/run/systemd/system/" + unit + ".d";
  const override = join(overrides, "port-for-package-verification.conf");
  await assert.rejects(access(override), { code: "ENOENT" });
  const env = { ...process.env, XDG_CONFIG_HOME: client, WORKSPACE_SERVER: origin };
  const install = file => packages.install(file, run);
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
    packages.check(archive, run);
    const system = (await readFile("/etc/os-release", "utf8")).match(/^PRETTY_NAME=(.+)$/mu)?.[1] ?? "Linux";
    console.log(system, process.arch, "SHA-256", run("sha256sum", [archive]));
    assert.equal(control("show", "-p", "LoadState", "--value", unit), "not-found");
    const unitFile = "/etc/systemd/system/" + unit;
    const otherUnit = "[Unit]\nDescription=Existing workspace service\n[Service]\nExecStart=/bin/true\n";
    await mkdir(data, { mode: 0o755 });
    await mkdir("/etc/open-workspace", { mode: 0o755 });
    await writeFile(unitFile, otherUnit, { flag: "wx" });
    control("daemon-reload");
    await packages.expectFailedUpgrade(archive, run, /Another installation already owns/u);
    assert.equal(await readFile(unitFile, "utf8"), otherUnit);
    assert.equal((await stat(data)).mode & 0o777, 0o755);
    assert.equal((await stat(data)).uid, 0);
    assert.equal((await stat("/etc/open-workspace")).mode & 0o777, 0o755);
    await assert.rejects(access("/usr/lib/open-workspace-server/payload"), { code: "ENOENT" });
    await rm(unitFile);
    await rmdir(data);
    await rmdir("/etc/open-workspace");
    control("daemon-reload");
    // Exercise the package's real first-run settings while keeping the test on an ephemeral port.
    await mkdir(overrides, { recursive: true });
    await writeFile(override, "[Service]\nEnvironment=PORT=" + port + "\n", { flag: "wx" });
    control("daemon-reload");
    await install(archive);
    await running();
    await access(envFile);
    const config = "PORT=" + port + "\nWORKSPACE_SERVICE_LAN_HTTPS=true\n";
    await rm(override);
    control("daemon-reload");
    const first = await release();
    const invocation = control("show", "-p", "InvocationID", "--value", unit);
    const journal = run("journalctl", ["_SYSTEMD_INVOCATION_ID=" + invocation, "--no-pager", "--output=cat"]);
    const link = journal.match(/Set up the workspace: (http:\/\/[^\s]+)/u)?.[1];
    assert.ok(link && new URL(link).origin === origin, "The first service start provides its local setup link");
    cli(["setup", link, "--name", "Native Tester", "--email", "native@example.com", "--organization", "Native acceptance", "--password-stdin"], "installed lantern orchard river\n");
    const doc = JSON.parse(cli(["office", "document", "create", "--input", "-"], JSON.stringify({ kind: "smartdoc", name: "Native installation", text: "Kept through upgrade" })));
    const key = await readFile(join(data, "secret.key"));
    assert.match(cli(["office", "doc", "read", "--input", "-"], JSON.stringify({ id: doc.id })), /Kept through upgrade/u);
    const credentials = { email: "native@example.com", password: "installed lantern orchard river" };
    const readDocument = await enrollServiceHttps({
      data, port, credentials, cli: args => run("runuser", ["-u", "open-workspace", "--", "/usr/bin/open-workspace", ...args]),
    });
    await writeFile(envFile, config);
    const retained = async (enabled = "enabled") => {
      await running(enabled);
      assert.match(JSON.stringify(await readDocument(doc.id)), /Kept through upgrade/u);
      assert.deepEqual(await readFile(join(data, "secret.key")), key);
      assert.equal(await readFile(envFile, "utf8"), config);
      assert.equal((await stat(data)).mode & 0o077, 0);
      assert.equal((await stat("/etc/open-workspace")).mode & 0o777, 0o750);
    };
    const { good, bad } = await packages.candidates(archive, work, run);
    const ownedUnit = await readFile(unitFile, "utf8");
    const changedUnit = ownedUnit + "\n# Locally replaced unit\n";
    await writeFile(unitFile, changedUnit);
    control("daemon-reload");
    await packages.expectFailedUpgrade(good, run, /service definition has changed/u);
    assert.equal(await readFile(unitFile, "utf8"), changedUnit);
    assert.equal(await release(), first);
    await writeFile(unitFile, ownedUnit);
    control("daemon-reload");
    control("disable", unit);
    await install(good);
    const upgraded = await release();
    assert.notEqual(upgraded, first);
    await retained("disabled");
    control("enable", unit);
    await packages.expectFailedUpgrade(bad, run);
    assert.equal(await release(), upgraded, "the failed service activation restored the previous release");
    await retained();
    await install(good);
    packages.remove(run);
    assert.equal(control("show", "-p", "LoadState", "--value", unit), "not-found");
    assert.deepEqual(await readFile(join(data, "secret.key")), key);
    await install(good);
    await retained();
    packages.purge(run);
    assert.deepEqual(await readFile(join(data, "secret.key")), key);
    console.log("Native " + packages.name + " install, bundled Node, unprivileged systemd service, setup, upgrade, rollback, remove and reinstall passed.");
  } finally {
    await rm(override, { force: true });
    await rm(work, { recursive: true, force: true });
  }
}
