import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readlink, rm, stat, symlink, writeFile } from "node:fs/promises";
import { crc32, deflateRawSync } from "node:zlib";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { fileURLToPath } from "node:url";
import { loadLicense, saveLicense } from "./bin/license.mjs";
import { installWindowsMsi, manageService, serviceDefinition } from "./bin/service.mjs";

// A simulated Unix host on Windows cannot rename a symlink over another directory link.
const point = process.platform === "win32" ? async (directory: string, release: string) => {
  const current = join(directory, "current");
  await rm(current, { force: true });
  await symlink(release, current, "junction");
} : undefined;

test("license set writes an owner-only complete pair, retains the original on bad input and respects deployment environment", async context => {
  const root = await mkdtemp(join(tmpdir(), "workspace-license-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  await saveLicense(root, JSON.stringify({ license: "fixture-license", licenseKey: "fixture-key" }));
  const file = join(root, "license.json");
  if (process.platform !== "win32") assert.equal((await stat(file)).mode & 0o777, 0o600);
  await assert.rejects(saveLicense(root, '{"license":"private-fixture"}'), { message: "Supply JSON with nonempty license and licenseKey strings." });
  const environment = {};
  await loadLicense(root, environment);
  assert.deepEqual(environment, { UNIVER_LICENSE: "fixture-license", UNIVER_LICENSE_KEY: "fixture-key" });
  const provided = { UNIVER_LICENSE: "external" };
  await loadLicense(root, provided);
  assert.deepEqual(provided, { UNIVER_LICENSE: "external" });

  // Also accepts Univer's ZIP archive containing license.txt and licenseKey.txt.
  const zipEntries: Array<[string, string]> = [["license.txt", "zip-license\n"], ["licenseKey.txt", "zip-key\n"]];
  const locals: Buffer[] = [], centrals: Buffer[] = [];
  let offset = 0;
  for (const [name, content] of zipEntries) {
    const n = Buffer.from(name, "utf8"), raw = Buffer.from(content, "utf8"), body = deflateRawSync(raw), c = crc32(raw) >>> 0;
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt16LE(8, 8);
    local.writeUInt32LE(c, 14); local.writeUInt32LE(body.byteLength, 18); local.writeUInt32LE(raw.byteLength, 22); local.writeUInt16LE(n.byteLength, 26);
    locals.push(local, n, body);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0); central.writeUInt16LE(20, 4); central.writeUInt16LE(20, 6); central.writeUInt16LE(8, 10);
    central.writeUInt32LE(c, 16); central.writeUInt32LE(body.byteLength, 20); central.writeUInt32LE(raw.byteLength, 24); central.writeUInt16LE(n.byteLength, 28); central.writeUInt32LE(offset, 42);
    centrals.push(central, n);
    offset += local.byteLength + n.byteLength + body.byteLength;
  }
  const cd = Buffer.concat(centrals), eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0); eocd.writeUInt16LE(zipEntries.length, 8); eocd.writeUInt16LE(zipEntries.length, 10); eocd.writeUInt32LE(cd.byteLength, 12); eocd.writeUInt32LE(offset, 16);
  await saveLicense(root, Buffer.concat([...locals, cd, eocd]));
  const fromZip = {};
  await loadLicense(root, fromZip);
  assert.deepEqual(fromZip, { UNIVER_LICENSE: "zip-license", UNIVER_LICENSE_KEY: "zip-key" });
});

for (const platform of ["linux", "darwin"]) test(platform + " service stages a package independent of npx, preserves data on upgrade and restores the previous release after a failed restart", async context => {
  const dir = await mkdtemp(join(tmpdir(), "workspace-manager-"));
  context.after(() => rm(dir, { recursive: true, force: true }));
  const calls: Array<[string, string[]]> = [];
  let failRestart = false;
  const host = { platform, point, check: async () => {}, directory: join(dir, "program"), definition: join(dir, "os", "unit"), user: "workspace", async run(command: string, args: string[]) {
    calls.push([command, args]);
    if (failRestart && (args.includes("restart") || args.includes("kickstart"))) {
      failRestart = false;
      throw new Error("Synthetic service restart failure");
    }
    return { stdout: "" };
  } };
  const data = join(dir, "data space & value");
  await mkdir(data);
  await writeFile(join(data, "keep"), "retained");
  await manageService("install", { package: "/temporary/npm/cache/package", data, envFile: "/etc/workspace/production.env", port: "3012" }, host);
  const def = await readFile(host.definition, "utf8");
  assert.ok(def.replace(/\\+/gu, "/").includes("current/node_modules/@universpace/ows/bin/open-workspace.mjs"));
  assert.ok(!def.includes("/temporary/npm/cache"));
  assert.ok(def.includes("--env-file=/etc/workspace/production.env"));
  assert.match(def, platform === "linux" ? /WantedBy=multi-user.target/u : /<key>RunAtLoad<\/key><true\/>/u);
  assert.match(def, platform === "linux" ? /User=workspace/u : /<key>UserName<\/key><string>workspace/u);
  const first = await readlink(join(host.directory, "current"));
  await manageService("upgrade", { package: "@universpace/ows@latest" }, host);
  const second = await readlink(join(host.directory, "current"));
  assert.notEqual(first, second);
  if (process.platform !== "win32") assert.equal((await stat(second)).mode & 0o777, 0o755);
  failRestart = true;
  await assert.rejects(manageService("upgrade", { package: "@universpace/ows@latest" }, host), /Synthetic service restart failure/u);
  assert.equal(await readlink(join(host.directory, "current")), second);
  assert.equal(await readFile(join(data, "keep"), "utf8"), "retained");
  assert.equal(await readFile(host.definition, "utf8"), def);
  assert.ok(calls.some(([name, args]) => name === "npm" && args.includes("--install-links") && args.includes("--ignore-scripts")));
  assert.ok(calls.every(([name]) => name !== process.execPath));
});

