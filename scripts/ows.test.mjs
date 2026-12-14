import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));

function runScript(scriptArgs, { env = {}, cwd = root } = {}) {
  return new Promise((resolveRun) => {
    const child = spawn(process.execPath, scriptArgs, {
      cwd,
      env: { ...process.env, ...env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "";
    let err = "";
    child.stdout.on("data", (chunk) => { out += String(chunk); });
    child.stderr.on("data", (chunk) => { err += String(chunk); });
    child.once("close", (code) => resolveRun({ code: code ?? 1, out, err }));
  });
}

function runOws(args, options = {}) {
  return runScript([join(root, "scripts/ows.mjs"), ...args], options);
}

async function runBatched(items, worker, concurrency = 8) {
  const results = [];
  for (let i = 0; i < items.length; i += concurrency) {
    results.push(...await Promise.all(items.slice(i, i + concurrency).map(worker)));
  }
  return results;
}

test("pnpm ows entry point handles top-level help, subcommand help, version, and -- passthrough cleanly", async (t) => {
  const tmp = mkdtempSync(join(tmpdir(), "ows-script-test-"));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const offlineEnv = { WORKSPACE_SERVER: "http://127.0.0.1:1", WORKSPACE_DATA: join(tmp, "data"), XDG_CONFIG_HOME: join(tmp, "cfg") };

  await runBatched([[], ["--help"], ["-h"], ["help"], ["--", "--help"]], async (args) => {
    const r = await runOws(args, { env: offlineEnv });
    assert.equal(r.code, 0, `${args.join(" ")}: ${r.err}`);
    assert.match(r.out, /Open Workspace CLI \(ows\)/);
    assert.equal(r.err, "");
  });

  await runBatched([["--version"], ["-v"], ["version"]], async (args) => {
    const r = await runOws(args, { env: offlineEnv });
    assert.equal(r.code, 0, `${args.join(" ")}: ${r.err}`);
    assert.match(r.out.trim(), /^ows \d+\.\d+\.\d+/);
  });
  const versionJson = await runOws(["--version", "--json"], { env: offlineEnv });
  assert.equal(versionJson.code, 0, versionJson.err);
  assert.equal(JSON.parse(versionJson.out).name, "ows");

  // Every major command group supports `--help`, `-h`, and `help <cmd>` without network or DB mutations.
  const helpCommands = [
    ["start", "--help"],
    ["help", "start"],
    ["login", "--help"],
    ["logout", "--help"],
    ["status", "--help"],
    ["whoami", "-h"],
    ["capabilities", "--help"],
    ["call", "--help"],
    ["files", "--help"],
    ["files", "upload", "--help"],
    ["files", "download", "--help"],
    ["sites", "--help"],
    ["sites", "push", "--help"],
    ["sites", "publish", "--help"],
    ["task", "--help"],
    ["request", "--help"],
    ["events", "--help"],
    ["skills", "--help"],
    ["setup", "--help"],
    ["backup", "--help"],
    ["backup", "verify", "--help"],
    ["restore", "--help"],
    ["install", "--help"],
    ["https", "--help"],
    ["https", "init", "--help"],
    ["https", "renew", "--help"],
    ["https", "export", "--help"],
    ["https", "trust", "--help"],
    ["https", "enroll", "--help"],
    ["firewall", "--help"],
    ["firewall", "rules", "--help"],
    ["license", "--help"],
    ["license", "set", "--help"],
    ["upgrade", "--help"],
    ["upgrade", "-h"],
    ["admin", "first", "--help"],
    ["account", "--help"],
    ["account", "recover", "--help"],
    ["add", "--help"],
    ["add", "mail", "--help"],
    ["add", "chat", "--help"],
    ["service", "--help"],
    ["service", "install", "--help"],
    ["cluster", "--help"],
    ["cluster", "enable", "--help"],
    ["cluster", "status", "--help"],
    ["init", "--help"],
    ["token", "--help"],
    ["token", "create", "--help"],
    ["join", "--help"],
    ["leave", "--help"],
    ["node", "--help"],
    ["lb", "--help"],
  ];

  await runBatched(helpCommands, async (args) => {
    const r = await runOws(args, { env: offlineEnv });
    assert.equal(r.code, 0, `expected exit 0 for "ows ${args.join(" ")}", got ${r.code}: ${r.err}`);
    assert.match(r.out, /Usage:/i, `expected Usage text for "ows ${args.join(" ")}"`);
  });
});

test("pnpm ows executes host, firewall, TLS, license, install, and cluster status commands cleanly", async (t) => {
  const tmp = mkdtempSync(join(tmpdir(), "ows-host-live-"));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const data = join(tmp, "workspace-data");
  const env = { WORKSPACE_SERVER: "http://127.0.0.1:1", WORKSPACE_DATA: data, XDG_CONFIG_HOME: join(tmp, "cfg") };

  // Install dry-run with --flag=value.
  const dry = await runOws(["install", `--data=${data}`, "--ip=192.168.10.20", "--port=3443", "--dry-run", "--json"], { env });
  assert.equal(dry.code, 0, dry.err);
  assert.equal(JSON.parse(dry.out).origin, "https://192.168.10.20:3443");

  // Firewall rules with --flag=value.
  const fw = await runOws(["firewall", "rules", "--backend=ufw", "--https-port=3443", "--json"], { env });
  assert.equal(fw.code, 0, fw.err);
  assert.equal(JSON.parse(fw.out).backend, "ufw");

  // HTTPS init -> export -> trust -> renew round-trip.
  const initTls = await runOws(["https", "init", "--ip=192.168.10.20", `--data=${data}`, "--json"], { env });
  assert.equal(initTls.code, 0, initTls.err);
  assert.ok(JSON.parse(initTls.out).fingerprint.length > 20);

  const exported = join(tmp, "root.crt");
  const exp = await runOws(["https", "export", `--data=${data}`, `--out=${exported}`], { env });
  assert.equal(exp.code, 0, exp.err);

  const trust = await runOws(["https", "trust", "--os=macos", `--data=${data}`, "--json"], { env });
  assert.equal(trust.code, 0, trust.err);
  assert.equal(JSON.parse(trust.out).ip, "192.168.10.20");

  const renew = await runOws(["https", "renew", `--data=${data}`, "--json"], { env });
  assert.equal(renew.code, 0, renew.err);
  assert.equal(JSON.parse(renew.out).renewed, true);

  // License set from file without leaking secrets.
  const licFile = join(tmp, "lic.json");
  writeFileSync(licFile, JSON.stringify({ license: "TEST-LIC-SECRET", licenseKey: "TEST-KEY-SECRET" }));
  const lic = await runOws(["license", "set", `--data=${data}`, `--file=${licFile}`, "--json"], { env });
  assert.equal(lic.code, 0, lic.err);
  assert.equal(JSON.parse(lic.out).stored, true);
  assert.ok(!lic.out.includes("TEST-LIC-SECRET") && !lic.err.includes("TEST-KEY-SECRET"));

  // Upgrade pre-check passes now that data, TLS, and license exist.
  const check = await runOws(["upgrade", "--check", `--data=${data}`, "--json"], { env });
  assert.equal(check.code, 0, check.err);
  assert.equal(JSON.parse(check.out).ok, true);

  // Cluster status works via `ows cluster status --data=...`.
  const clusterStatus = await runOws(["cluster", "status", `--data=${data}`], { env });
  assert.equal(clusterStatus.code, 0, clusterStatus.err);
  assert.match(clusterStatus.out, /^Cluster /);

  // Invalid usages exit cleanly with exit code 2 (no raw stack traces).
  await runBatched([
    ["add"],
    ["add", "mail"],
    ["service"],
    ["account"],
    ["cluster", "status", "--data"],
  ], async (badArgs) => {
    const bad = await runOws(badArgs, { env });
    assert.equal(bad.code, 2, `expected exit 2 for "ows ${badArgs.join(" ")}", got ${bad.code}`);
    assert.doesNotMatch(bad.err, /^\s+at /m, `unexpected stack trace for "ows ${badArgs.join(" ")}"`);
  });
});

test("workspace root helper scripts respond cleanly to --help without side effects", async () => {
  const scripts = [
    [join(root, "scripts/start.mjs"), "--help"],
    [join(root, "scripts/dev.mjs"), "--help"],
    [join(root, "scripts/dev.mjs"), "-h"],
    [join(root, "scripts/features.mjs"), "--help"],
    [join(root, "scripts/features.mjs"), "-h"],
    [join(root, "scripts/license.mjs"), "set", "--help"],
    [join(root, "scripts/covers.mjs"), "--help"],
    [join(root, "scripts/new-module.mjs"), "--help"],
    [join(root, "scripts/postgres.mjs"), "--help"],
    ["--experimental-strip-types", "--no-warnings=ExperimentalWarning", join(root, "scripts/extensions.ts"), "--help"],
    ["--experimental-strip-types", "--no-warnings=ExperimentalWarning", join(root, "apps/api/src/first-administrator.ts"), "--help"],
    ["--experimental-strip-types", "--no-warnings=ExperimentalWarning", join(root, "apps/api/src/recover-account.ts"), "--help"],
    ["--experimental-strip-types", "--no-warnings=ExperimentalWarning", join(root, "apps/api/src/move.ts"), "--help"],
    ["--experimental-strip-types", "--no-warnings=ExperimentalWarning", join(root, "connectors/storage/move.ts"), "--help"],
  ];

  await runBatched(scripts, async (argv) => {
    const r = await runScript(argv);
    assert.equal(r.code, 0, `expected exit 0 for ${argv.join(" ")}, got ${r.code}: ${r.err}`);
    assert.match(r.out, /Usage:/i, `expected Usage for ${argv.join(" ")}`);
  });

  // `features` rejects unknown flags cleanly instead of ignoring them.
  const badFeature = await runScript([join(root, "scripts/features.mjs"), "--bogus-flag"]);
  assert.equal(badFeature.code, 1);
  assert.match(badFeature.err, /Unknown option: --bogus-flag/);
});
