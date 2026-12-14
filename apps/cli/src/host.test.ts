import assert from "node:assert/strict";
import { X509Certificate } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { crc32, deflateRawSync } from "node:zlib";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { exitCodes, main, type Terminal } from "./cli.ts";
import { renderServiceDefinition } from "./host.ts";

function temporary(context: TestContext, name: string) {
  return mkdtemp(join(tmpdir(), `workspace-cli-host-${name}-`)).then(dir => {
    context.after(() => rm(dir, { recursive: true, force: true }));
    return dir;
  });
}

function terminal(cwd: string, stdinText?: string) {
  const out: string[] = [];
  const err: string[] = [];
  const shell: Terminal = {
    fetch: () => { throw new Error("Host commands call no server."); },
    configDirectory: cwd,
    out: line => out.push(line),
    err: line => err.push(line),
    sleep: async () => {},
    now: Date.now,
    cwd,
    ...(stdinText !== undefined ? { stdin: async () => stdinText } : {}),
  };
  return { shell, out, err };
}

test("OPS-AT-03: license set stores license.json with 0600 permissions and never echoes secrets", async t => {
  const work = await temporary(t, "license");
  const data = join(work, "data");
  const secretLicense = "SECRET-LICENSE-TOKEN-DO-NOT-PRINT";
  const secretKey = "SECRET-KEY-VALUE-DO-NOT-PRINT";
  const inputFile = join(work, "license-input.json");
  await writeFile(inputFile, JSON.stringify({ license: secretLicense, licenseKey: secretKey }));

  const fromFile = terminal(work);
  assert.equal(await main(["license", "set", "--data", data, "--file", inputFile], fromFile.shell, {}), exitCodes.ok, fromFile.err.join("\n"));
  const combined = [...fromFile.out, ...fromFile.err].join("\n");
  assert.ok(!combined.includes(secretLicense) && !combined.includes(secretKey));
  const saved = join(data, "license.json");
  if (process.platform !== "win32") assert.equal((await stat(saved)).mode & 0o777, 0o600);
  assert.deepEqual(JSON.parse(await readFile(saved, "utf8")), { license: secretLicense, licenseKey: secretKey });

  // Stdin input and sanitized rejection of bad input.
  const bad = terminal(work, '{"license":"LEAKED-BAD-SECRET"}');
  assert.equal(await main(["license", "set", "--data", data], bad.shell, {}), exitCodes.invalid_input);
  assert.ok(![...bad.out, ...bad.err].join("\n").includes("LEAKED-BAD-SECRET"));
  assert.match(bad.err.join("\n"), /nonempty license and licenseKey/);

  // Univer distributed license ZIP archive (license.txt + licenseKey.txt).
  const zipLicense = "ZIP-SECRET-LICENSE-DO-NOT-PRINT";
  const zipKey = "ZIP-SECRET-KEY-DO-NOT-PRINT";
  const zipFile = join(work, "license-univer.zip");
  const buildZip = (items: Array<[string, string]>) => {
    const locals: Buffer[] = [], centrals: Buffer[] = [];
    let offset = 0;
    for (const [name, content] of items) {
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
    eocd.writeUInt32LE(0x06054b50, 0); eocd.writeUInt16LE(items.length, 8); eocd.writeUInt16LE(items.length, 10); eocd.writeUInt32LE(cd.byteLength, 12); eocd.writeUInt32LE(offset, 16);
    return Buffer.concat([...locals, cd, eocd]);
  };
  await writeFile(zipFile, buildZip([["license.txt", `${zipLicense}\n`], ["licenseKey.txt", `${zipKey}\n`]]));
  const fromZip = terminal(work);
  assert.equal(await main(["license", "set", "--data", data, "--file", zipFile], fromZip.shell, {}), exitCodes.ok, fromZip.err.join("\n"));
  const zipOutput = [...fromZip.out, ...fromZip.err].join("\n");
  assert.ok(!zipOutput.includes(zipLicense) && !zipOutput.includes(zipKey));
  assert.deepEqual(JSON.parse(await readFile(saved, "utf8")), { license: zipLicense, licenseKey: zipKey });
});

test("OPS-AT-03: firewall rules outputs HTTPS TCP and Meet media UDP rules for ufw, firewalld, windows and pf", async t => {
  const work = await temporary(t, "firewall");
  for (const [backend, expected] of [
    ["ufw", [/ufw allow .*3443.*proto tcp/, /ufw allow .*44000:44099.*proto udp/]],
    ["firewalld", [/firewall-cmd --permanent --add-rich-rule=.*3443.*tcp/, /firewall-cmd --permanent --add-rich-rule=.*44000-44099.*udp/]],
    ["windows", [/New-NetFirewallRule.*-Protocol TCP -LocalPort 3443/, /New-NetFirewallRule.*-Protocol UDP -LocalPort 44000-44099/]],
    ["pf", [/pass in on eth0 inet proto tcp from 192\.168\.1\.0\/24 to 192\.168\.1\.20 port 3443/, /pass in on eth0 inet proto udp .* port 44000:44099/]],
  ] as const) {
    const run = terminal(work);
    const code = await main([
      "firewall", "rules", "--backend", backend, "--https-port", "3443", "--media-ports", "44000-44099",
      "--ip", "192.168.1.20", "--subnet", "192.168.1.0/24", "--interface", "eth0", "--json",
    ], run.shell, {});
    assert.equal(code, exitCodes.ok, run.err.join("\n"));
    const parsed = JSON.parse(run.out.join("\n")) as { backend: string; httpsPort: number; mediaPorts: { first: number; last: number }; commands: string[] };
    assert.equal(parsed.backend, backend);
    assert.equal(parsed.httpsPort, 3443);
    assert.deepEqual(parsed.mediaPorts, { first: 44000, last: 44099 });
    const text = parsed.commands.join("\n");
    for (const pattern of expected) assert.match(text, pattern);
  }

  // Default ports (443 and 44000-44099) and invalid port rejection.
  const defaults = terminal(work);
  assert.equal(await main(["firewall", "--backend", "ufw", "--json"], defaults.shell, {}), exitCodes.ok);
  const defaultJson = JSON.parse(defaults.out.join("\n")) as { httpsPort: number; mediaPorts: { first: number; last: number } };
  assert.equal(defaultJson.httpsPort, 443);
  assert.deepEqual(defaultJson.mediaPorts, { first: 44000, last: 44099 });

  const invalid = terminal(work);
  assert.equal(await main(["firewall", "--https-port", "99999"], invalid.shell, {}), exitCodes.usage);

  // Strict CIDR validation and IPv6 family support for firewalld and pf.
  for (const badSubnet of ["999.999.999.999/99", "192.168.1.0/33", "fd00::/129", "not-a-cidr"]) {
    const bad = terminal(work);
    assert.equal(await main(["firewall", "--backend", "firewalld", "--subnet", badSubnet], bad.shell, {}), exitCodes.usage);
  }
  const mixed = terminal(work);
  assert.equal(await main(["firewall", "--backend", "firewalld", "--ip", "192.168.1.20", "--subnet", "fd00::/64"], mixed.shell, {}), exitCodes.usage);

  const v6Firewalld = terminal(work);
  assert.equal(await main(["firewall", "--backend", "firewalld", "--ip", "fd12::1", "--subnet", "fd12::/64", "--json"], v6Firewalld.shell, {}), exitCodes.ok);
  const v6FirewalldText = (JSON.parse(v6Firewalld.out.join("\n")) as { commands: string[] }).commands.join("\n");
  assert.match(v6FirewalldText, /family="ipv6"/);
  assert.doesNotMatch(v6FirewalldText, /family="ipv4"/);

  const v6Pf = terminal(work);
  assert.equal(await main(["firewall", "--backend", "pf", "--ip", "fd12::1", "--subnet", "fd12::/64", "--json"], v6Pf.shell, {}), exitCodes.ok);
  const v6PfText = (JSON.parse(v6Pf.out.join("\n")) as { commands: string[] }).commands.join("\n");
  assert.match(v6PfText, /inet6 proto tcp/);
});

test("service definitions quote paths with spaces and shell/PowerShell/systemd metacharacters safely", () => {
  const trickyData = String.raw`C:\Program Files\OWS's $(calc) "dir"`;
  const win = renderServiceDefinition({ platform: "win32", data: trickyData, port: 3443, lanHttps: true });
  // Must use single-quoted PowerShell literals (doubling single quotes) so $(calc) is never evaluated.
  assert.match(win.content, /\$dataDir = 'C:\\Program Files\\OWS''s \$\(calc\) "dir"'/);
  assert.match(win.content, /\$binaryPath = 'ows\.cmd start --service --data "C:\\Program Files\\OWS''s \$\(calc\) \\"dir\\"" --port 3443 --lan-https'/);
  assert.doesNotMatch(win.content, /\$binaryPath = "/);

  const linux = renderServiceDefinition({
    platform: "linux",
    data: "/srv/my data/$HOME/%u",
    envFile: "/etc/open workspace/$env/%i.env",
    port: 3443,
    lanHttps: true,
  });
  assert.ok(linux.content.includes('EnvironmentFile="/etc/open workspace/$$env/%%i.env"'));
  assert.ok(linux.content.includes('"/srv/my data/$$HOME/%%u"'));
});

test("OPS-AT-03: install --dry-run plans local CA vs ACME and systemd, launchd and Windows service definitions without writing files", async t => {
  const work = await temporary(t, "install-dry");
  const data = join(work, "dry-data");

  // Linux with bare private IP -> local-ca + systemd + ufw
  const linux = terminal(work);
  assert.equal(await main(["install", "--data", data, "--port", "3443", "--ip", "192.168.12.34", "--platform", "linux", "--dry-run", "--json"], linux.shell, {}), exitCodes.ok, linux.err.join("\n"));
  assert.equal(existsSync(data), false);
  const linuxPlan = JSON.parse(linux.out.join("\n")) as { dryRun: boolean; tls: { mode: string; ip: string }; service: { filename: string; content: string }; origin: string };
  assert.equal(linuxPlan.dryRun, true);
  assert.deepEqual(linuxPlan.tls, { mode: "local-ca", ip: "192.168.12.34" });
  assert.equal(linuxPlan.origin, "https://192.168.12.34:3443");
  assert.equal(linuxPlan.service.filename, "open-workspace.service");
  assert.match(linuxPlan.service.content, /WantedBy=multi-user\.target/);
  assert.match(linuxPlan.service.content, /--lan-https/);

  // macOS with public domain -> acme + launchd + pf
  const mac = terminal(work);
  assert.equal(await main(["install", "--data", data, "--domain", "work.example.com", "--platform", "darwin", "--dry-run", "--json"], mac.shell, {}), exitCodes.ok, mac.err.join("\n"));
  const macPlan = JSON.parse(mac.out.join("\n")) as { tls: { mode: string; domain: string }; service: { filename: string; content: string }; firewall: { backend: string; httpsPort: number }; origin: string };
  assert.deepEqual(macPlan.tls, { mode: "acme", domain: "work.example.com" });
  assert.equal(macPlan.origin, "https://work.example.com");
  assert.equal(macPlan.service.filename, "org.open-workspace.server.plist");
  assert.match(macPlan.service.content, /<key>RunAtLoad<\/key><true\/>/);
  assert.equal(macPlan.firewall.backend, "pf");
  assert.equal(macPlan.firewall.httpsPort, 443);

  // Windows with private IP -> PowerShell service helper + windows firewall
  const win = terminal(work);
  assert.equal(await main(["install", "--data", data, "--ip", "10.0.0.9", "--platform", "win32", "--dry-run", "--json"], win.shell, {}), exitCodes.ok, win.err.join("\n"));
  const winPlan = JSON.parse(win.out.join("\n")) as { service: { filename: string; content: string }; firewall: { backend: string } };
  assert.equal(winPlan.service.filename, "install-open-workspace-service.ps1");
  assert.match(winPlan.service.content, /New-Service/);
  assert.equal(winPlan.firewall.backend, "windows");
});

test("OPS-AT-03: install, https trust and upgrade --check work together end to end on disk", async t => {
  const work = await temporary(t, "install-real");
  const data = join(work, "workspace-data");

  // Upgrade pre-check fails when data directory does not exist yet.
  const before = terminal(work);
  assert.equal(await main(["upgrade", "--check", "--data", data, "--json"], before.shell, {}), exitCodes.precondition_failed);
  assert.equal(JSON.parse(before.out.join("\n")).ok, false);

  // Install creates local CA with extra loopback SAN and service/firewall files.
  const installed = terminal(work);
  assert.equal(await main(["install", "--data", data, "--port", "3443", "--ip", "192.168.44.5", "--extra-ip", "127.0.0.1", "--platform", "linux", "--json"], installed.shell, {}), exitCodes.ok, installed.err.join("\n"));
  const plan = JSON.parse(installed.out.join("\n")) as { fingerprint: string; service: { path: string } };
  assert.ok(plan.fingerprint.length > 20);
  assert.ok(existsSync(plan.service.path));
  const leaf = new X509Certificate(await readFile(join(data, "lan-https", "server.pem"), "utf8"));
  assert.equal(leaf.checkIP("192.168.44.5"), "192.168.44.5");
  assert.equal(leaf.checkIP("127.0.0.1"), "127.0.0.1");

  // Export one-click OS trust scripts via `https trust`.
  const winOut = join(work, "trust-win.ps1");
  const trustWin = terminal(work);
  assert.equal(await main(["https", "trust", "--os", "windows", "--data", data, "--out", winOut], trustWin.shell, {}), exitCodes.ok, trustWin.err.join("\n"));
  assert.match(await readFile(winOut, "utf8"), /certutil\.exe -addstore -f Root/);

  // Upgrade pre-check now passes cleanly.
  const after = terminal(work);
  assert.equal(await main(["upgrade", "--check", "--data", data, "--json"], after.shell, {}), exitCodes.ok, after.err.join("\n"));
  const report = JSON.parse(after.out.join("\n")) as { ok: boolean; checks: { name: string; status: string }[] };
  assert.equal(report.ok, true);
  assert.ok(report.checks.some(c => c.name === "tls" && c.status === "ok"));
});

test("host commands support --help/-h, --flag=value, TTY guard on license set, and clear missing-HTTPS hints", async t => {
  const work = await temporary(t, "host-help");
  for (const args of [
    ["install", "--help"], ["install", "-h"],
    ["https", "--help"], ["https", "init", "--help"], ["https", "renew", "--help"],
    ["https", "export", "--help"], ["https", "trust", "--help"], ["https", "enroll", "--help"],
    ["firewall", "--help"], ["firewall", "rules", "--help"], ["firewall", "show", "-h"],
    ["license", "--help"], ["license", "set", "--help"],
    ["upgrade", "--help"], ["upgrade", "-h"],
  ]) {
    const run = terminal(work);
    assert.equal(await main(args, run.shell, {}), exitCodes.ok, args.join(" "));
    assert.match(run.out.join("\n"), /^Usage: ows /m, args.join(" "));
  }

  // --flag=value works on firewall, install, and https init.
  const fw = terminal(work);
  assert.equal(await main(["firewall", "rules", "--backend=ufw", "--https-port=3443", "--json"], fw.shell, {}), exitCodes.ok, fw.err.join("\n"));
  assert.equal(JSON.parse(fw.out.join("\n")).httpsPort, 3443);

  const dry = terminal(work);
  assert.equal(await main(["install", `--data=${join(work, "d")}`, "--ip=192.168.10.20", "--port=3443", "--dry-run", "--json"], dry.shell, {}), exitCodes.ok, dry.err.join("\n"));
  assert.equal(JSON.parse(dry.out.join("\n")).origin, "https://192.168.10.20:3443");

  // Missing LAN HTTPS gives a clean not_configured error with hint instead of raw ENOENT.
  const missingTls = terminal(work);
  assert.equal(await main(["https", "export", "--data", join(work, "empty"), "--out", join(work, "r.crt")], missingTls.shell, {}), exitCodes.not_configured);
  assert.match(missingTls.err.join("\n"), /ows https init --ip/);

  // Interactive TTY without --file refuses immediately instead of hanging on stdin.
  const tty = terminal(work, "");
  tty.shell.stdinIsTTY = true;
  assert.equal(await main(["license", "set", "--data", join(work, "lic")], tty.shell, {}), exitCodes.usage);
  assert.match(tty.err.join("\n"), /Supply --file/);
});