test("launchd restores the loaded definition, data and port after a failed reinstall", async context => {
  const directory = await mkdtemp(join(tmpdir(), "workspace-launchd-reinstall-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const definition = join(directory, "daemon.plist");
  let loaded: string | undefined, failure: string | undefined;
  const checks: string[] = [];
  const host = { platform: "darwin", point, directory, definition, user: "workspace",
    async run(command: string, args: string[]) {
      if (command !== "launchctl") return { stdout: "" };
      const [operation] = args;
      if (operation === failure) {
        failure = undefined;
        throw new Error("Failed " + operation);
      }
      if (operation === "bootout") {
        assert.ok(loaded, "cannot unload an unknown label");
        loaded = undefined;
      } else if (operation === "bootstrap") {
        assert.equal(loaded, undefined, "label already loaded");
        loaded = await readFile(definition, "utf8");
      } else assert.fail("unexpected launchctl " + operation);
      return { stdout: "" };
    },
    async check(_host: unknown, data: string, release: string) {
      checks.push(data);
      assert.equal(await readlink(join(directory, "current")), release);
      assert.ok(loaded?.includes(data));
      if (data === "/srv/second") {
        assert.ok(loaded?.includes("<string>4502</string>"));
        throw new Error("Failed readiness");
      }
      assert.ok(loaded?.includes("<string>4501</string>"));
    },
  };
  await manageService("install", { package: "fixture", data: "/srv/first", port: "4501" }, host);
  const prior = await readlink(join(directory, "current"));
  const priorDefinition = loaded;
  for (const stage of ["bootout", "bootstrap", "readiness"]) {
    checks.length = 0;
    failure = stage;
    await assert.rejects(manageService("install", { package: "fixture", data: "/srv/second", port: "4502" }, host), { message: "Failed " + stage });
    assert.equal(loaded, priorDefinition);
    assert.equal(await readFile(definition, "utf8"), priorDefinition);
    assert.equal(await readlink(join(directory, "current")), prior);
    assert.deepEqual(JSON.parse(await readFile(join(directory, "service.json"), "utf8")), { data: "/srv/first" });
    assert.equal(checks.at(-1), "/srv/first");
  }
});

test("a system service keeps argument boundaries and rejects control characters", () => {
  const args = ["/opt/node", '/a b/$name/%u/"quoted"', "--data", "/x & <y>"];
  const unit = serviceDefinition("linux", args, "workspace");
  assert.ok(unit.includes('$$name/%%u/\\"quoted\\"'));
  const plist = serviceDefinition("darwin", args, "workspace");
  assert.ok(plist.includes("/x &amp; &lt;y&gt;"));
  assert.throws(() => serviceDefinition("linux", ["/bad\npath"], "workspace"), /control character/u);
});

test("an interrupted installer releases its lock for the next service operation", async context => {
  const directory = await mkdtemp(join(tmpdir(), "workspace-installer-lock-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const host = { platform: "linux", point, directory, definition: join(directory, "unit"), user: "workspace",
    run: async () => ({ stdout: "" }), check: async () => {} };
  const module = new URL("./bin/service.mjs", import.meta.url).href;
  const child = spawn(process.execPath, ["--input-type=module", "-e", `
    const { manageService } = await import(process.argv[1]);
    const host = { ...JSON.parse(process.argv[2]), async run() {
      process.stdout.write("locked\\n");
      setInterval(() => {}, 1000);
      await new Promise(() => {});
    } };
    await manageService("install", { package: "fixture", data: host.directory }, host);
  `, module, JSON.stringify(host)], { stdio: ["ignore", "pipe", "pipe"] });
  const exited = once(child, "exit");
  try {
    await Promise.race([once(child.stdout, "data"), exited.then(() => { throw new Error("Installer exited before staging."); })]);
    await assert.rejects(manageService("install", { package: "fixture", data: directory }, host), /locked|busy/iu);
  } finally { child.kill("SIGKILL"); await exited; }
  await manageService("install", { package: "fixture", data: directory }, host);
  assert.ok(await readlink(join(directory, "current")));
});

test("the Windows CLI hands one local MSI to Windows Installer and reports a required restart", async () => {
  const path = "C:\\Operator files\\Workspace & Test.msi";
  const calls: unknown[][] = [];
  const host = { systemRoot: "C:\\Windows", resolve: async () => path, stat: async () => ({ isFile: () => true }),
    async run(binary: string, args: string[]) { calls.push([binary, args]); } };
  assert.equal(await installWindowsMsi(path, host), false);
  assert.deepEqual(calls, [["C:\\Windows\\System32\\msiexec.exe", ["/i", path, "/passive", "/norestart"]]]);
  await assert.rejects(installWindowsMsi(undefined, host), /--msi/);
  await assert.rejects(installWindowsMsi("file.txt", host), /--msi/);
  await assert.rejects(installWindowsMsi(path, { ...host, resolve: async () => "\\\\host\\share\\sample.msi" }), /local drive/);
  const fail = (code: number) => async () => { throw Object.assign(new Error("Installer refused"), { code }); };
  assert.equal(await installWindowsMsi(path, { ...host, run: fail(3010) }), true);
  await assert.rejects(installWindowsMsi(path, { ...host, run: fail(1603) }), { code: 1603 });
});

test("packaged ows entrypoint handles unified help, version, subcommand help, and clean exit-2 usage errors", async () => {
  const entry = fileURLToPath(new URL("./bin/open-workspace.mjs", import.meta.url));
  const runBin = (...args: string[]) => new Promise<{ code: number; out: string; err: string }>((resolveRun) => {
    const child = spawn(process.execPath, [entry, ...args], {
      env: { ...process.env, WORKSPACE_SERVER: "http://127.0.0.1:1" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "", err = "";
    child.stdout.on("data", chunk => { out += String(chunk); });
    child.stderr.on("data", chunk => { err += String(chunk); });
    child.once("close", code => resolveRun({ code: code ?? 1, out, err }));
  });

  // Top-level help (--help, -h, help) all show unified server + client help.
  for (const args of [["--help"], ["-h"], ["help"]]) {
    const r = await runBin(...args);
    assert.equal(r.code, 0, `${args.join(" ")}: ${r.err}`);
    assert.match(r.out, /Open Workspace CLI \(ows\)/);
    assert.match(r.out, /ows start /);
    assert.match(r.out, /ows login /);
  }

  // Version flags return version cleanly.
  for (const args of [["--version"], ["-v"], ["version"]]) {
    const r = await runBin(...args);
    assert.equal(r.code, 0, `${args.join(" ")}: ${r.err}`);
    assert.match(r.out.trim(), /^ows \d+\.\d+\.\d+/);
  }
  const versionJson = await runBin("version", "--json");
  assert.equal(versionJson.code, 0, versionJson.err);
  assert.equal(JSON.parse(versionJson.out).name, "ows");

  // Subcommand help works cleanly with exit 0 and zero stack traces.
  for (const args of [
    ["start", "--help"],
    ["help", "start"],
    ["admin", "first", "--help"],
    ["https", "init", "--help"],
    ["https", "renew", "--help"],
    ["https", "export", "--help"],
    ["https", "enroll", "--help"],
    ["firewall", "--help"],
    ["firewall", "show", "--help"],
    ["firewall", "watch", "--help"],
    ["license", "set", "--help"],
    ["service", "--help"],
    ["service", "install", "--help"],
    ["add", "--help"],
    ["add", "mail", "--help"],
    ["add", "chat", "--help"],
    ["add", "media", "--help"],
    ["cluster", "--help"],
    ["cluster", "enable", "--help"],
    ["cluster", "status", "--help"],
    ["status", "--help"],
    ["init", "--help"],
    ["token", "--help"],
    ["join", "--help"],
    ["leave", "--help"],
    ["node", "--help"],
    ["lb", "--help"],
  ]) {
    const r = await runBin(...args);
    assert.equal(r.code, 0, `${args.join(" ")}: ${r.err}`);
    assert.match(r.out, /^Usage: ows /m, args.join(" "));
    assert.equal(r.err, "", args.join(" "));
  }

  // Usage errors exit 2 with clean one-line messages and no Node stack trace.
  for (const args of [
    ["admin", "first"],
    ["https", "init"],
    ["https", "export"],
    ["https", "enroll"],
    ["service"],
    ["add"],
    ["add", "mail"],
    ["start", "--bogus-option"],
  ]) {
    const r = await runBin(...args);
    assert.equal(r.code, 2, `expected exit 2 for "${args.join(" ")}", got ${r.code}: ${r.err}`);
    assert.doesNotMatch(r.err, /^\s+at /m, `unexpected stack trace for "${args.join(" ")}"`);
  }
});
